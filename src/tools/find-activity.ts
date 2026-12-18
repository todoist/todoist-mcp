import {
    ACTIVITY_EVENT_TYPES,
    ACTIVITY_OBJECT_TYPES,
    type TodoistApi,
    toIntlTimeZone,
} from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { ActivityHistoryLimitError, isActivityHistoryLimitError } from '../tool-execution-error.js'
import { mapActivityEvent } from '../tool-helpers.js'
import { ApiLimits, FREE_PLAN_ACTIVITY_DAYS } from '../utils/constants.js'
import {
    ActivityEventSchema,
    LegacyFiltersSchema,
    NotesSchema,
    PageFields,
} from '../utils/output-schemas.js'
import { executeWithRetry } from '../utils/retry.js'
import { optionalString, pageLimit } from '../utils/schema-helpers.js'
import { ToolNames } from '../utils/tool-names.js'

const IsoDateOrDateTime = z.union([z.iso.date(), z.iso.datetime({ offset: true })])

function optionalIsoDateOrDateTime(description: string) {
    return optionalString(description).pipe(IsoDateOrDateTime.optional())
}

const ArgsSchema = {
    objectType: z.enum(ACTIVITY_OBJECT_TYPES).optional().describe('Type of object to filter by.'),

    objectId: z
        .string()
        .optional()
        .describe('Filter by specific object ID (task, project, or comment). Requires objectType.'),

    eventType: z.enum(ACTIVITY_EVENT_TYPES).optional().describe('Type of event to filter by.'),

    projectId: z.string().optional().describe('Filter events by parent project ID.'),

    taskId: z.string().optional().describe('Filter events by parent task ID (for subtask events).'),

    initiatorId: z
        .string()
        .optional()
        .describe(
            'Filter by the user ID who initiated the event. A first-person question ("what did I complete") needs this: without it the results cover every collaborator.',
        ),

    dateFrom: optionalIsoDateOrDateTime(
        'Inclusive start of the activity range, as an ISO 8601 date or date-time. For all events on one local calendar day, use that day\'s start, for example "2026-08-02T00:00:00-04:00". A range spans at most 365 days. Natural-language dates such as "tomorrow" are not supported.',
    ),

    dateTo: optionalIsoDateOrDateTime(
        'Exclusive end of the activity range, as an ISO 8601 date or date-time. For all events on 2026-08-02, use "2026-08-03T00:00:00-04:00". Natural-language dates such as "tomorrow" are not supported.',
    ),

    limit: pageLimit(ApiLimits.ACTIVITY_MAX)
        .default(ApiLimits.ACTIVITY_DEFAULT)
        .describe('Maximum number of activity events to return.'),

    cursor: z
        .string()
        .optional()
        .describe('Pagination cursor for retrieving the next page of results.'),
}

