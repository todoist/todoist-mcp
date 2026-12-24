import type { GetTasksByFilterArgs, GetTasksResponse, Task, TodoistApi } from '@todoist/sdk'
import { addDays, formatISO } from 'date-fns'
import { z } from 'zod'
import {
    appendToQuery,
    buildResponsibleUserQueryFilter,
    RESPONSIBLE_USER_FILTERING,
    resolveResponsibleUser,
} from '../filter-helpers.js'
import type { TodoistTool } from '../todoist-tool.js'
import {
    fetchAllPages,
    mapTask,
    normalizePaginationCursor,
    toListedTasks,
} from '../tool-helpers.js'
import { ApiLimits } from '../utils/constants.js'
import { shiftDateStringByDays } from '../utils/date.js'
import {
    dateAt,
    type DaySettings,
    DaySettingsSchema,
    DEFAULT_DAY_SETTINGS,
    fetchDaySettings,
    sortByDay,
} from '../utils/day-view.js'
import {
    collectFilteredPage,
    INVALID_CURSOR_MESSAGE,
    readFilteredPageCursor,
} from '../utils/filtered-pages.js'
import { generateLabelsFilter, LabelsSchema } from '../utils/labels.js'
import {
    AppliedFiltersSchema,
    ListedTaskSchema,
    NotesSchema,
    PageFields,
} from '../utils/output-schemas.js'
import { dateOfDayBoundary, pageLimit } from '../utils/schema-helpers.js'
import { ToolNames } from '../utils/tool-names.js'
import { SELF_USER_KEYWORD } from '../utils/user-resolver.js'

/**
 * Parse a YYYY-MM-DD string as local midnight (not UTC)
 */
function parseLocalDate(dateStr: string): Date {
    return new Date(`${dateStr}T00:00:00`)
}

/**
 * The user's day settings. A failed lookup falls back to UTC and Todoist's default order
 * rather than failing the search, at the cost of a range that can start a day off for a
 * user near midnight.
 */
async function loadDaySettings(client: TodoistApi): Promise<DaySettings> {
    try {
        return await fetchDaySettings(client)
    } catch (error) {
        console.error(
            `${ToolNames.FIND_TASKS_BY_DATE}: could not load the user's timezone and sorting, using UTC and the default order`,
            error,
        )
        return DEFAULT_DAY_SETTINGS
    }
}

/** The settings the first page was sorted with, so that later pages keep its order. */
function readDaySettings(state: unknown): DaySettings {
    const parsed = DaySettingsSchema.safeParse(state)
    if (!parsed.success) throw new Error(INVALID_CURSOR_MESSAGE)
    return parsed.data
}

export const ArgsSchema = {
    startDate: z
        .string()
        .overwrite(dateOfDayBoundary)
        .regex(/^(\d{4}-\d{2}-\d{2}|today)$/)
        .optional()
        .describe(
            "The start date to get the tasks for. Format: YYYY-MM-DD, or 'today', which by default also includes overdue tasks. Defaults to 'today' when omitted, except with overdueOption='overdue-only'.",
        ),
    overdueOption: z
        .enum(['overdue-only', 'include-overdue', 'exclude-overdue'])
        .optional()
        .describe(
            "How to handle overdue tasks. 'overdue-only' to get only overdue tasks, 'include-overdue' to include overdue tasks along with tasks for the specified date(s), and 'exclude-overdue' to exclude overdue tasks. Default is 'include-overdue'.",
        ),
    daysCount: z
        .number()
        .int()
        .min(1)
        .max(30)
        .default(1)
        .describe(
            'The number of days to get the tasks for, starting from the start date. Default is 1 which means only tasks for the start date.',
        ),
    limit: pageLimit(ApiLimits.TASKS_MAX)
        .default(ApiLimits.TASKS_DEFAULT)
        .describe('The maximum number of tasks to return. Default is 10.'),
    cursor: z
        .string()
        .optional()
        .describe(
            'The cursor to get the next page of tasks (cursor is obtained from the previous call to this tool, with the same parameters).',
        ),
    responsibleUser: z
        .string()
        .optional()
        .describe(
            'Filter tasks assigned to this user. User ID, name, or email. The current user also includes unassigned tasks.',
        ),
    responsibleUserFiltering: z
        .enum(RESPONSIBLE_USER_FILTERING)
        .optional()
        .describe(
            "Filter when responsibleUser is omitted. 'assigned'=assigned to others; 'unassignedOrMe'=unassigned+mine; 'all'=everyone. Default: 'unassignedOrMe'.",
        ),
    ...LabelsSchema,
}

