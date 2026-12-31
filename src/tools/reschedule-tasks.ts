import type { SyncCommand, Task, TaskUpdateArgs } from '@todoist/sdk'
import { createCommand, toIntlTimeZone } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { formatBatchItemError } from '../tool-execution-error.js'
import { mapTask } from '../tool-helpers.js'
import { logBatchFailures, partitionSettled } from '../utils/batch-failures.js'
import { BatchLimits } from '../utils/constants.js'
import { getZoneOffsetMinutes } from '../utils/date.js'
import { parseItemDuration } from '../utils/duration-parser.js'
import {
    FailureSchema,
    NotesSchema,
    ResultCountSchema,
    TaskSchema as TaskOutputSchema,
} from '../utils/output-schemas.js'
import { executeWithRetry } from '../utils/retry.js'
import { settleSyncCommands } from '../utils/sync-commands.js'
import {
    formatTaskDurationMismatch,
    getTaskDurationMismatch,
    loadTaskDurationEntitlement,
    type TaskDurationMismatch,
} from '../utils/task-duration-result.js'
import { ToolNames } from '../utils/tool-names.js'

const TaskRescheduleSchema = z.object({
    id: z.string().min(1).describe('The ID of the task to reschedule.'),
    date: z
        .string()
        .min(1)
        .describe(
            'The new date for the task. Use YYYY-MM-DD for date-only, or YYYY-MM-DDTHH:MM:SS for datetime. ' +
                'If date-only is provided and the task already has a specific time, the existing time is preserved.',
        ),
    duration: z
        .string()
        .optional()
        .describe('Optional new duration, e.g. for time-blocking: "15m", "1h", "2h30m".'),
})

const ArgsSchema = {
    tasks: z
        .array(TaskRescheduleSchema)
        .min(1)
        .max(BatchLimits.BULK_ACTIONS_PER_OPERATION)
        .describe('The tasks to reschedule with their new dates.'),
}

const OutputSchema = {
    tasks: z.array(TaskOutputSchema).describe('The rescheduled tasks.'),
    totalCount: ResultCountSchema,
    rescheduledTaskIds: z.array(z.string()).describe('The IDs of the rescheduled tasks.'),
    failures: z.array(FailureSchema).describe('Tasks that could not be rescheduled, with reasons.'),
    notes: NotesSchema,
}