const OutputSchema = {
    events: z.array(ActivityEventSchema).describe('Matching activity events.'),
    ...PageFields,
    appliedFilters: LegacyFiltersSchema,
    notes: NotesSchema,
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

function nextDate(date: string): string {
    const next = new Date(`${date}T00:00:00Z`)
    next.setUTCDate(next.getUTCDate() + 1)
    return next.toISOString().slice(0, 10)
}

const findActivity = {
    name: ToolNames.FIND_ACTIVITY,
    description:
        'Retrieve activity logs to monitor and audit changes in Todoist. Shows events from all users by default (use initiatorId to filter by specific user). To answer what someone completed in a period, including recurring task occurrences, use objectType "task", eventType "completed", and dateFrom/dateTo. For a first-person question ("what did I get done"), also set initiatorId to the current user\'s ID, or the answer includes collaborators\' completions. Track task completions, updates, deletions, project changes, and more with flexible filtering. Activity history availability and retention depend on the user plan.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async execute(args, client) {
        const {
            objectType,
            objectId,
            eventType,
            projectId,
            taskId,
            initiatorId,
            dateFrom,
            dateTo,
            limit,
            cursor,
        } = args

        // The API can only filter by objectId when it knows the object's type.
        if (objectId && objectId !== 'remove' && !objectType) {
            throw new Error(
                `objectId requires objectType, one of: ${ACTIVITY_OBJECT_TYPES.join(', ')}.`,
            )
        }

        // Build API arguments
        const apiArgs: Parameters<typeof client.getActivityLogs>[0] = {
            limit,
            cursor: cursor ?? null,
        }

        // Add optional filters
        if (objectType && eventType) apiArgs.objectEventTypes = `${objectType}:${eventType}`
        else if (objectType) apiArgs.objectEventTypes = `${objectType}:`
        else if (eventType) apiArgs.objectEventTypes = `:${eventType}`
        if (objectId && objectId !== 'remove') apiArgs.objectId = objectId
        if (projectId) apiArgs.parentProjectId = projectId
        if (taskId) apiArgs.parentItemId = taskId
        if (initiatorId) apiArgs.initiatorId = initiatorId
        // dateTo is exclusive, but a date-only end on the start's own day means that whole
        // day, as in "2026-08-02" to "2026-08-02". The API refuses it as an empty range.
        const wholeDay = Boolean(
            dateFrom && dateTo && DATE_ONLY.test(dateTo) && dateTo === dateFrom.slice(0, 10),
        )
        const end = wholeDay && dateTo ? nextDate(dateTo) : dateTo
        if (end) apiArgs.dateTo = end

        const tooOld = (error: unknown) => {
            if (!isActivityHistoryLimitError(error)) throw error
            throw new ActivityHistoryLimitError(
                `All of this range is older than the user's plan keeps activity (${FREE_PLAN_ACTIVITY_DAYS} days on the free plan), so retrying will not help. Tell the user that this activity needs a plan upgrade.`,
                error,
            )
        }
        let startsLater = false
        const getLogs = dateFrom
            ? client.getActivityLogs({ ...apiArgs, dateFrom }).catch((error: unknown) => {
                  if (!isActivityHistoryLimitError(error)) throw error
                  // Without dateFrom the API starts at the oldest activity the plan
                  // keeps. A cursor from that shorter page belongs to it too.
                  startsLater = true
                  return client.getActivityLogs(apiArgs).catch(tooOld)
              })
            : client.getActivityLogs(apiArgs).catch(tooOld)
        const { results, nextCursor } = await getLogs
        if (startsLater) {
            // stderr, which the host logs as JSON; stdout carries the stdio protocol.
            console.warn(`${ToolNames.FIND_ACTIVITY}: searched only the activity the plan keeps`, {
                fallback: 'date_from_dropped',
            })
        }
        const events = results.map(mapActivityEvent)

        return {
            structuredContent: {
                events,
                nextCursor: nextCursor ?? undefined,
                hasMore: Boolean(nextCursor),
                notes: [
                    ...(wholeDay
                        ? [
                              `dateTo is exclusive, so the search ended at the start of ${end} to cover all of ${dateTo}.`,
                          ]
                        : []),
                    ...(startsLater
                        ? [
                              `dateFrom is older than the user's plan keeps activity (${FREE_PLAN_ACTIVITY_DAYS} days on the free plan), so only the part of the range it keeps was searched.${nextCursor ? ' Leave out dateFrom when fetching the next page.' : ''} Tell the user that older activity needs a plan upgrade.`,
                          ]
                        : []),
                    events.length
                        ? `Display event times in ${await getActivityTimeZone(client)}.`
                        : 'Activity logs only show recent events.',
                ],
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

async function getActivityTimeZone(client: TodoistApi): Promise<string> {
    try {
        const user = await executeWithRetry(() => client.getUser())
        // Validate the zone before clients use it to interpret timestamps across DST.
        return new Intl.DateTimeFormat('en', {
            timeZone: toIntlTimeZone(user.tzInfo?.timezone || 'UTC'),
        }).resolvedOptions().timeZone
    } catch {
        return 'UTC'
    }
}

export { findActivity }