const OutputSchema = {
    tasks: z.array(ListedTaskSchema).describe("In the user's Today or Upcoming order."),
    ...PageFields,
    appliedFilters: AppliedFiltersSchema,
    notes: NotesSchema,
}

const findTasksByDate = {
    name: ToolNames.FIND_TASKS_BY_DATE,
    description:
        "Get tasks by date range. startDate='today' includes overdue items. Default responsibleUserFiltering='unassignedOrMe' excludes others' tasks.",
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async execute(input, client) {
        const args =
            input.startDate !== undefined || input.overdueOption === 'overdue-only'
                ? input
                : { ...input, startDate: 'today' }
        const resumeFrom = readFilteredPageCursor(normalizePaginationCursor(args.cursor))
        const savedSettings = resumeFrom ? readDaySettings(resumeFrom.state) : undefined

        // Resolve assignee name to user ID if provided
        const resolved = await resolveResponsibleUser(client, args.responsibleUser)
        const resolvedAssigneeId = resolved?.userId
        const assigneeEmail = resolved?.email
        const isCurrentUserQuery = args.responsibleUser?.trim().toLowerCase() === SELF_USER_KEYWORD
        const currentUser =
            resolvedAssigneeId && !isCurrentUserQuery ? await client.getUser() : undefined
        const currentUserId = isCurrentUserQuery ? resolvedAssigneeId : currentUser?.id

        const settingsLookup = savedSettings
            ? Promise.resolve(savedSettings)
            : loadDaySettings(client)
        let query = ''

        if (args.overdueOption === 'overdue-only') {
            query = 'overdue'
        } else if (args.startDate === 'today') {
            if (args.daysCount > 1) {
                // For multi-day ranges starting from today, build a date range query.
                // "Today" is the user's date in their Todoist timezone, not the server's:
                // the hosted server runs on UTC, where it is already tomorrow for a user
                // west of Greenwich in the evening.
                const todayStr = dateAt(Date.now(), await settingsLookup)
                const endDateStr = shiftDateStringByDays(todayStr, args.daysCount)
                const dateRangeQuery = `(due after: ${todayStr} | due: ${todayStr}) & due before: ${endDateStr}`
                query =
                    args.overdueOption === 'exclude-overdue'
                        ? dateRangeQuery
                        : `(${dateRangeQuery} | overdue)`
            } else {
                // For 'today' with daysCount === 1, use the simple query
                // Use parentheses to ensure correct operator precedence when combining with other filters
                query = args.overdueOption === 'exclude-overdue' ? 'today' : '(today | overdue)'
            }
        } else if (args.startDate) {
            // For specific dates, never include overdue tasks
            const startDate = args.startDate
            const endDate = addDays(parseLocalDate(startDate), args.daysCount)
            const endDateStr = formatISO(endDate, { representation: 'date' })
            query = `(due after: ${startDate} | due: ${startDate}) & due before: ${endDateStr}`
        }

        // Add labels filter
        const labelsFilter = generateLabelsFilter(args.labels, args.labelsOperator)
        if (labelsFilter.length > 0) {
            query = appendToQuery(query, `(${labelsFilter})`)
        }

        // Add responsible user filtering to the query (backend filtering)
        const responsibleUserFilter = buildResponsibleUserQueryFilter({
            resolvedAssigneeId,
            assigneeEmail,
            currentUserId,
            responsibleUserFiltering: args.responsibleUserFiltering,
        })
        query = appendToQuery(query, responsibleUserFilter)

        // The API lists matches by ID, so putting them in the user's order takes all of them.
        const [settings, matches] = await Promise.all([
            settingsLookup,
            fetchAllPages<GetTasksByFilterArgs, GetTasksResponse, Task>({
                apiMethod: (page) => client.getTasksByFilter(page),
                args: { query },
                limit: ApiLimits.TASKS_PAGE_MAX,
            }),
        ])
        const today = dateAt(Date.now(), settings)
        const isToday =
            args.overdueOption === 'overdue-only' ||
            (args.daysCount === 1 && (args.startDate === 'today' || args.startDate === today))
        const sorted = sortByDay(matches, {
            view: isToday ? 'today' : 'upcoming',
            today,
            settings,
        })
        const { items, nextCursor } = await collectFilteredPage({
            fetchPage: async () => ({ results: sorted, nextCursor: null }),
            matches: () => true,
            limit: args.limit,
            maxPageSize: ApiLimits.TASKS_PAGE_MAX,
            from: resumeFrom,
            state: settings,
        })

        const listed = toListedTasks(items.map(mapTask))
        return {
            structuredContent: {
                tasks: listed.tasks,
                nextCursor: nextCursor ?? undefined,
                hasMore: Boolean(nextCursor),
                appliedFilters: args,
                notes: listed.notes,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { findTasksByDate }
