import type { Duration, Task, TodoistApi } from '@todoist/sdk'
import { formatDuration } from './duration-parser.js'
import { executeWithRetry } from './retry.js'

type TaskDurationMismatch = {
    requested: Duration
    actual: Task['duration'] | undefined
}

/** Compare parsed amounts and units: "120m" and "2h" both request 120 minutes. */
function getTaskDurationMismatch(
    requested: Duration | undefined,
    actual: Task['duration'] | undefined,
): TaskDurationMismatch | undefined {
    if (!requested || (requested.amount === actual?.amount && requested.unit === actual?.unit)) {
        return undefined
    }
    return { requested, actual }
}

/**
 * Call once per batch with a known mismatch, after the writes have settled. A failed
 * account lookup must not hide successful edits or turn an unknown plan into free.
 * isPremium includes both personal premium plans and Business membership.
 */
async function loadTaskDurationEntitlement(client: TodoistApi): Promise<boolean | undefined> {
    try {
        const user = await executeWithRetry(() => client.getUser())
        return user.isPremium
    } catch {
        return undefined
    }
}

function formatTaskDurationMismatch(
    id: string,
    { requested, actual }: TaskDurationMismatch,
    hasTaskDurations: boolean | undefined,
): string {
    const requestedDuration = formatDuration(requested.amount, requested.unit)
    const actualDuration = actual ? formatDuration(actual.amount, actual.unit) : 'no duration'
    const planHint =
        hasTaskDurations === false ? ' Task durations require Todoist Pro or Business.' : ''
    return `Task ${id}: the requested duration of ${requestedDuration} was not saved; Todoist reports ${actualDuration}.${planHint}`
}

export {
    formatTaskDurationMismatch,
    getTaskDurationMismatch,
    loadTaskDurationEntitlement,
    type TaskDurationMismatch,
}