const rescheduleTasks = {
    name: ToolNames.RESCHEDULE_TASKS,
    description:
        'Reschedule tasks to new dates while preserving recurring schedules. ' +
        'Only the date (and duration, if given) changes, so recurrence patterns stay intact, ' +
        'where replacing the whole due string would wipe them. ' +
        'Use this when moving recurring tasks to a different date or time without altering their repeat pattern. ' +
        'Without a due date, the deadline moves. ' +
        `Send at most ${BatchLimits.BULK_ACTIONS_PER_OPERATION} tasks per call. Split larger lists into sequential batches and combine the results.`,
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    async execute(args, client) {
        const { tasks: taskInputs } = args

        // Parse durations before any request, so a bad one changes nothing.
        const durations = taskInputs.map((input) =>
            input.duration ? parseItemDuration(`Task ${input.id}`, input.duration) : undefined,
        )

        const failures: Array<z.infer<typeof FailureSchema>> = []

        // Read each task's current due date, which the new date is built from.
        const fetched = await Promise.allSettled(
            taskInputs.map((input) => executeWithRetry(() => client.getTask(input.id))),
        )

        const read = partitionSettled(taskInputs, fetched, (input) => input.id)
        failures.push(...read.failures)

        const toReschedule: Array<{ id: string; index: number; command: SyncCommand }> = []
        for (const { item: input, index, value: task } of read.succeeded) {
            const dateFields = buildRescheduleFields(input.date, task)
            // A task with neither date is not overdue; leave it alone.
            if (!dateFields) continue
            toReschedule.push({
                id: input.id,
                index,
                command: createCommand('item_update', {
                    id: input.id,
                    ...dateFields,
                    ...(durations[index] && { duration: durations[index] }),
                }),
            })
        }

        const rescheduled: typeof toReschedule = []
        if (toReschedule.length > 0) {
            // One Sync request; each command is settled on its own.
            const { outcomes } = await settleSyncCommands(
                client,
                toReschedule.map(({ command }) => command),
            )
            const synced = partitionSettled(toReschedule, outcomes, ({ id }) => id)
            rescheduled.push(...synced.succeeded.map(({ item }) => item))
            failures.push(...synced.failures)
        }
        const rescheduledIds = rescheduled.map(({ id }) => id)

        logBatchFailures(ToolNames.RESCHEDULE_TASKS, taskInputs.length, failures)

        // The reschedules are already applied, so a failed read-back is reported, not thrown.
        // Each read is settled on its own so one failed read keeps the others.
        const mappedTasks: Array<z.infer<typeof TaskOutputSchema>> = []
        const unreadIds: string[] = []
        const unverifiedDurationIds: string[] = []
        const durationMismatches: Array<{ id: string; mismatch: TaskDurationMismatch }> = []
        let readBackError: string | undefined
        if (rescheduledIds.length > 0) {
            const readBack = await Promise.allSettled(
                rescheduledIds.map((id) => executeWithRetry(() => client.getTask(id))),
            )
            // Mapping stays outside the settled reads: a task that fails to map is a
            // schema mismatch, which should still fail loudly.
            for (const [position, item] of rescheduled.entries()) {
                const outcome = readBack[position]
                if (outcome?.status === 'fulfilled') {
                    const mismatch = getTaskDurationMismatch(
                        durations[item.index],
                        outcome.value.duration,
                    )
                    if (mismatch) {
                        durationMismatches.push({ id: item.id, mismatch })
                    }
                    mappedTasks.push(mapTask(outcome.value))
                } else if (outcome?.status === 'rejected') {
                    unreadIds.push(item.id)
                    readBackError ??= formatBatchItemError(outcome.reason)
                    if (durations[item.index]) {
                        unverifiedDurationIds.push(item.id)
                    }
                }
            }
            if (readBackError) {
                console.error(`${ToolNames.RESCHEDULE_TASKS}: read-back failed`, {
                    updated: rescheduledIds.length,
                    unread: unreadIds.length,
                    error: readBackError,
                })
            }
        }

        const notes = readBackError
            ? [`Could not read back ${unreadIds.join(', ')}: ${readBackError}`]
            : []
        if (unverifiedDurationIds.length > 0) {
            notes.push(
                `Could not verify the requested duration for ${unverifiedDurationIds.join(', ')}. ` +
                    'The reschedule commands were applied, but the updated tasks could not be read back; do not retry the whole reschedule.',
            )
        }
        if (durationMismatches.length > 0) {
            const entitlement = await loadTaskDurationEntitlement(client)
            for (const { id, mismatch } of durationMismatches) {
                notes.push(
                    `${formatTaskDurationMismatch(id, mismatch, entitlement)} The date change was applied. ` +
                        'Tell the user the duration was not saved; do not retry the whole reschedule.',
                )
            }
        }

        return {
            structuredContent: {
                tasks: mappedTasks,
                rescheduledTaskIds: rescheduledIds,
                failures,
                notes: notes.length > 0 ? notes : undefined,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

/**
 * The date a reschedule moves: the due date when there is one, else the deadline
 * (a deadline-only task is overdue by its deadline), else nothing.
 */
function buildRescheduleFields(
    inputDate: string,
    task: Pick<Task, 'due' | 'deadline'>,
): Pick<TaskUpdateArgs, 'due' | 'deadline'> | undefined {
    if (task.due) {
        return {
            due: {
                date: buildRescheduleDate(inputDate, task.due),
                ...(task.due.isRecurring && { string: task.due.string }),
                isRecurring: task.due.isRecurring,
                timezone: task.due.timezone ?? undefined,
                lang: task.due.lang ?? undefined,
            },
        }
    }
    // Deadlines are date-only.
    if (task.deadline) {
        return { deadline: { date: inputDate.slice(0, 10) } }
    }
    return undefined
}

function buildRescheduleDate(inputDate: string, existingDue: NonNullable<Task['due']>): string {
    const isInputDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(inputDate)
    // Preserve existing time when only a new date is provided
    const timePart = existingDue.date.substring(10)

    if (isInputDateOnly && timePart) {
        if (timePart.endsWith('Z') && existingDue.timezone) {
            const moved = moveFixedDateTime(inputDate, existingDue.date, existingDue.timezone)
            if (moved) return moved
        }
        return inputDate + timePart
    }

    return inputDate
}

/**
 * Moves a fixed-timezone due to `inputDate` at the same local time.
 * Example: `2026-12-11T02:00:00Z` in America/New_York (9pm Dec 10) moved to `2026-12-12` is `2026-12-13T02:00:00Z`.
 */
function moveFixedDateTime(
    inputDate: string,
    utcDate: string,
    timezone: string,
): string | undefined {
    const existing = Date.parse(utcDate)
    const existingOffset = getUtcOffsetMinutes(timezone, existing)
    if (existingOffset === undefined) return undefined

    const localTime = new Date(existing + existingOffset * 60_000).toISOString().slice(11, 19)
    const targetAsUtc = Date.parse(`${inputDate}T${localTime}Z`)
    if (
        Number.isNaN(targetAsUtc) ||
        new Date(targetAsUtc).toISOString().slice(0, 10) !== inputDate
    ) {
        return undefined
    }
    const targetOffset =
        getUtcOffsetMinutes(timezone, targetAsUtc - existingOffset * 60_000) ?? existingOffset
    return `${new Date(targetAsUtc - targetOffset * 60_000).toISOString().slice(0, 19)}Z`
}

/**
 * Returns the UTC offset of `timezone` at `instant`, in minutes.
 * Accepts IANA names (`America/New_York`) and fixed offsets (`GMT +5:00`), and returns `undefined` for anything else.
 */
function getUtcOffsetMinutes(timezone: string, instant: number): number | undefined {
    return getZoneOffsetMinutes(instant, toIntlTimeZone(timezone))
}

export { buildRescheduleDate, rescheduleTasks }
