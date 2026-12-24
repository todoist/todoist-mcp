import { getToolOutput } from '@todoist/mcp-core'
import type { SyncResponse, TodoistApi } from '@todoist/sdk'
import { type Mocked, type MockedFunction, vi } from 'vitest'
import { z } from 'zod'
import {
    createMockDue,
    createMockTask,
    createMockUser,
    TEST_ERRORS,
    TEST_IDS,
    LISTED_DESCRIPTION_NOTE,
} from '../utils/test-helpers.js'
import { ToolNames } from '../utils/tool-names.js'
import { resolveUserNameToId } from '../utils/user-resolver.js'
import { findTasksByDate } from './find-tasks-by-date.js'

// Mock user resolver
vi.mock('../utils/user-resolver', () => ({
    resolveUserNameToId: vi.fn(),
    SELF_USER_KEYWORD: 'me',
}))

const mockResolveUserNameToId = resolveUserNameToId as MockedFunction<typeof resolveUserNameToId>

const mockTodoistApi = {
    getUser: vi.fn(),
    getTasksByFilter: vi.fn(),
    sync: vi.fn(),
} as unknown as Mocked<TodoistApi>
const mockGetTasksByFilter = mockTodoistApi.getTasksByFilter

// Mock the Todoist User
const mockTodoistUser = createMockUser()

// Mock date-fns functions to make tests deterministic
// Use local date parsing/formatting to match the production code's timezone-aware behavior
vi.mock('date-fns', () => ({
    addDays: vi.fn((date: string | Date, amount: number) => {
        const d = typeof date === 'string' ? new Date(`${date}T00:00:00`) : new Date(date)
        d.setDate(d.getDate() + amount)
        return d
    }),
    formatISO: vi.fn((date: string | Date, options?: { representation?: string }) => {
        if (typeof date === 'string') {
            return date // Return string dates as-is
        }
        if (options?.representation === 'date') {
            const year = date.getFullYear()
            const month = String(date.getMonth() + 1).padStart(2, '0')
            const day = String(date.getDate()).padStart(2, '0')
            return `${year}-${month}-${day}`
        }
        return date.toISOString()
    }),
}))

const { FIND_TASKS_BY_DATE } = ToolNames

