import type { Task, TodoistApi } from '@todoist/sdk'
import { type Mocked, vi } from 'vitest'
import { z } from 'zod'
import { resetLimitersForTesting } from '../utils/concurrency.js'
import { ConcurrencyLimits } from '../utils/constants.js'
import { convertPriorityToNumber } from '../utils/priorities.js'
import {
    createApiError,
    createMockProject,
    createMockTask,
    createMockUser,
    TEST_IDS,
} from '../utils/test-helpers.js'
import { ToolNames } from '../utils/tool-names.js'
import { userResolver } from '../utils/user-resolver.js'
import { updateTasks } from './update-tasks.js'

// Mock the Todoist API
const mockTodoistApi = {
    getTask: vi.fn(),
    getProject: vi.fn(),
    getProjectCollaborators: vi.fn(),
    updateTask: vi.fn(),
    moveTask: vi.fn(),
    moveTasks: vi.fn(),
    getTasks: vi.fn(),
    getUser: vi.fn(),
} as unknown as Mocked<TodoistApi>

const { UPDATE_TASKS } = ToolNames

/** The API's objection to a cross-workspace move — the dominant real move failure. */
const FORBIDDEN_MOVE = 'Not allowed to move objects out of a workspace'

describe(`${UPDATE_TASKS} tool`, () => {
    beforeEach(() => {
        vi.clearAllMocks()
        // The mock client is never registered, so it shares the process-wide
        // fallback limiters — reset them so queued work can't leak between cases.
        resetLimitersForTesting()
        mockTodoistApi.getUser.mockResolvedValue(createMockUser())
        // No current state known by default, so every requested move is performed —
        // the same behaviour as not checking at all.
        mockTodoistApi.getTasks.mockResolvedValue({ results: [], nextCursor: null })
    })

    async function expectSingleFailure(
        params: Parameters<typeof updateTasks.execute>[0]['tasks'][number],
        expectedError: string,
    ) {
        const result = await updateTasks.execute({ tasks: [params] }, mockTodoistApi)
        const { structuredContent } = result
        expect(structuredContent.tasks).toHaveLength(0)
        expect(structuredContent.failures).toHaveLength(1)
        expect(structuredContent.failures[0]?.item).toBe(params.id)
        expect(structuredContent.failures[0]?.error).toContain(expectedError)
        expect(structuredContent.appliedOperations).toEqual({
            updateCount: 0,
            skippedCount: 0,
            failureCount: 1,
            redundantMovesSkipped: 0,
        })
        return result
    }

    describe('assigning tasks', () => {
        it('should read a project once for every task assigned in it', async () => {
            userResolver.clearCache()
            mockTodoistApi.getTask.mockImplementation(async (id) =>
                createMockTask({ id, projectId: 'launch-id' }),
            )
            mockTodoistApi.getProject.mockResolvedValue(
                createMockProject({ id: 'launch-id', name: 'Launch', isShared: true }),
            )
            mockTodoistApi.getProjectCollaborators.mockResolvedValue({
                results: [{ id: 'ada-id', name: 'Ada Lovelace', email: 'ada@example.com' }],
                nextCursor: null,
            })
            mockTodoistApi.updateTask.mockImplementation(async (id) => createMockTask({ id }))

            await updateTasks.execute(
                {
                    tasks: [
                        { id: 'task-1', responsibleUser: 'ada@example.com' },
                        { id: 'task-2', responsibleUser: 'ada@example.com' },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getProject).toHaveBeenCalledTimes(1)
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith(
                'task-1',
                expect.objectContaining({ assigneeId: 'ada-id' }),
            )
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith(
                'task-2',
                expect.objectContaining({ assigneeId: 'ada-id' }),
            )
        })
    })

    describe('updating task properties', () => {
        it('should update task content and description', async () => {
            // Mock API response extracted from recordings (Task type)
            const mockApiResponse: Task = createMockTask({
                id: '8485093748',
                content: 'Updated task content',
                description: 'Updated task description',
                url: 'https://todoist.com/showTask?id=8485093748',
                addedAt: new Date('2025-08-13T22:09:56.123456Z'),
            })

            mockTodoistApi.updateTask.mockResolvedValue(mockApiResponse)

            const result = await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: '8485093748',
                            content: 'Updated task content',
                            description: 'Updated task description',
                        },
                    ],
                },
                mockTodoistApi,
            )

            // Verify API was called correctly
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093748', {
                content: 'Updated task content',
                description: 'Updated task description',
            })

            const { structuredContent } = result
            expect(structuredContent).toEqual(
                expect.objectContaining({
                    tasks: expect.arrayContaining([expect.objectContaining({ id: '8485093748' })]),
                }),
            )
            expect(structuredContent.tasks).toHaveLength(1)
        })

        it('should update all tasks when multiple tasks are provided', async () => {
            const mockApiResponse: Task = createMockTask({
                id: '8485093748',
                content: 'Updated task content',
                description: 'Updated task description',
                url: 'https://todoist.com/showTask?id=8485093748',
                addedAt: new Date('2025-08-13T22:09:56.123456Z'),
            })

            mockTodoistApi.updateTask.mockResolvedValue(mockApiResponse)

            const result = await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: '8485093748',
                            content: 'Updated task content',
                            description: 'Updated task description',
                        },
                        {
                            id: '8485093749',
                            content: 'Updated task content',
                            description: 'Updated task description',
                        },
                    ],
                },
                mockTodoistApi,
            )

            // Verify API was called correctly
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093748', {
                content: 'Updated task content',
                description: 'Updated task description',
            })
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093749', {
                content: 'Updated task content',
                description: 'Updated task description',
            })

            const { structuredContent } = result
            expect(structuredContent).toEqual(
                expect.objectContaining({
                    tasks: expect.any(Array),
                }),
            )
            expect(structuredContent.tasks).toHaveLength(2)
        })

        it('should update task priority and due date', async () => {
            const mockApiResponse: Task = createMockTask({
                id: '8485093749',
                content: 'Original task content',
                labels: ['urgent'],
                priority: 'p2',
                url: 'https://todoist.com/showTask?id=8485093749',
                addedAt: new Date('2025-08-13T22:09:56.123456Z'),
                due: {
                    date: '2025-08-20',
                    isRecurring: false,
                    lang: 'en',
                    string: 'Aug 20',
                    timezone: null,
                },
            })

            mockTodoistApi.updateTask.mockResolvedValue(mockApiResponse)

            const result = await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: '8485093749',
                            priority: 'p3',
                            dueString: 'Aug 20',
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093749', {
                priority: convertPriorityToNumber('p3'),
                dueString: 'Aug 20',
            })

            const { structuredContent } = result
            expect(structuredContent.tasks).toHaveLength(1)
        })

        it('should move task to different project', async () => {
            const mockApiResponse: Task = createMockTask({
                id: '8485093750',
                content: 'Task to move',
                projectId: 'new-project-id',
                url: 'https://todoist.com/showTask?id=8485093750',
                addedAt: new Date('2025-08-13T22:09:56.123456Z'),
            })

            mockTodoistApi.moveTask.mockResolvedValue(mockApiResponse)

            const result = await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: '8485093750',
                            projectId: 'new-project-id',
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.moveTask).toHaveBeenCalledWith('8485093750', {
                projectId: 'new-project-id',
            })
            expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()

            const { structuredContent } = result
            expect(structuredContent.tasks).toHaveLength(1)
        })

        it('should update task parent (create subtask relationship)', async () => {
            const mockApiResponse: Task = createMockTask({
                id: '8485093751',
                content: 'Subtask content',
                parentId: 'parent-task-123',
                url: 'https://todoist.com/showTask?id=8485093751',
                addedAt: new Date('2025-08-13T22:09:56.123456Z'),
            })

            mockTodoistApi.moveTask.mockResolvedValue(mockApiResponse)

            const result = await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: '8485093751',
                            parentId: 'parent-task-123',
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.moveTask).toHaveBeenCalledWith('8485093751', {
                parentId: 'parent-task-123',
            })
            expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()

            const { structuredContent } = result
            expect(structuredContent.tasks).toHaveLength(1)
        })

        it('should move task and update properties at once', async () => {
            const movedTask = createMockTask({
                id: '8485093752',
                content: 'Task to move',
                projectId: 'different-project-id',
            })

            const updatedTask = createMockTask({
                id: '8485093752',
                content: 'Completely updated task',
                description: 'New description with details',
                priority: 'p1',
                projectId: 'different-project-id',
                url: 'https://todoist.com/showTask?id=8485093752',
                addedAt: new Date('2025-08-13T22:09:56.123456Z'),
                due: {
                    date: '2025-08-25',
                    isRecurring: true,
                    lang: 'en',
                    string: 'every Friday',
                    timezone: null,
                },
            })

            mockTodoistApi.moveTask.mockResolvedValue(movedTask)
            mockTodoistApi.updateTask.mockResolvedValue(updatedTask)

            const result = await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: '8485093752',
                            content: 'Completely updated task',
                            description: 'New description with details',
                            priority: 'p4',
                            dueString: 'every Friday',
                            projectId: 'different-project-id',
                        },
                    ],
                },
                mockTodoistApi,
            )

            // Should call moveTask first for the projectId
            expect(mockTodoistApi.moveTask).toHaveBeenCalledWith('8485093752', {
                projectId: 'different-project-id',
            })

            // Then call updateTask for the other properties
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093752', {
                content: 'Completely updated task',
                description: 'New description with details',
                priority: convertPriorityToNumber('p4'),
                dueString: 'every Friday',
            })

            const { structuredContent } = result
            expect(structuredContent).toEqual(
                expect.objectContaining({
                    tasks: expect.arrayContaining([expect.objectContaining({ id: '8485093752' })]),
                }),
            )
            expect(structuredContent.tasks).toHaveLength(1)
        })

        it('returns a matching stored duration without looking up the plan', async () => {
            const mockApiResponse: Task = createMockTask({
                id: '8485093753',
                content: 'Task with updated duration',
                duration: { amount: 150, unit: 'minute' },
                url: 'https://todoist.com/showTask?id=8485093753',
                addedAt: new Date('2025-08-13T22:09:56.123456Z'),
            })

            mockTodoistApi.updateTask.mockResolvedValue(mockApiResponse)

            const result = await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: '8485093753',
                            duration: '150m',
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093753', {
                duration: 150,
                durationUnit: 'minute',
            })

            const { structuredContent } = result
            expect(structuredContent).toEqual(
                expect.objectContaining({
                    tasks: expect.arrayContaining([expect.objectContaining({ id: '8485093753' })]),
                }),
            )
            expect(structuredContent.tasks).toHaveLength(1)
            expect(structuredContent.tasks[0]?.duration).toBe('2h30m')
            expect(structuredContent.notes).toBeUndefined()
            expect(mockTodoistApi.getUser).not.toHaveBeenCalled()
        })

        it('should handle various duration formats', async () => {
            const mockApiResponse: Task = createMockTask({
                id: '8485093754',
                content: 'Test task',
                duration: { amount: 120, unit: 'minute' },
            })

            mockTodoistApi.updateTask.mockResolvedValue(mockApiResponse)

            // Test different duration formats
            const testCases = [
                { input: '2h', expectedAmount: 120, expectedUnit: 'minute' },
                { input: '90m', expectedAmount: 90, expectedUnit: 'minute' },
                { input: '1.5h', expectedAmount: 90, expectedUnit: 'minute' },
                { input: ' 2h 30m ', expectedAmount: 150, expectedUnit: 'minute' },
                { input: '2H30M', expectedAmount: 150, expectedUnit: 'minute' },
                // The API accepts durations of 24 hours or longer; the apps just do not display them
                { input: '36h', expectedAmount: 2160, expectedUnit: 'minute' },
            ]

            for (const testCase of testCases) {
                mockTodoistApi.updateTask.mockClear()

                await updateTasks.execute(
                    {
                        tasks: [
                            {
                                id: '8485093754',
                                duration: testCase.input,
                            },
                        ],
                    },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.updateTask).toHaveBeenCalledWith(
                    '8485093754',
                    expect.objectContaining({
                        duration: testCase.expectedAmount,
                        durationUnit: testCase.expectedUnit,
                    }),
                )
            }
        })

        it('should update a task to a day-based duration', async () => {
            mockTodoistApi.updateTask.mockResolvedValue(
                createMockTask({
                    id: '8485093758',
                    content: 'Four day task',
                    duration: { amount: 4, unit: 'day' },
                }),
            )

            const result = await updateTasks.execute(
                { tasks: [{ id: '8485093758', duration: '4d' }] },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093758', {
                duration: 4,
                durationUnit: 'day',
            })
            expect(result.structuredContent.tasks[0]?.duration).toBe('4d')
        })

        it('should leave a stored duration alone when the update does not mention it', async () => {
            mockTodoistApi.updateTask.mockResolvedValue(
                createMockTask({
                    id: '8485093759',
                    content: 'Renamed',
                    duration: { amount: 4, unit: 'day' },
                }),
            )

            const result = await updateTasks.execute(
                { tasks: [{ id: '8485093759', content: 'Renamed' }] },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093759', {
                content: 'Renamed',
            })
            expect(result.structuredContent.tasks[0]?.duration).toBe('4d')
            expect(result.structuredContent.notes).toBeUndefined()
            expect(mockTodoistApi.getUser).not.toHaveBeenCalled()
        })

        it('should update task with duration and move at once', async () => {
            const movedTask = createMockTask({
                id: '8485093755',
                content: 'Task to move and update',
                projectId: 'new-project-id',
            })

            const updatedTask = createMockTask({
                id: '8485093755',
                content: 'Updated task with duration',
                duration: { amount: 120, unit: 'minute' },
                projectId: 'new-project-id',
            })

            mockTodoistApi.moveTask.mockResolvedValue(movedTask)
            mockTodoistApi.updateTask.mockResolvedValue(updatedTask)

            const result = await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: '8485093755',
                            content: 'Updated task with duration',
                            duration: '2h',
                            projectId: 'new-project-id',
                        },
                    ],
                },
                mockTodoistApi,
            )

            // Should call moveTask first
            expect(mockTodoistApi.moveTask).toHaveBeenCalledWith('8485093755', {
                projectId: 'new-project-id',
            })

            // Then call updateTask with duration
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093755', {
                content: 'Updated task with duration',
                duration: 120,
                durationUnit: 'minute',
            })

            const { structuredContent } = result
            expect(structuredContent).toEqual(
                expect.objectContaining({
                    tasks: expect.arrayContaining([expect.objectContaining({ id: '8485093755' })]),
                }),
            )
            expect(structuredContent.tasks).toHaveLength(1)
        })
    })

    describe('updating deadlines', () => {
        it('should update task deadline', async () => {
            const mockApiResponse: Task = createMockTask({
                id: '8485093760',
                content: 'Task with deadline',
                deadline: {
                    date: '2025-12-31',
                    lang: 'en',
                },
                url: 'https://todoist.com/showTask?id=8485093760',
                addedAt: new Date('2025-08-13T22:09:56.123456Z'),
            })

            mockTodoistApi.updateTask.mockResolvedValue(mockApiResponse)

            const result = await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: '8485093760',
                            deadlineDate: '2025-12-31',
                        },
                    ],
                },
                mockTodoistApi,
            )

            // Verify API was called with deadline
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093760', {
                deadlineDate: '2025-12-31',
            })

            const { structuredContent } = result
            expect(structuredContent).toEqual(
                expect.objectContaining({
                    tasks: expect.arrayContaining([
                        expect.objectContaining({
                            id: '8485093760',
                            deadlineDate: '2025-12-31',
                        }),
                    ]),
                }),
            )
            expect(structuredContent.tasks).toHaveLength(1)
        })

        it('should remove task deadline with "remove" string', async () => {
            const mockApiResponse: Task = createMockTask({
                id: '8485093761',
                content: 'Task without deadline',
                deadline: null,
                url: 'https://todoist.com/showTask?id=8485093761',
                addedAt: new Date('2025-08-13T22:09:56.123456Z'),
            })

            mockTodoistApi.updateTask.mockResolvedValue(mockApiResponse)

            const result = await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: '8485093761',
                            deadlineDate: 'remove',
                        },
                    ],
                },
                mockTodoistApi,
            )

            // Verify API was called to remove deadline (converts "remove" to null)
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093761', {
                deadlineDate: null,
            })

            const { structuredContent } = result
            expect(structuredContent.tasks).toHaveLength(1)
        })

        it('should remove task deadline with "no date" string', async () => {
            const mockApiResponse: Task = createMockTask({
                id: '8485093765',
                content: 'Task without deadline',
                deadline: null,
                url: 'https://todoist.com/showTask?id=8485093765',
                addedAt: new Date('2025-08-13T22:09:56.123456Z'),
            })

            mockTodoistApi.updateTask.mockResolvedValue(mockApiResponse)

            await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: '8485093765',
                            deadlineDate: 'no date',
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093765', {
                deadlineDate: null,
            })
        })
    })

    describe('updating due dates', () => {
        it('should remove task due date with "remove" string', async () => {
            const mockApiResponse: Task = createMockTask({
                id: '8485093762',
                content: 'Task without due date',
                due: null,
                url: 'https://todoist.com/showTask?id=8485093762',
                addedAt: new Date('2025-08-13T22:09:56.123456Z'),
            })

            mockTodoistApi.updateTask.mockResolvedValue(mockApiResponse)

            const result = await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: '8485093762',
                            dueString: 'remove',
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093762', {
                dueString: 'no date',
            })

            const { structuredContent } = result
            expect(structuredContent.tasks).toHaveLength(1)
            expect(structuredContent.tasks).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        id: '8485093762',
                        dueDate: undefined,
                        recurring: undefined,
                    }),
                ]),
            )
        })

        it('should remove task due date with null for backward compatibility', async () => {
            const mockApiResponse: Task = createMockTask({
                id: '8485093763',
                content: 'Task without due date',
                due: null,
                url: 'https://todoist.com/showTask?id=8485093763',
                addedAt: new Date('2025-08-13T22:09:56.123456Z'),
            })

            mockTodoistApi.updateTask.mockResolvedValue(mockApiResponse)

            await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: '8485093763',
                            dueString: null as unknown as string,
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093763', {
                dueString: 'no date',
            })
        })

        it('should remove task due date with "no date" string', async () => {
            const mockApiResponse: Task = createMockTask({
                id: '8485093764',
                content: 'Task without due date',
                due: null,
                url: 'https://todoist.com/showTask?id=8485093764',
                addedAt: new Date('2025-08-13T22:09:56.123456Z'),
            })

            mockTodoistApi.updateTask.mockResolvedValue(mockApiResponse)

            await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: '8485093764',
                            dueString: 'no date',
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093764', {
                dueString: 'no date',
            })
        })
    })

    describe('updating labels', () => {
        it('should update task labels', async () => {
            const mockApiResponse: Task = createMockTask({
                id: '8485093750',
                content: 'Task with updated labels',
                labels: ['work', 'important'],
                url: 'https://todoist.com/showTask?id=8485093750',
                addedAt: new Date('2025-08-13T22:09:56.123456Z'),
            })

            mockTodoistApi.updateTask.mockResolvedValue(mockApiResponse)

            const result = await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: '8485093750',
                            labels: ['work', 'important'],
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093750', {
                labels: ['work', 'important'],
            })

            // Verify structured content includes updated labels
            const { structuredContent } = result
            expect(structuredContent.tasks).toHaveLength(1)
            expect(structuredContent.tasks).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        labels: ['work', 'important'],
                    }),
                ]),
            )
        })

        it('should clear task labels with empty array', async () => {
            const mockApiResponse: Task = createMockTask({
                id: '8485093751',
                content: 'Task with cleared labels',
                labels: [],
                url: 'https://todoist.com/showTask?id=8485093751',
                addedAt: new Date('2025-08-13T22:09:56.123456Z'),
            })

            mockTodoistApi.updateTask.mockResolvedValue(mockApiResponse)

            await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: '8485093751',
                            labels: [],
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093751', {
                labels: [],
            })
        })

        it('should update task with labels along with other fields', async () => {
            const mockApiResponse: Task = createMockTask({
                id: '8485093752',
                content: 'Updated content',
                labels: ['personal', 'todo'],
                priority: 'p2',
                url: 'https://todoist.com/showTask?id=8485093752',
                addedAt: new Date('2025-08-13T22:09:56.123456Z'),
            })

            mockTodoistApi.updateTask.mockResolvedValue(mockApiResponse)

            await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: '8485093752',
                            content: 'Updated content',
                            labels: ['personal', 'todo'],
                            priority: 'p2',
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('8485093752', {
                content: 'Updated content',
                labels: ['personal', 'todo'],
                priority: convertPriorityToNumber('p2'),
            })
        })
    })

    describe('ignored duration updates', () => {
        it('keeps repeated task IDs separate when only one requested duration matches', async () => {
            mockTodoistApi.updateTask.mockResolvedValue(
                createMockTask({ id: 'same-task', duration: { amount: 60, unit: 'minute' } }),
            )

            const { structuredContent } = await updateTasks.execute(
                {
                    tasks: [
                        { id: 'same-task', duration: '2h' },
                        { id: 'same-task', duration: '60m' },
                        { id: 'same-task', duration: '60d' },
                    ],
                },
                mockTodoistApi,
            )

            expect(structuredContent.updatedTaskIds).toEqual(['same-task'])
            expect(structuredContent.tasks).toEqual([
                expect.objectContaining({ id: 'same-task', duration: '1h' }),
            ])
            expect(structuredContent.failures).toEqual([
                {
                    item: 'same-task',
                    code: 'DURATION_NOT_APPLIED',
                    error: expect.stringContaining('requested duration of 2h was not saved'),
                },
                {
                    item: 'same-task',
                    code: 'DURATION_NOT_APPLIED',
                    error: expect.stringContaining('requested duration of 60d was not saved'),
                },
            ])
            expect(structuredContent.appliedOperations).toMatchObject({
                updateCount: 1,
                failureCount: 2,
            })
            expect(structuredContent.notes).toBeUndefined()
            expect(mockTodoistApi.getUser).toHaveBeenCalledTimes(1)
        })

        it('preserves a successful move but does not count a redundant move as an edit', async () => {
            mockTodoistApi.getTasks.mockResolvedValue({
                results: [
                    createMockTask({ id: 'moved', projectId: 'source-project' }),
                    createMockTask({ id: 'redundant', projectId: 'target-project' }),
                ],
                nextCursor: null,
            })
            mockTodoistApi.moveTask.mockResolvedValue(
                createMockTask({ id: 'moved', projectId: 'target-project' }),
            )
            mockTodoistApi.updateTask.mockImplementation(async (id) =>
                createMockTask({
                    id,
                    projectId: 'target-project',
                    duration: { amount: 60, unit: 'minute' },
                }),
            )

            const { structuredContent } = await updateTasks.execute(
                {
                    tasks: [
                        { id: 'moved', projectId: 'target-project', duration: '2h' },
                        { id: 'redundant', projectId: 'target-project', duration: '2h' },
                    ],
                },
                mockTodoistApi,
            )

            expect(structuredContent.tasks).toEqual([
                expect.objectContaining({
                    id: 'moved',
                    projectId: 'target-project',
                    duration: '1h',
                }),
            ])
            expect(structuredContent.updatedTaskIds).toEqual(['moved'])
            expect(structuredContent.failures).toEqual([
                expect.objectContaining({ item: 'redundant', code: 'DURATION_NOT_APPLIED' }),
            ])
            expect(structuredContent.appliedOperations).toEqual({
                updateCount: 1,
                skippedCount: 0,
                failureCount: 1,
                redundantMovesSkipped: 1,
            })
            expect(structuredContent.notes).toEqual([
                expect.stringContaining('Task moved: the requested duration of 2h was not saved'),
            ])
            expect(mockTodoistApi.getUser).toHaveBeenCalledTimes(1)
        })
    })

    describe('error handling', () => {
        // The tool never throws for per-item problems — even a single failing task is
        // reported in the structured `failures` rather than rejecting the whole call.
        it('reports invalid duration format as a failure', async () => {
            await expectSingleFailure(
                { id: '8485093756', duration: 'invalid' },
                'Task 8485093756: Invalid duration format "invalid"',
            )
        })

        it('reports days mixed with hours as a failure', async () => {
            await expectSingleFailure(
                { id: '8485093757', duration: '1d2h' },
                'Task 8485093757: Invalid duration format "1d2h": Use format like "2h", "30m", "2h30m", "1.5h", or "3d" (days cannot be combined with hours or minutes)',
            )
        })

        it('reports multiple move parameters as a failure', async () => {
            await expectSingleFailure(
                { id: '8485093748', projectId: 'new-project', sectionId: 'new-section' },
                'Only one of projectId, sectionId, or parentId can be specified at a time. ' +
                    'The Todoist API requires exactly one destination for move operations.',
            )
        })

        it('reports all three move parameters as a failure', async () => {
            await expectSingleFailure(
                { id: '8485093748', projectId: 'p1', sectionId: 's1', parentId: 't1' },
                'Only one of projectId, sectionId, or parentId can be specified at a time',
            )
        })

        it.each([
            {
                error: 'API Error: Task not found',
                params: { id: 'non-existent-task', content: 'Updated content' },
            },
            {
                error: 'API Error: Invalid priority value',
                params: { id: '8485093748', content: 'Test task' },
            },
        ])('reports $error as a failure', async ({ error, params }) => {
            mockTodoistApi.updateTask.mockRejectedValue(new Error(error))
            await expectSingleFailure(params, error)
        })
    })

    describe('task organisation', () => {
        describe('organizing multiple tasks', () => {
            it('should move tasks sharing a destination in a single request', async () => {
                const sectionId = '6cfPqr9xgvmgW6J0'
                const mockResponses = [
                    createMockTask({ id: '6cPHJm59x4WhMwR4', content: 'First task', sectionId }),
                    createMockTask({ id: '6cPHJj2MV4HMj92W', content: 'Second task', sectionId }),
                ]

                mockTodoistApi.moveTasks.mockResolvedValue(mockResponses as Task[])

                const result = await updateTasks.execute(
                    {
                        tasks: [
                            { id: '6cPHJm59x4WhMwR4', sectionId },
                            { id: '6cPHJj2MV4HMj92W', sectionId },
                        ],
                    },
                    mockTodoistApi,
                )

                // One request carrying both moves, rather than two concurrent requests
                // contending on the same tree.
                expect(mockTodoistApi.moveTasks).toHaveBeenCalledTimes(1)
                expect(mockTodoistApi.moveTasks).toHaveBeenCalledWith(
                    ['6cPHJm59x4WhMwR4', '6cPHJj2MV4HMj92W'],
                    { sectionId },
                )
                expect(mockTodoistApi.moveTask).not.toHaveBeenCalled()
                expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()

                const { structuredContent } = result
                expect(structuredContent.tasks).toHaveLength(2)
                expect(structuredContent.updatedTaskIds).toEqual([
                    '6cPHJm59x4WhMwR4',
                    '6cPHJj2MV4HMj92W',
                ])
            })

            it('should move multiple tasks with different destinations', async () => {
                const { TASK_1, TASK_2, TASK_3 } = TEST_IDS
                const mockResponses = [
                    createMockTask({ id: TASK_1, content: 'Task 1', projectId: 'new-project-id' }),
                    createMockTask({ id: TASK_2, content: 'Task 2', sectionId: 'new-section-id' }),
                    createMockTask({ id: TASK_3, content: 'Task 3', parentId: 'parent-task-123' }),
                ]

                // Each task should be moved individually
                mockTodoistApi.moveTask
                    .mockResolvedValueOnce(mockResponses[0] as Task)
                    .mockResolvedValueOnce(mockResponses[1] as Task)
                    .mockResolvedValueOnce(mockResponses[2] as Task)

                const result = await updateTasks.execute(
                    {
                        tasks: [
                            { id: '8485093748', projectId: 'new-project-id' },
                            { id: '8485093749', sectionId: 'new-section-id' },
                            { id: '8485093750', parentId: 'parent-task-123' },
                        ],
                    },
                    mockTodoistApi,
                )

                // Verify API was called correctly - 3 individual move calls
                expect(mockTodoistApi.moveTask).toHaveBeenCalledTimes(3)
                expect(mockTodoistApi.moveTask).toHaveBeenNthCalledWith(1, '8485093748', {
                    projectId: 'new-project-id',
                })
                expect(mockTodoistApi.moveTask).toHaveBeenNthCalledWith(2, '8485093749', {
                    sectionId: 'new-section-id',
                })
                expect(mockTodoistApi.moveTask).toHaveBeenNthCalledWith(3, '8485093750', {
                    parentId: 'parent-task-123',
                })
                expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()

                const { structuredContent } = result
                expect(structuredContent.tasks).toHaveLength(3)
            })

            it('should handle single task organization', async () => {
                const mockTaskResponse: Task = createMockTask({
                    id: '8485093751',
                    content: 'Single task update',
                    sectionId: 'target-section',
                    url: 'https://todoist.com/showTask?id=8485093751',
                    addedAt: new Date('2025-08-13T22:09:59.123456Z'),
                })

                mockTodoistApi.moveTask.mockResolvedValue(mockTaskResponse)

                const result = await updateTasks.execute(
                    { tasks: [{ id: '8485093751', sectionId: 'target-section' }] },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.moveTask).toHaveBeenCalledTimes(1)
                expect(mockTodoistApi.moveTask).toHaveBeenCalledWith('8485093751', {
                    sectionId: 'target-section',
                })
                expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()

                const { structuredContent } = result
                expect(structuredContent).toEqual(
                    expect.objectContaining({
                        tasks: expect.arrayContaining([
                            expect.objectContaining({ id: '8485093751' }),
                        ]),
                    }),
                )
                expect(structuredContent.tasks).toHaveLength(1)
            })

            it('should handle complex reorganization scenario', async () => {
                // Simulate moving tasks to different destinations (one move param per task)
                const mockResponses: Task[] = [
                    createMockTask({
                        id: 'task-1',
                        content: 'Task moved to new project',
                        projectId: 'project-new',
                        url: 'https://todoist.com/showTask?id=task-1',
                        addedAt: new Date('2025-08-13T22:10:00.123456Z'),
                    }),
                    createMockTask({
                        id: 'task-2',
                        content: 'Task made into subtask',
                        parentId: 'task-1',
                        url: 'https://todoist.com/showTask?id=task-2',
                        addedAt: new Date('2025-08-13T22:10:01.123456Z'),
                    }),
                    createMockTask({
                        id: 'task-3',
                        content: 'Task moved to section',
                        sectionId: 'section-new',
                        url: 'https://todoist.com/showTask?id=task-3',
                        addedAt: new Date('2025-08-13T22:10:02.123456Z'),
                    }),
                ]

                // Each task should be moved individually
                mockTodoistApi.moveTask
                    .mockResolvedValueOnce(mockResponses[0] as Task)
                    .mockResolvedValueOnce(mockResponses[1] as Task)
                    .mockResolvedValueOnce(mockResponses[2] as Task)

                const result = await updateTasks.execute(
                    {
                        tasks: [
                            { id: 'task-1', projectId: 'project-new' },
                            { id: 'task-2', parentId: 'task-1' },
                            { id: 'task-3', sectionId: 'section-new' },
                        ],
                    },
                    mockTodoistApi,
                )

                // Verify API was called correctly - 3 individual move calls
                expect(mockTodoistApi.moveTask).toHaveBeenCalledTimes(3)
                expect(mockTodoistApi.moveTask).toHaveBeenNthCalledWith(1, 'task-1', {
                    projectId: 'project-new',
                })
                expect(mockTodoistApi.moveTask).toHaveBeenNthCalledWith(2, 'task-2', {
                    parentId: 'task-1',
                })
                expect(mockTodoistApi.moveTask).toHaveBeenNthCalledWith(3, 'task-3', {
                    sectionId: 'section-new',
                })
                expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()

                const { structuredContent } = result
                expect(structuredContent.tasks).toHaveLength(3)
            })
        })

        describe('partial updates', () => {
            it('should handle move operations with single parameters', async () => {
                const mockResponse: Task = createMockTask({
                    id: '8485093752',
                    content: 'Minimal update task',
                    projectId: 'new-project-only',
                    url: 'https://todoist.com/showTask?id=8485093752',
                    addedAt: new Date('2025-08-13T22:10:07.123456Z'),
                })

                mockTodoistApi.moveTask.mockResolvedValue(mockResponse)

                const result = await updateTasks.execute(
                    {
                        tasks: [
                            {
                                id: '8485093752',
                                projectId: 'new-project-only',
                                // Only updating projectId (move operation)
                            },
                        ],
                    },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.moveTask).toHaveBeenCalledWith('8485093752', {
                    projectId: 'new-project-only',
                })
                expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()

                const { structuredContent } = result
                expect(structuredContent).toEqual(
                    expect.objectContaining({
                        tasks: expect.arrayContaining([
                            expect.objectContaining({ id: '8485093752' }),
                        ]),
                    }),
                )
            })

            it('should handle empty updates (only id provided)', async () => {
                const result = await updateTasks.execute(
                    { tasks: [{ id: '8485093753' }] },
                    mockTodoistApi,
                )

                // No API calls should be made since no move parameters are provided
                expect(mockTodoistApi.moveTask).not.toHaveBeenCalled()
                expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()

                // Returns empty results since no moves were processed
                const { structuredContent } = result
                expect(structuredContent.tasks).toEqual([]) // Empty arrays are now kept as empty arrays
                expect(structuredContent.tasks).toHaveLength(0)
            })
        })

        describe('error handling', () => {
            // A move failure on the only task is reported in `failures`, not thrown.
            it('reports a task with multiple move parameters as a failure', async () => {
                await expectSingleFailure(
                    { id: 'task-1', projectId: 'new-project', sectionId: 'new-section' },
                    'Task task-1: Only one of projectId, sectionId, or parentId can be specified at a time',
                )
            })

            it('reports API errors for individual task moves as failures', async () => {
                mockTodoistApi.moveTask.mockRejectedValue(new Error('API Error: Task not found'))
                await expectSingleFailure(
                    { id: 'non-existent-task', projectId: 'some-project' },
                    'API Error: Task not found',
                )
            })

            it('reports validation errors as failures', async () => {
                mockTodoistApi.moveTask.mockRejectedValue(
                    new Error('API Error: Invalid section ID'),
                )
                await expectSingleFailure(
                    { id: 'task-1', sectionId: 'invalid-section-format' },
                    'API Error: Invalid section ID',
                )
            })

            it('reports permission errors as failures', async () => {
                mockTodoistApi.moveTask.mockRejectedValue(
                    new Error('API Error: Insufficient permissions to move task'),
                )
                await expectSingleFailure(
                    { id: 'restricted-task', projectId: 'restricted-project' },
                    'API Error: Insufficient permissions to move task',
                )
            })

            it('reports circular parent dependency errors as failures', async () => {
                mockTodoistApi.moveTask.mockRejectedValue(
                    new Error('API Error: Circular dependency detected'),
                )
                await expectSingleFailure(
                    { id: 'task-parent', parentId: 'task-child' },
                    'API Error: Circular dependency detected',
                )
            })
        })
    })

    describe('partial batch failures', () => {
        it('keeps successful updates when one task in the batch fails', async () => {
            const okTask = createMockTask({ id: 'ok-task', content: 'Updated ok' })
            mockTodoistApi.updateTask.mockResolvedValue(okTask)
            // The forbidden cross-workspace move shape the API rejects with 403.
            mockTodoistApi.moveTask.mockRejectedValue(
                createApiError({ status: 403, error: FORBIDDEN_MOVE, tag: 'FORBIDDEN' }),
            )

            const result = await updateTasks.execute(
                {
                    tasks: [
                        { id: 'ok-task', content: 'Updated ok' },
                        { id: 'bad-task', projectId: 'personal-project' },
                    ],
                },
                mockTodoistApi,
            )

            const { structuredContent } = result
            // The valid update is preserved instead of being discarded by the failure.
            expect(structuredContent.tasks).toHaveLength(1)
            expect(structuredContent.updatedTaskIds).toEqual(['ok-task'])

            // The failure is reported per-task, preserving the API's specific objection
            // instead of the SDK's generic HTTP status message.
            expect(structuredContent.failures).toHaveLength(1)
            expect(structuredContent.failures[0]?.item).toBe('bad-task')
            expect(structuredContent.failures[0]?.error).toContain(FORBIDDEN_MOVE)
            expect(structuredContent.appliedOperations).toEqual({
                updateCount: 1,
                skippedCount: 0,
                failureCount: 1,
                redundantMovesSkipped: 0,
            })
        })

        it('returns a structured result (does not throw) when every task fails', async () => {
            mockTodoistApi.moveTask.mockRejectedValue(
                createApiError({ status: 403, error: FORBIDDEN_MOVE }),
            )

            const result = await updateTasks.execute(
                {
                    tasks: [
                        { id: 'bad-1', projectId: 'personal-project' },
                        { id: 'bad-2', projectId: 'personal-project' },
                    ],
                },
                mockTodoistApi,
            )

            // A total failure is reported structurally, not thrown — so the per-item
            // reasons survive instead of being flattened into one opaque error.
            const { structuredContent } = result
            expect(structuredContent.tasks).toHaveLength(0)
            expect(structuredContent.updatedTaskIds).toEqual([])
            expect(structuredContent.failures).toHaveLength(2)
            expect(structuredContent.failures.map((f) => f.item)).toEqual(['bad-1', 'bad-2'])
            expect(structuredContent.appliedOperations).toEqual({
                updateCount: 0,
                skippedCount: 0,
                failureCount: 2,
                redundantMovesSkipped: 0,
            })
        })

        it('counts skipped (no-change) tasks separately from failures', async () => {
            const okTask = createMockTask({ id: 'ok-task', content: 'Updated ok' })
            mockTodoistApi.updateTask.mockResolvedValue(okTask)

            const result = await updateTasks.execute(
                {
                    tasks: [
                        { id: 'ok-task', content: 'Updated ok' },
                        { id: 'noop-task' }, // only id -> skipped, not a failure
                    ],
                },
                mockTodoistApi,
            )

            const { structuredContent } = result
            expect(structuredContent.tasks).toHaveLength(1)
            expect(structuredContent.failures).toHaveLength(0)
            expect(structuredContent.appliedOperations).toEqual({
                updateCount: 1,
                skippedCount: 1,
                failureCount: 0,
                redundantMovesSkipped: 0,
            })
        })

        it('does not throw when the batch is only skipped and failed tasks', async () => {
            // No task is actually updated: one is a no-op skip, the other fails. A skip is
            // a successful no-op, so this is NOT a total failure and must return normally
            // with the failure listed — rather than throwing a batch-wide error.
            mockTodoistApi.moveTask.mockRejectedValue(
                createApiError({ status: 403, error: FORBIDDEN_MOVE }),
            )

            const result = await updateTasks.execute(
                {
                    tasks: [
                        { id: 'noop-task' }, // only id -> skipped
                        { id: 'bad-task', projectId: 'personal-project' }, // move -> fails
                    ],
                },
                mockTodoistApi,
            )

            const { structuredContent } = result
            expect(structuredContent.tasks).toHaveLength(0)
            expect(structuredContent.failures).toHaveLength(1)
            expect(structuredContent.failures[0]?.item).toBe('bad-task')
            expect(structuredContent.appliedOperations).toEqual({
                updateCount: 0,
                skippedCount: 1,
                failureCount: 1,
                redundantMovesSkipped: 0,
            })
        })

        it('reports a partial outcome when the move succeeds but the field update fails', async () => {
            // Combined move + field update where the move succeeds but updateTask rejects.
            // The response must disclose the move because retrying the whole item could
            // otherwise apply the same operation twice.
            const movedTask = createMockTask({
                id: 'move-update-task',
                projectId: 'new-project-id',
            })
            mockTodoistApi.moveTask.mockResolvedValue(movedTask)
            mockTodoistApi.updateTask.mockRejectedValue(new Error('API Error: Invalid priority'))

            const result = await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: 'move-update-task',
                            projectId: 'new-project-id',
                            content: 'New content',
                        },
                    ],
                },
                mockTodoistApi,
            )

            const { structuredContent } = result
            expect(structuredContent.tasks).toEqual([
                expect.objectContaining({ id: 'move-update-task', projectId: 'new-project-id' }),
            ])
            expect(structuredContent.updatedTaskIds).toEqual(['move-update-task'])
            expect(structuredContent.failures).toHaveLength(1)
            expect(structuredContent.failures[0]?.item).toBe('move-update-task')
            expect(structuredContent.failures[0]?.error).toBe(
                'Move applied; field update failed: API Error: Invalid priority',
            )
            expect(structuredContent.failures[0]?.code).toBe('PARTIAL_MOVE_APPLIED')
            expect(structuredContent.appliedOperations).toEqual({
                updateCount: 1,
                skippedCount: 0,
                failureCount: 1,
                redundantMovesSkipped: 0,
            })
        })

        it('keeps every failure in the structured result', async () => {
            mockTodoistApi.updateTask.mockImplementation((id: string) => {
                if (id === 'ok-task') {
                    return Promise.resolve(createMockTask({ id: 'ok-task', content: 'ok' }))
                }
                return Promise.reject(new Error('API Error: boom'))
            })

            const result = await updateTasks.execute(
                {
                    tasks: [
                        { id: 'ok-task', content: 'ok' },
                        { id: 'bad-1', content: 'x' },
                        { id: 'bad-2', content: 'x' },
                        { id: 'bad-3', content: 'x' },
                        { id: 'bad-4', content: 'x' },
                    ],
                },
                mockTodoistApi,
            )

            const { structuredContent } = result
            expect(structuredContent.failures.map((failure) => failure.item)).toEqual([
                'bad-1',
                'bad-2',
                'bad-3',
                'bad-4',
            ])
            expect(structuredContent.appliedOperations).toEqual({
                updateCount: 1,
                skippedCount: 0,
                failureCount: 4,
                redundantMovesSkipped: 0,
            })
        })

        it('retries a transient 5xx response on a per-item call', async () => {
            // A per-item 503 must be retried (the registerTools wrapper no longer fires now
            // that we settle each task, and the SDK transport doesn't retry 5xx responses).
            // The first attempt fails with 503, the retry succeeds, so the task is reported
            // as updated rather than a permanent failure.
            vi.useFakeTimers()
            try {
                const okTask = createMockTask({ id: 'retry-task', projectId: 'new-project-id' })
                mockTodoistApi.moveTask
                    .mockRejectedValueOnce(
                        Object.assign(new Error('HTTP 503: Service Unavailable'), {
                            httpStatusCode: 503,
                        }),
                    )
                    .mockResolvedValueOnce(okTask)

                const promise = updateTasks.execute(
                    { tasks: [{ id: 'retry-task', projectId: 'new-project-id' }] },
                    mockTodoistApi,
                )
                await vi.runAllTimersAsync()
                const result = await promise

                expect(mockTodoistApi.moveTask).toHaveBeenCalledTimes(2)
                expect(result.structuredContent.tasks).toHaveLength(1)
                expect(result.structuredContent.failures).toHaveLength(0)
            } finally {
                vi.useRealTimers()
            }
        })

        it('retries a transient 5xx response while resolving an inbox move', async () => {
            vi.useFakeTimers()
            try {
                const movedTask = createMockTask({
                    id: 'inbox-retry-task',
                    projectId: TEST_IDS.PROJECT_INBOX,
                })
                mockTodoistApi.getUser.mockRejectedValueOnce(
                    Object.assign(new Error('HTTP 503: Service Unavailable'), {
                        httpStatusCode: 503,
                    }),
                )
                mockTodoistApi.moveTask.mockResolvedValue(movedTask)

                const promise = updateTasks.execute(
                    { tasks: [{ id: 'inbox-retry-task', projectId: 'inbox' }] },
                    mockTodoistApi,
                )
                await vi.runAllTimersAsync()
                const result = await promise

                expect(mockTodoistApi.getUser).toHaveBeenCalledTimes(2)
                expect(mockTodoistApi.moveTask).toHaveBeenCalledWith('inbox-retry-task', {
                    projectId: TEST_IDS.PROJECT_INBOX,
                })
                expect(result.structuredContent.failures).toHaveLength(0)
            } finally {
                vi.useRealTimers()
            }
        })
    })

    describe('isUncompletable parameter', () => {
        it('should pass isUncompletable parameter to SDK', async () => {
            // Mock API response - minimal mock just to prevent errors
            const mockUpdatedTask: Task = createMockTask({
                id: 'task123',
                content: 'Updated Header',
            })

            mockTodoistApi.updateTask.mockResolvedValueOnce(mockUpdatedTask)

            await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: 'task123',
                            isUncompletable: true,
                        },
                    ],
                },
                mockTodoistApi,
            )

            // Verify the parameter was passed to the SDK - this is the key test
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('task123', {
                isUncompletable: true,
            })
        })
    })

    describe('order parameter', () => {
        it('rejects a fractional order, which Todoist refuses as a child order', () => {
            const parse = (order: number) =>
                z.object(updateTasks.parameters).safeParse({ tasks: [{ id: 'task-1', order }] })

            expect(parse(1.5).success).toBe(false)
            expect(parse(2).success).toBe(true)
        })
    })

    describe('batch limits', () => {
        // The cap is enforced at both the MCP input boundary and in execute(), bounding
        // concurrent fan-out and the size of the failures response for direct callers too.
        const makeTasks = (count: number) =>
            Array.from({ length: count }, (_, i) => ({ id: `task-${i}`, content: 'x' }))

        it('accepts a batch at the cap (25)', () => {
            const result = z.object(updateTasks.parameters).safeParse({ tasks: makeTasks(25) })
            expect(result.success).toBe(true)
        })

        it('rejects a batch larger than the cap', () => {
            const result = z.object(updateTasks.parameters).safeParse({ tasks: makeTasks(26) })
            expect(result.success).toBe(false)
        })

        it('rejects an oversized batch when execute is called directly', async () => {
            await expect(
                updateTasks.execute({ tasks: makeTasks(26) }, mockTodoistApi),
            ).rejects.toThrow('Too big')
            expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()
        })
    })

    describe('redundant moves', () => {
        const TASK_ID = 'task-in-place'
        const PROJECT_ID = 'project-abc'

        /**
         * Makes the prefetch report `task` as the current state of its id. Joins `ids`
         * the way the SDK does, so a query the real SDK would reject fails here too.
         */
        function currentlyIs(task: Task) {
            mockTodoistApi.getTasks.mockImplementation(async (args) => {
                args?.ids?.join(',')
                return { results: [task], nextCursor: null }
            })
        }

        it('skips the move when the caller echoes back the current project', async () => {
            const task = createMockTask({
                id: TASK_ID,
                projectId: PROJECT_ID,
                sectionId: null,
                parentId: null,
            })
            currentlyIs(task)
            mockTodoistApi.updateTask.mockResolvedValue({ ...task, content: 'renamed' })

            const { structuredContent } = await updateTasks.execute(
                { tasks: [{ id: TASK_ID, projectId: PROJECT_ID, content: 'renamed' }] },
                mockTodoistApi,
            )

            expect(mockTodoistApi.moveTask).not.toHaveBeenCalled()
            expect(mockTodoistApi.moveTasks).not.toHaveBeenCalled()
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith(TASK_ID, { content: 'renamed' })
            expect(structuredContent.tasks).toHaveLength(1)
            expect(structuredContent.appliedOperations).toEqual({
                updateCount: 1,
                skippedCount: 0,
                failureCount: 0,
                redundantMovesSkipped: 1,
            })
        })

        it('writes nothing at all when the echoed project is the only change', async () => {
            currentlyIs(
                createMockTask({
                    id: TASK_ID,
                    projectId: PROJECT_ID,
                    sectionId: null,
                    parentId: null,
                }),
            )

            const { structuredContent } = await updateTasks.execute(
                { tasks: [{ id: TASK_ID, projectId: PROJECT_ID }] },
                mockTodoistApi,
            )

            expect(mockTodoistApi.moveTask).not.toHaveBeenCalled()
            expect(mockTodoistApi.moveTasks).not.toHaveBeenCalled()
            expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()
            expect(structuredContent.tasks).toHaveLength(0)
            expect(structuredContent.appliedOperations).toEqual({
                updateCount: 0,
                skippedCount: 1,
                failureCount: 0,
                redundantMovesSkipped: 1,
            })
        })

        // Whether a container change is a real move depends on the task's whole
        // position, not just the field named — a project move also lifts a task out of
        // its section and out from under its parent.
        it.each([
            {
                name: 'moves when the project matches but the task sits in a section',
                current: { sectionId: 'section-1' },
                request: { projectId: PROJECT_ID },
                move: { projectId: PROJECT_ID },
            },
            {
                name: 'moves when the project matches but the task has a parent',
                current: { parentId: 'parent-1' },
                request: { projectId: PROJECT_ID },
                move: { projectId: PROJECT_ID },
            },
            {
                name: 'skips an echoed section',
                current: { sectionId: 'section-1' },
                request: { sectionId: 'section-1' },
                move: undefined,
            },
            {
                name: 'skips an echoed parent',
                current: { parentId: 'parent-1' },
                request: { parentId: 'parent-1' },
                move: undefined,
            },
            {
                // Previously rejected outright as "only one of projectId, sectionId, or
                // parentId", so a full echo alongside a real change always failed.
                name: 'takes the real destination when an echoed project accompanies a section change',
                current: {},
                request: { projectId: PROJECT_ID, sectionId: 'section-2' },
                move: { sectionId: 'section-2' },
            },
            {
                name: 'skips a full echo of the project and section the task is in',
                current: { sectionId: 'section-1' },
                request: { projectId: PROJECT_ID, sectionId: 'section-1' },
                move: undefined,
            },
        ])('$name', async ({ current, request, move }) => {
            currentlyIs(
                createMockTask({
                    id: TASK_ID,
                    projectId: PROJECT_ID,
                    sectionId: null,
                    parentId: null,
                    ...current,
                }),
            )
            mockTodoistApi.moveTask.mockResolvedValue(createMockTask({ id: TASK_ID }))

            const { structuredContent } = await updateTasks.execute(
                { tasks: [{ id: TASK_ID, ...request }] },
                mockTodoistApi,
            )

            expect(structuredContent.failures).toHaveLength(0)
            if (move) {
                expect(mockTodoistApi.moveTask).toHaveBeenCalledWith(TASK_ID, move)
            } else {
                expect(mockTodoistApi.moveTask).not.toHaveBeenCalled()
                expect(mockTodoistApi.moveTasks).not.toHaveBeenCalled()
            }
        })

        it('applies field updates when every echoed container is unchanged', async () => {
            currentlyIs(
                createMockTask({ id: TASK_ID, projectId: PROJECT_ID, sectionId: 'section-1' }),
            )
            mockTodoistApi.updateTask.mockResolvedValue(createMockTask({ id: TASK_ID }))

            const { structuredContent } = await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: TASK_ID,
                            projectId: PROJECT_ID,
                            sectionId: 'section-1',
                            content: 'renamed',
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(structuredContent.failures).toHaveLength(0)
            expect(mockTodoistApi.moveTask).not.toHaveBeenCalled()
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith(TASK_ID, { content: 'renamed' })
        })

        it('reads current state once for the whole batch', async () => {
            mockTodoistApi.moveTasks.mockResolvedValue([
                createMockTask({ id: 'task-a', projectId: PROJECT_ID }),
                createMockTask({ id: 'task-b', projectId: PROJECT_ID }),
            ])

            await updateTasks.execute(
                {
                    tasks: [
                        { id: 'task-a', projectId: PROJECT_ID },
                        { id: 'task-b', projectId: PROJECT_ID },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getTasks).toHaveBeenCalledTimes(1)
            // An array: the SDK joins it, and throws on a pre-joined string.
            expect(mockTodoistApi.getTasks).toHaveBeenNthCalledWith(1, {
                ids: ['task-a', 'task-b'],
                limit: 25,
            })
        })

        it('does not read current state when no task is being moved', async () => {
            mockTodoistApi.updateTask.mockResolvedValue(createMockTask({ id: TASK_ID }))

            await updateTasks.execute(
                { tasks: [{ id: TASK_ID, content: 'renamed' }] },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getTasks).not.toHaveBeenCalled()
        })

        it('moves anyway when the state read fails', async () => {
            mockTodoistApi.getTasks.mockRejectedValue(new Error('boom'))
            mockTodoistApi.moveTask.mockResolvedValue(createMockTask({ id: TASK_ID }))

            const { structuredContent } = await updateTasks.execute(
                { tasks: [{ id: TASK_ID, projectId: PROJECT_ID }] },
                mockTodoistApi,
            )

            expect(mockTodoistApi.moveTask).toHaveBeenCalledWith(TASK_ID, {
                projectId: PROJECT_ID,
            })
            expect(structuredContent.failures).toHaveLength(0)
        })

        it('moves anyway when the task is missing from the state read', async () => {
            currentlyIs(createMockTask({ id: 'a-different-task', projectId: PROJECT_ID }))
            mockTodoistApi.moveTask.mockResolvedValue(createMockTask({ id: TASK_ID }))

            await updateTasks.execute(
                { tasks: [{ id: TASK_ID, projectId: PROJECT_ID }] },
                mockTodoistApi,
            )

            expect(mockTodoistApi.moveTask).toHaveBeenCalledWith(TASK_ID, {
                projectId: PROJECT_ID,
            })
        })
    })

    describe('batched moves', () => {
        const DESTINATION = 'project-target'
        const IDS = ['task-a', 'task-b', 'task-c']

        it('sends one request per destination, not per task', async () => {
            mockTodoistApi.moveTask.mockResolvedValue(createMockTask({ id: 'task-c' }))
            mockTodoistApi.moveTasks.mockResolvedValue([
                createMockTask({ id: 'task-a' }),
                createMockTask({ id: 'task-b' }),
            ])

            await updateTasks.execute(
                {
                    tasks: [
                        { id: 'task-a', projectId: DESTINATION },
                        { id: 'task-b', projectId: DESTINATION },
                        { id: 'task-c', projectId: 'somewhere-else' },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.moveTasks).toHaveBeenCalledTimes(1)
            expect(mockTodoistApi.moveTasks).toHaveBeenCalledWith(['task-a', 'task-b'], {
                projectId: DESTINATION,
            })
            // A lone move keeps the single-task endpoint.
            expect(mockTodoistApi.moveTask).toHaveBeenCalledTimes(1)
            expect(mockTodoistApi.moveTask).toHaveBeenCalledWith('task-c', {
                projectId: 'somewhere-else',
            })
        })

        it('reports only the tasks the batch failed to move', async () => {
            mockTodoistApi.moveTasks.mockRejectedValue({
                httpStatusCode: 429,
                responseData: {
                    error: 'Too many requests',
                    error_extra: { retry_after: 60 },
                },
            })
            mockTodoistApi.getTasks
                // Before the move, all three are elsewhere.
                .mockResolvedValueOnce({
                    results: IDS.map((id) => createMockTask({ id, projectId: 'original-project' })),
                    nextCursor: null,
                })
                // Two of the three commands landed before the batch reported a problem.
                .mockResolvedValueOnce({
                    results: [
                        createMockTask({ id: 'task-a', projectId: DESTINATION }),
                        createMockTask({ id: 'task-b', projectId: DESTINATION }),
                        createMockTask({ id: 'task-c', projectId: 'original-project' }),
                    ],
                    nextCursor: null,
                })

            const { structuredContent } = await updateTasks.execute(
                { tasks: IDS.map((id) => ({ id, projectId: DESTINATION })) },
                mockTodoistApi,
            )

            expect(structuredContent.updatedTaskIds).toEqual(['task-a', 'task-b'])
            expect(structuredContent.failures).toHaveLength(1)
            expect(structuredContent.failures[0]).toMatchObject({
                item: 'task-c',
                error: expect.stringContaining('Too many requests'),
                code: 'RATE_LIMITED',
                retryAfterSeconds: 60,
            })
        })

        it('does not apply field updates to a task whose move failed', async () => {
            mockTodoistApi.moveTasks.mockRejectedValue(
                createApiError({ status: 403, error: FORBIDDEN_MOVE, tag: 'FORBIDDEN' }),
            )
            mockTodoistApi.getTasks
                .mockResolvedValueOnce({
                    results: IDS.map((id) => createMockTask({ id, projectId: 'original-project' })),
                    nextCursor: null,
                })
                .mockResolvedValueOnce({
                    results: [
                        createMockTask({ id: 'task-a', projectId: DESTINATION }),
                        createMockTask({ id: 'task-b', projectId: 'original-project' }),
                        createMockTask({ id: 'task-c', projectId: 'original-project' }),
                    ],
                    nextCursor: null,
                })
            mockTodoistApi.updateTask.mockResolvedValue(
                createMockTask({ id: 'task-a', content: 'renamed' }),
            )

            const { structuredContent } = await updateTasks.execute(
                { tasks: IDS.map((id) => ({ id, projectId: DESTINATION, content: 'renamed' })) },
                mockTodoistApi,
            )

            // Only the task that actually moved gets its content applied.
            expect(mockTodoistApi.updateTask).toHaveBeenCalledTimes(1)
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('task-a', {
                content: 'renamed',
            })
            expect(structuredContent.updatedTaskIds).toEqual(['task-a'])
            expect(structuredContent.failures.map((failure) => failure.item)).toEqual([
                'task-b',
                'task-c',
            ])
        })

        it('reconciles every failed group from a single read', async () => {
            // Three destinations, two tasks each, all failing: reading per group would
            // cost three sequential reads on the error path.
            const ids = ['a1', 'a2', 'b1', 'b2', 'c1', 'c2']
            mockTodoistApi.moveTasks.mockRejectedValue(
                createApiError({ status: 403, error: FORBIDDEN_MOVE, tag: 'FORBIDDEN' }),
            )
            mockTodoistApi.getTasks.mockResolvedValue({
                results: ids.map((id) => createMockTask({ id, projectId: 'original-project' })),
                nextCursor: null,
            })

            const { structuredContent } = await updateTasks.execute(
                {
                    tasks: [
                        { id: 'a1', projectId: 'dest-a' },
                        { id: 'a2', projectId: 'dest-a' },
                        { id: 'b1', projectId: 'dest-b' },
                        { id: 'b2', projectId: 'dest-b' },
                        { id: 'c1', projectId: 'dest-c' },
                        { id: 'c2', projectId: 'dest-c' },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.moveTasks).toHaveBeenCalledTimes(3)
            // One prefetch plus one reconcile, regardless of how many groups failed.
            expect(mockTodoistApi.getTasks).toHaveBeenCalledTimes(2)
            expect(structuredContent.failures).toHaveLength(6)
        })

        it('keeps outcomes separate when the same task id appears twice', async () => {
            // The schema permits a repeated id. Keying results by id would let the
            // second entry's outcome overwrite the first's.
            mockTodoistApi.moveTask.mockImplementation(
                async (id: string, args: { projectId?: string }) => {
                    if (args.projectId === 'project-b') {
                        throw new Error('API Error: cannot move to B')
                    }
                    return createMockTask({ id, projectId: args.projectId }) as Task
                },
            )

            const { structuredContent } = await updateTasks.execute(
                {
                    tasks: [
                        { id: 'x', projectId: 'project-a' },
                        { id: 'x', projectId: 'project-b' },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.moveTask).toHaveBeenCalledTimes(2)
            // The successful move is reported as a success, not tarred with the failure
            // of the other entry for the same id.
            expect(structuredContent.updatedTaskIds).toEqual(['x'])
            expect(structuredContent.failures).toHaveLength(1)
            expect(structuredContent.failures[0]?.error).toContain('cannot move to B')
            expect(structuredContent.appliedOperations).toEqual({
                updateCount: 1,
                skippedCount: 0,
                failureCount: 1,
                redundantMovesSkipped: 0,
            })
        })

        it.each([
            { readDelay: 30, expectedDelay: 60 },
            { readDelay: 90, expectedDelay: 90 },
        ])(
            'keeps the longest delay when move and reconciliation fail: $readDelay',
            async ({ readDelay, expectedDelay }) => {
                mockTodoistApi.moveTasks.mockRejectedValue({
                    httpStatusCode: 429,
                    responseData: { error: 'Move rate limited', retry_after: 60 },
                })
                mockTodoistApi.getTasks.mockRejectedValue({
                    httpStatusCode: 429,
                    responseData: { retry_after: readDelay },
                })

                const { structuredContent } = await updateTasks.execute(
                    { tasks: IDS.map((id) => ({ id, projectId: DESTINATION })) },
                    mockTodoistApi,
                )

                expect(structuredContent.tasks).toHaveLength(0)
                expect(structuredContent.failures).toHaveLength(3)
                expect(structuredContent.failures).toEqual(
                    IDS.map((item) => ({
                        item,
                        error: expect.stringContaining('Move rate limited'),
                        code: 'RATE_LIMITED',
                        retryAfterSeconds: expectedDelay,
                    })),
                )
            },
        )

        it('keeps a reconciliation read rate limit without losing confirmed moves', async () => {
            mockTodoistApi.moveTasks.mockResolvedValue([
                createMockTask({ id: 'task-a', projectId: DESTINATION }),
                createMockTask({ id: 'task-b', projectId: DESTINATION }),
            ])
            mockTodoistApi.getTasks
                .mockResolvedValueOnce({
                    results: IDS.map((id) => createMockTask({ id, projectId: 'original-project' })),
                    nextCursor: null,
                })
                .mockRejectedValueOnce({
                    httpStatusCode: 429,
                    responseData: { error_extra: { retry_after: 90 } },
                })

            const { structuredContent } = await updateTasks.execute(
                { tasks: IDS.map((id) => ({ id, projectId: DESTINATION })) },
                mockTodoistApi,
            )

            expect(structuredContent.updatedTaskIds).toEqual(['task-a', 'task-b'])
            expect(structuredContent.failures).toEqual([
                {
                    item: 'task-c',
                    error: expect.stringContaining('not returned by the move'),
                    code: 'RATE_LIMITED',
                    retryAfterSeconds: 90,
                },
            ])
        })

        it('checks rather than assumes when the response omits a task', async () => {
            mockTodoistApi.moveTasks.mockResolvedValue([
                createMockTask({ id: 'task-a', projectId: DESTINATION }),
                createMockTask({ id: 'task-b', projectId: DESTINATION }),
            ])
            mockTodoistApi.getTasks.mockResolvedValue({
                results: [createMockTask({ id: 'task-c', projectId: 'original-project' })],
                nextCursor: null,
            })

            const { structuredContent } = await updateTasks.execute(
                { tasks: IDS.map((id) => ({ id, projectId: DESTINATION })) },
                mockTodoistApi,
            )

            expect(structuredContent.updatedTaskIds).toEqual(['task-a', 'task-b'])
            expect(structuredContent.failures).toHaveLength(1)
            expect(structuredContent.failures[0]?.item).toBe('task-c')
            expect(structuredContent.failures[0]?.error).toContain('not returned by the move')
        })

        it('reports a partial outcome when a batched move lands but its field update fails', async () => {
            mockTodoistApi.moveTasks.mockResolvedValue([
                createMockTask({ id: 'task-a', projectId: DESTINATION }),
                createMockTask({ id: 'task-b', projectId: DESTINATION }),
            ])
            mockTodoistApi.updateTask
                .mockResolvedValueOnce(createMockTask({ id: 'task-a', content: 'renamed a' }))
                .mockRejectedValueOnce(
                    Object.assign(new Error('Too many requests'), {
                        httpStatusCode: 429,
                        responseData: { error_extra: { retry_after: 60 } },
                    }),
                )

            const { structuredContent } = await updateTasks.execute(
                {
                    tasks: [
                        { id: 'task-a', projectId: DESTINATION, content: 'renamed a' },
                        { id: 'task-b', projectId: DESTINATION, content: 'renamed b' },
                    ],
                },
                mockTodoistApi,
            )

            expect(structuredContent.updatedTaskIds).toEqual(['task-a', 'task-b'])
            expect(structuredContent.failures).toHaveLength(1)
            expect(structuredContent.failures[0]?.item).toBe('task-b')
            expect(structuredContent.failures[0]?.code).toBe('PARTIAL_MOVE_APPLIED')
            expect(structuredContent.failures[0]?.retryAfterSeconds).toBe(60)
            expect(structuredContent.failures[0]?.error).toContain('Move applied')
        })

        it('sends one command per task when an id is repeated for one destination', async () => {
            mockTodoistApi.moveTasks.mockResolvedValue([
                createMockTask({ id: 'x', projectId: DESTINATION }),
            ])

            const { structuredContent } = await updateTasks.execute(
                {
                    tasks: [
                        { id: 'x', projectId: DESTINATION },
                        { id: 'x', projectId: DESTINATION },
                    ],
                },
                mockTodoistApi,
            )

            // Two moves of one task in a single request is the tree contention this
            // batching exists to avoid, and the second is a no-op regardless.
            expect(mockTodoistApi.moveTasks).toHaveBeenCalledWith(['x'], {
                projectId: DESTINATION,
            })
            // Both entries asked for the same end state, so both are satisfied.
            expect(structuredContent.failures).toHaveLength(0)
            expect(structuredContent.tasks).toHaveLength(2)
        })

        it('resolves the inbox once for the whole batch', async () => {
            const inboxProjectId = createMockUser().inboxProjectId
            mockTodoistApi.moveTasks.mockResolvedValue([
                createMockTask({ id: 'task-a', projectId: inboxProjectId }),
                createMockTask({ id: 'task-b', projectId: inboxProjectId }),
                createMockTask({ id: 'task-c', projectId: inboxProjectId }),
            ])

            await updateTasks.execute(
                { tasks: IDS.map((id) => ({ id, projectId: 'inbox' })) },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getUser).toHaveBeenCalledTimes(1)
            expect(mockTodoistApi.moveTasks).toHaveBeenCalledWith(IDS, {
                projectId: inboxProjectId,
            })
        })

        it('fails only the inbox-bound tasks when the inbox lookup fails', async () => {
            mockTodoistApi.getUser.mockRejectedValue(new Error('API Error: user unavailable'))
            mockTodoistApi.updateTask.mockResolvedValue(
                createMockTask({ id: 'task-b', content: 'renamed' }),
            )

            const { structuredContent } = await updateTasks.execute(
                {
                    tasks: [
                        { id: 'task-a', projectId: 'inbox' },
                        { id: 'task-b', content: 'renamed' },
                    ],
                },
                mockTodoistApi,
            )

            expect(structuredContent.updatedTaskIds).toEqual(['task-b'])
            expect(structuredContent.failures).toHaveLength(1)
            expect(structuredContent.failures[0]?.item).toBe('task-a')
        })
    })

    describe('request concurrency', () => {
        /**
         * Instruments the write methods to record when each call starts and ends, and
         * how many were ever in flight at once. One helper for both questions: the
         * limits and the ordering are the same behaviour observed two ways.
         */
        function instrumentWrites() {
            const order: string[] = []
            const peak: Record<string, number> = {}
            const active: Record<string, number> = {}

            const instrument = (label: string, method: keyof TodoistApi, delayMs: number) => {
                const mock = mockTodoistApi[method] as unknown as ReturnType<typeof vi.fn>
                mock.mockImplementation(async (id: string) => {
                    order.push(`${label}-start:${id}`)
                    active[label] = (active[label] ?? 0) + 1
                    peak[label] = Math.max(peak[label] ?? 0, active[label])
                    await new Promise((resolve) => setTimeout(resolve, delayMs))
                    active[label] -= 1
                    order.push(`${label}-end:${id}`)
                    return createMockTask({ id })
                })
            }

            // Moves are slow enough that anything overlapping them is unambiguous.
            instrument('move', 'moveTask', 20)
            instrument('update', 'updateTask', 0)

            return { order, peak }
        }

        const movesTo = (...destinations: string[]) =>
            destinations.map((projectId, index) => ({ id: `m${index}`, projectId }))

        it('never has more than one move in flight', async () => {
            const { peak } = instrumentWrites()

            await updateTasks.execute(
                { tasks: movesTo('project-a', 'project-b', 'project-c', 'project-d') },
                mockTodoistApi,
            )

            expect(mockTodoistApi.moveTask).toHaveBeenCalledTimes(4)
            expect(peak.move).toBe(ConcurrencyLimits.TASK_MOVES)
        })

        it('bounds concurrent field updates', async () => {
            const { peak } = instrumentWrites()

            await updateTasks.execute(
                {
                    tasks: Array.from({ length: 10 }, (_, index) => ({
                        id: `task-${index}`,
                        content: 'renamed',
                    })),
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).toHaveBeenCalledTimes(10)
            expect(peak.update).toBe(ConcurrencyLimits.WRITES)
        })

        it('does not hold a field-only update behind serialised moves', async () => {
            const { order } = instrumentWrites()

            await updateTasks.execute(
                {
                    tasks: [
                        ...movesTo('project-1', 'project-2'),
                        { id: 'solo', content: 'renamed' },
                    ],
                },
                mockTodoistApi,
            )

            // Field updates use a separate lane and never contend with moves, so a task
            // with nothing to move must not wait for the move queue to drain.
            expect(order.indexOf('update-start:solo')).toBeLessThan(order.indexOf('move-end:m0'))
        })

        it('starts a moved task’s field update before later moves finish', async () => {
            const { order } = instrumentWrites()

            await updateTasks.execute(
                {
                    tasks: [
                        { id: 'm0', projectId: 'project-1', content: 'a' },
                        { id: 'm1', projectId: 'project-2', content: 'b' },
                    ],
                },
                mockTodoistApi,
            )

            // Each task keeps move-before-update...
            expect(order.indexOf('update-start:m0')).toBeGreaterThan(order.indexOf('move-end:m0'))
            // ...but its update overlaps the next task's move rather than waiting for it.
            expect(order.indexOf('update-start:m0')).toBeLessThan(order.indexOf('move-end:m1'))
        })
    })

    describe('recurrence guard (todoist/Issues#21505)', () => {
        const recurringTask = createMockTask({
            id: 'recurring-1',
            due: {
                date: '2026-10-29',
                datetime: '2026-10-29T09:00:00',
                string: 'every day at 9:00',
                isRecurring: true,
                lang: 'en',
                timezone: null,
            },
        })
        const oneTimeTask = createMockTask({
            id: 'one-time-1',
            due: {
                date: '2026-10-29',
                string: 'Oct 29',
                isRecurring: false,
                lang: 'en',
                timezone: null,
            },
        })

        it('refuses a dueString that would wipe a recurrence, and still updates the rest', async () => {
            mockTodoistApi.getTasks.mockResolvedValue({
                results: [recurringTask, oneTimeTask],
                nextCursor: null,
            })
            mockTodoistApi.updateTask.mockResolvedValue(oneTimeTask)

            // The exact call the Time Block automation makes.
            const { structuredContent } = await updateTasks.execute(
                {
                    tasks: [
                        { id: 'recurring-1', dueString: 'today at 10:00', duration: '15m' },
                        { id: 'one-time-1', dueString: 'today at 11:00', duration: '15m' },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getTasks).toHaveBeenCalledWith({
                ids: ['recurring-1', 'one-time-1'],
                limit: 25,
            })
            expect(mockTodoistApi.updateTask).toHaveBeenCalledTimes(1)
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('one-time-1', {
                dueString: 'today at 11:00',
                duration: 15,
                durationUnit: 'minute',
            })
            expect(structuredContent.updatedTaskIds).toEqual(['one-time-1'])
            expect(structuredContent.failures).toHaveLength(1)
            expect(structuredContent.failures[0]?.item).toBe('recurring-1')
            expect(structuredContent.failures[0]?.error).toContain('every day at 9:00')
            expect(structuredContent.failures[0]?.error).toContain(ToolNames.RESCHEDULE_TASKS)
            expect(structuredContent.failures[0]?.error).toContain('replaceRecurrence: true')
        })

        it.each([
            { field: 'projectId', value: 'project-other' },
            { field: 'sectionId', value: 'section-other' },
            { field: 'parentId', value: 'parent-other' },
        ])(
            'does not move a refused task that also asks for a $field change',
            async ({ field, value }) => {
                mockTodoistApi.getTasks.mockResolvedValue({
                    results: [recurringTask],
                    nextCursor: null,
                })

                const { structuredContent } = await updateTasks.execute(
                    { tasks: [{ id: 'recurring-1', dueString: 'today at 10:00', [field]: value }] },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.moveTask).not.toHaveBeenCalled()
                expect(mockTodoistApi.moveTasks).not.toHaveBeenCalled()
                expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()
                expect(structuredContent.failures).toEqual([
                    expect.objectContaining({ item: 'recurring-1' }),
                ])
            },
        )

        it('replaces the recurrence when replaceRecurrence is true', async () => {
            mockTodoistApi.updateTask.mockResolvedValue(recurringTask)

            const { structuredContent } = await updateTasks.execute(
                {
                    tasks: [
                        { id: 'recurring-1', dueString: 'every monday', replaceRecurrence: true },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getTasks).not.toHaveBeenCalled()
            // The flag is a local guard, never an API field.
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('recurring-1', {
                dueString: 'every monday',
            })
            expect(structuredContent.failures).toEqual([])
        })

        it('lets "remove" clear a recurring due date without a read', async () => {
            mockTodoistApi.updateTask.mockResolvedValue(recurringTask)

            await updateTasks.execute(
                { tasks: [{ id: 'recurring-1', dueString: 'remove' }] },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getTasks).not.toHaveBeenCalled()
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('recurring-1', {
                dueString: 'no date',
            })
        })

        it('does not guard a duration-only update', async () => {
            mockTodoistApi.updateTask.mockResolvedValue(recurringTask)

            await updateTasks.execute(
                { tasks: [{ id: 'recurring-1', duration: '15m' }] },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getTasks).not.toHaveBeenCalled()
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('recurring-1', {
                duration: 15,
                durationUnit: 'minute',
            })
        })

        it('fails closed when the due date cannot be checked', async () => {
            mockTodoistApi.getTasks.mockRejectedValue(new Error('boom'))
            mockTodoistApi.updateTask.mockResolvedValue(recurringTask)

            const { structuredContent } = await updateTasks.execute(
                {
                    tasks: [
                        { id: 'recurring-1', dueString: 'today at 10:00' },
                        { id: 'other', content: 'renamed' },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).toHaveBeenCalledTimes(1)
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('other', {
                content: 'renamed',
            })
            expect(structuredContent.failures).toEqual([
                expect.objectContaining({
                    item: 'recurring-1',
                    error: expect.stringContaining('could not check whether the task is recurring'),
                }),
            ])
        })

        it('treats replaceRecurrence alone as no change', async () => {
            const { structuredContent } = await updateTasks.execute(
                { tasks: [{ id: 'recurring-1', replaceRecurrence: true }] },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()
            expect(structuredContent.appliedOperations.skippedCount).toBe(1)
        })
    })
})
