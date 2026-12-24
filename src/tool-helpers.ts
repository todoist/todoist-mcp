import {
    isPersonalProject,
    isWorkspaceProject,
    type ActivityEvent,
    type ColorKey,
    type Comment,
    type CurrentUser,
    type GetLabelsArgs,
    type GetTasksByFilterArgs,
    type GetLabelsResponse,
    type GetProjectsArgs,
    type GetProjectsResponse,
    type GetWorkspaceProjectsArgs,
    type GetWorkspaceProjectsResponse,
    type Label,
    type MoveTaskArgs,
    type PersonalProject,
    type Reminder,
    type Section,
    type Task,
    type TodoistApi,
    type WorkspaceProject,
    type WorkspaceProjectSummary,
} from '@todoist/sdk'
import {
    getRateLimitDetails,
    ObjectNotFoundError,
    ProjectAccessError,
} from './tool-execution-error.js'
import { ApiLimits, OutputLimits } from './utils/constants.js'
import { countGraphemes, previewDescription } from './utils/description-preview.js'
import { formatDuration } from './utils/duration-parser.js'
import { convertNumberToPriority } from './utils/priorities.js'
import { executeWithRetry, extractHttpStatusCode } from './utils/retry.js'
import { ToolNames } from './utils/tool-names.js'

// Re-export filter helpers for backward compatibility
export {
    appendToQuery,
    buildResponsibleUserQueryFilter,
    filterTasksByResponsibleUser,
    RESPONSIBLE_USER_FILTERING,
    type ResponsibleUserFiltering,
    resolveResponsibleUser,
} from './filter-helpers.js'

export type Project = PersonalProject | WorkspaceProject
export { isPersonalProject, isWorkspaceProject }

/**
 * Checks if a project ID represents the inbox (case-insensitive).
 *
 * @param projectId - The project ID to check
 * @returns true if the project ID is inbox-like
 */
export function isInboxProjectId(projectId: string | undefined): boolean {
    return projectId?.toLowerCase() === 'inbox'
}

/**
 * Resolves "inbox" project ID to actual inbox project ID (case-insensitive).
 * Only makes API calls when necessary (when projectId is inbox-like and user not provided).
 *
 * @param args - Configuration object
 * @param args.projectId - The project ID to resolve (may be "inbox", "Inbox", etc.)
 * @param args.user - The current user object (if already fetched)
 * @param args.client - The API client (if user needs to be fetched)
 * @returns Promise resolving to the resolved project ID
 */
export async function resolveInboxProjectId(args: {
    projectId: string | undefined
    user?: CurrentUser
    client?: TodoistApi
}): Promise<string | undefined> {
    const { projectId, user, client } = args

    // If not inbox-like, return immediately (no API call needed)
    if (!isInboxProjectId(projectId)) {
        return projectId
    }

    // It's inbox-like, so we need the user
    const currentUser = user || (client ? await client.getUser() : null)

    if (!currentUser) {
        throw new Error('Either user or client must be provided when resolving inbox project ID')
    }

    return currentUser.inboxProjectId
}

/**
 * Generic pagination utility for Todoist API methods
 *
 * Recursively fetches all pages of data from paginated Todoist API endpoints.
 *
 * @template TArgs - The type of arguments accepted by the API method
 * @template TResponse - The type of response returned by the API method
 * @template TResult - The type of individual result items in the response
 *
 * @param options - Configuration options
 * @param options.apiMethod - The Todoist API method to call (e.g., todoistApi.getLabels)
 * @param options.args - Initial arguments to pass to the API method (excluding cursor and limit)
 * @param options.limit - Number of items to fetch per page (default: 100)
 * @returns Promise resolving to an array of all result items across all pages
 *
 * @example
 * const allLabels = await fetchAllPages({
 *   apiMethod: (args) => todoistApi.getLabels(args),
 *   args: {},
 *   limit: 100
 * })
 */
export async function fetchAllPages<
    TArgs extends { cursor?: string | null; limit?: number },
    TResponse extends { results: TResult[]; nextCursor: string | null },
    TResult,
