import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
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
    ReminderIsUrgentUpdateSchema,
    ReminderNotifyUserUpdateSchema,
    ReminderServiceSchema,
} from '../utils/reminder-schemas.js'
import { executeWithRetry } from '../utils/retry.js'
import { ToolNames } from '../utils/tool-names.js'

const RelativeReminderUpdateSchema = z.object({
    type: z.literal('relative').describe("Must match the reminder's type."),
    id: z
        .string()
        .min(1)
        .describe('The ID of the relative reminder, as returned when finding or adding reminders.'),
    minuteOffset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('How many minutes before the task is due the reminder fires.'),
    service: ReminderServiceSchema.optional().describe(
        'How the reminder reaches the person: by email or as a push notification.',
    ),
    isUrgent: ReminderIsUrgentUpdateSchema,
    notifyUser: ReminderNotifyUserUpdateSchema,
})

const AbsoluteReminderUpdateSchema = z.object({
    type: z.literal('absolute').describe("Must match the reminder's type."),
    id: z
        .string()
        .min(1)
        .describe('The ID of the absolute reminder, as returned when finding or adding reminders.'),
    due: ReminderDueInputSchema.optional().describe('New due date/time for the reminder.'),
    service: ReminderServiceSchema.optional().describe(
        'How the reminder reaches the person: by email or as a push notification.',
    ),
    isUrgent: ReminderIsUrgentUpdateSchema,
    notifyUser: ReminderNotifyUserUpdateSchema,
})

const LocationReminderUpdateSchema = z.object({
    type: z.literal('location').describe("Must match the reminder's type."),
    id: z
        .string()
        .min(1)
        .describe('The ID of the location reminder, as returned when finding or adding reminders.'),
    name: z.string().optional().describe('The place name shown with the reminder.'),
    locLat: z
        .string()
        .optional()
        .describe('The place\'s latitude in decimal degrees, as a string, e.g. "37.7749".'),
    locLong: z
        .string()
        .optional()
        .describe('The place\'s longitude in decimal degrees, as a string, e.g. "-122.4194".'),
    locTrigger: LocationTriggerSchema.optional().describe(
        'Whether to remind on arriving at the place ("on_enter") or on leaving it ("on_leave").',
    ),
    radius: z
        .number()
        .int()
        .optional()
        .describe('How close to the place, in meters, counts as arriving or leaving.'),
    notifyUser: ReminderNotifyUserUpdateSchema,
})

const ReminderUpdateSchema = z.discriminatedUnion('type', [
    RelativeReminderUpdateSchema,
    AbsoluteReminderUpdateSchema,
    LocationReminderUpdateSchema,
])

const ArgsSchema = {
    reminders: z
        .array(ReminderUpdateSchema)
        .min(1)
        .max(MAX_REMINDERS_PER_OPERATION)
        .describe(
            `The reminders to change (up to ${MAX_REMINDERS_PER_OPERATION} per call), each with its type and ID and only the fields that change.`,
        ),
}

const OutputSchema = {
    reminders: z.array(ReminderOutputSchema).describe('The updated reminders.'),
    totalCount: z.number().optional(),
    updatedReminderIds: z.array(z.string()).describe('IDs of updated reminders.'),
    failures: z
        .array(FailureSchema)
        .describe('Reminders that could not be updated, with the reason for each.'),
    appliedOperations: z.object({
        updateCount: z.number(),
        failureCount: z.number(),
    }),
    notes: NotesSchema,
}

const updateReminders = {
    name: ToolNames.UPDATE_REMINDERS,
    description:
        "Change when, how or whom existing reminders remind. Send each reminder's type and ID with only the fields that change; each overwrites the current value, and a new notifyUser asks Todoist to remind that person instead; check the returned recipient and notes, since the change may not apply. Returns the updated reminders and the reason for each reminder that could not be updated.",
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
    },
    async execute(args, client) {
        const { reminders } = args

        const recipients = await resolveReminderRecipients(
            client,
            reminders.map((reminder) => reminder.notifyUser),
        )

        // Each reminder is updated independently, so one rejection (or an unresolvable
        // notifyUser) neither discards the reminders that were updated nor hides them.
        const settled = await Promise.allSettled(
            reminders.map(async (reminder, index) => {
                const recipient = recipients[index]
                if (recipient?.status === 'rejected') {
                    throw recipient.reason
                }
                const notifyUid = recipient?.value
                const recipientArgs = notifyUid !== undefined ? { notifyUid } : {}
                switch (reminder.type) {
                    case 'relative': {
                        const { id, type: _, notifyUser: __, ...updateArgs } = reminder
                        return await executeWithRetry(() =>
                            client.updateReminder(id, {
                                reminderType: 'relative',
                                ...updateArgs,
                                ...recipientArgs,
                            }),
                        )
                    }
                    case 'absolute': {
                        const { id, type: _, notifyUser: __, ...updateArgs } = reminder
                        return await executeWithRetry(() =>
                            client.updateReminder(id, {
                                reminderType: 'absolute',
                                ...updateArgs,
                                ...recipientArgs,
                            }),
                        )
                    }
                    case 'location': {
                        const { id, type: _, notifyUser: __, ...updateArgs } = reminder
                        return await executeWithRetry(() =>
                            client.updateLocationReminder(id, { ...updateArgs, ...recipientArgs }),
                        )
                    }
                }
            }),
        )

        const { succeeded, failures } = partitionSettled(
            reminders,
            settled,
            (reminder) => reminder.id,
        )
        const mappedReminders = succeeded.map(({ value }) => mapReminder(value))
        // The recipient each updated reminder asked for, aligned with `mappedReminders`.
        const requestedUids = succeeded.map(({ index }) => {
            const recipient = recipients[index]
            return recipient?.status === 'fulfilled' ? recipient.value : undefined
        })

        logBatchFailures(ToolNames.UPDATE_REMINDERS, reminders.length, failures)

        const notes = describeRecipientMismatches(mappedReminders, requestedUids)

        return {
            structuredContent: {
                reminders: mappedReminders,
                updatedReminderIds: mappedReminders.map((r) => r.id),
                failures,
                appliedOperations: {
                    updateCount: mappedReminders.length,
                    failureCount: failures.length,
                },
                notes: notes.length > 0 ? notes : undefined,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { updateReminders }
