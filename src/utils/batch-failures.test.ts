import { TodoistRequestError } from '@todoist/sdk'
import { logBatchFailures, partitionSettled } from './batch-failures.js'
import { LogLimits } from './constants.js'
import { createApiError } from './test-helpers.js'

describe('logBatchFailures', () => {
    let consoleErrorSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
        consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    afterEach(() => {
        consoleErrorSpy.mockRestore()
    })

    it('reports the failures with their counts', () => {
        logBatchFailures('complete-tasks', 3, [
            { item: '6X4Vw2Hfmg73Q2XR', error: 'HTTP 404: Not Found' },
        ])

        expect(consoleErrorSpy).toHaveBeenCalledWith('complete-tasks: items failed', {
            failed: 1,
            of: 3,
            sample: [{ item: '6X4Vw2Hfmg73Q2XR', error: 'HTTP 404: Not Found' }],
        })
    })

    it('keeps the failure code when the tool reports one', () => {
        logBatchFailures('update-tasks', 1, [
            {
                item: '6X4Vw2Hfmg73Q2XR',
                error: 'Moved, but the update failed',
                code: 'PARTIAL_MOVE_APPLIED',
            },
        ])

        expect(consoleErrorSpy).toHaveBeenCalledWith(
            'update-tasks: items failed',
            expect.objectContaining({
                sample: [
                    {
                        item: '6X4Vw2Hfmg73Q2XR',
                        error: 'Moved, but the update failed',
                        code: 'PARTIAL_MOVE_APPLIED',
                    },
                ],
            }),
        )
    })

    it('logs once per batch with a capped sample', () => {
        const failures = Array.from({ length: 200 }, (_, index) => ({
            item: `task-${index}`,
            error: 'HTTP 403: Forbidden',
        }))

        logBatchFailures('add-tasks', 200, failures)

        expect(consoleErrorSpy).toHaveBeenCalledTimes(1)
        expect(consoleErrorSpy).toHaveBeenCalledWith(
            'add-tasks: items failed',
            expect.objectContaining({
                failed: 200,
                of: 200,
                // Only a sample, so one outage can't put an unbounded array
                // into a log line.
                sample: failures.slice(0, LogLimits.MAX_FAILURES_LOGGED),
            }),
        )
    })

    it('redacts the caller text that an error quotes', () => {
        logBatchFailures('add-reminders', 1, [
            {
                item: 'Reminder 1 on task 6X4Vw2Hfmg73Q2XR',
                error: 'Could not find user(s): "ana@example.com", "Bo Smith".',
            },
        ])

        expect(consoleErrorSpy).toHaveBeenCalledWith('add-reminders: items failed', {
            failed: 1,
            of: 1,
            sample: [
                {
                    item: 'Reminder 1 on task 6X4Vw2Hfmg73Q2XR',
                    error: 'Could not find user(s): "[redacted]", "[redacted]".',
                },
            ],
        })
    })

    it('stays quiet when every item succeeds', () => {
        logBatchFailures('complete-tasks', 2, [])

        expect(consoleErrorSpy).not.toHaveBeenCalled()
    })
})