>(options: {
    apiMethod: (args: TArgs) => Promise<TResponse>
    args?: Omit<TArgs, 'cursor' | 'limit'>
    limit?: number
}): Promise<TResult[]> {
    const { apiMethod, args, limit = 100 } = options
    const allResults: TResult[] = []
    let cursor: string | null = null

    // Keep fetching pages until there's no nextCursor
    do {
        const response = await apiMethod({
            ...args,
            cursor,
            limit,
        } as TArgs)

        allResults.push(...response.results)
        cursor = response.nextCursor ?? null
    } while (cursor !== null)

    return allResults
}

/**
 * Wraps a search query with wildcards for substring matching.
 * If the query already contains unescaped wildcards, it is returned as-is
 * to preserve intentional wildcard patterns (e.g. prefix matching with "work*").
 */
export function toWildcardQuery(query: string): string {
    // Unescaped wildcard = `*` preceded by an even number of backslashes (including zero)
    if (/(?<!\\)(?:\\\\)*\*/.test(query)) {
        return query
    }
    // Only escape backslashes not followed by `*` to preserve literal asterisks (\*)
    const escaped = query.replaceAll(/\\(?!\*)/g, '\\\\')
    return `*${escaped}*`
}

/**
 * Searches projects by name and fetches all matching pages.
 *
 * @param client - The Todoist API client
 * @param query - The search query string
 * @returns Promise resolving to array of matching projects
 */
export async function searchAllProjects(client: TodoistApi, query: string): Promise<Project[]> {
    return fetchAllPages({
        apiMethod: client.searchProjects.bind(client),
        args: { query: toWildcardQuery(query) },
        limit: ApiLimits.PROJECTS_MAX,
    })
}

/**
 * Fetches all active (non-archived) projects across every page.
 *
 * Each page is retried on its own, so a transient failure part-way through does
 * not refetch the pages already read.
 *
 * @param client - The Todoist API client
 * @param folderId - Only the projects in this workspace folder
 * @returns Promise resolving to array of active projects
 */
export async function fetchAllActiveProjects(
    client: TodoistApi,
    folderId?: string,
): Promise<Project[]> {
    return fetchAllPages<GetProjectsArgs, GetProjectsResponse, Project>({
        apiMethod: (args) => executeWithRetry(() => client.getProjects(args)),
        args: folderId ? { folderId } : {},
        limit: ApiLimits.PROJECTS_MAX,
    })
}

/**
 * Fetches the active workspace projects the user can see but hasn't joined,
 * across every workspace they belong to.
 *
 * The user's own project list (`getProjects`, `searchProjects`, `getProject`)
 * only covers projects they have joined, so this is the only way to find the
 * rest. Workspace guests are only shown projects they have joined, so for them
 * this is always empty.
 *
 * @param client - The Todoist API client
 * @returns Promise resolving to the unjoined projects, workspace by workspace
 */
export async function fetchUnjoinedWorkspaceProjects(
    client: TodoistApi,
): Promise<WorkspaceProjectSummary[]> {
    const workspaces = await executeWithRetry(() => client.getWorkspaces())
    const projectsByWorkspace = await Promise.all(
        workspaces.map((workspace) =>
            fetchAllPages<
                GetWorkspaceProjectsArgs,
                GetWorkspaceProjectsResponse,
                WorkspaceProjectSummary
            >({
                apiMethod: (args) =>
                    executeWithRetry(() => client.getWorkspaceActiveProjects(args)),
                args: { workspaceId: workspace.id },
                limit: ApiLimits.PROJECTS_MAX,
            }),
        ),
    )
    // A null role means the user has no membership in the project.
    return projectsByWorkspace.flat().filter((project) => project.role === null)
}

/**
 * `getProject` only finds projects the user has joined, and answers 404 alike
 * for one that doesn't exist and for a workspace project they haven't joined.
 * On a 404, look the ID up among the workspace projects they can join, so the
 * model can tell the two apart and offer the fix.
 *
 * @param listUnjoined - Lists the unjoined workspace projects; pass a shared one
 * to look several projects up with a single scan (see {@link createProjectLookup})
 * @throws {ProjectAccessError} on a 404, saying which of the two it is
 */
export async function getProjectOrExplain(
    client: TodoistApi,
    id: string,
    listUnjoined: () => Promise<WorkspaceProjectSummary[]> = () =>
        fetchUnjoinedWorkspaceProjects(client),
): Promise<Project> {
    try {
        return await client.getProject(id)
    } catch (error) {
        if (extractHttpStatusCode(error) !== 404) {
            throw error
        }
        throw await explainMissingProject(id, listUnjoined)
    }
}

