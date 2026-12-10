import { ACTIVITY_EVENT_TYPES, ACTIVITY_OBJECT_TYPES, type TodoistApi } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { mapActivityEvent } from '../tool-helpers.js'
import { ApiLimits } from '../utils/constants.js'
import { ActivityEventSchema, NotesSchema } from '../utils/output-schemas.js'
import { executeWithRetry } from '../utils/retry.js'
import { optionalString } from '../utils/schema-helpers.js'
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
        'Inclusive start of the activity range, as an ISO 8601 date or date-time. For all events on one local calendar day, use that day\'s start, for example "2026-08-02T00:00:00-04:00". Natural-language dates such as "tomorrow" are not supported.',
    ),

    dateTo: optionalIsoDateOrDateTime(
        'Exclusive end of the activity range, as an ISO 8601 date or date-time. For all events on 2026-08-02, use "2026-08-03T00:00:00-04:00". Natural-language dates such as "tomorrow" are not supported.',
    ),

    limit: z
        .number()
        .int()
        .min(1)
        .max(ApiLimits.ACTIVITY_MAX)
        .default(ApiLimits.ACTIVITY_DEFAULT)
        .describe('Maximum number of activity events to return.'),

    cursor: z
        .string()
        .optional()
        .describe('Pagination cursor for retrieving the next page of results.'),
}

const OutputSchema = {
    events: z.array(ActivityEventSchema),
    timeZone: z.string().optional().describe('Local zone for eventDate, with UTC as fallback.'),
    nextCursor: z.string().optional(),
    hasMore: z.boolean(),
    notes: NotesSchema,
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
        if (dateFrom) apiArgs.dateFrom = dateFrom
        if (dateTo) apiArgs.dateTo = dateTo

        // Fetch activity logs from API
        const { results, nextCursor } = await client.getActivityLogs(apiArgs)
        const events = results.map(mapActivityEvent)

        return {
            structuredContent: {
                events,
                timeZone: events.length ? await getActivityTimeZone(client) : undefined,
                nextCursor: nextCursor ?? undefined,
                hasMore: Boolean(nextCursor),
                // An empty page can mean the events are older than the plan keeps.
                notes: events.length === 0 ? ['Activity logs only show recent events.'] : undefined,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

async function getActivityTimeZone(client: TodoistApi): Promise<string> {
    try {
        const user = await executeWithRetry(() => client.getUser())
        // Validate the zone before clients use it to interpret timestamps across DST.
        return new Intl.DateTimeFormat('en', {
            timeZone: user.tzInfo?.timezone || 'UTC',
        }).resolvedOptions().timeZone
    } catch {
        return 'UTC'
    }
}

export { findActivity }
