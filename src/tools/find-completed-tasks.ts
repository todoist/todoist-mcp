import { z } from 'zod'
import { appendToQuery, resolveResponsibleUser } from '../filter-helpers.js'
import type { TodoistTool } from '../todoist-tool.js'
import {
    mapTask,
    normalizePaginationCursor,
    resolveInboxProjectId,
    toListedTasks,
} from '../tool-helpers.js'
import { ApiLimits, FREE_PLAN_ACTIVITY_DAYS, ONE_HOUR_MS } from '../utils/constants.js'
import {
    getDateInOffset,
    getZonedDateTime,
    parseGmtOffsetToMinutes,
    shiftDateStringByDays,
} from '../utils/date.js'
import { generateLabelsFilter, LabelsSchema } from '../utils/labels.js'
import {
    AppliedFiltersSchema,
    ListedTaskSchema,
    NotesSchema,
    PageFields,
} from '../utils/output-schemas.js'
import { isDateOnly, isoDateOrDateTime, pageLimit } from '../utils/schema-helpers.js'
import { ToolNames } from '../utils/tool-names.js'

const { FIND_ACTIVITY } = ToolNames

const DEFAULT_DATE_WINDOW_DAYS = 7

/**
 * The longest range this tool sends, in days with both since and until included, for each
 * getBy mode. The API refuses until minus since above 3 × 31 days by completion and 6 weeks
 * plus 2 days by due; these stay inside that even when a daylight-saving change adds an hour.
 */
const MAX_RANGE_DAYS = { completion: 92, due: 42 } as const

const DAY_MS = 24 * ONE_HOUR_MS

/**
 * The local date a `since` or `until` value falls on: a date as it is, a wall-clock
 * date-time by its date part, and a date-time with an offset by the user's offset.
 */
function localDateOf(value: string, offsetMinutes: number): string {
    if (isDateOnly(value)) return value
    return hasOffset(value) ? getDateInOffset(new Date(value), offsetMinutes) : value.slice(0, 10)
}

function hasOffset(dateTime: string): boolean {
    return /(?:Z|[+-]\d{2}:\d{2})$/.test(dateTime)
}

/**
 * Resolve the effective window for completed-task queries.
 *
 * Why this exists:
 * - The API call still needs concrete `since`/`until` values when the user omits them.
 * - "Last 7 days" must be based on the user's local day boundaries, not server UTC day boundaries.
 * - We use the user's GMT offset so defaults remain deterministic and aligned with how users
 *   think about dates in Todoist.
 */
function resolveEffectiveDateRange({
    since,
    until,
    userGmtOffset,
    now = new Date(),
}: {
    since?: string
    until?: string
    userGmtOffset: string
    now?: Date
}): { since: string; until: string } {
    const offsetMinutes = parseGmtOffsetToMinutes(userGmtOffset)
    const today = getDateInOffset(now, offsetMinutes)
    const daysOffset = DEFAULT_DATE_WINDOW_DAYS - 1

    const effectiveUntil =
        until ??
        (since ? shiftDateStringByDays(localDateOf(since, offsetMinutes), daysOffset) : today)
    const effectiveSince =
        since ?? shiftDateStringByDays(localDateOf(effectiveUntil, offsetMinutes), -daysOffset)

    return {
        since: effectiveSince,
        until: effectiveUntil,
    }
}

const ArgsSchema = {
    getBy: z
        .enum(['completion', 'due'])
        .default('completion')
        .describe(
            `"completion" finds tasks by when they were completed, "due" by when they were due. since to until spans at most ${MAX_RANGE_DAYS.completion} days for "completion" and ${MAX_RANGE_DAYS.due} for "due", both included.`,
        ),
    since: isoDateOrDateTime()
        .optional()
        .describe(
            'Optional start: a YYYY-MM-DD date, or an ISO 8601 date-time for an exact moment. Defaults to 6 days before until (or today if until is omitted), resulting in a 7-day window.',
        ),
    until: isoDateOrDateTime()
        .optional()
        .describe(
            'Optional end, included: a YYYY-MM-DD date, or an ISO 8601 date-time for an exact moment. Defaults to 6 days after since (or today if since is omitted), resulting in a 7-day window.',
        ),
    workspaceId: z.string().optional().describe('The ID of the workspace to get the tasks for.'),
    projectId: z
        .string()
        .optional()
        .describe(
            'The ID of the project to get the tasks for. Project ID should be an ID string, or the text "inbox", for inbox tasks.',
        ),
    sectionId: z.string().optional().describe('The ID of the section to get the tasks for.'),
    parentId: z.string().optional().describe('The ID of the parent task to get the tasks for.'),
    responsibleUser: z
        .string()
        .optional()
        .describe(
            "Filter completed tasks assigned to this user. User ID, name, or email. For personal queries (summaries, plans, reports), set to the current user's ID to exclude collaborators. Defaults to all collaborators.",
        ),

    limit: pageLimit(ApiLimits.COMPLETED_TASKS_MAX)
        .default(ApiLimits.COMPLETED_TASKS_DEFAULT)
        .describe('The maximum number of tasks to return.'),
    cursor: z
        .string()
        .optional()
        .describe(
            'The cursor to get the next page of tasks (cursor is obtained from the previous call to this tool, with the same parameters).',
        ),
    ...LabelsSchema,
}

