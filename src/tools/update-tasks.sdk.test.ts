import { type CurrentUser, type Task, TodoistApi } from '@todoist/sdk'
import {
    createMockDue,
    createMockTask,
    createMockUser,
    toApiPayload,
    toFetchResponse,
} from '../utils/test-helpers.js'
import { updateTasks } from './update-tasks.js'

/** A successful write returns stored state, even when the API ignored its duration. */
function answerTaskUpdate(task: Task, user: CurrentUser | Error = createMockUser()) {
    const requests: string[] = []
    const writes: unknown[] = []
    const client = new TodoistApi('unused-test-token', {
        baseUrl: 'https://todoist.invalid',
        customFetch: async (url, init) => {
            const request = `${init?.method} ${new URL(url).pathname}`
            requests.push(request)
            if (request === `POST /api/v1/tasks/${task.id}`) {
                writes.push(JSON.parse(String(init?.body)))
                return toFetchResponse(toApiPayload(task))
            }
            if (request === 'GET /api/v1/tasks') {
                return toFetchResponse({ results: [toApiPayload(task)], next_cursor: null })
            }
            if (request === 'GET /api/v1/user') {
                if (user instanceof Error) throw user
                return toFetchResponse(toApiPayload(user))
            }
            throw new Error(`Unexpected request: ${request}`)
        },
    })
    return { client, requests, writes }
}

describe('Ignored task durations through the real SDK', () => {
    it.each([
        {
            name: 'duration only',
            fields: {},
            sentFields: {},
            stored: createMockTask({ id: 'task-1', duration: { amount: 60, unit: 'minute' } }),
            updated: false,
            actual: '1h',
        },
        {
            name: 'duration and start time',
            fields: { dueString: 'Dec 31 2026 at 10am' },
            sentFields: { due_string: 'Dec 31 2026 at 10am' },
            stored: createMockTask({
                id: 'task-1',
                duration: { amount: 60, unit: 'minute' },
                due: createMockDue('2026-12-31T10:00:00'),
            }),
            updated: true,
            actual: '1h',
        },
        {
            name: 'duration and description, with no stored duration',
            fields: { description: 'Saved description' },
            sentFields: { description: 'Saved description' },
            stored: createMockTask({ id: 'task-1', description: 'Saved description' }),
            updated: true,
            actual: 'no duration',
        },
    ])('reports the unsaved duration for $name and preserves other edits', async (testCase) => {
        const { client, requests, writes } = answerTaskUpdate(testCase.stored)

        const { structuredContent } = await updateTasks.execute(
            { tasks: [{ id: 'task-1', duration: '2h', ...testCase.fields }] },
            client,
        )

        expect(writes).toEqual([{ duration: 120, duration_unit: 'minute', ...testCase.sentFields }])
        expect(requests.filter((request) => request === 'GET /api/v1/user')).toHaveLength(1)
        expect(requests.at(-1)).toBe('GET /api/v1/user')
        expect(structuredContent.appliedOperations).toEqual({
            updateCount: testCase.updated ? 1 : 0,
            skippedCount: 0,
            failureCount: testCase.updated ? 0 : 1,
            redundantMovesSkipped: 0,
        })
        const warning = testCase.updated
            ? structuredContent.notes?.join(' ')
            : structuredContent.failures[0]?.error
        expect(warning).toContain('Task task-1: the requested duration of 2h was not saved')
        expect(warning).toContain(`Todoist reports ${testCase.actual}`)
        expect(warning).toContain('Task durations require Todoist Pro or Business')
        if (testCase.updated) {
            expect(structuredContent.updatedTaskIds).toEqual(['task-1'])
            expect(structuredContent.failures).toEqual([])
            expect(structuredContent.tasks).toEqual([
                expect.objectContaining({
                    id: 'task-1',
                    description: testCase.stored.description || undefined,
                    dueDate: testCase.stored.due?.date,
                    duration: testCase.stored.duration ? '1h' : undefined,
                }),
            ])
            expect(warning).toContain('Other changes shown in the returned task were saved')
            expect(warning).toContain('do not retry the whole update')
        } else {
            expect(structuredContent.tasks).toEqual([])
            expect(structuredContent.updatedTaskIds).toEqual([])
            expect(structuredContent.failures).toEqual([
                expect.objectContaining({ item: 'task-1', code: 'DURATION_NOT_APPLIED' }),
            ])
        }
    })

    it.each([
        {
            plan: 'paid',
            user: createMockUser({ isPremium: true, premiumStatus: 'current_personal_plan' }),
        },
        { plan: 'unknown', user: new Error('Account lookup unavailable') },
    ])('keeps saved edits and gives no upgrade advice when the plan is $plan', async ({ user }) => {
        const { client, requests } = answerTaskUpdate(
            createMockTask({
                id: 'task-1',
                description: 'Saved description',
                duration: { amount: 60, unit: 'minute' },
            }),
            user,
        )

        const { structuredContent } = await updateTasks.execute(
            { tasks: [{ id: 'task-1', description: 'Saved description', duration: '120m' }] },
            client,
        )

        expect(structuredContent).toMatchObject({
            tasks: [{ id: 'task-1', description: 'Saved description', duration: '1h' }],
            updatedTaskIds: ['task-1'],
            failures: [],
        })
        expect(structuredContent.notes).toHaveLength(1)
        expect(structuredContent.notes?.[0]).toContain('requested duration of 2h was not saved')
        expect(structuredContent.notes?.[0]).not.toMatch(/\b(Pro|Business|upgrade)\b|free account/i)
        expect(requests.filter((request) => request === 'GET /api/v1/user')).toHaveLength(1)
    })
})