/**
 * {@link getProjectOrExplain} for a batch: each project is looked up at most
 * once, with retries, and the workspace scan behind the explanations, which
 * doesn't depend on the project, runs at most once.
 */
export function createProjectLookup(client: TodoistApi): (id: string) => Promise<Project> {
    const lookups = new Map<string, Promise<Project>>()
    let unjoinedScan: Promise<WorkspaceProjectSummary[]> | undefined
    const listUnjoined = () => (unjoinedScan ??= fetchUnjoinedWorkspaceProjects(client))

    return (id) => {
        let lookup = lookups.get(id)
        if (!lookup) {
            lookup = executeWithRetry(() => getProjectOrExplain(client, id, listUnjoined))
            lookups.set(id, lookup)
        }
        return lookup
    }
}

export async function explainMissingProject(
    id: string,
    listUnjoined: () => Promise<WorkspaceProjectSummary[]>,
): Promise<ProjectAccessError> {
    let unjoined: WorkspaceProjectSummary | undefined
    try {
        unjoined = (await listUnjoined()).find((project) => project.id === id)
    } catch (error) {
        // A rate limit says to stop, which a hedged miss would hide.
        if (getRateLimitDetails(error)) throw error
        return new ProjectAccessError(
            `Project ${id} was not found or the user can't access it. If it's a workspace project they haven't joined, ${ToolNames.FIND_PROJECTS} with includeUnjoined lists the ones they can join.`,
            false,
            true,
        )
    }

    if (unjoined) {
        return new ProjectAccessError(
            `Project ${id} ("${unjoined.name}") is a workspace project the user hasn't joined, so it can't be read yet. Ask the user whether to join it. If they agree, join it with ${ToolNames.PROJECT_MANAGEMENT} (action: "join"), then retry.`,
            true,
        )
    }

    return new ProjectAccessError(
        `Project ${id} was not found. It isn't one of the user's projects or a workspace project they can join: the ID may be wrong, the project may have been archived or deleted, or it may be restricted to people who were invited.`,
    )
}

/**
 * The error for an ID no lookup found, naming the `kinds` looked for. The project
 * lookup misses a workspace project the user hasn't joined, which they can join, so
 * one is looked for among those: the scan costs requests only once nothing was found.
 */
export async function missingObjectError(
    client: TodoistApi,
    id: string,
    { kinds, miss, suffix = '' }: { kinds: string; miss: unknown; suffix?: string },
): Promise<Error> {
    const missing = await explainMissingProject(id, () => fetchUnjoinedWorkspaceProjects(client))
    if (missing.unjoined) return missing
    const unjoined = missing.scanFailed
        ? ` It may be a workspace project they haven't joined: ${ToolNames.FIND_PROJECTS} with includeUnjoined lists those.`
        : ''
    return new ObjectNotFoundError(
        `No ${kinds} the user can see has the ID ${id}.${unjoined}${suffix}`,
        miss,
    )
}

/**
 * Fetches all archived projects across every page.
 *
 * The API has no server-side search for archived projects, so callers that need
 * to filter by name should fetch all and filter client-side with
 * {@link matchesWildcardQuery}.
 *
 * @param client - The Todoist API client
 * @returns Promise resolving to array of archived projects
 */
export async function fetchAllArchivedProjects(client: TodoistApi): Promise<Project[]> {
    return fetchAllPages({
        apiMethod: client.getArchivedProjects.bind(client),
        args: {},
        limit: ApiLimits.PROJECTS_MAX,
    })
}

/**
 * Fetches every archived section of a project, most recently archived first.
 *
 * Like archived projects, archived sections have no server-side search, so
 * callers that filter by name should filter client-side with
 * {@link compileWildcardQuery}.
 */
export async function fetchAllArchivedSections(
    client: TodoistApi,
    projectId: string,
): Promise<Section[]> {
    return fetchAllPages({
        apiMethod: client.getArchivedSections.bind(client),
        args: { projectId },
        limit: ApiLimits.SECTIONS_MAX,
    })
}

/** A compiled search query, from {@link compileWildcardQuery}. */
export type WildcardMatcher = { test(name: string): boolean }

