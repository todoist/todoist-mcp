import { escapeFilterToken, GetTasksArgs, type TodoistApi } from '@todoist/sdk'
import { z } from 'zod'
import {
    appendToQuery,
    asSingleQuery,
    buildResponsibleUserQueryFilter,
    filterTasksByResponsibleUser,
    resolveResponsibleUser,
    RESPONSIBLE_USER_FILTERING,
} from '../filter-helpers.js'
import type { TodoistTool } from '../todoist-tool.js'
import { ErrorWithContext, isInvalidSearchQueryError } from '../tool-execution-error.js'
import {
    fetchAllLabelNames,
    fetchAllSharedLabels,
    FilterScopeError,
    getTasksByFilter,
    mapTask,
    normalizePaginationCursor,
    resolveInboxProjectId,
    toListedTasks,
} from '../tool-helpers.js'
import { ApiLimits } from '../utils/constants.js'
import { filterResolver } from '../utils/filter-resolver.js'
import {
    collectFilteredPage,
    INVALID_CURSOR_MESSAGE,
    readFilteredPageCursor,
} from '../utils/filtered-pages.js'
import {
    findLabelName,
    generateLabelsFilter,
    type LabelsOperator,
    LabelsSchema,
    matchesLabels,
} from '../utils/labels.js'
import {
    LegacyFiltersSchema,
    ListedTaskSchema,
    NotesSchema,
    PageFields,
} from '../utils/output-schemas.js'
import { pageLimit } from '../utils/schema-helpers.js'
import { ToolNames } from '../utils/tool-names.js'

const ArgsSchema = {
    searchText: z.string().optional().describe('The text to search for in tasks.'),
    projectId: z
        .string()
        .optional()
        .describe(
            'Find tasks in this project. Project ID should be an ID string, or the text "inbox", for inbox tasks. With filter too: an ID goes here, never in the filter.',
        ),
    sectionId: z.string().optional().describe('Find tasks in this section.'),
    parentId: z.string().optional().describe('Find subtasks of this parent task.'),
    responsibleUser: z
        .string()
        .optional()
        .describe(
            'Find tasks assigned to this user. Can be a user ID, name, or email address. The current user also includes unassigned tasks.',
        ),
    responsibleUserFiltering: z
        .enum(RESPONSIBLE_USER_FILTERING)
        .optional()
        .describe(
            'How to filter by responsible user when responsibleUser is not provided. "assigned" = only tasks assigned to others; "unassignedOrMe" = only unassigned tasks or tasks assigned to me; "all" = all tasks regardless of assignment. Default value will be `unassignedOrMe`.',
        ),
    limit: pageLimit(ApiLimits.TASKS_MAX)
        .default(ApiLimits.TASKS_DEFAULT)
        .describe('The maximum number of tasks to return.'),
    cursor: z
        .string()
        .optional()
        .describe(
            'The cursor to get the next page of tasks (cursor is obtained from the previous call to this tool, with the same parameters).',
        ),
    filter: z
        .string()
        .optional()
        .describe(
            'A raw Todoist filter query string (e.g. "today", "p1", "##Work", "(today | overdue) & p1"). ' +
                'Join conditions with &, | and !. Cannot be used with filterIdOrName.',
        ),
    filterIdOrName: z
        .string()
        .optional()
        .describe(
            "The ID or name of a saved Todoist filter. The filter's query will be fetched and used to find tasks. " +
                'Add projectId, sectionId or parentId to search inside one. Cannot be used with the `filter` parameter.',
        ),
    ...LabelsSchema,
}

const OutputSchema = {
    tasks: z.array(ListedTaskSchema).describe('The found tasks.'),
    ...PageFields,
    appliedFilters: LegacyFiltersSchema,
    notes: NotesSchema,
}