describe(`${FIND_TASKS_BY_DATE} tool`, () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mockTodoistApi.getUser.mockResolvedValue(mockTodoistUser)
        mockTodoistApi.sync.mockResolvedValue({ user: mockTodoistUser } as unknown as SyncResponse)

        // Mock current date to make tests deterministic
        vi.spyOn(Date, 'now').mockReturnValue(new Date('2025-08-15T10:00:00Z').getTime())
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    describe('listing tasks by date range', () => {
        it("takes a day's start timestamp in startDate as its date", async () => {
            mockGetTasksByFilter.mockResolvedValue({ results: [], nextCursor: null })
            const parameters = z.object(findTasksByDate.parameters)

            const args = parameters.parse({ startDate: '2025-08-20T00:00:00Z', daysCount: 1 })
            await findTasksByDate.execute(args, mockTodoistApi)

            expect(mockGetTasksByFilter).toHaveBeenCalledWith(
                expect.objectContaining({
                    query: '(due after: 2025-08-20 | due: 2025-08-20) & due before: 2025-08-21 & !assigned to: others',
                }),
            )
            expect(parameters.parse({ startDate: 'today' }).startDate).toBe('today')
            for (const startDate of [
                '2025-08-20T15:00:00Z',
                '2025-02-29T00:00:00Z',
                '2025-08-20Tnoon',
            ]) {
                expect(parameters.safeParse({ startDate }).success).toBe(false)
            }
        })

        it('only returns tasks for the startDate when daysCount is 1', async () => {
            const mockTasks = [
                createMockTask({
                    content: 'Task for specific date',
                    due: createMockDue('2025-08-20'),
                }),
            ]
            const mockResponse = { results: mockTasks, nextCursor: null }
            mockGetTasksByFilter.mockResolvedValue(mockResponse)

            const result = await findTasksByDate.execute(
                { startDate: '2025-08-20', limit: 50, daysCount: 1 },
                mockTodoistApi,
            )

            // Verify the query uses daysCount=1 by checking the end date calculation
            expect(mockGetTasksByFilter).toHaveBeenCalledWith({
                query: '(due after: 2025-08-20 | due: 2025-08-20) & due before: 2025-08-21 & !assigned to: others',
                cursor: null,
                limit: 200,
            })

            expect(result.structuredContent.tasks).toMatchObject([
                { content: 'Task for specific date', dueDate: '2025-08-20' },
            ])
        })

        it('should get tasks for today when startDate is "today" with daysCount=1 (includes overdue)', async () => {
            const mockTasks = [
                createMockTask({ content: 'Today task', due: createMockDue('2025-08-15') }),
            ]
            const mockResponse = { results: mockTasks, nextCursor: null }
            mockGetTasksByFilter.mockResolvedValue(mockResponse)

            const result = await findTasksByDate.execute(
                { startDate: 'today', limit: 50, daysCount: 1 },
                mockTodoistApi,
            )

            expect(mockGetTasksByFilter).toHaveBeenCalledWith({
                query: '(today | overdue) & !assigned to: others',
                cursor: null,
                limit: 200,
            })
            expect(result.structuredContent.tasks).toMatchObject([
                { content: 'Today task', dueDate: '2025-08-15' },
            ])
        })

        it('should get tasks for today + multi-day range when daysCount > 1 (includes overdue)', async () => {
            const mockTasks = [
                createMockTask({ content: 'Today task', due: createMockDue('2025-08-15') }),
            ]
            const mockResponse = { results: mockTasks, nextCursor: null }
            mockGetTasksByFilter.mockResolvedValue(mockResponse)

            const result = await findTasksByDate.execute(
                { startDate: 'today', limit: 50, daysCount: 7 },
                mockTodoistApi,
            )

            // With daysCount > 1, should build a date-range query instead of simple '(today | overdue)'
            expect(mockGetTasksByFilter).toHaveBeenCalledWith({
                query: expect.stringContaining('due before:'),
                cursor: null,
                limit: 200,
            })

            // Verify it includes overdue by default
            const call = mockGetTasksByFilter.mock.calls[0]?.[0]
            expect(call?.query).toContain('overdue')

            expect(result.structuredContent.tasks).toMatchObject([
                { content: 'Today task', dueDate: '2025-08-15' },
            ])
        })

        it('should exclude overdue for today + multi-day range when exclude-overdue', async () => {
            const mockTasks = [
                createMockTask({ content: 'Today task', due: createMockDue('2025-08-15') }),
            ]
            const mockResponse = { results: mockTasks, nextCursor: null }
            mockGetTasksByFilter.mockResolvedValue(mockResponse)

            const result = await findTasksByDate.execute(
                {
                    startDate: 'today',
                    limit: 50,
                    daysCount: 7,
                    overdueOption: 'exclude-overdue',
                },
                mockTodoistApi,
            )

            // With exclude-overdue, should not include overdue in query
            const call = mockGetTasksByFilter.mock.calls[0]?.[0]
            expect(call?.query).toContain('due before:')
            expect(call?.query).not.toContain('overdue')

            expect(result.structuredContent.tasks).toMatchObject([
                { content: 'Today task', dueDate: '2025-08-15' },
            ])
        })

        it('should read every page of a range spanning several days', async () => {
            const tasks = [
                createMockTask({ id: TEST_IDS.TASK_2, due: createMockDue('2025-08-20') }),
                createMockTask({ id: TEST_IDS.TASK_3, due: createMockDue('2025-08-21') }),
            ]
            mockGetTasksByFilter
                .mockResolvedValueOnce({ results: tasks.slice(0, 1), nextCursor: 'api-page-2' })
                .mockResolvedValueOnce({ results: tasks.slice(1), nextCursor: null })

            const result = await findTasksByDate.execute(
                { startDate: '2025-08-20', daysCount: 3, limit: 20 },
                mockTodoistApi,
            )

            expect(mockGetTasksByFilter).toHaveBeenLastCalledWith({
                query: expect.stringContaining('2025-08-20'),
                cursor: 'api-page-2',
                limit: 200,
            })
            expect(result.structuredContent.tasks.map((task) => task.id)).toEqual([
                TEST_IDS.TASK_2,
                TEST_IDS.TASK_3,
            ])
            expect(result.structuredContent.hasMore).toBe(false)
        })
    })

    describe('long descriptions', () => {
        it('should replace a long description with a preview, and say so once', async () => {
            mockGetTasksByFilter.mockResolvedValue({
                results: [
                    createMockTask({ id: '1', description: 'a'.repeat(200) + 'b'.repeat(1801) }),
                    createMockTask({ id: '2', description: 'Short note' }),
                ],
                nextCursor: null,
            })

            const result = await findTasksByDate.execute(
                { startDate: '2025-08-20', limit: 50, daysCount: 1 },
                mockTodoistApi,
            )

            expect(result.structuredContent.tasks).toEqual([
                expect.objectContaining({
                    id: '1',
                    descriptionPreview: `${'a'.repeat(199)}…`,
                }),
                expect.objectContaining({ id: '2', description: 'Short note' }),
            ])
            expect(result.structuredContent.tasks?.[0]).not.toHaveProperty('description')
            expect(result.structuredContent.notes).toEqual([LISTED_DESCRIPTION_NOTE])
            // The server sends only the fields the output schema declares.
            expect(
                getToolOutput(result, { outputSchema: z.object(findTasksByDate.outputSchema) })
                    .structuredContent,
            ).toEqual(result.structuredContent)
        })

        it('should add no note when no description is cut', async () => {
            mockGetTasksByFilter.mockResolvedValue({
                results: [createMockTask({ id: '1', description: 'a'.repeat(200) })],
                nextCursor: null,
            })

            const result = await findTasksByDate.execute(
                { startDate: '2025-08-20', limit: 50, daysCount: 1 },
                mockTodoistApi,
            )

            expect(result.structuredContent.tasks[0]?.description).toBe('a'.repeat(200))
            expect(result.structuredContent.notes).toBeUndefined()
        })
    })

    describe('end of a date range', () => {
        it.each([
            {
                name: 'a three-day range',
                startDate: '2025-08-20',
                daysCount: 3,
                dayAfter: '2025-08-23',
            },
            {
                name: 'a range across the end of a month',
                startDate: '2025-08-30',
                daysCount: 3,
                dayAfter: '2025-09-02',
            },
            {
                name: 'a single day',
                startDate: '2025-08-20',
                daysCount: 1,
                dayAfter: '2025-08-21',
            },
        ])(
            'stops the query after the last day for $name',
            async ({ startDate, daysCount, dayAfter }) => {
                mockGetTasksByFilter.mockResolvedValue({ results: [], nextCursor: null })

                await findTasksByDate.execute({ startDate, daysCount, limit: 50 }, mockTodoistApi)

                // The query stops before the day after the range, which it leaves out.
                expect(mockGetTasksByFilter).toHaveBeenCalledWith(
                    expect.objectContaining({
                        query: expect.stringContaining(`due before: ${dayAfter}`),
                    }),
                )
            },
        )
    })

    describe('pagination and limits', () => {
        it.each(['', '   ', '0'])('should omit first-page cursor sentinel %j', async (cursor) => {
            mockGetTasksByFilter.mockResolvedValue({ results: [], nextCursor: null })

            await findTasksByDate.execute(
                { startDate: 'today', limit: 10, daysCount: 1, cursor },
                mockTodoistApi,
            )

            expect(mockGetTasksByFilter).toHaveBeenCalledWith(
                expect.objectContaining({ cursor: null }),
            )
        })
    })

    describe('edge cases', () => {
        it.each([
            { name: 'empty results', daysCount: 1 },
            { name: 'maximum daysCount', daysCount: 30 },
            { name: 'minimum daysCount', daysCount: 1 },
        ])('should handle $name', async ({ daysCount }) => {
            const mockResponse = { results: [], nextCursor: null }
            mockGetTasksByFilter.mockResolvedValue(mockResponse)

            const startDate = daysCount === 7 ? 'today' : '2025-08-15'
            const result = await findTasksByDate.execute(
                { startDate, limit: 50, daysCount },
                mockTodoistApi,
            )

            expect(mockGetTasksByFilter).toHaveBeenCalledTimes(1)
            expect(result.structuredContent).toMatchObject({ tasks: [], hasMore: false })
        })
    })

    describe('label filtering', () => {
        it.each([
            {
                name: 'single label with OR operator',
                params: {
                    startDate: 'today',
                    daysCount: 1,
                    limit: 50,
                    labels: ['work'],
                },
                expectedQueryPattern: '(today | overdue) & ((@work)) & !assigned to: others', // Will be combined with date query
            },
            {
                name: 'multiple labels with AND operator',
                params: {
                    startDate: 'today',
                    daysCount: 1,
                    limit: 50,
                    labels: ['work', 'urgent'],
                    labelsOperator: 'and' as const,
                },
                expectedQueryPattern:
                    '(today | overdue) & ((@work  &  @urgent)) & !assigned to: others',
            },
            {
                name: 'multiple labels with OR operator',
                params: {
                    startDate: '2025-08-20',
                    daysCount: 3,
                    limit: 50,
                    labels: ['personal', 'shopping'],
                    labelsOperator: 'or' as const,
                },
                expectedQueryPattern: '((@personal  |  @shopping))',
            },
        ])('should filter tasks by labels: $name', async ({ params, expectedQueryPattern }) => {
            const mockTasks = [
                createMockTask({
                    id: TEST_IDS.TASK_1,
                    content: 'Task with work label',
                    labels: ['work'],
                    due: createMockDue('2025-08-20'),
                }),
            ]
            const mockResponse = { results: mockTasks, nextCursor: null }
            mockGetTasksByFilter.mockResolvedValue(mockResponse)

            const result = await findTasksByDate.execute(params, mockTodoistApi)

            expect(mockGetTasksByFilter).toHaveBeenCalledWith({
                query: expect.stringContaining('(@'),
                cursor: null,
                limit: 200,
            })

            // For today specifically, check the exact pattern
            if (params.startDate === 'today') {
                expect(mockGetTasksByFilter).toHaveBeenCalledWith({
                    query: expectedQueryPattern,
                    cursor: null,
                    limit: 200,
                })
            }

            const structuredContent = result.structuredContent
            expect(structuredContent.appliedFilters).toEqual(
                expect.objectContaining({
                    labels: params.labels,
                    ...(params.labelsOperator ? { labelsOperator: params.labelsOperator } : {}),
                }),
            )
        })

        it('should strip a leading @ and spaces from labels in the query', async () => {
            mockGetTasksByFilter.mockResolvedValue({ results: [], nextCursor: null })

            await findTasksByDate.execute(
                {
                    startDate: '2025-08-20',
                    daysCount: 1,
                    limit: 50,
                    labels: ['@work', ' personal '],
                    labelsOperator: 'and',
                },
                mockTodoistApi,
            )

            expect(mockGetTasksByFilter).toHaveBeenCalledWith({
                query: '(due after: 2025-08-20 | due: 2025-08-20) & due before: 2025-08-21 & ((@work  &  @personal)) & !assigned to: others',
                cursor: null,
                limit: 200,
            })
        })

        it('should handle empty labels array', async () => {
            const params = {
                startDate: 'today' as const,
                daysCount: 1,
                limit: 50,
            }

            const mockResponse = { results: [], nextCursor: null }
            mockGetTasksByFilter.mockResolvedValue(mockResponse)

            await findTasksByDate.execute(params, mockTodoistApi)

            expect(mockGetTasksByFilter).toHaveBeenCalledWith({
                query: expect.not.stringContaining('@'),
                cursor: null,
                limit: 200,
            })
        })

        it('should combine date filters with label filters', async () => {
            const params = {
                startDate: '2025-08-15' as const,
                daysCount: 1,
                limit: 25,
                labels: ['important'],
            }

            const mockTasks = [
                createMockTask({
                    content: 'Important task for specific date',
                    labels: ['important'],
                    due: createMockDue('2025-08-15'),
                }),
            ]
            const mockResponse = { results: mockTasks, nextCursor: null }
            mockGetTasksByFilter.mockResolvedValue(mockResponse)

            const result = await findTasksByDate.execute(params, mockTodoistApi)

            expect(mockGetTasksByFilter).toHaveBeenCalledWith({
                query:
                    expect.stringContaining('due after:') &&
                    expect.stringContaining('(@important)'),
                cursor: null,
                limit: 200,
            })

            expect(result.structuredContent.tasks).toMatchObject([
                {
                    content: 'Important task for specific date',
                    dueDate: '2025-08-15',
                    labels: ['important'],
                },
            ])
        })
    })

    describe('responsible user filtering', () => {
        it('should filter results to show only unassigned tasks or tasks assigned to current user', async () => {
            // Backend filtering: API should only return unassigned + assigned to me
            const mockTasks = [
                createMockTask({
                    id: TEST_IDS.TASK_1,
                    content: 'My task',
                    due: createMockDue('2025-08-15'),
                    responsibleUid: TEST_IDS.USER_ID, // Assigned to current user
                }),
                createMockTask({
                    id: TEST_IDS.TASK_2,
                    content: 'Unassigned task',
                    due: createMockDue('2025-08-15'),
                    responsibleUid: null, // Unassigned
                }),
            ]

            const mockResponse = { results: mockTasks, nextCursor: null }
            mockGetTasksByFilter.mockResolvedValue(mockResponse)

            const result = await findTasksByDate.execute(
                {
                    startDate: 'today',
                    daysCount: 1,
                    limit: 50,
                    responsibleUserFiltering: 'unassignedOrMe',
                },
                mockTodoistApi,
            )

            // Verify the query includes the assignment filter
            expect(mockGetTasksByFilter).toHaveBeenCalledWith({
                query: '(today | overdue) & !assigned to: others',
                cursor: null,
                limit: 200,
            })

            const structuredContent = result.structuredContent
            // Should only return tasks 1 and 2, not task 3
            expect(structuredContent.tasks).toHaveLength(2)
            expect(structuredContent.tasks.map((task) => task.id)).toEqual([
                TEST_IDS.TASK_1,
                TEST_IDS.TASK_2,
            ])
        })

        it('should filter overdue results to show only unassigned tasks or tasks assigned to current user', async () => {
            // Backend filtering: API should only return unassigned + assigned to me
            const mockTasks = [
                createMockTask({
                    id: TEST_IDS.TASK_1,
                    content: 'My overdue task',
                    due: createMockDue('2025-08-10'),
                    responsibleUid: TEST_IDS.USER_ID, // Assigned to current user
                }),
                createMockTask({
                    id: TEST_IDS.TASK_2,
                    content: 'Unassigned overdue task',
                    due: createMockDue('2025-08-10'),
                    responsibleUid: null, // Unassigned
                }),
            ]

            const mockResponse = { results: mockTasks, nextCursor: null }
            mockGetTasksByFilter.mockResolvedValue(mockResponse)

            const result = await findTasksByDate.execute(
                {
                    overdueOption: 'overdue-only',
                    daysCount: 1,
                    limit: 50,
                    responsibleUserFiltering: 'unassignedOrMe',
                },
                mockTodoistApi,
            )

            // Verify the query includes the assignment filter
            expect(mockGetTasksByFilter).toHaveBeenCalledWith({
                query: 'overdue & !assigned to: others',
                cursor: null,
                limit: 200,
            })

            const structuredContent = result.structuredContent
            // Should only return tasks 1 and 2, not task 3
            expect(structuredContent.tasks).toHaveLength(2)
            expect(structuredContent.tasks.map((task) => task.id)).toEqual([
                TEST_IDS.TASK_1,
                TEST_IDS.TASK_2,
            ])
        })
    })

    describe('responsibleUser parameter', () => {
        it('should filter tasks by specific user email', async () => {
            mockResolveUserNameToId.mockResolvedValue({
                userId: 'user-123',
                displayName: 'John Doe',
                email: 'john@example.com',
            })

            const mockTasks = [
                createMockTask({
                    id: TEST_IDS.TASK_1,
                    content: 'Task assigned to John',
                    due: createMockDue('2025-08-15'),
                    responsibleUid: 'user-123',
                }),
            ]
            const mockResponse = { results: mockTasks, nextCursor: null }
            mockGetTasksByFilter.mockResolvedValue(mockResponse)

            const result = await findTasksByDate.execute(
                {
                    startDate: 'today',
                    daysCount: 1,
                    limit: 50,
                    responsibleUser: 'john@example.com',
                },
                mockTodoistApi,
            )

            expect(mockResolveUserNameToId).toHaveBeenCalledWith(mockTodoistApi, 'john@example.com')
            expect(mockTodoistApi.getUser).toHaveBeenCalledTimes(1)

            expect(mockGetTasksByFilter).toHaveBeenCalledWith({
                query: '(today | overdue) & assigned to: john@example.com',
                cursor: null,
                limit: 200,
            })

            expect(result.structuredContent.tasks).toMatchObject([
                { id: TEST_IDS.TASK_1, responsibleUid: 'user-123' },
            ])
        })

        it('starts a multi-day "today" range for an assignee on the user\'s own date', async () => {
            // 03:00 UTC on Aug 16 is 9 PM on Aug 15 for a user at -06:00.
            mockTodoistApi.sync.mockResolvedValue({
                user: createMockUser({
                    tzInfo: {
                        timezone: 'GMT -6:00',
                        gmtString: '-06:00',
                        hours: -6,
                        minutes: 0,
                        isDst: 0,
                    },
                }),
            } as unknown as SyncResponse)
            mockResolveUserNameToId.mockResolvedValue({
                userId: 'user-123',
                displayName: 'John Doe',
                email: 'john@example.com',
            })
            mockGetTasksByFilter.mockResolvedValue({ results: [], nextCursor: null })
            vi.useFakeTimers()
            vi.setSystemTime(new Date('2025-08-16T03:00:00Z'))

            try {
                await findTasksByDate.execute(
                    {
                        startDate: 'today',
                        daysCount: 3,
                        limit: 50,
                        responsibleUser: 'john@example.com',
                    },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.getUser).toHaveBeenCalledTimes(1)
                expect(mockGetTasksByFilter).toHaveBeenCalledWith({
                    query: '((due after: 2025-08-15 | due: 2025-08-15) & due before: 2025-08-18 | overdue) & assigned to: john@example.com',
                    cursor: null,
                    limit: 200,
                })
            } finally {
                vi.useRealTimers()
            }
        })

        it('should include unassigned tasks when responsibleUser resolves to current user', async () => {
            mockResolveUserNameToId.mockResolvedValue({
                userId: TEST_IDS.USER_ID,
                displayName: 'Avery Inboxworthy',
                email: 'avery.inboxworthy@example.com',
            })

            mockGetTasksByFilter.mockResolvedValue({ results: [], nextCursor: null })

            await findTasksByDate.execute(
                {
                    startDate: 'today',
                    daysCount: 1,
                    limit: 50,
                    responsibleUser: 'me',
                },
                mockTodoistApi,
            )

            expect(mockResolveUserNameToId).toHaveBeenCalledWith(mockTodoistApi, 'me')
            expect(mockTodoistApi.getUser).not.toHaveBeenCalled()

            expect(mockGetTasksByFilter).toHaveBeenCalledWith({
                query: '(today | overdue) & !assigned to: others',
                cursor: null,
                limit: 200,
            })
        })

        it('should throw error when user cannot be resolved', async () => {
            mockResolveUserNameToId.mockResolvedValue(null)

            await expect(
                findTasksByDate.execute(
                    {
                        startDate: 'today',
                        daysCount: 1,
                        limit: 50,
                        responsibleUser: 'nonexistent@example.com',
                    },
                    mockTodoistApi,
                ),
            ).rejects.toThrow(
                'Could not find user: "nonexistent@example.com". Make sure the user is a collaborator on a shared project.',
            )
        })

        it('should combine responsibleUser with labels and date filters', async () => {
            mockResolveUserNameToId.mockResolvedValue({
                userId: 'user-789',
                displayName: 'Bob Wilson',
                email: 'bob@example.com',
            })

            const mockTasks = [
                createMockTask({
                    id: TEST_IDS.TASK_1,
                    content: 'Important task for Bob',
                    due: createMockDue('2025-08-20'),
                    responsibleUid: 'user-789',
                    labels: ['urgent'],
                }),
            ]
            const mockResponse = { results: mockTasks, nextCursor: null }
            mockGetTasksByFilter.mockResolvedValue(mockResponse)

            await findTasksByDate.execute(
                {
                    startDate: '2025-08-20',
                    daysCount: 1,
                    limit: 50,
                    responsibleUser: 'bob@example.com',
                    labels: ['urgent'],
                },
                mockTodoistApi,
            )

            expect(mockGetTasksByFilter).toHaveBeenCalledWith({
                query: expect.stringContaining('2025-08-20'),
                cursor: null,
                limit: 200,
            })

            const call = mockGetTasksByFilter.mock.calls[0]?.[0]
            expect(call?.query).toContain('(@urgent)')
            expect(call?.query).toContain('assigned to: bob@example.com')
        })
    })

    describe('error handling', () => {
        it.each([
            {
                error: TEST_ERRORS.INVALID_FILTER,
                params: { startDate: 'today', limit: 50, daysCount: 7 },
            },
            {
                error: TEST_ERRORS.API_RATE_LIMIT,
                params: { startDate: 'today', limit: 50, daysCount: 7 },
            },
        ])('should propagate $error', async ({ error, params }) => {
            mockGetTasksByFilter.mockRejectedValue(new Error(error))
            await expect(findTasksByDate.execute(params, mockTodoistApi)).rejects.toThrow(error)
        })
    })
})
