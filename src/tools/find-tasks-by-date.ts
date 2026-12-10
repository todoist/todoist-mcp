import type { CurrentUser, TodoistApi } from '@todoist/sdk'
import { addDays, formatISO } from 'date-fns'
import { z } from 'zod'
import {
    appendToQuery,
    buildResponsibleUserQueryFilter,
    RESPONSIBLE_USER_FILTERING,
    resolveResponsibleUser,
} from '../filter-helpers.js'
import type { TodoistTool } from '../todoist-tool.js'
import { getTasksByFilter, normalizePaginationCursor, toListedTasks } from '../tool-helpers.js'
import { ApiLimits } from '../utils/constants.js'
import { getDateInOffset, parseGmtOffsetToMinutes, shiftDateStringByDays } from '../utils/date.js'
import { generateLabelsFilter, LabelsSchema } from '../utils/labels.js'
import { ListedTaskSchema, NotesSchema } from '../utils/output-schemas.js'
import { executeWithRetry } from '../utils/retry.js'
import { ToolNames } from '../utils/tool-names.js'
import { SELF_USER_KEYWORD } from '../utils/user-resolver.js'

/**
 * Parse a YYYY-MM-DD string as local midnight (not UTC)
 */
function parseLocalDate(dateStr: string): Date {
    return new Date(`${dateStr}T00:00:00`)
}

const UTC_OFFSET = '+00:00'

/**
 * The user's GMT offset (+HH:MM), from `knownUser` when the caller already has it.
 * A failed lookup falls back to UTC rather than failing the search, at the cost of
 * a range that can start a day off for a user near midnight.
 */
async function getUserGmtOffset(
    client: TodoistApi,
    knownUser: CurrentUser | undefined,
): Promise<string> {
    if (knownUser) {
        return knownUser.tzInfo?.gmtString || UTC_OFFSET
    }
    try {
        const user = await executeWithRetry(() => client.getUser())
        return user.tzInfo?.gmtString || UTC_OFFSET
    } catch (error) {
        console.error(
            `${ToolNames.FIND_TASKS_BY_DATE}: could not load the user's timezone, using UTC`,
            error,
        )
        return UTC_OFFSET
    }
}

export const ArgsSchema = {
    startDate: z
        .string()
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
    limit: z
        .number()
        .int()
        .min(1)
        .max(ApiLimits.TASKS_MAX)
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
    tasks: z.array(ListedTaskSchema).describe('The found tasks.'),
    nextCursor: z.string().optional(),
    totalCount: z.number().optional().describe('The total number of tasks in this page.'),
    hasMore: z.boolean(),
    appliedFilters: z.record(z.string(), z.unknown()).optional(),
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
        const normalizedCursor = normalizePaginationCursor(args.cursor)

        // Resolve assignee name to user ID if provided
        const resolved = await resolveResponsibleUser(client, args.responsibleUser)
        const resolvedAssigneeId = resolved?.userId
        const assigneeEmail = resolved?.email
        const isCurrentUserQuery = args.responsibleUser?.trim().toLowerCase() === SELF_USER_KEYWORD
        const currentUser =
            resolvedAssigneeId && !isCurrentUserQuery ? await client.getUser() : undefined
        const currentUserId = isCurrentUserQuery ? resolvedAssigneeId : currentUser?.id

        let query = ''

        if (args.overdueOption === 'overdue-only') {
            query = 'overdue'
        } else if (args.startDate === 'today') {
            if (args.daysCount > 1) {
                // For multi-day ranges starting from today, build a date range query.
                // "Today" is the user's date in their Todoist timezone, not the server's:
                // the hosted server runs on UTC, where it is already tomorrow for a user
                // west of Greenwich in the evening.
                const gmtOffset = await getUserGmtOffset(client, currentUser)
                const todayStr = getDateInOffset(new Date(), parseGmtOffsetToMinutes(gmtOffset))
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

        const { tasks, nextCursor } = await getTasksByFilter({
            client,
            query,
            cursor: normalizedCursor,
            limit: args.limit,
        })

        const listed = toListedTasks(tasks)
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
