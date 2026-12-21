import { getToolOutput } from '@todoist/mcp-core'
import type { CurrentUser, Task, TodoistApi } from '@todoist/sdk'
import { type Mocked, type MockedFunction, vi } from 'vitest'
import { z } from 'zod'
import {
    createMockTask,
    createMockUser,
    TEST_IDS,
    LISTED_DESCRIPTION_NOTE,
} from '../utils/test-helpers.js'
import { ToolNames } from '../utils/tool-names.js'
import { userResolver } from '../utils/user-resolver.js'
import { findCompletedTasks } from './find-completed-tasks.js'

// Mock the Todoist API
const mockTodoistApi = {
    getCompletedTasksByCompletionDate: vi.fn(),
    getCompletedTasksByDueDate: vi.fn(),
    getUser: vi.fn(),
    getProjects: vi.fn(),
    getProjectCollaborators: vi.fn(),
} as unknown as Mocked<TodoistApi>

const { FIND_COMPLETED_TASKS } = ToolNames

const shiftDateString = (date: string, days: number) =>
    new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10)

describe(`${FIND_COMPLETED_TASKS} tool`, () => {
    beforeEach(() => {
        vi.clearAllMocks()
        // Clear userResolver cache to ensure test isolation
        userResolver.clearCache()

        // Mock default user with UTC timezone
        mockTodoistApi.getUser.mockResolvedValue({
            id: 'test-user-id',
            fullName: 'Test User',
            email: 'test@example.com',
            tzInfo: {
                timezone: 'UTC',
                gmtString: '+00:00',
                hours: 0,
                minutes: 0,
                isDst: 0,
            },
        } as CurrentUser)

        // Mock default projects (no shared projects)
        mockTodoistApi.getProjects.mockResolvedValue({
            results: [],
            nextCursor: null,
        })
    })

    describe('getting completed tasks by completion date (default)', () => {
        it('should get completed tasks by completion date', async () => {
            const mockCompletedTasks: Task[] = [
                createMockTask({
                    id: '8485093748',
                    content: 'Completed task 1',
                    description: 'Task completed yesterday',
                    completedAt: new Date('2024-01-01T00:00:00Z'),
                    labels: ['work'],
                    priority: 'p3',
                    url: 'https://todoist.com/showTask?id=8485093748',
                    addedAt: new Date('2025-08-13T22:09:56.123456Z'),
                    due: {
                        date: '2025-08-14',
                        isRecurring: false,
                        lang: 'en',
                        string: 'Aug 14',
                        timezone: null,
                    },
                }),
            ]

            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                items: mockCompletedTasks,
                nextCursor: null,
            })

            const result = await findCompletedTasks.execute(
                {
                    getBy: 'completion',
                    limit: 50,
                    since: '2025-08-10',
                    until: '2025-08-15',
                    labels: [],
                    labelsOperator: 'or' as const,
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith({
                since: '2025-08-10T00:00:00.000Z',
                until: '2025-08-15T23:59:59.999999Z',
                limit: 50,
            })

            expect(result.structuredContent.tasks).toEqual([
                expect.objectContaining({
                    id: '8485093748',
                    content: 'Completed task 1',
                    labels: ['work'],
                    priority: 'p3',
                }),
            ])
            expect(result.structuredContent.hasMore).toBe(false)
        })

        it("should take a day's start and end timestamps in since and until as its dates", async () => {
            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                items: [],
                nextCursor: null,
            })
            const parameters = z.object(findCompletedTasks.parameters)

            const args = parameters.parse({
                since: '2025-08-10T00:00:00Z',
                until: '2025-08-15T23:59:59-05:00',
            })
            const result = await findCompletedTasks.execute(args, mockTodoistApi)

            expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith(
                expect.objectContaining({
                    since: '2025-08-10T00:00:00.000Z',
                    until: '2025-08-15T23:59:59.999999Z',
                }),
            )
            expect(result.structuredContent.appliedFilters).toMatchObject({
                since: '2025-08-10',
                until: '2025-08-15',
            })
        })

        describe('with date-times', () => {
            const parameters = z.object(findCompletedTasks.parameters)
            const run = (since?: string, until?: string) =>
                findCompletedTasks.execute(parameters.parse({ since, until }), mockTodoistApi)

            beforeEach(() => {
                mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                    items: [],
                    nextCursor: null,
                })
                mockTodoistApi.getUser.mockResolvedValue({
                    id: 'test-user-id',
                    email: 'test@example.com',
                    tzInfo: {
                        timezone: 'America/New_York',
                        gmtString: '-05:00',
                        hours: -5,
                        minutes: 0,
                        isDst: 0,
                    },
                } as unknown as CurrentUser)
            })

            it.each([
                ['with Z', '2025-08-09T15:00:00Z', '2025-08-09T15:00:00.000Z'],
                ['with an offset', '2025-08-09T18:30:00+02:00', '2025-08-09T16:30:00.000Z'],
                [
                    'with a short offset and no seconds',
                    '2025-08-09 09:30+01',
                    '2025-08-09T08:30:00.000Z',
                ],
                // New York is on daylight time in August, four hours behind UTC.
                [
                    "in the user's time zone without an offset",
                    '2025-08-09T09:30',
                    '2025-08-09T13:30:00.000Z',
                ],
                [
                    'in winter time without an offset',
                    '2025-01-09T09:30:15.5',
                    '2025-01-09T14:30:15.500Z',
                ],
            ])('should search from the moment a date-time names, %s', async (_, since, sent) => {
                await run(since, shiftDateString(since.slice(0, 10), 3))

                expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith(
                    expect.objectContaining({ since: sent }),
                )
            })

            it('should search up to the moment until names, and report both as given', async () => {
                const result = await run('2025-08-09', '2025-08-12T17:00:00Z')

                expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith(
                    expect.objectContaining({
                        since: '2025-08-09T04:00:00.000Z',
                        until: '2025-08-12T17:00:00.000999Z',
                    }),
                )
                expect(result.structuredContent.appliedFilters).toMatchObject({
                    since: '2025-08-09',
                    until: '2025-08-12T17:00:00.000Z',
                })
                // find-activity's dateTo is exclusive, so it starts just after until.
                expect(result.structuredContent.notes?.[0]).toContain(
                    'dateFrom "2025-08-09T00:00:00-04:00" and dateTo "2025-08-12T17:00:00.001Z"',
                )
            })

            it.each([
                [
                    'at the start of a day',
                    '2025-08-09T00:00:00Z',
                    '2025-08-09T05:00:00Z',
                    '2025-08-09',
                    '2025-08-09T05:00:00.000Z',
                ],
                [
                    'at the end of a day',
                    '2025-08-09T12:00:00Z',
                    '2025-08-10T00:00:00Z',
                    '2025-08-09T12:00:00.000Z',
                    '2025-08-10',
                ],
                [
                    'before the end of a day',
                    '2025-08-09T23:59:59Z',
                    '2025-08-10T12:00:00Z',
                    '2025-08-09',
                    '2025-08-10T12:00:00.000Z',
                ],
            ])(
                'should read a timestamp %s as its date, whatever the other end',
                async (_, since, until, appliedSince, appliedUntil) => {
                    const result = await run(since, until)

                    expect(result.structuredContent.appliedFilters).toMatchObject({
                        since: appliedSince,
                        until: appliedUntil,
                    })
                },
            )

            it('should normalize values when execute is called without the schema', async () => {
                const result = await findCompletedTasks.execute(
                    {
                        getBy: 'completion',
                        since: '2025-08-09T09:30+0530',
                        until: '2025-08-10T00:00:00Z',
                        limit: 50,
                        labels: [],
                        labelsOperator: 'or',
                    },
                    mockTodoistApi,
                )

                expect(result.structuredContent.appliedFilters).toMatchObject({
                    since: '2025-08-09T09:30:00.000+05:30',
                    until: '2025-08-10',
                })
                expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith(
                    expect.objectContaining({ since: '2025-08-09T04:00:00.000Z' }),
                )
            })

            it.each([
                ['2025-08-09 09:30+0530', '2025-08-09T09:30:00.000+05:30'],
                ['2025-08-09t09:30:00,5z', '2025-08-09T09:30:00.500Z'],
                ['2025-08-09T09:30-03', '2025-08-09T09:30:00.000-03:00'],
                ['2025-08-09T09:30:00.123456', '2025-08-09T09:30:00.123'],
            ])('should normalize %j to %j', (value, normalized) => {
                expect(parameters.parse({ since: value }).since).toBe(normalized)
            })

            it('should read timestamps at the start and end of days as whole dates', async () => {
                const result = await run('2025-08-10T00:00:00Z', '2025-08-15T23:59:59-05:00')

                expect(result.structuredContent.appliedFilters).toMatchObject({
                    since: '2025-08-10',
                    until: '2025-08-15',
                })
                expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith(
                    expect.objectContaining({
                        since: '2025-08-10T04:00:00.000Z',
                        until: '2025-08-16T03:59:59.999999Z',
                    }),
                )
            })

            it.each([
                '2026-02-02T00:00:00.000123Z',
                '2026-02-02t09:30:00,5z',
                '2026-02-02 09:30+0530',
                '2026-02-02T23:59:59.9999-05',
                '20260202T000000Z',
                '2026-02-02',
            ])('should parse %j to a value that parses back to itself', (value) => {
                const once = parameters.parse({ until: value }).until

                expect(parameters.parse({ until: once }).until).toBe(once)
            })

            it.each([
                ['a since', { since: '2025-08-10T04:30:00Z' }, { until: '2025-08-16' }],
                ['an until', { until: '2025-08-10T04:30:00Z' }, { since: '2025-08-04' }],
            ])(
                "should default the other end from %s's date in the offset of that day",
                async (_, given, defaulted) => {
                    // The user's current offset is winter time, but August 10 at 04:30 UTC is
                    // 00:30 on August 10 in New York's summer time.
                    const { since, until }: { since?: string; until?: string } = given
                    const result = await run(since, until)

                    expect(result.structuredContent.appliedFilters).toMatchObject(defaulted)
                },
            )

            it('should end the default window six days after a date-time since', async () => {
                const result = await run('2025-08-09T23:30:00Z')

                // 23:30 UTC is still August 9 in New York.
                expect(result.structuredContent.appliedFilters).toMatchObject({
                    since: '2025-08-09T23:30:00.000Z',
                    until: '2025-08-15',
                })
            })

            it.each([
                'last week',
                '2025-08-09T25:00',
                '2025-02-30T10:00:00Z',
                '2025-08-09T10:00+24:00',
            ])('should refuse %j', (since) => {
                expect(parameters.safeParse({ since }).success).toBe(false)
            })

            it.each(['last week', 5, null])('should say what to send instead of %j', (until) => {
                const result = parameters.safeParse({ until })

                expect(result.error?.issues[0]?.message).toBe(
                    'Use a YYYY-MM-DD date, or an ISO 8601 date-time such as 2026-12-18T09:30:00Z.',
                )
            })

            it('should advertise since and until as plain strings', () => {
                const { properties } = z.toJSONSchema(parameters, { io: 'input' }) as {
                    properties: Record<string, Record<string, unknown>>
                }

                for (const key of ['since', 'until']) {
                    expect(properties[key]).toMatchObject({ type: 'string' })
                    expect(properties[key]).not.toHaveProperty('format')
                    expect(properties[key]).not.toHaveProperty('pattern')
                }
            })
        })

        it('should handle explicit completion date query', async () => {
            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                items: [],
                nextCursor: 'next-cursor',
            })

            const result = await findCompletedTasks.execute(
                {
                    getBy: 'completion',
                    limit: 100,
                    since: '2025-08-01',
                    until: '2025-08-31',
                    projectId: 'specific-project-id',
                    cursor: 'current-cursor',
                    labels: [],
                    labelsOperator: 'or' as const,
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith({
                since: '2025-08-01T00:00:00.000Z',
                until: '2025-08-31T23:59:59.999999Z',
                projectId: 'specific-project-id',
                limit: 100,
                cursor: 'current-cursor',
            })

            expect(result.structuredContent).toMatchObject({
                tasks: [],
                nextCursor: 'next-cursor',
                hasMore: true,
            })
        })

        it.each(['', '   ', '0'])('should omit first-page cursor sentinel %j', async (cursor) => {
            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                items: [],
                nextCursor: null,
            })

            await findCompletedTasks.execute(
                {
                    getBy: 'completion',
                    limit: 50,
                    cursor,
                    labels: [],
                    labelsOperator: 'or' as const,
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith(
                expect.not.objectContaining({ cursor: expect.anything() }),
            )
        })

        it('should allow missing since/until and default to the last 7 days', async () => {
            vi.useFakeTimers()
            vi.setSystemTime(new Date('2026-03-03T12:00:00Z'))

            try {
                mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                    items: [],
                    nextCursor: null,
                })

                expect(() =>
                    z.object(findCompletedTasks.parameters).parse({
                        getBy: 'completion',
                        limit: 50,
                        labels: [],
                        labelsOperator: 'or',
                    }),
                ).not.toThrow()

                const result = await findCompletedTasks.execute(
                    {
                        getBy: 'completion',
                        limit: 50,
                        labels: [],
                        labelsOperator: 'or' as const,
                    },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith({
                    since: '2026-02-25T00:00:00.000Z',
                    until: '2026-03-03T23:59:59.999999Z',
                    limit: 50,
                })

                expect(result.structuredContent.appliedFilters).toMatchObject({
                    since: '2026-02-25',
                    until: '2026-03-03',
                })
            } finally {
                vi.useRealTimers()
            }
        })

        it('should use user timezone when defaulting missing since/until', async () => {
            vi.useFakeTimers()
            vi.setSystemTime(new Date('2025-10-11T23:30:00Z'))

            try {
                mockTodoistApi.getUser.mockResolvedValue({
                    id: 'test-user-id',
                    fullName: 'Test User',
                    email: 'test@example.com',
                    tzInfo: {
                        timezone: 'Europe/Madrid',
                        gmtString: '+02:00',
                        hours: 2,
                        minutes: 0,
                        isDst: 0,
                    },
                } as CurrentUser)

                mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                    items: [],
                    nextCursor: null,
                })

                await findCompletedTasks.execute(
                    {
                        getBy: 'completion',
                        limit: 50,
                        labels: [],
                        labelsOperator: 'or' as const,
                    },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith({
                    since: '2025-10-05T22:00:00.000Z',
                    until: '2025-10-12T21:59:59.999999Z',
                    limit: 50,
                })
            } finally {
                vi.useRealTimers()
            }
        })

        it('should require explicit since/until for cursor pagination to prevent date-window drift across midnight', async () => {
            vi.useFakeTimers()
            vi.setSystemTime(new Date('2026-03-03T12:00:00Z'))

            try {
                mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValueOnce({
                    items: [],
                    nextCursor: 'cursor-page-2',
                })

                const firstPage = await findCompletedTasks.execute(
                    {
                        getBy: 'completion',
                        limit: 50,
                        labels: [],
                        labelsOperator: 'or' as const,
                    },
                    mockTodoistApi,
                )

                expect(firstPage.structuredContent.nextCursor).toBe('cursor-page-2')

                // Simulate next-page fetch that happens after midnight.
                // Without explicit since/until, defaults could shift to a different window.
                vi.setSystemTime(new Date('2026-03-04T12:00:00Z'))

                await expect(
                    findCompletedTasks.execute(
                        {
                            getBy: 'completion',
                            limit: 50,
                            cursor: 'cursor-page-2',
                            labels: [],
                            labelsOperator: 'or' as const,
                        },
                        mockTodoistApi,
                    ),
                ).rejects.toThrow(
                    'Cursor pagination requires explicit since and until. Reuse structuredContent.appliedFilters.since and structuredContent.appliedFilters.until from the previous page.',
                )
            } finally {
                vi.useRealTimers()
            }
        })
    })

    describe('getting completed tasks by due date', () => {
        it('should get completed tasks by due date', async () => {
            const mockCompletedTasks: Task[] = [
                createMockTask({
                    id: '8485093750',
                    content: 'Task completed by due date',
                    description: 'This task was due and completed',
                    completedAt: new Date('2024-01-01T00:00:00Z'),
                    labels: ['urgent'],
                    priority: 'p2',
                    url: 'https://todoist.com/showTask?id=8485093750',
                    addedAt: new Date('2025-08-13T22:09:58.123456Z'),
                    due: {
                        date: '2025-08-15',
                        isRecurring: true,
                        lang: 'en',
                        string: 'every Monday',
                        timezone: null,
                    },
                }),
            ]

            mockTodoistApi.getCompletedTasksByDueDate.mockResolvedValue({
                items: mockCompletedTasks,
                nextCursor: null,
            })

            const result = await findCompletedTasks.execute(
                {
                    getBy: 'due',
                    limit: 50,
                    since: '2025-08-10',
                    until: '2025-08-20',
                    labels: [],
                    labelsOperator: 'or' as const,
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getCompletedTasksByDueDate).toHaveBeenCalledWith({
                since: '2025-08-10T00:00:00.000Z',
                until: '2025-08-20T23:59:59.999999Z',
                limit: 50,
            })
            expect(mockTodoistApi.getCompletedTasksByCompletionDate).not.toHaveBeenCalled()

            expect(result.structuredContent.tasks).toEqual([
                expect.objectContaining({
                    id: '8485093750',
                    content: 'Task completed by due date',
                    recurring: 'every Monday',
                }),
            ])
        })

        it('should omit a first-page cursor sentinel', async () => {
            mockTodoistApi.getCompletedTasksByDueDate.mockResolvedValue({
                items: [],
                nextCursor: null,
            })

            await findCompletedTasks.execute(
                {
                    getBy: 'due',
                    limit: 50,
                    cursor: '0',
                    labels: [],
                    labelsOperator: 'or' as const,
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getCompletedTasksByDueDate).toHaveBeenCalledWith(
                expect.not.objectContaining({ cursor: expect.anything() }),
            )
        })
    })

    // Completing an occurrence of a recurring task reschedules it rather than
    // completing it, so neither completed-tasks endpoint returns it while the
    // recurrence is still active. Only the activity log has those occurrences.
    describe('completions of active recurring tasks', () => {
        const LEFT_OUT =
            'Completions of recurring tasks that are still active are not in this list.'

        function mockBothModes(items: Task[]) {
            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                items,
                nextCursor: null,
            })
            mockTodoistApi.getCompletedTasksByDueDate.mockResolvedValue({
                items,
                nextCursor: null,
            })
        }

        it('should give the find-activity range for a getBy "completion" result, with an exclusive end in the user\'s offset', async () => {
            mockTodoistApi.getUser.mockResolvedValue({
                id: 'test-user-id',
                fullName: 'Test User',
                email: 'test@example.com',
                tzInfo: {
                    timezone: 'Europe/Athens',
                    gmtString: '+02:00',
                    hours: 2,
                    minutes: 0,
                    isDst: 0,
                },
            } as CurrentUser)
            mockBothModes([createMockTask({ id: '8485093748', content: 'One-off report' })])

            const result = await findCompletedTasks.execute(
                {
                    getBy: 'completion',
                    limit: 50,
                    since: '2025-10-18',
                    until: '2025-10-28',
                    labels: [],
                    labelsOperator: 'or' as const,
                },
                mockTodoistApi,
            )

            expect(result.structuredContent.tasks).toHaveLength(1)
            // find-activity's dateTo is exclusive, so the inclusive `until` becomes
            // the start of the following day. Each end carries Athens's offset on that
            // date: summer time (+03:00) until 2025-10-26, then +02:00.
            expect(result.structuredContent.notes).toEqual([
                `${LEFT_OUT} To include them, call find-activity with objectType "task", eventType "completed", dateFrom "2025-10-18T00:00:00+03:00" and dateTo "2025-10-29T00:00:00+02:00".`,
            ])
        })

        it('should say an empty result leaves them out', async () => {
            mockBothModes([])

            const result = await findCompletedTasks.execute(
                {
                    getBy: 'completion',
                    limit: 50,
                    since: '2025-10-18',
                    until: '2025-10-28',
                    labels: [],
                    labelsOperator: 'or' as const,
                },
                mockTodoistApi,
            )

            expect(result.structuredContent.tasks).toEqual([])
            expect(result.structuredContent.notes).toEqual([
                expect.stringContaining(
                    'dateFrom "2025-10-18T00:00:00+00:00" and dateTo "2025-10-29T00:00:00+00:00"',
                ),
            ])
        })

        it('should not offer the due-date range to find-activity for a getBy "due" result', async () => {
            mockBothModes([createMockTask({ id: '8485093748', content: 'One-off report' })])

            const result = await findCompletedTasks.execute(
                {
                    getBy: 'due',
                    limit: 50,
                    since: '2025-10-18',
                    until: '2025-10-28',
                    labels: [],
                    labelsOperator: 'or' as const,
                },
                mockTodoistApi,
            )

            expect(result.structuredContent.tasks).toHaveLength(1)
            expect(result.structuredContent.notes).toEqual([
                `${LEFT_OUT} find-activity with objectType "task" and eventType "completed" reports them, but only by completion time: it cannot match a due-date range.`,
            ])
        })

        it.each(['completion', 'due'] as const)(
            'preserves supported scopes and explains broader activity results for %s queries',
            async (getBy) => {
                mockBothModes([])
                mockTodoistApi.getUser.mockResolvedValue(
                    createMockUser({
                        inboxProjectId: 'inbox-42',
                        premiumStatus: 'current_personal_plan',
                    }),
                )

                const result = await findCompletedTasks.execute(
                    {
                        getBy,
                        limit: 50,
                        since: '2025-10-18',
                        until: '2025-10-28',
                        projectId: 'inbox',
                        parentId: 'parent-5',
                        workspaceId: 'team-2',
                        sectionId: 'section-2',
                        labels: ['work'],
                        responsibleUser: 'test@example.com',
                    },
                    mockTodoistApi,
                )

                const note = result.structuredContent.notes[0]
                expect(note).toContain('projectId "inbox-42"')
                expect(note).toContain('taskId "parent-5"')
                expect(note).toMatch(
                    /cannot filter by[^.]*workspace[^.]*section[^.]*labels[^.]*assignee/i,
                )
                expect(note).toMatch(/initiatorId[^.]*who completed/i)
                if (getBy === 'due') expect(note).not.toContain('dateFrom')
            },
        )

        describe('on a free plan, which keeps 7 days of activity', () => {
            const FREE_PLAN = "The user's plan keeps only the last 7 days of activity"

            beforeEach(() => {
                vi.useFakeTimers()
                vi.setSystemTime(new Date('2026-12-10T12:00:00Z'))
                mockBothModes([])
            })
            afterEach(() => {
                vi.useRealTimers()
            })

            async function noteFor(
                getBy: 'completion' | 'due',
                since: string,
                until: string,
                premiumStatus: CurrentUser['premiumStatus'] = 'not_premium',
            ) {
                mockTodoistApi.getUser.mockResolvedValue(createMockUser({ premiumStatus }))
                const result = await findCompletedTasks.execute(
                    { getBy, since, until, limit: 50, labels: [], labelsOperator: 'or' },
                    mockTodoistApi,
                )
                return result.structuredContent.notes
            }

            it('should offer only the part the plan keeps, by leaving out dateFrom', async () => {
                expect(await noteFor('completion', '2026-11-20', '2026-12-09')).toEqual([
                    `${LEFT_OUT} ${FREE_PLAN}. To include the ones from then, call find-activity with objectType "task", eventType "completed" and dateTo "2026-12-10T00:00:00+00:00", without dateFrom, and tell the user that earlier ones were not checked.`,
                ])
            })

            it('should say they cannot be looked up when the whole range is older', async () => {
                expect(await noteFor('completion', '2026-11-01', '2026-11-20')).toEqual([
                    `${LEFT_OUT} ${FREE_PLAN}, where they are reported, so they cannot be looked up for this range: tell the user they were not checked.`,
                ])
            })

            it('should offer the whole range when the plan keeps all of it', async () => {
                expect(await noteFor('completion', '2026-12-05', '2026-12-09')).toEqual([
                    `${LEFT_OUT} To include them, call find-activity with objectType "task", eventType "completed", dateFrom "2026-12-05T00:00:00+00:00" and dateTo "2026-12-10T00:00:00+00:00".`,
                ])
            })

            it('should count a range ending exactly 7 days ago as older, and one starting then as kept', async () => {
                vi.setSystemTime(new Date('2026-12-10T00:00:00Z'))

                expect(await noteFor('completion', '2026-11-25', '2026-12-02')).toEqual([
                    expect.stringContaining('cannot be looked up for this range'),
                ])
                expect(await noteFor('completion', '2026-12-03', '2026-12-09')).toEqual([
                    expect.stringContaining('dateFrom "2026-12-03T00:00:00+00:00"'),
                ])

                vi.setSystemTime(new Date('2026-12-10T00:00:00.001Z'))
                expect(await noteFor('completion', '2026-12-03', '2026-12-09')).toEqual([
                    expect.stringContaining('without dateFrom'),
                ])
            })

            it('should keep the scope and its limits when it leaves out dateFrom', async () => {
                mockTodoistApi.getUser.mockResolvedValue(
                    createMockUser({ premiumStatus: 'not_premium', inboxProjectId: 'inbox-42' }),
                )
                const result = await findCompletedTasks.execute(
                    {
                        getBy: 'completion',
                        since: '2026-11-20',
                        until: '2026-12-09',
                        projectId: 'inbox',
                        labels: ['work'],
                        limit: 50,
                        labelsOperator: 'or',
                    },
                    mockTodoistApi,
                )

                const [note] = result.structuredContent.notes
                expect(note).toContain('projectId "inbox-42" and dateTo')
                expect(note).toContain('without dateFrom')
                expect(note).toMatch(/cannot filter by labels/)
            })

            it('should say that only the last 7 days are reported for a getBy "due" result', async () => {
                expect(await noteFor('due', '2026-11-20', '2026-12-09')).toEqual([
                    `${LEFT_OUT} find-activity with objectType "task" and eventType "completed" reports them, but only by completion time: it cannot match a due-date range. ${FREE_PLAN}, so it reports only those.`,
                ])
            })

            it('should offer the whole range on any other plan, whose limit it does not know', async () => {
                expect(
                    await noteFor(
                        'completion',
                        '2026-11-20',
                        '2026-12-09',
                        'teams_business_member',
                    ),
                ).toEqual([
                    `${LEFT_OUT} To include them, call find-activity with objectType "task", eventType "completed", dateFrom "2026-11-20T00:00:00+00:00" and dateTo "2026-12-10T00:00:00+00:00".`,
                ])
            })
        })

        it('should say in its description that neither getBy mode returns them', () => {
            expect(findCompletedTasks.description).toContain(
                'Neither getBy mode returns completions of a recurring task that is still active',
            )
        })
    })

    describe('label filtering', () => {
        it.each([
            {
                name: 'single label with OR operator',
                params: {
                    getBy: 'completion' as const,
                    since: '2025-08-01',
                    until: '2025-08-31',
                    limit: 50,
                    labels: ['work'],
                },
                expectedMethod: 'getCompletedTasksByCompletionDate',
                expectedFilter: '(@work)',
            },
            {
                name: 'multiple labels with AND operator',
                params: {
                    getBy: 'due' as const,
                    since: '2025-08-01',
                    until: '2025-08-31',
                    limit: 50,
                    labels: ['work', 'urgent'],
                    labelsOperator: 'and' as const,
                },
                expectedMethod: 'getCompletedTasksByDueDate',
                expectedFilter: '(@work  &  @urgent)',
            },
            {
                name: 'multiple labels with OR operator',
                params: {
                    getBy: 'completion' as const,
                    since: '2025-08-10',
                    until: '2025-08-20',
                    limit: 25,
                    labels: ['personal', 'shopping'],
                },
                expectedMethod: 'getCompletedTasksByCompletionDate',
                expectedFilter: '(@personal  |  @shopping)',
            },
        ])(
            'should filter completed tasks by labels: $name',
            async ({ params, expectedMethod, expectedFilter }) => {
                const mockCompletedTasks = [
                    createMockTask({
                        id: '8485093748',
                        content: 'Completed task with label',
                        labels: params.labels,
                        completedAt: new Date('2024-01-01T00:00:00Z'),
                    }),
                ]

                const mockResponse = { items: mockCompletedTasks, nextCursor: null }
                const mockMethod = mockTodoistApi[
                    expectedMethod as keyof typeof mockTodoistApi
                ] as MockedFunction<
                    (...args: never[]) => Promise<{ items: unknown[]; nextCursor: string | null }>
                >
                mockMethod.mockResolvedValue(mockResponse)

                const result = await findCompletedTasks.execute(params, mockTodoistApi)

                expect(mockMethod).toHaveBeenCalledWith({
                    since: `${params.since}T00:00:00.000Z`,
                    until: `${params.until}T23:59:59.999999Z`,
                    limit: params.limit,
                    filterQuery: expectedFilter,
                    filterLang: 'en',
                })

                expect(result.structuredContent.tasks).toEqual([
                    expect.objectContaining({ id: '8485093748', labels: params.labels }),
                ])
            },
        )

        it('should handle empty labels array', async () => {
            const params = {
                getBy: 'completion' as const,
                since: '2025-08-01',
                until: '2025-08-31',
                limit: 50,
                labels: [],
                labelsOperator: 'or' as const,
            }

            const mockResponse = { items: [], nextCursor: null }
            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue(mockResponse)

            await findCompletedTasks.execute(params, mockTodoistApi)

            expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith({
                since: `${params.since}T00:00:00.000Z`,
                until: `${params.until}T23:59:59.999999Z`,
                limit: params.limit,
            })
        })

        it('should combine other filters with label filters', async () => {
            const params = {
                getBy: 'due' as const,
                since: '2025-08-01',
                until: '2025-08-31',
                limit: 25,
                projectId: 'test-project-id',
                sectionId: 'test-section-id',
                labels: ['important'],
                labelsOperator: 'or' as const,
            }

            const mockTasks = [
                createMockTask({
                    content: 'Important completed task',
                    labels: ['important'],
                    completedAt: new Date('2024-01-01T00:00:00Z'),
                }),
            ]
            const mockResponse = { items: mockTasks, nextCursor: null }
            mockTodoistApi.getCompletedTasksByDueDate.mockResolvedValue(mockResponse)

            const result = await findCompletedTasks.execute(params, mockTodoistApi)

            expect(mockTodoistApi.getCompletedTasksByDueDate).toHaveBeenCalledWith({
                since: `${params.since}T00:00:00.000Z`,
                until: `${params.until}T23:59:59.999999Z`,
                limit: params.limit,
                projectId: params.projectId,
                sectionId: params.sectionId,
                filterQuery: '(@important)',
                filterLang: 'en',
            })

            expect(result.structuredContent.tasks).toEqual([
                expect.objectContaining({
                    content: 'Important completed task',
                    labels: ['important'],
                }),
            ])
        })

        it('should strip a leading @ and spaces from labels in the filter', async () => {
            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                items: [],
                nextCursor: null,
            })

            await findCompletedTasks.execute(
                {
                    getBy: 'completion',
                    since: '2025-08-01',
                    until: '2025-08-31',
                    limit: 50,
                    labels: ['@work', ' personal '],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith({
                since: '2025-08-01T00:00:00.000Z',
                until: '2025-08-31T23:59:59.999999Z',
                limit: 50,
                filterQuery: '(@work  |  @personal)',
                filterLang: 'en',
            })
        })
    })

    describe('timezone handling', () => {
        it('should convert user timezone to UTC correctly (Europe/Madrid)', async () => {
            // Mock user with Madrid timezone
            mockTodoistApi.getUser.mockResolvedValue({
                id: 'test-user-id',
                fullName: 'Test User',
                email: 'test@example.com',
                tzInfo: {
                    timezone: 'Europe/Madrid',
                    gmtString: '+02:00',
                    hours: 2,
                    minutes: 0,
                    isDst: 0,
                },
            } as CurrentUser)

            const mockCompletedTasks: Task[] = [
                createMockTask({
                    id: '8485093750',
                    content: 'Task completed in Madrid timezone',
                    completedAt: new Date('2025-10-11T15:30:00Z'),
                }),
            ]

            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                items: mockCompletedTasks,
                nextCursor: null,
            })

            const result = await findCompletedTasks.execute(
                {
                    getBy: 'completion',
                    limit: 50,
                    since: '2025-10-11',
                    until: '2025-10-11',
                    labels: [],
                    labelsOperator: 'or' as const,
                },
                mockTodoistApi,
            )

            // Should convert Madrid local time to UTC
            // 2025-10-11 00:00:00 +02:00 = 2025-10-10 22:00:00 UTC
            // 2025-10-11 23:59:59 +02:00 = 2025-10-11 21:59:59 UTC
            expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith({
                since: '2025-10-10T22:00:00.000Z',
                until: '2025-10-11T21:59:59.999999Z',
                limit: 50,
            })

            expect(result.structuredContent.tasks).toEqual([
                expect.objectContaining({
                    id: '8485093750',
                    completedAt: '2025-10-11T15:30:00.000Z',
                }),
            ])
        })

        it.each([
            {
                name: 'midnight is skipped',
                // Asked in summer. Cairo jumps from 00:00 to 01:00 on 2026-04-24.
                tzInfo: { timezone: 'Africa/Cairo', gmtString: '+03:00', hours: 3, isDst: 1 },
                since: '2026-04-24',
                until: '2026-04-24',
                expectedSince: '2026-04-23T22:00:00.000Z',
                expectedUntil: '2026-04-24T20:59:59.999999Z',
                expectedHint:
                    'dateFrom "2026-04-24T00:00:00+02:00" and dateTo "2026-04-25T00:00:00+03:00"',
            },
            {
                name: '23:59:59 happens twice',
                // Asked in summer. Cairo goes back from 24:00 to 23:00 on 2026-10-29.
                tzInfo: { timezone: 'Africa/Cairo', gmtString: '+03:00', hours: 3, isDst: 1 },
                since: '2026-10-29',
                until: '2026-10-29',
                expectedSince: '2026-10-28T21:00:00.000Z',
                expectedUntil: '2026-10-29T21:59:59.999999Z',
                expectedHint:
                    'dateFrom "2026-10-29T00:00:00+03:00" and dateTo "2026-10-30T00:00:00+02:00"',
            },
            {
                name: 'midnight happens twice',
                // Asked in winter. The Azores go back from 01:00 to 00:00 on 2026-10-25.
                tzInfo: { timezone: 'Atlantic/Azores', gmtString: '-01:00', hours: -1, isDst: 0 },
                since: '2026-10-25',
                until: '2026-10-25',
                expectedSince: '2026-10-25T00:00:00.000Z',
                expectedUntil: '2026-10-26T00:59:59.999999Z',
                expectedHint:
                    'dateFrom "2026-10-25T00:00:00+00:00" and dateTo "2026-10-26T00:00:00-01:00"',
            },
        ])(
            'should cover whole days when $name',
            async ({ tzInfo, since, until, expectedSince, expectedUntil, expectedHint }) => {
                mockTodoistApi.getUser.mockResolvedValue(
                    createMockUser({
                        tzInfo: { ...tzInfo, minutes: 0 },
                        premiumStatus: 'current_personal_plan',
                    }),
                )
                mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                    items: [],
                    nextCursor: null,
                })

                const result = await findCompletedTasks.execute(
                    {
                        getBy: 'completion',
                        limit: 50,
                        since,
                        until,
                        labels: [],
                        labelsOperator: 'or' as const,
                    },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith({
                    since: expectedSince,
                    until: expectedUntil,
                    limit: 50,
                })
                expect(result.structuredContent.notes).toEqual([
                    expect.stringContaining(expectedHint),
                ])
            },
        )

        it("should use each date's own offset when the range is across a daylight-saving change", async () => {
            // Asked in winter (Chicago on -06:00) about July 4th, when Chicago is on -05:00.
            mockTodoistApi.getUser.mockResolvedValue({
                id: 'test-user-id',
                fullName: 'Test User',
                email: 'test@example.com',
                tzInfo: {
                    timezone: 'America/Chicago',
                    gmtString: '-06:00',
                    hours: -6,
                    minutes: 0,
                    isDst: 0,
                },
            } as CurrentUser)
            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                items: [],
                nextCursor: null,
            })

            const result = await findCompletedTasks.execute(
                {
                    getBy: 'completion',
                    limit: 50,
                    since: '2026-07-04',
                    until: '2026-07-04',
                    labels: [],
                    labelsOperator: 'or' as const,
                },
                mockTodoistApi,
            )

            // 2026-07-04 00:00:00 -05:00 to 2026-07-04 23:59:59 -05:00
            expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith({
                since: '2026-07-04T05:00:00.000Z',
                until: '2026-07-05T04:59:59.999999Z',
                limit: 50,
            })
            expect(result.structuredContent.notes).toEqual([
                expect.stringContaining(
                    'dateFrom "2026-07-04T00:00:00-05:00" and dateTo "2026-07-05T00:00:00-05:00"',
                ),
            ])
        })

        it('should give each end of a range its own offset when a daylight-saving change falls inside it', async () => {
            // Chicago leaves daylight saving on 2026-11-01.
            mockTodoistApi.getUser.mockResolvedValue({
                id: 'test-user-id',
                fullName: 'Test User',
                email: 'test@example.com',
                tzInfo: {
                    timezone: 'America/Chicago',
                    gmtString: '-06:00',
                    hours: -6,
                    minutes: 0,
                    isDst: 0,
                },
            } as CurrentUser)
            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                items: [],
                nextCursor: null,
            })

            await findCompletedTasks.execute(
                {
                    getBy: 'completion',
                    limit: 50,
                    since: '2026-10-30',
                    until: '2026-11-02',
                    labels: [],
                    labelsOperator: 'or' as const,
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith({
                since: '2026-10-30T05:00:00.000Z',
                until: '2026-11-03T05:59:59.999999Z',
                limit: 50,
            })
        })
    })

    describe('date range limits', () => {
        const emptyPage = { items: [], nextCursor: null }

        it.each([
            // 92 days back is a millisecond after midnight, so the millisecond before is midnight.
            ['the earlier until', '2026-04-10T01:00:00.001-04:00'],
            // 92 days back is the last millisecond of a day, and then midnight.
            ['the since, then the earlier until', '2026-04-10T00:59:59.999-04:00'],
        ])('should move a clamp off a padded value: %s', async (_, until) => {
            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue(emptyPage)
            mockTodoistApi.getUser.mockResolvedValue({
                id: 'test-user-id',
                email: 'test@example.com',
                tzInfo: {
                    timezone: 'America/New_York',
                    gmtString: '-05:00',
                    hours: -5,
                    minutes: 0,
                    isDst: 0,
                },
            } as unknown as CurrentUser)

            const result = await findCompletedTasks.execute(
                {
                    getBy: 'completion',
                    since: '2026-01-01T12:00:00Z',
                    until,
                    limit: 50,
                    labels: [],
                    labelsOperator: 'or',
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith(
                expect.objectContaining({ since: '2026-01-08T05:00:00.002Z' }),
            )
            expect(result.structuredContent.appliedFilters.since).toBe(
                '2026-01-08T00:00:00.002-05:00',
            )
            expect(result.structuredContent.notes?.[0]).toContain(
                'until "2026-01-08T00:00:00.001-05:00" and no cursor',
            )
        })

        it('should not clamp a since whose moment is already inside a range that ends on a date', async () => {
            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue(emptyPage)
            mockTodoistApi.getUser.mockResolvedValue({
                id: 'test-user-id',
                email: 'test@example.com',
                tzInfo: {
                    timezone: 'America/Nuuk',
                    gmtString: '-02:00',
                    hours: -2,
                    minutes: 0,
                    isDst: 0,
                },
            } as unknown as CurrentUser)

            // 23:30 on March 28 is when the clocks go forward, so it is 00:30 on March 29,
            // the first of the 92 days that end on June 28.
            const result = await findCompletedTasks.execute(
                {
                    getBy: 'completion',
                    since: '2026-03-28T23:30',
                    until: '2026-06-28',
                    limit: 50,
                    labels: [],
                    labelsOperator: 'or',
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith(
                expect.objectContaining({ since: '2026-03-29T01:30:00.000Z' }),
            )
            expect(result.structuredContent.notes?.[0] ?? '').not.toContain('covers at most')
        })

        it.each([
            ['an invalid since', 'not a date', '2026-03-20', undefined],
            ['an invalid until', '2026-03-19', '2026-03-32', undefined],
            ['an invalid since with a cursor and no until', '2026-03-32', undefined, 'next-page'],
            ['an empty since with a cursor', '', '2026-03-20', 'next-page'],
        ])(
            'should refuse %s on a direct call before calling Todoist',
            async (_, since, until, cursor) => {
                await expect(
                    findCompletedTasks.execute(
                        {
                            getBy: 'completion',
                            since,
                            until,
                            cursor,
                            responsibleUser: 'someone@example.com',
                            projectId: 'inbox',
                            limit: 50,
                            labels: [],
                            labelsOperator: 'or',
                        },
                        mockTodoistApi,
                    ),
                ).rejects.toThrow('Use a YYYY-MM-DD date, or an ISO 8601 date-time')
                expect(mockTodoistApi.getUser).not.toHaveBeenCalled()
                expect(mockTodoistApi.getCompletedTasksByCompletionDate).not.toHaveBeenCalled()
            },
        )

        it('should refuse a bound that is not a string when execute is called directly', async () => {
            await expect(
                findCompletedTasks.execute(
                    {
                        getBy: 'completion',
                        since: ['2026-03-19T13:00Z'] as unknown as string,
                        until: '2026-03-20',
                        limit: 50,
                        labels: [],
                        labelsOperator: 'or',
                    },
                    mockTodoistApi,
                ),
            ).rejects.toThrow('Use a YYYY-MM-DD date, or an ISO 8601 date-time')
            expect(mockTodoistApi.getCompletedTasksByCompletionDate).not.toHaveBeenCalled()
        })

        it('should not move a moment since earlier when clamping a range that ends on a date', async () => {
            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue(emptyPage)
            mockTodoistApi.getUser.mockResolvedValue({
                id: 'test-user-id',
                email: 'test@example.com',
                tzInfo: {
                    timezone: 'America/New_York',
                    gmtString: '-05:00',
                    hours: -5,
                    minutes: 0,
                    isDst: 0,
                },
            } as unknown as CurrentUser)

            // 92 calendar days, plus the hour the clocks go back on November 1.
            const result = await findCompletedTasks.execute(
                {
                    getBy: 'completion',
                    since: '2026-08-16T00:30:00-04:00',
                    until: '2026-11-15',
                    limit: 50,
                    labels: [],
                    labelsOperator: 'or',
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith(
                expect.objectContaining({ since: '2026-08-16T04:30:00.000Z' }),
            )
            expect(result.structuredContent.notes?.[0]).not.toContain('covers at most')
        })

        describe('round trips', () => {
            const parameters = z.object(findCompletedTasks.parameters)
            const sent = () =>
                mockTodoistApi.getCompletedTasksByCompletionDate.mock.lastCall?.[0] as {
                    since: string
                    until: string
                }
            const call = (args: Record<string, unknown>) =>
                findCompletedTasks.execute(parameters.parse(args), mockTodoistApi)

            beforeEach(() => {
                mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                    items: [],
                    nextCursor: 'next-page',
                })
                mockTodoistApi.getUser.mockResolvedValue({
                    id: 'test-user-id',
                    email: 'test@example.com',
                    tzInfo: {
                        timezone: 'America/New_York',
                        gmtString: '-05:00',
                        hours: -5,
                        minutes: 0,
                        isDst: 0,
                    },
                } as unknown as CurrentUser)
            })

            it.each([
                [
                    'two moments',
                    '2026-01-01T12:00:00Z',
                    '2026-04-10T17:00:00-04:00',
                    '2026-01-01T12:00:00.000Z',
                    '2026-01-01T12:00:00.000Z',
                ],
                // 92 days before 01:00 summer time is midnight winter time.
                [
                    'a date and a moment',
                    '2026-01-01',
                    '2026-04-10T01:00:00-04:00',
                    '2026-01-01',
                    '2026-01-01T05:00:00.000Z',
                ],
                // The until is a padded date's midnight: the whole of April 10.
                [
                    'a moment and a midnight',
                    '2026-01-01T12:00:00Z',
                    '2026-04-10T00:00:00-05:00',
                    '2026-01-01T12:00:00.000Z',
                    '2026-01-01T12:00:00.000Z',
                ],
                [
                    'a moment and a date',
                    '2026-01-01T12:00:00Z',
                    '2026-04-10',
                    '2026-01-01T12:00:00.000Z',
                    '2026-01-01T12:00:00.000Z',
                ],
                ['two dates', '2026-01-01', '2026-04-10', '2026-01-01', '2026-01-01T05:00:00.000Z'],
                // 92 days before lands on a day's last millisecond, which would read as its date.
                [
                    'a clamp onto the end of a day',
                    '2026-01-01T12:00:00Z',
                    '2026-04-10T00:59:59.999-04:00',
                    '2026-01-01T12:00:00.000Z',
                    '2026-01-01T12:00:00.000Z',
                ],
                [
                    'a padded midnight and a moment',
                    '2026-01-01T00:00:00Z',
                    '2026-04-10T05:00:00Z',
                    '2026-01-01',
                    '2026-01-01T05:00:00.000Z',
                ],
            ])(
                'should search the same window again from the filters it reports, with %s',
                async (_, since, until, noteSince, sentSince) => {
                    const first = await call({ since, until })
                    const firstSent = sent()
                    const { appliedFilters } = first.structuredContent

                    await call({
                        since: appliedFilters.since,
                        until: appliedFilters.until,
                        cursor: first.structuredContent.nextCursor,
                    })
                    expect(sent()).toMatchObject({ since: firstSent.since, until: firstSent.until })
                    expect(first.structuredContent.notes?.[0]).toContain(`since "${noteSince}"`)

                    // The note's earlier range ends just before this one starts.
                    const earlierUntil = /until "([^"]+)" and no cursor/.exec(
                        first.structuredContent.notes?.[0] ?? '',
                    )?.[1]
                    await call({ since, until: earlierUntil })
                    // Every case starts on January 1, midnight in New York being 05:00 UTC.
                    expect(sent().since).toBe(sentSince)
                    expect(Date.parse(sent().until.replace(/999Z$/, 'Z')) + 1).toBe(
                        Date.parse(firstSent.since),
                    )
                },
            )
        })

        it.each([
            [
                'completion',
                '2026-01-01',
                '2026-04-03',
                '2026-01-02',
                'getBy "completion" covers at most 92 days, so only the most recent 92 were searched, from since "2026-01-02". For earlier tasks, call again with the same arguments but since "2026-01-01", until "2026-01-01" and no cursor.',
            ],
            [
                'due',
                '2026-03-01',
                '2026-04-12',
                '2026-03-02',
                'getBy "due" covers at most 42 days, so only the most recent 42 were searched, from since "2026-03-02". For earlier tasks, call again with the same arguments but since "2026-03-01", until "2026-03-01" and no cursor.',
            ],
        ] as const)(
            'should search the most recent part of a getBy "%s" range past the API limit, and say so',
            async (getBy, since, until, searchedSince, note) => {
                mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue(emptyPage)
                mockTodoistApi.getCompletedTasksByDueDate.mockResolvedValue(emptyPage)

                const result = await findCompletedTasks.execute(
                    { getBy, since, until, limit: 50, labels: [], labelsOperator: 'or' },
                    mockTodoistApi,
                )

                const endpoint =
                    getBy === 'due'
                        ? mockTodoistApi.getCompletedTasksByDueDate
                        : mockTodoistApi.getCompletedTasksByCompletionDate
                expect(endpoint).toHaveBeenCalledWith({
                    since: `${searchedSince}T00:00:00.000Z`,
                    until: `${until}T23:59:59.999999Z`,
                    limit: 50,
                })
                expect(result.structuredContent.notes?.[0]).toBe(note)
                // The next page asks for the same window.
                expect(result.structuredContent.appliedFilters).toMatchObject({
                    since: searchedSince,
                    until,
                })
            },
        )

        it('should search the most recent part of a date-time range past the API limit', async () => {
            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue(emptyPage)

            const result = await findCompletedTasks.execute(
                {
                    getBy: 'completion',
                    since: '2026-01-01T12:00:00.000Z',
                    until: '2026-04-10T12:00:00.000Z',
                    limit: 50,
                    labels: [],
                    labelsOperator: 'or',
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith(
                expect.objectContaining({
                    since: '2026-01-08T12:00:00.000Z',
                    until: '2026-04-10T12:00:00.000999Z',
                }),
            )
            expect(result.structuredContent.appliedFilters.since).toBe(
                '2026-01-08T12:00:00.000+00:00',
            )
            expect(result.structuredContent.notes?.[0]).toBe(
                'getBy "completion" covers at most 92 days, so only the most recent 92 were searched, from since "2026-01-08T12:00:00.000+00:00". For earlier tasks, call again with the same arguments but since "2026-01-01T12:00:00.000Z", until "2026-01-08T11:59:59.999+00:00" and no cursor.',
            )
        })

        it.each([
            [
                'completion',
                '2026-01-01',
                '2026-04-02',
                'getCompletedTasksByCompletionDate',
                'getCompletedTasksByDueDate',
            ],
            [
                'due',
                '2026-03-01',
                '2026-04-11',
                'getCompletedTasksByDueDate',
                'getCompletedTasksByCompletionDate',
            ],
        ] as const)(
            'should send a getBy "%s" range at the limit to the API whole',
            async (getBy, since, until, endpoint, otherEndpoint) => {
                mockTodoistApi[endpoint].mockResolvedValue(emptyPage)

                await findCompletedTasks.execute(
                    { getBy, since, until, limit: 50, labels: [], labelsOperator: 'or' },
                    mockTodoistApi,
                )

                // The API includes until itself and keeps completion times to the microsecond.
                expect(mockTodoistApi[endpoint]).toHaveBeenCalledWith({
                    since: `${since}T00:00:00.000Z`,
                    until: `${until}T23:59:59.999999Z`,
                    limit: 50,
                })
                expect(mockTodoistApi[otherEndpoint]).not.toHaveBeenCalled()
            },
        )

        it('should treat a direct call without getBy as "completion", the schema default', async () => {
            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue(emptyPage)
            const withoutGetBy = { since: '2026-01-01', until: '2026-04-02', limit: 50 }

            await findCompletedTasks.execute(
                withoutGetBy as Parameters<typeof findCompletedTasks.execute>[0],
                mockTodoistApi,
            )

            expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledOnce()
            expect(mockTodoistApi.getCompletedTasksByDueDate).not.toHaveBeenCalled()
        })

        it('should state both limits in its parameters', () => {
            expect(findCompletedTasks.parameters.getBy.description).toContain(
                'spans at most 92 days for "completion" and 42 for "due", both included',
            )
        })
    })

    describe('date parameters', () => {
        const schema = z.object(findCompletedTasks.parameters)

        it.each(['since', 'until'])('should accept a calendar date in %s', (field) => {
            expect(schema.safeParse({ [field]: '2024-02-29' }).success).toBe(true)
        })

        it.each([
            ['since', '2025-02-29'],
            ['since', '2025-8-1'],
            ['since', '2025-02-29T09:00:00Z'],
            ['until', '2025-02-30'],
            ['until', 'yesterday'],
        ])('should reject %s=%s', (field, value) => {
            expect(schema.safeParse({ [field]: value }).success).toBe(false)
        })
    })

    describe('error handling', () => {
        it('should propagate completion date API errors', async () => {
            const apiError = new Error('API Error: Invalid date range')
            mockTodoistApi.getCompletedTasksByCompletionDate.mockRejectedValue(apiError)

            await expect(
                findCompletedTasks.execute(
                    // invalid date range
                    {
                        getBy: 'completion',
                        limit: 50,
                        since: '2025-08-31',
                        until: '2025-08-01',
                        labels: [],
                        labelsOperator: 'or' as const,
                    },
                    mockTodoistApi,
                ),
            ).rejects.toThrow('API Error: Invalid date range')
        })

        it('should propagate due date API errors', async () => {
            const apiError = new Error('API Error: Project not found')
            mockTodoistApi.getCompletedTasksByDueDate.mockRejectedValue(apiError)

            await expect(
                findCompletedTasks.execute(
                    {
                        getBy: 'due',
                        limit: 50,
                        since: '2025-08-01',
                        until: '2025-08-31',
                        projectId: 'non-existent-project',
                        labels: [],
                        labelsOperator: 'or' as const,
                    },
                    mockTodoistApi,
                ),
            ).rejects.toThrow('API Error: Project not found')
        })
    })

    describe('inbox project ID resolution', () => {
        it('should resolve "inbox" to actual inbox project ID', async () => {
            const mockUser = createMockUser({
                inboxProjectId: TEST_IDS.PROJECT_INBOX,
                tzInfo: {
                    timezone: 'UTC',
                    gmtString: '+00:00',
                    hours: 0,
                    minutes: 0,
                    isDst: 0,
                },
            })
            const mockCompletedTasks: Task[] = [
                createMockTask({
                    id: '8485093760',
                    content: 'Completed inbox task',
                    projectId: TEST_IDS.PROJECT_INBOX,
                    completedAt: new Date('2025-08-15T12:00:00Z'),
                    url: 'https://todoist.com/showTask?id=8485093760',
                    addedAt: new Date('2025-08-13T22:09:56.123456Z'),
                }),
            ]

            // Mock getUser to return our mock user with inbox ID
            mockTodoistApi.getUser.mockResolvedValue(mockUser)

            // Mock the API response
            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                items: mockCompletedTasks,
                nextCursor: null,
            })

            const result = await findCompletedTasks.execute(
                {
                    getBy: 'completion',
                    since: '2025-08-15',
                    until: '2025-08-15',
                    projectId: 'inbox',
                    labels: [],
                    labelsOperator: 'or' as const,
                    limit: 50,
                },
                mockTodoistApi,
            )

            // Verify getUser was called
            expect(mockTodoistApi.getUser).toHaveBeenCalledTimes(1)

            // Verify getCompletedTasksByCompletionDate was called with resolved inbox project ID
            expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith(
                expect.objectContaining({
                    projectId: TEST_IDS.PROJECT_INBOX,
                    since: '2025-08-15T00:00:00.000Z',
                    until: '2025-08-15T23:59:59.999999Z',
                    limit: 50,
                }),
            )

            // Verify result contains the completed tasks
            expect(result.structuredContent.tasks).toEqual([
                expect.objectContaining({ id: '8485093760', content: 'Completed inbox task' }),
            ])
        })

        it('should use regular project ID when not "inbox"', async () => {
            const mockUser = createMockUser({
                tzInfo: {
                    timezone: 'UTC',
                    gmtString: '+00:00',
                    hours: 0,
                    minutes: 0,
                    isDst: 0,
                },
            })
            const mockCompletedTasks: Task[] = [
                createMockTask({
                    id: '8485093761',
                    content: 'Completed regular task',
                    projectId: '6cfCcrrCFg2xP94Q',
                    completedAt: new Date('2025-08-15T12:00:00Z'),
                    url: 'https://todoist.com/showTask?id=8485093761',
                    addedAt: new Date('2025-08-13T22:09:56.123456Z'),
                }),
            ]

            // Mock getUser (will be called for timezone, but inbox resolution won't happen)
            mockTodoistApi.getUser.mockResolvedValue(mockUser)

            // Mock the API response
            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                items: mockCompletedTasks,
                nextCursor: null,
            })

            await findCompletedTasks.execute(
                {
                    getBy: 'completion',
                    since: '2025-08-15',
                    until: '2025-08-15',
                    projectId: '6cfCcrrCFg2xP94Q',
                    labels: [],
                    labelsOperator: 'or' as const,
                    limit: 50,
                },
                mockTodoistApi,
            )

            // Verify getUser was called (for timezone info)
            expect(mockTodoistApi.getUser).toHaveBeenCalledTimes(1)

            // Verify getCompletedTasksByCompletionDate was called with original project ID
            expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith(
                expect.objectContaining({
                    projectId: '6cfCcrrCFg2xP94Q',
                    since: '2025-08-15T00:00:00.000Z',
                    until: '2025-08-15T23:59:59.999999Z',
                    limit: 50,
                }),
            )
        })
    })

    describe('responsibleUser resolution with current user', () => {
        const brennaUser = {
            id: 'brenna-user-id',
            fullName: 'Brenna Smith',
            email: 'brenna@example.com',
            tzInfo: {
                timezone: 'UTC',
                gmtString: '+00:00',
                hours: 0,
                minutes: 0,
                isDst: 0,
            },
        } as CurrentUser

        it.each([
            { name: 'exact full name', responsibleUser: 'Brenna Smith' },
            { name: 'email', responsibleUser: 'brenna@example.com' },
            { name: 'partial name', responsibleUser: 'brenna' },
            { name: 'user ID', responsibleUser: 'brenna-user-id' },
        ])(
            'should resolve responsibleUser to current user by $name',
            async ({ responsibleUser }) => {
                mockTodoistApi.getUser.mockResolvedValue(brennaUser)
                mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                    items: [],
                    nextCursor: null,
                })

                await findCompletedTasks.execute(
                    {
                        getBy: 'completion',
                        since: '2025-08-15',
                        until: '2025-08-15',
                        responsibleUser,
                        labels: [],
                        labelsOperator: 'or' as const,
                        limit: 50,
                    },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith(
                    expect.objectContaining({
                        filterQuery: 'assigned to: brenna@example.com',
                        filterLang: 'en',
                    }),
                )
            },
        )

        it.each([
            { name: 'the current user', responsibleUser: '1234567', email: 'brenna@example.com' },
            {
                name: 'a collaborator',
                responsibleUser: 'Hk8vX2mQpL4rT9wZ',
                email: 'ada@example.com',
            },
        ])(
            'should filter by the email of $name when responsibleUser is their user ID',
            async ({ responsibleUser, email }) => {
                mockTodoistApi.getUser.mockResolvedValue({ ...brennaUser, id: '1234567' })
                mockTodoistApi.getProjects.mockResolvedValue({
                    results: [{ id: 'shared-project', isShared: true }],
                    nextCursor: null,
                } as unknown as Awaited<ReturnType<TodoistApi['getProjects']>>)
                mockTodoistApi.getProjectCollaborators.mockResolvedValue({
                    results: [{ id: 'Hk8vX2mQpL4rT9wZ', name: 'Ada', email: 'ada@example.com' }],
                    nextCursor: null,
                } as unknown as Awaited<ReturnType<TodoistApi['getProjectCollaborators']>>)
                mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                    items: [],
                    nextCursor: null,
                })

                await findCompletedTasks.execute(
                    {
                        getBy: 'completion',
                        since: '2025-08-15',
                        until: '2025-08-15',
                        responsibleUser,
                        labels: [],
                        labelsOperator: 'or' as const,
                        limit: 50,
                    },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.getCompletedTasksByCompletionDate).toHaveBeenCalledWith(
                    expect.objectContaining({
                        filterQuery: `assigned to: ${email}`,
                        filterLang: 'en',
                    }),
                )
            },
        )

        it('should throw error when responsibleUser does not match current user and no collaborators exist', async () => {
            await expect(
                findCompletedTasks.execute(
                    {
                        getBy: 'completion',
                        since: '2025-08-15',
                        until: '2025-08-15',
                        responsibleUser: 'nonexistent-user',
                        labels: [],
                        labelsOperator: 'or' as const,
                        limit: 50,
                    },
                    mockTodoistApi,
                ),
            ).rejects.toThrow('Could not find user: "nonexistent-user"')
        })
    })

    describe('long descriptions', () => {
        it('should replace a long description with a preview, and say so once', async () => {
            mockTodoistApi.getCompletedTasksByCompletionDate.mockResolvedValue({
                items: [
                    createMockTask({ id: '1', description: 'a'.repeat(200) + 'b'.repeat(1801) }),
                ],
                nextCursor: null,
            })

            const result = await findCompletedTasks.execute(
                {
                    getBy: 'completion',
                    limit: 50,
                    since: '2025-08-10',
                    until: '2025-08-15',
                    labels: [],
                    labelsOperator: 'or' as const,
                },
                mockTodoistApi,
            )

            expect(result.structuredContent.tasks).toEqual([
                expect.objectContaining({
                    id: '1',
                    descriptionPreview: `${'a'.repeat(199)}…`,
                }),
            ])
            expect(result.structuredContent.tasks[0]).not.toHaveProperty('description')
            expect(result.structuredContent.notes).toHaveLength(2)
            expect(result.structuredContent.notes).toContainEqual(LISTED_DESCRIPTION_NOTE)
            // The server sends only the fields the output schema declares.
            expect(
                getToolOutput(result, { outputSchema: z.object(findCompletedTasks.outputSchema) })
                    .structuredContent,
            ).toEqual(result.structuredContent)
        })
    })
})