/**
 * Compiles a search query into a case-insensitive matcher using the same wildcard
 * semantics as server-side search (see {@link toWildcardQuery}): `*` matches any
 * sequence, `\*` is a literal asterisk, and every other character (backslashes
 * included) is matched literally. A query without an unescaped `*` matches as a
 * substring; otherwise the whole name must match.
 *
 * Matching never backtracks: the literal parts between wildcards are found in
 * order, each at its first place after the one before. A single regular
 * expression with a `.*` per wildcard instead tries every way of splitting the
 * name between them, which grows exponentially with the number of wildcards and
 * blocks the server on a query such as `*a*a*a…b`. Each part is still matched by
 * a case-insensitive Unicode regular expression of its literal text alone, so
 * letters compare as they would under `/iu` (`σ`, `ς` and `Σ` are one letter),
 * which lower-casing both sides would not give.
 *
 * Compile once and reuse the result when filtering many names (e.g. archived
 * projects), rather than calling {@link matchesWildcardQuery} per item.
 */
export function compileWildcardQuery(query: string): WildcardMatcher {
    // The literal parts of the query, split at each unescaped `*`.
    const parts = ['']
    const chars = [...query]
    for (let i = 0; i < chars.length; i++) {
        const char = chars[i] as string
        const next = chars[i + 1]
        if (char === '\\' && (next === '\\' || next === '*')) {
            // `\\` is a literal backslash, `\*` a literal asterisk.
            parts[parts.length - 1] += next
            i++
        } else if (char === '*') {
            parts.push('')
        } else {
            parts[parts.length - 1] += char
        }
    }
    const literal = (part: string, flags: string, suffix = '') =>
        new RegExp(part.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&') + suffix, flags)

    if (parts.length === 1) {
        // No wildcard → substring match.
        const substring = literal(parts[0] as string, 'iu')
        return { test: (name) => substring.test(name) }
    }

    // Wildcard → the whole name must match: the first part at the start, the last
    // at the end, and the middle parts in order between them.
    const first = literal(parts[0] as string, 'iuy')
    const last = literal(parts[parts.length - 1] as string, 'iu', '$')
    const middles = parts.slice(1, -1).map((part) => literal(part, 'iug'))
    return {
        test(name) {
            first.lastIndex = 0
            const head = first.exec(name)
            const tail = last.exec(name)
            if (!head || !tail || tail.index < head[0].length) {
                return false
            }
            let position = head[0].length
            for (const middle of middles) {
                middle.lastIndex = position
                const found = middle.exec(name)
                if (!found || found.index + found[0].length > tail.index) {
                    return false
                }
                position = found.index + found[0].length
            }
            return true
        },
    }
}

/**
 * Tests whether a name matches a search query using the same wildcard semantics
 * as server-side search. Used for client-side filtering where the API exposes no
 * search endpoint (e.g. archived projects). For bulk filtering, prefer
 * {@link compileWildcardQuery} so the pattern is compiled only once.
 */
export function matchesWildcardQuery(name: string, query: string): boolean {
    return compileWildcardQuery(query).test(name)
}

/**
 * Searches labels by name and fetches all matching pages.
 *
 * @param client - The Todoist API client
 * @param query - The search query string
 * @returns Promise resolving to array of matching labels
 */
export async function searchAllLabels(client: TodoistApi, query: string): Promise<Label[]> {
    return fetchAllPages({
        apiMethod: client.searchLabels.bind(client),
        args: { query: toWildcardQuery(query) },
        limit: ApiLimits.LABELS_MAX,
    })
}

/** The names of all the user's personal labels. */
export async function fetchAllLabelNames(client: TodoistApi): Promise<string[]> {
    const labels = await fetchAllPages<GetLabelsArgs, GetLabelsResponse, Label>({
        apiMethod: client.getLabels.bind(client),
        limit: ApiLimits.LABELS_MAX,
    })
    return labels.map((label) => label.name)
}

export async function fetchAllSharedLabels(client: TodoistApi): Promise<string[]> {
    return fetchAllPages({
        apiMethod: client.getSharedLabels.bind(client),
        args: {},
        limit: ApiLimits.LABELS_MAX,
    })
}

/**
 * Searches sections by name (optionally scoped to a project) and fetches all matching pages.
 *
 * @param client - The Todoist API client
 * @param query - The search query string
 * @param projectId - Optional project ID to scope the search
 * @returns Promise resolving to array of matching sections
 */
export async function searchAllSections(
    client: TodoistApi,
    query: string,
    projectId?: string,
): Promise<Section[]> {
    const wildcardQuery = toWildcardQuery(query)
    return fetchAllPages({
        apiMethod: client.searchSections.bind(client),
        args: projectId ? { query: wildcardQuery, projectId } : { query: wildcardQuery },
        limit: ApiLimits.SECTIONS_MAX,
    })
}

/**
 * Creates a MoveTaskArgs object from move parameters, validating that exactly one is provided.
 * @param taskId - The task ID (used for error messages)
 * @param projectId - Optional project ID to move to
 * @param sectionId - Optional section ID to move to
 * @param parentId - Optional parent ID to move to
 * @returns MoveTaskArgs object with exactly one destination
 * @throws Error if multiple move parameters are provided or none are provided
 */
export function createMoveTaskArgs(
    taskId: string,
    projectId?: string,
    sectionId?: string,
    parentId?: string,
): MoveTaskArgs {
    // Validate that only one move parameter is provided (RequireExactlyOne constraint)
    const moveParams = [projectId, sectionId, parentId].filter(Boolean)
    if (moveParams.length > 1) {
        throw new Error(
            `Task ${taskId}: Only one of projectId, sectionId, or parentId can be specified at a time. The Todoist API requires exactly one destination for move operations.`,
        )
    }

    if (moveParams.length === 0) {
        throw new Error(
            `Task ${taskId}: At least one of projectId, sectionId, or parentId must be provided for move operations.`,
        )
    }

    // Build moveArgs with the single defined value
    if (projectId) return { projectId }
    if (sectionId) return { sectionId }
    if (parentId) return { parentId }

    // This should never be reached due to the validation above
    throw new Error('Unexpected error: No valid move parameter found')
}

/**
 * Map a single Todoist task to a more structured format, for LLM consumption.
 * @param task - The task to map.
 * @returns The mapped task.
 */
function mapTask(task: Task) {
    return {
        id: task.id,
        content: task.content,
        // Empty and default values are left out: on a long list they add up to a
        // large share of the tokens a model reads, and say nothing.
        description: task.description || undefined,
        dueDate: task.due?.date,
        recurring: task.due?.isRecurring && task.due.string ? task.due.string : undefined,
        deadlineDate: task.deadline?.date,
        priority: convertNumberToPriority(task.priority) ?? 'p4',
        projectId: task.projectId,
        sectionId: task.sectionId ?? undefined,
        parentId: task.parentId ?? undefined,
        // The API sends -1 for a task the user has never placed by hand.
        dayOrder: task.dayOrder === -1 ? undefined : task.dayOrder,
        labels: task.labels.length > 0 ? task.labels : undefined,
        duration: task.duration
            ? formatDuration(task.duration.amount, task.duration.unit)
            : undefined,
        responsibleUid: task.responsibleUid ?? undefined,
        assignedByUid: task.assignedByUid ?? undefined,
        // Only emitted when true: a deleted task is the exception, and every list
        // response would otherwise carry `isDeleted: false` on every task.
        isDeleted: task.isDeleted || undefined,
        checked: task.checked || undefined,
        completedAt: task.completedAt?.toISOString() ?? undefined,
    }
}

type MappedTask = ReturnType<typeof mapTask>

type ListedTask = Omit<MappedTask, 'description'> & {
    description?: string
    descriptionPreview?: string
}

const LISTED_DESCRIPTION_NOTE = `For tasks with descriptionPreview, use ${ToolNames.FETCH_OBJECT} before quoting or editing the description.`

/**
 * Mapped tasks as a list shows them. Short descriptions are always whole. Longer ones are whole,
 * shortest first, while they fit the list's budget together; the rest, and any longer than
 * `OutputLimits.LISTED_DESCRIPTION_GRAPHEMES`, are replaced by `descriptionPreview`. A model that
 * needs a previewed description fetches the task, a whole extra turn, but a list of every task
 * in a project can't carry them all.
 * The preview has its own field so that it can't be written back as the description.
 * Returns a note for the result when any description was replaced.
 */
function toListedTasks(tasks: MappedTask[]): { tasks: ListedTask[]; notes?: string[] } {
    const {
        SHORT_DESCRIPTION_GRAPHEMES: short,
        LISTED_DESCRIPTION_GRAPHEMES: longest,
        LISTED_DESCRIPTIONS_BUDGET_GRAPHEMES: budget,
    } = OutputLimits
    const long = tasks
        .map(({ description }, index) => ({
            index,
            length:
                description && description.length > short
                    ? countGraphemes(description, longest)
                    : 0,
        }))
        .filter(({ length }) => length > short)
        .sort((a, b) => a.length - b.length)
    const previewed = new Set<number>()
    let spent = 0
    for (const { index, length } of long) {
        if (length <= longest && spent + length <= budget) {
            spent += length
        } else {
            previewed.add(index)
        }
    }
    const listed = tasks.map((task, index): ListedTask => {
        if (!task.description || !previewed.has(index)) {
            return task
        }
        const { description, ...rest } = task
        return {
            ...rest,
            // Already counted past the short length: preview it without counting again.
            descriptionPreview: previewDescription(
                description,
                OutputLimits.DESCRIPTION_PREVIEW_GRAPHEMES,
                0,
            ),
        }
    })
    return { tasks: listed, notes: previewed.size > 0 ? [LISTED_DESCRIPTION_NOTE] : undefined }
}

/**
 * Map a single Todoist project to a more structured format, for LLM consumption.
 * @param project - The project to map.
 * @returns The mapped project.
 */
function mapProject(project: Project) {
    return {
        id: project.id,
        name: project.name,
        description: project.description,
        color: project.color as ColorKey,
        icon: project.icon ?? undefined,
        isFavorite: project.isFavorite,
        isShared: project.isShared,
        parentId: isPersonalProject(project) ? (project.parentId ?? undefined) : undefined,
        inboxProject: isPersonalProject(project) ? (project.inboxProject ?? false) : false,
        viewStyle: project.viewStyle,
        workspaceId: isWorkspaceProject(project) ? project.workspaceId : undefined,
        folderId: isWorkspaceProject(project) ? (project.folderId ?? undefined) : undefined,
        childOrder: project.childOrder,
        isArchived: project.isArchived,
    }
}

/**
 * Map a single Todoist comment to a more structured format, for LLM consumption.
 * @param comment - The comment to map.
 * @returns The mapped comment.
 */
function mapComment(comment: Comment) {
    return {
        id: comment.id,
        taskId: comment.taskId ?? undefined,
        projectId: comment.projectId ?? undefined,
        content: comment.content,
        postedAt: comment.postedAt.toISOString(),
        postedUid: comment.postedUid ?? undefined,
        notifiedUserIds: comment.uidsToNotify?.length ? comment.uidsToNotify : undefined,
        fileAttachment: comment.fileAttachment
            ? {
                  resourceType: comment.fileAttachment.resourceType,
                  fileName: comment.fileAttachment.fileName ?? undefined,
                  fileSize: comment.fileAttachment.fileSize ?? undefined,
                  fileType: comment.fileAttachment.fileType ?? undefined,
                  fileUrl: comment.fileAttachment.fileUrl ?? undefined,
                  fileDuration: comment.fileAttachment.fileDuration ?? undefined,
                  uploadState: comment.fileAttachment.uploadState ?? undefined,
                  url: comment.fileAttachment.url ?? undefined,
                  title: comment.fileAttachment.title ?? undefined,
                  image: comment.fileAttachment.image ?? undefined,
                  imageWidth: comment.fileAttachment.imageWidth ?? undefined,
                  imageHeight: comment.fileAttachment.imageHeight ?? undefined,
              }
            : undefined,
    }
}

/**
 * Map a single Todoist activity event to a more structured format, for LLM consumption.
 * @param event - The activity event to map.
 * @returns The mapped activity event.
 */
function mapActivityEvent(event: ActivityEvent) {
    return {
        id: event.id ?? undefined,
        objectType: event.objectType,
        objectId: event.objectId,
        eventType: event.eventType,
        eventDate: event.eventDate.toISOString(),
        parentProjectId: event.parentProjectId ?? undefined,
        parentItemId: event.parentItemId ?? undefined,
        initiatorId: event.initiatorId ?? undefined,
        extraData: mapActivityExtraData(event.extraData),
    }
}

/** Extra data as the API sends it, with a task priority given as p1 to p4 like everywhere else. */
function mapActivityExtraData(extraData: ActivityEvent['extraData']) {
    if (!extraData) return undefined
    const mapped: NonNullable<ActivityEvent['extraData']> = { ...extraData }
    // The SDK camel-cases every key, so the API's `last_priority` arrives as `lastPriority`.
    for (const key of ['priority', 'lastPriority']) {
        const value = mapped[key]
        const priority = typeof value === 'number' ? convertNumberToPriority(value) : undefined
        if (priority) mapped[key] = priority
    }
    return mapped
}

/**
 * Normalize first-page cursor values commonly emitted by schema-driven clients.
 */
export function normalizePaginationCursor(cursor: string | undefined): string | undefined {
    const normalizedCursor = cursor?.trim()
    return normalizedCursor && normalizedCursor !== '0' ? cursor : undefined
}

/** The project, section or parent task a filter search keeps its matches inside. */
type FilterScope = Pick<GetTasksByFilterArgs, 'projectId' | 'sectionId' | 'parentId'>

async function getTasksByFilter({
    client,
    query,
    limit,
    cursor,
    scope,
    savedFilterAssignees = false,
}: {
    client: TodoistApi
    query: string
    limit: number | undefined
    cursor: string | undefined
    scope?: FilterScope
    /** A saved filter chose the assignees, so a search without it must allow all of them. */
    savedFilterAssignees?: boolean
}) {
    const { results, nextCursor } = await client.getTasksByFilter({
        query,
        cursor,
        limit,
        ...scope,
    })
    if (scope) assertWithinScope(results, scope, savedFilterAssignees)
    return { tasks: results.map(mapTask), nextCursor }
}

/** Todoist returned tasks outside the container a filter search was narrowed to. */
export class FilterScopeError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'FilterScopeError'
    }
}