const OutputSchema = {
    tasks: z.array(ListedTaskSchema).describe('The found completed tasks.'),
    ...PageFields,
    appliedFilters: AppliedFiltersSchema,
    notes: NotesSchema,
}

const findCompletedTasks = {
    name: ToolNames.FIND_COMPLETED_TASKS,
    description:
        'Get completed tasks in a date range. Neither getBy mode returns completions of a recurring task that is still active, so it cannot fully answer "what did I complete/get done", or any question where recurring work should count: the activity log reports every completion, including each occurrence of a recurring task. since/until are optional and default to a 7-day window when omitted. Includes all collaborators by default. Person-specific queries (summaries, plans, reports) require responsibleUser.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async execute(args, client) {
        const {
            getBy,
            labels,
            labelsOperator,
            since,
            until,
            responsibleUser,
            projectId,
            cursor,
            ...rest
        } = args
        const normalizedCursor = normalizePaginationCursor(cursor)

        // Cursor pagination must keep the exact same date window as page 1.
        // If since/until are omitted, they are recomputed from "today" and can drift
        // after midnight between requests, causing inconsistent pagination.
        if (normalizedCursor && (!since || !until)) {
            throw new Error(
                'Cursor pagination requires explicit since and until. Reuse structuredContent.appliedFilters.since and structuredContent.appliedFilters.until from the previous page.',
            )
        }

        // A direct call to execute skips the schema, and with it the default.
        const mode = getBy === 'due' ? 'due' : 'completion'

        // Resolve assignee name to user ID if provided
        const resolved = await resolveResponsibleUser(client, responsibleUser)
        const assigneeEmail = resolved?.email

        // Build combined filter query (labels + assignment)
        const labelsFilter = generateLabelsFilter(labels, labelsOperator)
        let filterQuery = labelsFilter

        if (resolved && assigneeEmail) {
            filterQuery = appendToQuery(filterQuery, `assigned to: ${assigneeEmail}`)
        }

        // Get user timezone to convert local dates to UTC
        const user = await client.getUser()
        const userGmtOffset = user.tzInfo?.gmtString || '+00:00'

        // Resolve "inbox" to actual inbox project ID if needed
        const resolvedProjectId = await resolveInboxProjectId({
            projectId,
            user,
        })

        // Convert user's local date to UTC timestamps
        // This ensures we capture the entire day from the user's perspective
        const effectiveDateRange = resolveEffectiveDateRange({
            since,
            until,
            userGmtOffset,
        })

        // Each end takes the offset in force on its own date: the current offset is wrong
        // for a date on the other side of a daylight-saving change. A date runs from its
        // start to the last microsecond before the next day starts: the API includes
        // `until` itself and compares completion times to the microsecond, which
        // toISOString cannot express. A date-time is the moment it names, read in the
        // user's time zone when it has no offset.
        const userTimezone = user.tzInfo?.timezone
        const zoned = (dateTime: string) =>
            getZonedDateTime({ dateTime, timeZone: userTimezone, fallbackOffset: userGmtOffset })
        const startOfDay = (date: string) => zoned(`${date}T00:00:00`)
        const momentOf = (value: string) =>
            new Date(hasOffset(value) ? value : zoned(value)).toISOString()
        const sinceAt = (value: string) =>
            isDateOnly(value) ? new Date(startOfDay(value)).toISOString() : momentOf(value)
        const untilAt = (value: string) =>
            isDateOnly(value)
                ? new Date(Date.parse(startOfDay(shiftDateStringByDays(value, 1))) - 1)
                      .toISOString()
                      .replace(/Z$/, '999Z')
                : momentOf(value)

        // A range longer than the API takes is searched in its most recent part, and the
        // note says how to get the rest.
        const maxDays = MAX_RANGE_DAYS[mode]
        const untilDateTime = untilAt(effectiveDateRange.until)
        let effectiveSince = effectiveDateRange.since
        let rangeNote: string | undefined
        const byDate = isDateOnly(effectiveSince) && isDateOnly(effectiveDateRange.until)
        const days = byDate
            ? (Date.parse(effectiveDateRange.until) - Date.parse(effectiveSince)) / DAY_MS + 1
            : (Date.parse(untilDateTime) - Date.parse(sinceAt(effectiveSince))) / DAY_MS
        if (days > maxDays) {
            effectiveSince = byDate
                ? shiftDateStringByDays(effectiveDateRange.until, 1 - maxDays)
                : new Date(Date.parse(untilDateTime) - maxDays * DAY_MS).toISOString()
            const earlierUntil = byDate ? shiftDateStringByDays(effectiveSince, -1) : effectiveSince
            rangeNote = `getBy "${mode}" covers at most ${maxDays} days, so only the most recent ${maxDays} were searched, from since "${effectiveSince}". For earlier tasks, call again with until "${earlierUntil}".`
        }
        const sinceDateTime = sinceAt(effectiveSince)
        const effectiveArgs = {
            ...args,
            since: effectiveSince,
            until: effectiveDateRange.until,
        }

        const { items, nextCursor } =
            mode === 'completion'
                ? await client.getCompletedTasksByCompletionDate({
                      ...rest,
                      ...(normalizedCursor ? { cursor: normalizedCursor } : {}),
                      projectId: resolvedProjectId,
                      since: sinceDateTime,
                      until: untilDateTime,
                      ...(filterQuery ? { filterQuery, filterLang: 'en' } : {}),
                  })
                : await client.getCompletedTasksByDueDate({
                      ...rest,
                      ...(normalizedCursor ? { cursor: normalizedCursor } : {}),
                      projectId: resolvedProjectId,
                      since: sinceDateTime,
                      until: untilDateTime,
                      ...(filterQuery ? { filterQuery, filterLang: 'en' } : {}),
                  })
        const mappedTasks = items.map(mapTask)

        // Completing an occurrence of a recurring task reschedules it instead of
        // completing it, so the completed-tasks endpoints never return it while the
        // recurrence is active. Nothing in the response can show the gap, so say it
        // on every result rather than only when the list is empty.
        const listed = toListedTasks(mappedTasks)
        const notes = [
            ...(rangeNote ? [rangeNote] : []),
            recurringCompletionsNote(
                { ...effectiveArgs, projectId: resolvedProjectId },
                {
                    dateFrom: isDateOnly(effectiveSince)
                        ? startOfDay(effectiveSince)
                        : sinceDateTime,
                    // find-activity's dateTo is exclusive.
                    dateTo: isDateOnly(effectiveArgs.until)
                        ? startOfDay(shiftDateStringByDays(effectiveArgs.until, 1))
                        : new Date(Date.parse(untilDateTime) + 1).toISOString(),
                },
                // Every other status, or none, leaves the API to judge what can be read.
                user.premiumStatus === 'not_premium' ? FREE_PLAN_ACTIVITY_DAYS : undefined,
            ),
            ...(listed.notes ?? []),
        ]

        return {
            structuredContent: {
                tasks: listed.tasks,
                nextCursor: nextCursor ?? undefined,
                hasMore: Boolean(nextCursor),
                appliedFilters: effectiveArgs,
                notes,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

type FindCompletedTasksArgs = z.infer<z.ZodObject<typeof ArgsSchema>>
type ResolvedFindCompletedTasksArgs = FindCompletedTasksArgs & { since: string; until: string }

/**
 * Where the completions this tool cannot return can be found instead.
 *
 * find-activity filters by when an event happened, so it can stand in for a
 * completion-date query but not a due-date one. Its `dateTo` is exclusive where
 * this tool's `until` is inclusive, so the range is spelled out rather than left
 * for the model to translate.
 */
function recurringCompletionsNote(
    args: ResolvedFindCompletedTasksArgs,
    { dateFrom, dateTo }: { dateFrom: string; dateTo: string },
    activityDays: number | undefined,
): string {
    const leftOut = 'Completions of recurring tasks that are still active are not in this list.'
    const scope = [
        args.projectId && `, projectId ${JSON.stringify(args.projectId)}`,
        args.parentId && `, taskId ${JSON.stringify(args.parentId)}`,
    ]
        .filter(Boolean)
        .join('')
    const unsupported = [
        args.workspaceId && 'workspace',
        args.sectionId && 'section',
        args.labels?.length && 'labels',
        args.responsibleUser && 'assignee',
    ].filter(Boolean)
    const limitations = unsupported.length
        ? ` ${FIND_ACTIVITY} cannot filter by ${unsupported.join(', ')}, so the results can include other tasks.`
        : ''
    const actor = args.responsibleUser ? ' Its initiatorId selects who completed the task.' : ''

    const planLimit =
        activityDays && `The user's plan keeps only the last ${activityDays} days of activity`

    if (args.getBy === 'due') {
        const keptOnly = planLimit ? ` ${planLimit}, so it reports only those.` : ''
        return `${leftOut} ${FIND_ACTIVITY} with objectType "task" and eventType "completed"${scope} reports them, but only by completion time: it cannot match a due-date range.${limitations}${actor}${keptOnly}`
    }
    if (planLimit) {
        const oldestKept = Date.now() - activityDays * 24 * ONE_HOUR_MS
        if (Date.parse(dateTo) <= oldestKept) {
            return `${leftOut} ${planLimit}, where they are reported, so they cannot be looked up for this range: tell the user they were not checked.`
        }
        // Without dateFrom the API starts at the oldest activity the plan keeps, which
        // spares computing that instant here.
        if (Date.parse(dateFrom) < oldestKept) {
            return `${leftOut} ${planLimit}. To include the ones from then, call ${FIND_ACTIVITY} with objectType "task", eventType "completed"${scope} and dateTo "${dateTo}", without dateFrom, and tell the user that earlier ones were not checked.${limitations}${actor}`
        }
    }
    return `${leftOut} To include them, call ${FIND_ACTIVITY} with objectType "task", eventType "completed"${scope}, dateFrom "${dateFrom}" and dateTo "${dateTo}".${limitations}${actor}`
}

export { findCompletedTasks }