describe('partitionSettled', () => {
    it('keeps each item that worked with its value and index, and names each that failed', () => {
        const items = [{ name: 'Work' }, { name: 'Home' }, { name: 'Errands' }]
        const settled: PromiseSettledResult<string>[] = [
            { status: 'fulfilled', value: 'label-1' },
            {
                status: 'rejected',
                reason: Object.assign(new Error('Bad Gateway'), { httpStatusCode: 502 }),
            },
            { status: 'fulfilled', value: 'label-3' },
        ]

        const { succeeded, failures } = partitionSettled(items, settled, (item) => item.name)

        expect(succeeded).toEqual([
            { item: { name: 'Work' }, index: 0, value: 'label-1' },
            { item: { name: 'Errands' }, index: 2, value: 'label-3' },
        ])
        expect(failures).toEqual([{ item: 'Home', error: 'Bad Gateway (HTTP 502)' }])
    })

    it('keeps the items that worked beside a failure whose cause loops back', () => {
        const looped = new Error('looped')
        Object.assign(looped, { cause: new Error('inner', { cause: looped }) })

        const { succeeded, failures } = partitionSettled(
            ['a', 'b'],
            [
                { status: 'fulfilled', value: 1 },
                { status: 'rejected', reason: looped },
            ],
            (item) => item,
        )

        expect(succeeded).toEqual([{ item: 'a', index: 0, value: 1 }])
        expect(failures).toEqual([{ item: 'b', error: 'looped' }])
    })

    it('marks a rate limit wrapped in another error', () => {
        const wrapped = new Error('Failed to add task', {
            cause: new TodoistRequestError('Too many requests', 429, {
                error_extra: { retry_after: 60 },
            }),
        })

        const { failures } = partitionSettled(
            ['a'],
            [{ status: 'rejected', reason: wrapped }],
            (item) => item,
        )

        expect(failures[0]).toMatchObject({ code: 'RATE_LIMITED', retryAfterSeconds: 60 })
    })

    it('passes the index to describe, for items named by position', () => {
        const { failures } = partitionSettled(
            ['task-a', 'task-b'],
            [
                { status: 'rejected', reason: new Error('Task not found') },
                { status: 'rejected', reason: new Error('Task not found') },
            ],
            (taskId, index) => `Reminder ${index + 1} on task ${taskId}`,
        )

        expect(failures.map((failure) => failure.item)).toEqual([
            'Reminder 1 on task task-a',
            'Reminder 2 on task task-b',
        ])
    })

    it('explains a known error tag once, and points later failures back to it', () => {
        const fullProject = () =>
            createApiError({
                status: 403,
                error: 'Maximum number of items exceeded',
                tag: 'MAX_ITEMS_LIMIT_REACHED',
            })
        const settled: PromiseSettledResult<string>[] = [
            { status: 'rejected', reason: fullProject() },
            { status: 'fulfilled', value: 'task-2' },
            { status: 'rejected', reason: fullProject() },
            { status: 'rejected', reason: new Error('Section "Later" not found') },
            { status: 'rejected', reason: fullProject() },
        ]

        const { failures } = partitionSettled(
            ['First', 'Second', 'Third', 'Fourth', 'Fifth'],
            settled,
            (name) => name,
        )

        expect(failures).toEqual([
            {
                item: 'First',
                error: 'Maximum number of items exceeded (HTTP 403, tag MAX_ITEMS_LIMIT_REACHED). This project has reached the maximum number of active tasks per project (subtasks count toward it; completed tasks do not). The cap is the same on every Todoist plan — upgrading will not raise it — and it is not an authentication or permission problem. Complete, delete, or move existing tasks out of the project, or add the task to a different project, then retry.',
            },
            {
                item: 'Third',
                error: 'Maximum number of items exceeded (HTTP 403, tag MAX_ITEMS_LIMIT_REACHED). Same cause and fix as the first MAX_ITEMS_LIMIT_REACHED failure in this list.',
            },
            { item: 'Fourth', error: 'Section "Later" not found' },
            {
                item: 'Fifth',
                error: 'Maximum number of items exceeded (HTTP 403, tag MAX_ITEMS_LIMIT_REACHED). Same cause and fix as the first MAX_ITEMS_LIMIT_REACHED failure in this list.',
            },
        ])
    })

    it('explains each known tag in a batch once', () => {
        const { failures } = partitionSettled(
            ['Full project', 'Deadline', 'Another deadline'],
            [
                {
                    status: 'rejected',
                    reason: createApiError({
                        status: 403,
                        error: 'Maximum number of items exceeded',
                        tag: 'MAX_ITEMS_LIMIT_REACHED',
                    }),
                },
                {
                    status: 'rejected',
                    reason: createApiError({
                        status: 403,
                        error: 'Premium only feature',
                        tag: 'PREMIUM_ONLY',
                    }),
                },
                {
                    status: 'rejected',
                    reason: createApiError({
                        status: 403,
                        error: 'Premium only feature',
                        tag: 'PREMIUM_ONLY',
                    }),
                },
            ],
            (name) => name,
        )

        expect(failures.map((failure) => failure.error)).toEqual([
            expect.stringContaining('maximum number of active tasks per project'),
            expect.stringContaining('retry without `deadlineDate`'),
            'Premium only feature (HTTP 403, tag PREMIUM_ONLY). Same cause and fix as the first PREMIUM_ONLY failure in this list.',
        ])
    })
})
