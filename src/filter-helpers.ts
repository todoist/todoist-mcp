import type { TodoistApi } from '@todoist/sdk'
import { resolveUserNameToId } from './utils/user-resolver.js'

export const RESPONSIBLE_USER_FILTERING = ['assigned', 'unassignedOrMe', 'all'] as const
export type ResponsibleUserFiltering = (typeof RESPONSIBLE_USER_FILTERING)[number]

/**
 * Resolves a responsible user name/email to user ID and email.
 * @param client - Todoist API client
 * @param responsibleUser - User identifier (can be user ID, name, or email)
 * @returns Object with userId and email, or undefined if not provided
 * @throws Error if user cannot be found
 */
export async function resolveResponsibleUser(
    client: TodoistApi,
    responsibleUser: string | undefined,
): Promise<{ userId: string; email: string } | undefined> {
    if (!responsibleUser) {
        return undefined
    }

    const resolved = await resolveUserNameToId(client, responsibleUser)
    if (!resolved) {
        throw new Error(
            `Could not find user: "${responsibleUser}". Make sure the user is a collaborator on a shared project.`,
        )
    }

    return { userId: resolved.userId, email: resolved.email }
}

/**
 * A filter as one query. An unescaped comma separates lists, and the API splits a
 * query at every one, parentheses or not, so a filter wrapped to combine with others
 * would break apart. Joined with `|`, the lists are searched at once.
 *
 * A list must close its own parentheses: wrapped or joined, one that doesn't could
 * pair with another's and read as a different query, so it is refused here.
 */
export function asSingleQuery(filter: string): string {
    const lists: string[] = []
    let list = ''
    let depth = 0
    let unbalanced = false
    let escaped = false
    for (const char of filter) {
        if (escaped) {
            list += char
            escaped = false
            continue
        }
        if (char === ',') {
            unbalanced ||= depth !== 0
            lists.push(list)
            list = ''
            depth = 0
            continue
        }
        list += char
        if (char === '\\') escaped = true
        else if (char === '(') depth++
        else if (char === ')') unbalanced ||= --depth < 0
    }
    unbalanced ||= depth !== 0
    lists.push(list)
    if (unbalanced) throw new Error(UNBALANCED_FILTER_MESSAGE)
    const kept = lists.map(trimUnescaped).filter(Boolean)
    if (kept.length === 0 && lists.length > 1) {
        throw new Error(
            'The filter has commas but no conditions. Give at least one, such as "today".',
        )
    }
    return kept.length > 1 ? kept.map((part) => `(${part})`).join(' | ') : (kept[0] ?? '')
}

const UNBALANCED_FILTER_MESSAGE =
    'Each comma-separated part of the filter must close its own parentheses, and a comma ends a part even inside them. ' +
    'Join alternatives inside parentheses with | instead: "p1 & (today | overdue)", not "p1 & (today, overdue)". Fix the filter and retry.'

/** Trims whitespace from both ends, but not a space a backslash escapes. */
function trimUnescaped(text: string): string {
    let end = text.length
    while (end > 0 && /\s/.test(text[end - 1] ?? '') && !isEscaped(text, end - 1)) end--
    return text.slice(0, end).trimStart()
}

function isEscaped(text: string, index: number): boolean {
    let backslashes = 0
    while (text[index - 1 - backslashes] === '\\') backslashes++
    return backslashes % 2 === 1
}

/**
 * Appends a filter component to a query string with proper ' & ' separator.
 * @param query - The existing query string
 * @param filterComponent - The filter component to append
 * @returns The updated query string
 */
export function appendToQuery(query: string, filterComponent: string): string {
    if (filterComponent.length === 0) {
        return query
    }
    if (query.length === 0) {
        return filterComponent
    }
    return `${query} & ${filterComponent}`
}

/**
 * Builds a query filter string for responsible user filtering that can be appended to a Todoist filter query.
 * @param resolvedAssigneeId - The resolved assignee ID (if provided)
 * @param assigneeEmail - The assignee email (if provided)
 * @param currentUserId - The current authenticated user's ID
 * @param responsibleUserFiltering - The filtering mode ('assigned', 'unassignedOrMe', 'all')
 * @returns Query filter string (e.g., "assigned to: email@example.com" or "!assigned to: others")
 */
export function buildResponsibleUserQueryFilter({
    resolvedAssigneeId,
    assigneeEmail,
    currentUserId,
    responsibleUserFiltering = 'unassignedOrMe',
}: {
    resolvedAssigneeId: string | undefined
    assigneeEmail: string | undefined
    currentUserId?: string
    responsibleUserFiltering?: ResponsibleUserFiltering
}): string {
    const isCurrentUser =
        Boolean(resolvedAssigneeId && assigneeEmail) && resolvedAssigneeId === currentUserId

    if (resolvedAssigneeId && assigneeEmail && !isCurrentUser) {
        return `assigned to: ${assigneeEmail}`
    }

    if (isCurrentUser || responsibleUserFiltering === 'unassignedOrMe') {
        return '!assigned to: others'
    }

    if (responsibleUserFiltering === 'assigned') {
        // Only tasks assigned to others
        return 'assigned to: others'
    }

    // For 'all', don't add any assignment filter
    return ''
}

/**
 * Filters tasks based on responsible user logic:
 * - If resolvedAssigneeId is another user: returns only tasks assigned to that user
 * - Otherwise: returns only unassigned tasks or tasks assigned to current user
 * @param tasks - Array of tasks to filter (must have responsibleUid property)
 * @param resolvedAssigneeId - The resolved assignee ID to filter by (optional)
 * @param currentUserId - The current authenticated user's ID
 * @returns Filtered array of tasks
 */
export function filterTasksByResponsibleUser<T extends { responsibleUid?: string }>({
    tasks,
    resolvedAssigneeId,
    currentUserId,
    responsibleUserFiltering = 'unassignedOrMe',
}: {
    tasks: T[]
    resolvedAssigneeId: string | undefined
    currentUserId: string
    responsibleUserFiltering?: ResponsibleUserFiltering
}): T[] {
    const isCurrentUser = Boolean(resolvedAssigneeId) && resolvedAssigneeId === currentUserId

    if (resolvedAssigneeId && !isCurrentUser) {
        return tasks.filter((task) => task.responsibleUid === resolvedAssigneeId)
    }

    if (isCurrentUser || responsibleUserFiltering === 'unassignedOrMe') {
        return tasks.filter((task) => !task.responsibleUid || task.responsibleUid === currentUserId)
    }

    if (responsibleUserFiltering === 'assigned') {
        return tasks.filter((task) => task.responsibleUid && task.responsibleUid !== currentUserId)
    }

    return tasks
}