/**
 * The API ignores query parameters it doesn't know, so one that can't narrow a filter
 * would return matches from every project. Fail instead of passing those off as the
 * container's.
 */
function assertWithinScope(
    tasks: Task[],
    { projectId, sectionId, parentId }: FilterScope,
    savedFilterAssignees: boolean,
) {
    const outside = tasks.some(
        (task) =>
            (projectId !== undefined && task.projectId !== projectId) ||
            (sectionId !== undefined && task.sectionId !== sectionId) ||
            (parentId !== undefined && task.parentId !== parentId),
    )
    if (outside) {
        // Any other search set its assignees in its arguments, which the retry keeps. The
        // filter endpoint's cursor means nothing to a search without a filter.
        const assignees = savedFilterAssignees
            ? 'with responsibleUserFiltering "all" (the saved filter set assignees)'
            : 'keeping the other arguments'
        throw new FilterScopeError(
            `Todoist returned tasks outside the projectId, sectionId or parentId. Retry without filter, filterIdOrName and cursor, ${assignees}, and apply the filter yourself.`,
        )
    }
}

/**
 * Map a reminder's due date to a flattened output format.
 */
function mapReminderDue(due: {
    isRecurring: boolean
    string: string
    date: string
    datetime?: string | null
    timezone?: string | null
}) {
    return {
        isRecurring: due.isRecurring,
        string: due.string,
        date: due.date,
        datetime: due.datetime ?? undefined,
        timezone: due.timezone ?? undefined,
    }
}

