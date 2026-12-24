import {
    sortTasks,
    type Task,
    type TodoistApi,
    toIntlTimeZone,
    type ViewOptions,
} from '@todoist/sdk'
import { z } from 'zod'
import { formatZonedInstant } from './date.js'
import { executeWithRetry } from './retry.js'

const SavedSortSchema = z.object({
    sortedBy: z.string().nullish(),
    sortOrder: z.string().nullish(),
})
type SavedSort = z.infer<typeof SavedSortSchema>

/** How the user sorts Today and Upcoming, and the timezone their days start in. */
export const DaySettingsSchema = z.object({
    timeZone: z.string(),
    gmtOffset: z.string(),
    today: SavedSortSchema,
    upcoming: SavedSortSchema,
})
export type DaySettings = z.infer<typeof DaySettingsSchema>

export const DEFAULT_DAY_SETTINGS: DaySettings = {
    timeZone: 'UTC',
    gmtOffset: '+00:00',
    today: {},
    upcoming: {},
}

/** Sorts before any date, as the apps show overdue tasks before the days. */
const OVERDUE = ''

export async function fetchDaySettings(client: TodoistApi): Promise<DaySettings> {
    const { user, viewOptions = [] } = await executeWithRetry(() =>
        client.sync({ resourceTypes: ['user', 'view_options'], syncToken: '*' }),
    )

    function savedSort(viewType: ViewOptions['viewType']): SavedSort {
        const view = viewOptions.find((options) => options.viewType === viewType)
        return { sortedBy: view?.sortedBy, sortOrder: view?.sortOrder }
    }

    return {
        timeZone: toIntlTimeZone(user?.tzInfo?.timezone || DEFAULT_DAY_SETTINGS.timeZone),
        gmtOffset: user?.tzInfo?.gmtString || DEFAULT_DAY_SETTINGS.gmtOffset,
        today: savedSort('TODAY'),
        upcoming: savedSort('UPCOMING'),
    }
}

/** The user's date (YYYY-MM-DD) at `instant`. */
export function dateAt(instant: number, { timeZone, gmtOffset }: DaySettings): string {
    return formatZonedInstant({ instant, timeZone, fallbackOffset: gmtOffset }).slice(0, 10)
}

/** The user's date a task is on: its due date, or its deadline when it has none. */
function scheduledDate(task: Task, settings: DaySettings): string | undefined {
    const date = task.due ? (task.due.datetime ?? task.due.date) : task.deadline?.date
    // Only a time fixed to a timezone is sent in UTC; any other is already the user's.
    return date?.endsWith('Z') ? dateAt(Date.parse(date), settings) : date?.slice(0, 10)
}

/**
 * Orders tasks as Today or Upcoming shows them: overdue tasks, then each day, each sorted
 * by the user's setting for that view. Manual sorting never applies to overdue tasks.
 * Sorting by project, workspace or assignee falls back to Todoist's default order.
 */
export function sortByDay(
    tasks: Task[],
    { view, today, settings }: { view: 'today' | 'upcoming'; today: string; settings: DaySettings },
): Task[] {
    const days = new Map<string, Task[]>()
    for (const task of tasks) {
        const date = scheduledDate(task, settings) ?? today
        const day = date < today ? OVERDUE : date
        const dayTasks = days.get(day)
        if (dayTasks) dayTasks.push(task)
        else days.set(day, [task])
    }

    const sort = settings[view]
    return [...days.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .flatMap(([day, dayTasks]) =>
            sortTasks(
                dayTasks,
                {
                    ...sort,
                    defaultOrder:
                        sort.sortedBy === 'MANUAL' && day !== OVERDUE
                            ? 'DAY_ORDER_FIRST'
                            : 'DATE_FIRST',
                },
                { timezone: settings.timeZone },
            ),
        )
}
