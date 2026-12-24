import type { SyncResponse, Task, TodoistApi } from '@todoist/sdk'
import { type Mocked, vi } from 'vitest'
import { INVALID_CURSOR_MESSAGE } from '../utils/filtered-pages.js'
import {
    createMockDue,
    createMockTask,
    createMockUser,
    paginateLikeApi,
} from '../utils/test-helpers.js'
import { findTasksByDate } from './find-tasks-by-date.js'

type Fixture = { tasks: Task[]; today?: string | null; upcoming?: string | null; timezone?: string }

function fixture({ tasks, today = null, upcoming = null, timezone = 'UTC' }: Fixture) {
    const user = createMockUser()
    const client = {
        getTasksByFilter: vi.fn(paginateLikeApi(tasks)),
        sync: vi.fn().mockResolvedValue({
            user: { ...user, tzInfo: { ...user.tzInfo, timezone } },
            viewOptions: [
                { viewType: 'TODAY', sortedBy: today, sortOrder: 'ASC' },
                { viewType: 'UPCOMING', sortedBy: upcoming, sortOrder: 'ASC' },
            ],
        } as unknown as SyncResponse),
    } as unknown as Mocked<TodoistApi>

    async function find(args: Partial<Parameters<typeof findTasksByDate.execute>[0]> = {}) {
        const { structuredContent } = await findTasksByDate.execute(
            { startDate: 'today', daysCount: 1, limit: 10, ...args },
            client,
        )
        return { ...structuredContent, ids: structuredContent.tasks.map((task) => task.id) }
    }
    return { client, find }
}

function dueOn(date: string, overrides: Parameters<typeof createMockTask>[0]) {
    return createMockTask({ due: createMockDue(date), ...overrides })
}

describe("find-tasks-by-date in the user's order", () => {
    beforeEach(() => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date('2026-12-24T12:00:00Z'))
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    const TODAY_TASKS = [
        dueOn('2026-12-24', { id: 'never-placed' }),
        dueOn('2026-12-24', { id: 'placed-second', dayOrder: 2 }),
        dueOn('2026-12-24', { id: 'p1-placed-last', priority: 'p1', dayOrder: 3 }),
        dueOn('2026-12-24', { id: 'placed-first', dayOrder: 1 }),
        dueOn('2026-12-23', { id: 'overdue-newer', dayOrder: 4 }),
        dueOn('2026-12-20', { id: 'overdue-older', dayOrder: 5 }),
    ]
    const OVERDUE = ['overdue-older', 'overdue-newer']

    it.each([
        {
            name: 'by priority before manual position by default',
            sortedBy: null,
            day: ['p1-placed-last', 'placed-first', 'placed-second', 'never-placed'],
        },
        {
            name: 'by manual position alone when Today is sorted manually',
            sortedBy: 'MANUAL',
            day: ['placed-first', 'placed-second', 'p1-placed-last', 'never-placed'],
        },
    ])('lists overdue tasks by date, then today $name', async ({ sortedBy, day }) => {
        const { find } = fixture({ tasks: TODAY_TASKS, today: sortedBy })

        expect((await find()).ids).toEqual([...OVERDUE, ...day])
    })

    it.each([
        { name: "Today's sorting for today's date", args: { startDate: '2026-12-24' }, first: 'b' },
        {
            name: "Upcoming's sorting for another day",
            args: { startDate: '2026-12-25' },
            first: 'a',
        },
        { name: "Upcoming's sorting for several days", args: { daysCount: 3 }, first: 'a' },
    ])('uses $name', async ({ args, first }) => {
        const date = args.startDate ?? '2026-12-25'
        const { find } = fixture({
            tasks: [
                dueOn(date, { id: 'a', priority: 'p1', dayOrder: 2 }),
                dueOn(date, { id: 'b', dayOrder: 1 }),
            ],
            today: 'MANUAL',
        })

        expect((await find(args)).ids[0]).toBe(first)
    })

    it("sorts each day on its own, by the user's date rather than UTC's", async () => {
        const { find } = fixture({
            tasks: [
                dueOn('2026-12-25', { id: 'friday', dayOrder: 1 }),
                // 9 PM on Thursday in Chicago
                dueOn('2026-12-25T03:00:00Z', { id: 'thursday-night', dayOrder: 3 }),
                dueOn('2026-12-24', { id: 'thursday', dayOrder: 2 }),
            ],
            upcoming: 'MANUAL',
            timezone: 'America/Chicago',
        })

        expect((await find({ daysCount: 2 })).ids).toEqual(['thursday', 'thursday-night', 'friday'])
    })

    it('keeps one order across pages, without reading the settings again', async () => {
        const { client, find } = fixture({ tasks: TODAY_TASKS, today: 'MANUAL' })

        const first = await find({ limit: 4 })
        const second = await find({ limit: 4, cursor: first.nextCursor })

        expect(first).toMatchObject({
            ids: [...OVERDUE, 'placed-first', 'placed-second'],
            hasMore: true,
        })
        expect(second).toMatchObject({ ids: ['p1-placed-last', 'never-placed'], hasMore: false })
        expect(client.sync).toHaveBeenCalledTimes(1)
    })

    it("refuses a cursor it didn't issue", async () => {
        const { client, find } = fixture({ tasks: TODAY_TASKS })

        await expect(find({ cursor: 'api-cursor' })).rejects.toThrow(INVALID_CURSOR_MESSAGE)
        expect(client.getTasksByFilter).not.toHaveBeenCalled()
    })

    it("still answers, in the default order, when the settings can't be read", async () => {
        const { client, find } = fixture({ tasks: TODAY_TASKS, today: 'MANUAL' })
        client.sync.mockRejectedValue(new Error('Sync is down'))
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

        expect((await find()).ids.slice(0, 3)).toEqual([...OVERDUE, 'p1-placed-last'])
        expect(consoleError).toHaveBeenCalledOnce()
        consoleError.mockRestore()
    })
})