const findTasks = {
    name: ToolNames.FIND_TASKS,
    description:
        'Find active tasks by text, project/section/parent, responsible user, labels, raw filter, or saved filter (filterIdOrName). Without filters, list a page. Default scope: unassigned + mine; responsibleUserFiltering="all" includes others.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async execute(args, client) {
        const {
            searchText,
            projectId,
            sectionId,
            parentId,
            responsibleUser,
            responsibleUserFiltering,
            limit,
            cursor,
            labels,
            labelsOperator,
            filterIdOrName,
        } = args
        // A filter of spaces is none, so it neither conflicts nor narrows.
        const filter = args.filter?.trim() ? args.filter : undefined
        const normalizedCursor = normalizePaginationCursor(cursor)

        if (filter && filterIdOrName) {
            throw new Error(
                'The `filter` and `filterIdOrName` parameters cannot be used together. Provide only one.',
            )
        }

        const hasContainer = Boolean(projectId || sectionId || parentId)
        // A filter inside a container goes to the filter endpoint, which narrows to it.
        const isContainerSearch = hasContainer && !filter && !filterIdOrName

        // A container search resumes from where its cursor says, with the API label it
        // started with; only a new search looks the label up, alongside the user.
        const resumeFrom = isContainerSearch ? readFilteredPageCursor(normalizedCursor) : undefined
        const apiLabelLookup = !isContainerSearch
            ? Promise.resolve(undefined)
            : resumeFrom
              ? Promise.resolve(readApiLabel(resumeFrom.state))
              : resolveApiLabel(client, labels, labelsOperator)

        const hasLabels = labels && labels.length > 0

        // Resolve filterIdOrName to a filter query string
        let resolvedFilter = filter
        let savedFilter: { name: string; query: string } | undefined
        if (filterIdOrName) {
            const resolved = await filterResolver.resolveFilter(client, filterIdOrName)
            resolvedFilter = resolved.filterQuery
            savedFilter = { name: resolved.filterName, query: resolved.filterQuery }
        }
        // Only this call has seen a saved filter's query, which the model needs to fix it.
        const withSavedFilter = (error: unknown) => {
            if (!savedFilter) return error
            // A saved filter skips the default assignee clause, which a raw filter gets.
            const scope =
                responsibleUser || responsibleUserFiltering
                    ? ''
                    : ' with responsibleUserFiltering "all"'
            return new ErrorWithContext(
                error,
                `It came from the saved filter "${savedFilter.name}", whose query is "${savedFilter.query}". Retry with a corrected copy as \`filter\`${scope}.`,
            )
        }
        try {
            resolvedFilter = resolvedFilter && asSingleQuery(resolvedFilter)
        } catch (error) {
            throw withSavedFilter(error)
        }

        // A search that filters on assignment in its query needs the user's ID only to tell
        // whether a named assignee is the user. Look the user up before the assignee: the
        // resolver reports a lookup it could not make as an unknown user, which no retry recovers.
        const currentUser = responsibleUser ? await client.getUser() : undefined

        // Resolve assignee name to user ID if provided
        const resolved = await resolveResponsibleUser(client, responsibleUser)
        const resolvedAssigneeId = resolved?.userId
        const assigneeEmail = resolved?.email

        // If using container-based filtering, use direct API
        if (isContainerSearch) {
            // The user's ID keeps the user's own tasks, and finds the inbox.
            const [todoistUser, apiLabel] = await Promise.all([
                currentUser ?? client.getUser(),
                apiLabelLookup,
            ])
            const taskParams: Omit<GetTasksArgs, 'cursor' | 'limit'> = {}

            if (projectId) {
                taskParams.projectId = await resolveInboxProjectId({ projectId, user: todoistUser })
            }
            if (sectionId) taskParams.sectionId = sectionId
            if (parentId) taskParams.parentId = parentId
            if (apiLabel) taskParams.label = apiLabel

            const lowerSearchText = searchText?.toLowerCase()
            const { items: filteredTasks, nextCursor } = await collectFilteredPage({
                fetchPage: async (page) => {
                    const { results, nextCursor } = await client.getTasks({
                        ...taskParams,
                        ...page,
                    })
                    return { results: results.map(mapTask), nextCursor }
                },
                matches: (task) =>
                    (!lowerSearchText ||
                        task.content.toLowerCase().includes(lowerSearchText) ||
                        Boolean(task.description?.toLowerCase().includes(lowerSearchText))) &&
                    filterTasksByResponsibleUser({
                        tasks: [task],
                        resolvedAssigneeId,
                        currentUserId: todoistUser.id,
                        responsibleUserFiltering,
                    }).length === 1 &&
                    (!labels?.length || matchesLabels(task.labels ?? [], labels, labelsOperator)),
                limit,
                maxPageSize: ApiLimits.TASKS_PAGE_MAX,
                from: resumeFrom,
                state: apiLabel ? ({ apiLabel } satisfies ContainerCursorState) : undefined,
            })

            const listed = toListedTasks(filteredTasks)
            return {
                structuredContent: {
                    tasks: listed.tasks,
                    nextCursor: nextCursor ?? undefined,
                    hasMore: Boolean(nextCursor),
                    notes: listed.notes,
                },
            }
        }

        // If only responsibleUid is provided (without containers or raw filter), use responsible user filtering
        if (resolvedAssigneeId && !searchText && !hasLabels && !resolvedFilter && !hasContainer) {
            const responsibleUserFilter = buildResponsibleUserQueryFilter({
                resolvedAssigneeId,
                assigneeEmail,
                currentUserId: currentUser?.id,
                responsibleUserFiltering,
            })
            const { results: tasks, nextCursor } = await client.getTasksByFilter({
                query: responsibleUserFilter,
                lang: 'en',
                limit,
                cursor: normalizedCursor ?? null,
            })

            const mappedTasks = tasks.map(mapTask)

            const listed = toListedTasks(mappedTasks)
            return {
                structuredContent: {
                    tasks: listed.tasks,
                    nextCursor: nextCursor ?? undefined,
                    hasMore: Boolean(nextCursor),
                    notes: listed.notes,
                },
            }
        }

        // Handle search text and/or labels using filter query
        let query = resolvedFilter ? `(${resolvedFilter})` : ''

        // Add search text component
        if (searchText) {
            query = appendToQuery(query, `search: ${escapeFilterToken(searchText)}`)
        }

        // Add labels component
        const labelsFilter = generateLabelsFilter(labels, labelsOperator)
        query = appendToQuery(query, labelsFilter)

        // Add responsible user filtering to the query (server-side)
        // When using a saved filter (filterIdOrName), skip the default assignee filtering
        // unless the caller explicitly provided responsibleUser or responsibleUserFiltering,
        // since the saved filter may already include its own assignment logic.
        const skipDefaultAssigneeFilter = Boolean(
            filterIdOrName && resolvedFilter && !responsibleUser && !responsibleUserFiltering,
        )
        if (!skipDefaultAssigneeFilter) {
            const responsibleUserFilter = buildResponsibleUserQueryFilter({
                resolvedAssigneeId,
                assigneeEmail,
                currentUserId: currentUser?.id,
                responsibleUserFiltering,
            })
            query = appendToQuery(query, responsibleUserFilter)
        }

        // An empty ID narrows nothing, as on the container path. Only the inbox alias needs
        // the user, to find the inbox's ID.
        const scope = hasContainer
            ? {
                  projectId: projectId
                      ? await resolveInboxProjectId({ projectId, user: currentUser, client })
                      : undefined,
                  sectionId: sectionId || undefined,
                  parentId: parentId || undefined,
              }
            : undefined

        // Execute filter query
        const { tasks: filteredTasks, nextCursor } = await getTasksByFilter({
            client,
            query: query || 'all',
            cursor: normalizedCursor,
            limit: args.limit,
            scope,
            ...(scope && skipDefaultAssigneeFilter && { savedFilterAssignees: true }),
        }).catch((error: unknown) => {
            if (isInvalidSearchQueryError(error)) throw withSavedFilter(error)
            // Applying the filter by hand needs its query, which only this call has seen.
            if (savedFilter && error instanceof FilterScopeError) {
                throw new ErrorWithContext(
                    error,
                    `The saved filter "${savedFilter.name}" has the query "${savedFilter.query}".`,
                )
            }
            throw error
        })

        const listed = toListedTasks(filteredTasks)
        return {
            structuredContent: {
                tasks: listed.tasks,
                nextCursor: nextCursor ?? undefined,
                hasMore: Boolean(nextCursor),
                notes: listed.notes,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

/**
 * Saved in a container search's cursor, so later pages filter on the same API label
 * without looking label names up again.
 */
const ContainerCursorStateSchema = z.object({ apiLabel: z.string().optional() })
type ContainerCursorState = z.infer<typeof ContainerCursorStateSchema>

/** The API label a container search started with, if it filtered on one. */
function readApiLabel(state: unknown): string | undefined {
    if (state === undefined) return undefined
    const parsed = ContainerCursorStateSchema.safeParse(state)
    if (!parsed.success) throw new Error(INVALID_CURSOR_MESSAGE)
    return parsed.data.apiLabel
}

/**
 * A label the API can filter a container search on itself, so fewer pages need
 * fetching: the only label requested, or one of several that must all be present.
 * The API compares names exactly, so the label is first matched to the user's own
 * spelling of it, ignoring case and accents. Undefined when the API cannot filter
 * on the labels requested, or no label name matches.
 */
async function resolveApiLabel(
    client: TodoistApi,
    labels: string[] | undefined,
    labelsOperator: LabelsOperator | undefined,
): Promise<string | undefined> {
    if (!labels?.length || (labels.length > 1 && labelsOperator !== 'and')) return undefined

    try {
        const [personalLabels, sharedLabels] = await Promise.all([
            fetchAllLabelNames(client),
            fetchAllSharedLabels(client),
        ])
        const names = [...personalLabels, ...sharedLabels]
        for (const label of labels) {
            const name = findLabelName(label, names)
            if (name) return name
        }
        return undefined
    } catch (error) {
        console.error(
            `${ToolNames.FIND_TASKS}: could not look up label names, filtering labels after fetching`,
            error,
        )
        return undefined
    }
}

export { findTasks }
