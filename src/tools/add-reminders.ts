import type { AddReminderArgs } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import type { CreatedItem } from '../tool-execution-error.js'
import { mapReminder } from '../tool-helpers.js'
import { logBatchFailures, partitionSettled } from '../utils/batch-failures.js'
import {
    FailureSchema,
    NotesSchema,
    ReminderSchema as ReminderOutputSchema,
} from '../utils/output-schemas.js'
import {
    describeRecipientMismatches,
    resolveReminderRecipients,
} from '../utils/reminder-recipients.js'
import {
    LocationTriggerSchema,
    MAX_REMINDERS_PER_OPERATION,
    ReminderDueInputSchema,
    ReminderIsUrgentSchema,
    ReminderNotifyUserSchema,
    ReminderServiceSchema,
} from '../utils/reminder-schemas.js'
import { executeCreateWithRetry } from '../utils/retry.js'
import { ToolNames } from '../utils/tool-names.js'

const CREATED_REMINDER: CreatedItem = { noun: 'reminder', findWith: ToolNames.FIND_REMINDERS }

const RelativeReminderInputSchema = z.object({
    type: z
        .literal('relative')
        .describe('A reminder that fires a set number of minutes before the task is due.'),
    taskId: z
        .string()
        .min(1)
        .describe('The ID of the task to remind about, as returned when finding or adding tasks.'),
    minuteOffset: z
        .number()
        .int()
        .min(0)
        .describe(
            'Minutes before the task due time to trigger the reminder. E.g., 30 for 30 minutes before, 60 for 1 hour before, 1440 for 1 day before.',
        ),
    service: ReminderServiceSchema.optional().describe(
        'How the reminder reaches the person: by email, or as a push notification when omitted.',
    ),
    isUrgent: ReminderIsUrgentSchema,
    notifyUser: ReminderNotifyUserSchema,
})

const AbsoluteReminderInputSchema = z.object({
    type: z.literal('absolute').describe('A reminder that fires at a fixed date and time.'),
    taskId: z
        .string()
        .min(1)
        .describe('The ID of the task to remind about, as returned when finding or adding tasks.'),
    due: ReminderDueInputSchema.describe('The specific date/time for the reminder.'),
    service: ReminderServiceSchema.optional().describe(
        'How the reminder reaches the person: by email, or as a push notification when omitted.',
    ),
    isUrgent: ReminderIsUrgentSchema,
    notifyUser: ReminderNotifyUserSchema,
})

const LocationReminderInputSchema = z.object({
    type: z
        .literal('location')
        .describe('A reminder that fires on arriving at or leaving a place.'),
    taskId: z
        .string()
        .min(1)
        .describe('The ID of the task to remind about, as returned when finding or adding tasks.'),
    name: z.string().min(1).describe('The place name shown with the reminder, e.g. "Office".'),
    locLat: z
        .string()
        .describe('The place\'s latitude in decimal degrees, as a string, e.g. "37.7749".'),
    locLong: z
        .string()
        .describe('The place\'s longitude in decimal degrees, as a string, e.g. "-122.4194".'),
    locTrigger: LocationTriggerSchema.describe(
        'Whether to remind on arriving at the place ("on_enter") or on leaving it ("on_leave").',
    ),
    radius: z
        .number()
        .int()
        .optional()
        .describe(
            "How close to the place, in meters, counts as arriving or leaving. Todoist's default when omitted.",
        ),
    notifyUser: ReminderNotifyUserSchema,
})

const ReminderInputSchema = z.discriminatedUnion('type', [
    RelativeReminderInputSchema,
    AbsoluteReminderInputSchema,
    LocationReminderInputSchema,
])

const ArgsSchema = {
    reminders: z
        .array(ReminderInputSchema)
        .min(1)
        .max(MAX_REMINDERS_PER_OPERATION)
        .describe(
            `The reminders to create (up to ${MAX_REMINDERS_PER_OPERATION} per call), each of one type: before the task is due, at a fixed time, or at a place.`,
        ),
}

const OutputSchema = {
    reminders: z.array(ReminderOutputSchema).describe('The created reminders.'),
    totalCount: z.number().optional(),
    addedReminderIds: z.array(z.string()).describe('IDs of the created reminders.'),
    failures: z
        .array(FailureSchema)
        .describe('Reminders that could not be created, with the reason for each.'),
    totalRequested: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
    notes: NotesSchema,
}

const addReminders = {
    name: ToolNames.ADD_REMINDERS,
    description:
        'Add reminders to tasks: a set time before the task is due ("relative"), a fixed date and time ("absolute"), or on arriving at or leaving a place ("location"). A reminder notifies its creator unless notifyUser names someone else. Returns each created reminder with its ID, type, task and timing, and the reason for each reminder that could not be added.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
    },
    async execute(args, client) {
        const { reminders } = args

        const recipients = await resolveReminderRecipients(
            client,
            reminders.map((reminder) => reminder.notifyUser),
        )

        // Each reminder is created independently, so one rejection (or an unresolvable
        // notifyUser) neither discards the reminders that were created nor hides them.
        // A create retries only a 503: after a 502/504 the reminder may already exist.
        const settled = await Promise.allSettled(
            reminders.map(async (reminder, index) => {
                const recipient = recipients[index]
                if (recipient?.status === 'rejected') {
                    throw recipient.reason
                }
                const notifyUid = recipient?.value
                switch (reminder.type) {
                    case 'relative':
                        return await executeCreateWithRetry(
                            () =>
                                client.addReminder({
                                    taskId: reminder.taskId,
                                    reminderType: 'relative',
                                    minuteOffset: reminder.minuteOffset,
                                    service: reminder.service,
                                    isUrgent: reminder.isUrgent,
                                    notifyUid,
                                } as AddReminderArgs),
                            CREATED_REMINDER,
                        )
                    case 'absolute':
                        return await executeCreateWithRetry(
                            () =>
                                client.addReminder({
                                    taskId: reminder.taskId,
                                    reminderType: 'absolute',
                                    due: reminder.due,
                                    service: reminder.service,
                                    isUrgent: reminder.isUrgent,
                                    notifyUid,
                                } as AddReminderArgs),
                            CREATED_REMINDER,
                        )
                    case 'location':
                        return await executeCreateWithRetry(
                            () =>
                                client.addLocationReminder({
                                    taskId: reminder.taskId,
                                    name: reminder.name,
                                    locLat: reminder.locLat,
                                    locLong: reminder.locLong,
                                    locTrigger: reminder.locTrigger,
                                    radius: reminder.radius,
                                    notifyUid,
                                }),
                            CREATED_REMINDER,
                        )
                }
            }),
        )

        const { succeeded, failures } = partitionSettled(
            reminders,
            settled,
            (reminder, index) => `Reminder ${index + 1} on task ${reminder.taskId}`,
        )
        const mappedReminders = succeeded.map(({ value }) => mapReminder(value))
        // The recipient each created reminder asked for, aligned with `mappedReminders`.
        const requestedUids = succeeded.map(({ index }) => {
            const recipient = recipients[index]
            return recipient?.status === 'fulfilled' ? recipient.value : undefined
        })

        logBatchFailures(ToolNames.ADD_REMINDERS, reminders.length, failures)

        const notes = describeRecipientMismatches(mappedReminders, requestedUids)

        return {
            structuredContent: {
                reminders: mappedReminders,
                addedReminderIds: mappedReminders.map((r) => r.id),
                failures,
                totalRequested: reminders.length,
                successCount: mappedReminders.length,
                failureCount: failures.length,
                notes: notes.length > 0 ? notes : undefined,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { addReminders }