/**
 * Map a single Todoist reminder to a more structured format, for LLM consumption.
 * Normalizes SDK's `itemId` to `taskId` for consistency with other tools.
 * @param reminder - The reminder to map (any of the 3 types).
 * @returns The mapped reminder.
 */
function mapReminder(reminder: Reminder) {
    const base = {
        id: reminder.id,
        taskId: reminder.itemId,
        type: reminder.type,
        notifyUid: reminder.notifyUid,
    }

    switch (reminder.type) {
        case 'relative':
            return {
                ...base,
                minuteOffset: reminder.minuteOffset,
                due: reminder.due ? mapReminderDue(reminder.due) : undefined,
                isUrgent: reminder.isUrgent,
            }
        case 'absolute':
            return {
                ...base,
                due: mapReminderDue(reminder.due),
                isUrgent: reminder.isUrgent,
            }
        case 'location':
            return {
                ...base,
                name: reminder.name,
                locLat: reminder.locLat,
                locLong: reminder.locLong,
                locTrigger: reminder.locTrigger,
                radius: reminder.radius,
            }
    }
}

export type { ListedTask, MappedTask }
export {
    getTasksByFilter,
    mapActivityEvent,
    mapComment,
    mapProject,
    mapReminder,
    mapTask,
    toListedTasks,
}
