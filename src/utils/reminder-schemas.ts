import { LOCATION_TRIGGERS, REMINDER_DELIVERY_SERVICES } from '@todoist/sdk'
import { z } from 'zod'
import { optionalString } from './schema-helpers.js'

/**
 * Maximum number of reminders per add/update operation.
 */
export const MAX_REMINDERS_PER_OPERATION = 25

/**
 * Shared schema for reminder delivery service (email or push).
 */
export const ReminderServiceSchema = z.enum(REMINDER_DELIVERY_SERVICES)

/**
 * Shared schema for reminder due date input.
 */
export const ReminderDueInputSchema = z.object({
    date: z.string().optional().describe('The day to remind on, as YYYY-MM-DD.'),
    string: z.string().optional().describe('Natural language due string, e.g. "tomorrow at 3pm".'),
    timezone: z
        .string()
        .optional()
        .describe('The IANA time zone the date and time are in, e.g. "America/New_York".'),
    lang: z
        .string()
        .optional()
        .describe('The language the natural-language string is written in, e.g. "de".'),
})

/**
 * Shared schema for location trigger (on_enter or on_leave).
 */
export const LocationTriggerSchema = z.enum(LOCATION_TRIGGERS)

/**
 * Shared schema for the isUrgent flag on time-based reminders (relative and absolute).
 */
export const ReminderIsUrgentSchema = z
    .boolean()
    .optional()
    .describe('Whether Todoist treats this as an urgent reminder. Not urgent when omitted.')

/**
 * The isUrgent flag on an existing reminder: omitting it keeps the current value.
 */
export const ReminderIsUrgentUpdateSchema = z
    .boolean()
    .optional()
    .describe(
        'Whether Todoist treats this as an urgent reminder. Omit to keep the current setting; false turns it off.',
    )

const NOTIFY_USER_DESCRIPTION =
    'Who to remind: user ID, email, name, or "me". Must collaborate on the task\'s project.'

/**
 * Shared schema for who receives a new reminder. Without it, Todoist reminds the user creating it.
 */
export const ReminderNotifyUserSchema = optionalString(
    `${NOTIFY_USER_DESCRIPTION} Defaults to the creator.`,
)

/**
 * Shared schema for a new recipient of an existing reminder. Without it, the recipient is kept.
 */
export const ReminderNotifyUserUpdateSchema = optionalString(
    `${NOTIFY_USER_DESCRIPTION} Omit to keep the current one.`,
)
