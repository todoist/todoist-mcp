import { type SyncCommand, TodoistApi } from '@todoist/sdk'
import {
    createMockDue,
    createMockTask,
    createMockUser,
    toApiPayload,
    toFetchResponse,
} from '../utils/test-helpers.js'
import { rescheduleTasks } from './reschedule-tasks.js'

describe('Ignored reschedule durations through the real SDK', () => {
    it.each([
        { duration: { amount: 60, unit: 'minute' }, reported: '1h' },
        { duration: null, reported: 'no duration' },
    ] as const)(
        'keeps the new time and warns when Sync succeeds but still reports $reported',
        async ({ duration, reported }) => {
            let rescheduled = false
            const commands: SyncCommand[] = []
            const requests: string[] = []
            const client = new TodoistApi('unused-test-token', {
                baseUrl: 'https://todoist.invalid',
                customFetch: async (url, init) => {
                    const request = `${init?.method} ${new URL(url).pathname}`
                    requests.push(request)
                    if (request === 'GET /api/v1/tasks/task-1') {
                        return toFetchResponse(
                            toApiPayload(
                                createMockTask({
                                    id: 'task-1',
                                    duration,
                                    due: createMockDue(
                                        rescheduled ? '2026-12-31T10:00:00' : '2026-12-30T09:00:00',
                                    ),
                                }),
                            ),
                        )
                    }
                    if (request === 'POST /api/v1/sync') {
                        const body = JSON.parse(String(init?.body))
                        commands.push(...body.commands)
                        rescheduled = true
                        return toFetchResponse({
                            sync_status: Object.fromEntries(
                                commands.map((command) => [command.uuid, 'ok']),
                            ),
                            temp_id_mapping: {},
                        })
                    }
                    if (request === 'GET /api/v1/user') {
                        return toFetchResponse(toApiPayload(createMockUser()))
                    }
                    throw new Error(`Unexpected request: ${request}`)
                },
            })

            const { structuredContent } = await rescheduleTasks.execute(
                { tasks: [{ id: 'task-1', date: '2026-12-31T10:00:00', duration: '120m' }] },
                client,
            )

            expect(commands).toEqual([
                expect.objectContaining({
                    type: 'item_update',
                    args: {
                        id: 'task-1',
                        due: { date: '2026-12-31T10:00:00', is_recurring: false },
                        duration: { amount: 120, unit: 'minute' },
                    },
                }),
            ])
            expect(structuredContent).toMatchObject({
                rescheduledTaskIds: ['task-1'],
                tasks: [
                    {
                        id: 'task-1',
                        dueDate: '2026-12-31T10:00:00',
                        duration: duration ? '1h' : undefined,
                    },
                ],
                failures: [],
            })
            expect(structuredContent.notes).toHaveLength(1)
            expect(structuredContent.notes?.[0]).toContain('requested duration of 2h was not saved')
            expect(structuredContent.notes?.[0]).toContain(`Todoist reports ${reported}`)
            expect(structuredContent.notes?.[0]).toContain(
                'Task durations require Todoist Pro or Business',
            )
            expect(structuredContent.notes?.[0]).toContain('do not retry the whole reschedule')
            expect(requests).toEqual([
                'GET /api/v1/tasks/task-1',
                'POST /api/v1/sync',
                'GET /api/v1/tasks/task-1',
                'GET /api/v1/user',
            ])
        },
    )
})
