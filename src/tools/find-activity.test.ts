import type { ACTIVITY_EVENT_TYPES, ActivityEvent, TodoistApi } from '@todoist/sdk'
import { type Mocked, vi } from 'vitest'
import { z } from 'zod'
import { formatToolExecutionError } from '../tool-execution-error.js'
import { createApiError, createMockUser } from '../utils/test-helpers.js'
import { ToolNames } from '../utils/tool-names.js'
import { findActivity } from './find-activity.js'

const mockTodoistApi = {
    getActivityLogs: vi.fn(),
    getUser: vi.fn(),
    getProjectCollaborators: vi.fn(),
} as unknown as Mocked<TodoistApi>

const { FIND_ACTIVITY } = ToolNames

/**
 * Helper to create a mock activity event
 */
function createMockActivityEvent(overrides: Partial<ActivityEvent> = {}): ActivityEvent {
    return {
        id: 'event-123',
        objectType: 'task',
        objectId: 'task-456',
        eventType: 'added',
        eventDate: new Date('2024-10-23T10:30:00Z'),
        parentProjectId: 'project-789',
        parentItemId: null,
        initiatorId: 'user-001',
        extraData: null,
        ...overrides,
    }
}

describe(`${FIND_ACTIVITY} tool`, () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mockTodoistApi.getUser.mockResolvedValue(createMockUser())
    })

    describe('basic functionality', () => {
        it('should retrieve activity events with default parameters', async () => {
            const mockEvents: ActivityEvent[] = [
                createMockActivityEvent({
                    id: 'event-1',
                    eventType: 'added',
                    eventDate: new Date('2024-10-23T10:00:00Z'),
                }),
                createMockActivityEvent({
                    id: 'event-2',
                    eventType: 'completed',
                    eventDate: new Date('2024-10-23T11:00:00Z'),
                }),
            ]

            mockTodoistApi.getActivityLogs.mockResolvedValue({
                results: mockEvents,
                nextCursor: null,
            })

            const result = await findActivity.execute({ limit: 20 }, mockTodoistApi)

            expect(mockTodoistApi.getActivityLogs).toHaveBeenCalledWith({
                limit: 20,
                cursor: null,
            })
            expect(result.structuredContent).toEqual({
                events: [
                    expect.objectContaining({
                        id: 'event-1',
                        eventType: 'added',
                        eventDate: '2024-10-23T10:00:00.000Z',
                        initiatorId: 'user-001',
                    }),
                    expect.objectContaining({
                        id: 'event-2',
                        eventType: 'completed',
                        eventDate: '2024-10-23T11:00:00.000Z',
                    }),
                ],
                hasMore: false,
                notes: ['Display event times in UTC.'],
            })
            expect(mockTodoistApi.getUser).toHaveBeenCalledTimes(1)
            expect(mockTodoistApi.getProjectCollaborators).not.toHaveBeenCalled()
        })

        it('should handle empty results', async () => {
            mockTodoistApi.getActivityLogs.mockResolvedValue({
                results: [],
                nextCursor: null,
            })

            const result = await findActivity.execute({ limit: 20 }, mockTodoistApi)

            expect(result.structuredContent).toEqual({
                events: [],
                hasMore: false,
                notes: ['Activity logs only show recent events.'],
            })
            expect(mockTodoistApi.getUser).not.toHaveBeenCalled()
        })

        it("should return the task's content an event carries", async () => {
            mockTodoistApi.getActivityLogs.mockResolvedValue({
                results: [
                    createMockActivityEvent({
                        eventType: 'completed',
                        extraData: { content: 'Buy groceries' },
                    }),
                ],
                nextCursor: null,
            })

            const result = await findActivity.execute({ limit: 20 }, mockTodoistApi)

            expect(result.structuredContent.events[0]?.extraData).toEqual({
                content: 'Buy groceries',
            })
        })

        it('should handle pagination with cursor', async () => {
            const mockEvents: ActivityEvent[] = Array.from({ length: 20 }, (_, i) =>
                createMockActivityEvent({
                    id: `event-${i}`,
                    objectId: `task-${i}`,
                }),
            )

            mockTodoistApi.getActivityLogs.mockResolvedValue({
                results: mockEvents,
                nextCursor: 'next-page-cursor',
            })

            const result = await findActivity.execute(
                { limit: 20, cursor: 'current-cursor' },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getActivityLogs).toHaveBeenCalledWith({
                limit: 20,
                cursor: 'current-cursor',
            })

            expect(result.structuredContent.nextCursor).toBe('next-page-cursor')
            expect(result.structuredContent.hasMore).toBe(true)
            expect(result.structuredContent.notes).toEqual(['Display event times in UTC.'])
        })
    })

    describe('event times', () => {
        it('returns the local time zone for winter and summer events on the previous local day', async () => {
            mockTodoistApi.getUser.mockResolvedValue(
                createMockUser({
                    tzInfo: {
                        timezone: 'America/Chicago',
                        gmtString: '-06:00',
                        hours: -6,
                        minutes: 0,
                        isDst: 0,
                    },
                }),
            )
            mockTodoistApi.getActivityLogs.mockResolvedValue({
                results: ['2026-11-24T02:30:00Z', '2026-07-05T01:30:00Z'].map((date) =>
                    createMockActivityEvent({ eventDate: new Date(date) }),
                ),
                nextCursor: null,
            })

            const { structuredContent } = await findActivity.execute({ limit: 20 }, mockTodoistApi)

            expect(structuredContent.notes).toEqual(['Display event times in America/Chicago.'])
            const localDate = new Intl.DateTimeFormat('sv-SE', {
                timeZone: 'America/Chicago',
                dateStyle: 'short',
                timeStyle: 'short',
            })
            expect(
                structuredContent.events.map(({ eventDate }) =>
                    localDate.format(new Date(eventDate)),
                ),
            ).toEqual(['2026-11-23 20:30', '2026-07-04 20:30'])
        })

        it.each([
            { timezone: 'GMT -6:00', gmtString: '-06:00', hours: -6 },
            { timezone: 'GMT +5:00', gmtString: '+05:00', hours: 5 },
            { timezone: 'GMT +13:00', gmtString: '+13:00', hours: 13 },
        ])(
            'returns the offset of the fixed-offset time zone $timezone',
            async ({ timezone, gmtString, hours }) => {
                mockTodoistApi.getUser.mockResolvedValue(
                    createMockUser({
                        tzInfo: { timezone, gmtString, hours, minutes: 0, isDst: 0 },
                    }),
                )
                mockTodoistApi.getActivityLogs.mockResolvedValue({
                    results: [createMockActivityEvent()],
                    nextCursor: null,
                })

                const { structuredContent } = await findActivity.execute(
                    { limit: 20 },
                    mockTodoistApi,
                )

                expect(structuredContent.notes).toEqual([`Display event times in ${gmtString}.`])
            },
        )

        it.each(['unavailable', 'unknown zone'])(
            'retains events in UTC when the user time zone is %s',
            async (cause) => {
                if (cause === 'unavailable') {
                    mockTodoistApi.getUser.mockRejectedValue(new Error('User lookup failed'))
                } else {
                    mockTodoistApi.getUser.mockResolvedValue(
                        createMockUser({
                            tzInfo: {
                                timezone: 'Unknown/Zone',
                                gmtString: '+05:00',
                                hours: 5,
                                minutes: 0,
                                isDst: 0,
                            },
                        }),
                    )
                }
                mockTodoistApi.getActivityLogs.mockResolvedValue({
                    results: [createMockActivityEvent()],
                    nextCursor: null,
                })

                const { structuredContent } = await findActivity.execute(
                    { limit: 20 },
                    mockTodoistApi,
                )

                expect(structuredContent.notes).toEqual(['Display event times in UTC.'])
                expect(structuredContent.events[0]?.eventDate).toBe('2024-10-23T10:30:00.000Z')
            },
        )
    })

    describe('filtering', () => {
        it.each(['dateFrom', 'dateTo'] as const)('should reject non-ISO values for %s', (field) => {
            const result = z.object(findActivity.parameters).safeParse({ [field]: 'tomorrow' })

            expect(result.success).toBe(false)
        })

        it('should accept moved as an event type', () => {
            const result = z.object(findActivity.parameters).safeParse({ eventType: 'moved' })

            expect(result.success).toBe(true)
        })

        it('should normalize empty date filters to undefined', () => {
            const parsed = z.object(findActivity.parameters).parse({ dateFrom: '', dateTo: '' })

            expect(parsed.dateFrom).toBeUndefined()
            expect(parsed.dateTo).toBeUndefined()
        })

        it('should filter activity events by an inclusive/exclusive date range', async () => {
            const mockEvents: ActivityEvent[] = [
                createMockActivityEvent({
                    eventType: 'completed',
                    eventDate: new Date('2026-08-02T12:00:00-04:00'),
                }),
            ]

            mockTodoistApi.getActivityLogs.mockResolvedValue({
                results: mockEvents,
                nextCursor: null,
            })

            await findActivity.execute(
                {
                    objectType: 'task',
                    eventType: 'completed',
                    dateFrom: '2026-08-02T00:00:00-04:00',
                    dateTo: '2026-08-03T00:00:00-04:00',
                    limit: 20,
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getActivityLogs).toHaveBeenCalledWith({
                objectEventTypes: 'task:completed',
                dateFrom: '2026-08-02T00:00:00-04:00',
                dateTo: '2026-08-03T00:00:00-04:00',
                limit: 20,
                cursor: null,
            })
        })

        it.each([
            ['the same date', '2026-08-02', '2026-08-02', '2026-08-03'],
            ['the last day of a year', '2026-12-31', '2026-12-31', '2027-01-01'],
        ])(
            'should search the whole day when a date-only dateTo is on %s',
            async (_, dateFrom, dateTo, searchedTo) => {
                mockTodoistApi.getActivityLogs.mockResolvedValue({ results: [], nextCursor: null })

                const result = await findActivity.execute(
                    { dateFrom, dateTo, limit: 20 },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.getActivityLogs).toHaveBeenCalledWith(
                    expect.objectContaining({ dateFrom, dateTo: searchedTo }),
                )
                expect(result.structuredContent.notes).toContain(
                    `dateTo is exclusive, so the search ended at the start of ${searchedTo} to cover all of ${dateTo}.`,
                )
            },
        )

        it.each([
            ['a later date', '2026-08-02', '2026-08-05'],
            ['an earlier date', '2026-08-02', '2026-08-01'],
            ['the same date-time', '2026-08-02T00:00:00Z', '2026-08-02T00:00:00Z'],
            ['the day of a date-time start', '2026-08-02T09:00:00-04:00', '2026-08-02'],
            ['no start', undefined, '2026-08-02'],
        ])('should pass dateTo through when it is %s', async (_, dateFrom, dateTo) => {
            mockTodoistApi.getActivityLogs.mockResolvedValue({ results: [], nextCursor: null })

            const result = await findActivity.execute(
                { dateFrom, dateTo, limit: 20 },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getActivityLogs).toHaveBeenCalledWith(
                expect.objectContaining({ dateTo }),
            )
            expect(result.structuredContent.notes.join(' ')).not.toContain('dateTo is exclusive')
        })

        it.each([
            ['task', 'added'],
            ['project', 'updated'],
            ['comment', 'deleted'],
        ])('should filter by object type: %s', async (objectType, eventType) => {
            const mockEvents: ActivityEvent[] = [
                createMockActivityEvent({
                    objectType: objectType as ActivityEvent['objectType'],
                    eventType: eventType as ActivityEvent['eventType'],
                }),
            ]

            mockTodoistApi.getActivityLogs.mockResolvedValue({
                results: mockEvents,
                nextCursor: null,
            })

            await findActivity.execute(
                { objectType: objectType as 'task' | 'project' | 'comment', limit: 20 },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getActivityLogs).toHaveBeenCalledWith({
                objectEventTypes: `${objectType}:`,
                limit: 20,
                cursor: null,
            })
        })

        it.each([
            ['added', 'task-1'],
            ['completed', 'task-2'],
            ['updated', 'task-3'],
            ['deleted', 'task-4'],
            ['moved', 'task-5'],
        ])('should filter by event type: %s', async (eventType, objectId) => {
            const mockEvents: ActivityEvent[] = [
                createMockActivityEvent({
                    eventType: eventType as ActivityEvent['eventType'],
                    objectId,
                }),
            ]

            mockTodoistApi.getActivityLogs.mockResolvedValue({
                results: mockEvents,
                nextCursor: null,
            })

            await findActivity.execute(
                {
                    eventType: eventType as (typeof ACTIVITY_EVENT_TYPES)[number],
                    limit: 20,
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getActivityLogs).toHaveBeenCalledWith({
                objectEventTypes: `:${eventType}`,
                limit: 20,
                cursor: null,
            })
        })

        it('should send objectType along with objectId', async () => {
            mockTodoistApi.getActivityLogs.mockResolvedValue({
                results: [createMockActivityEvent()],
                nextCursor: null,
            })

            await findActivity.execute(
                { objectType: 'task', objectId: 'task-123', limit: 20 },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getActivityLogs).toHaveBeenCalledWith({
                objectEventTypes: 'task:',
                objectId: 'task-123',
                limit: 20,
                cursor: null,
            })
        })

        // The API cannot apply objectId without the object's type, and an
        // eventType alone (":completed") names no type.
        it.each([
            ['on its own', {}],
            ['with only eventType', { eventType: 'completed' as const }],
        ])('should reject objectId %s', async (_label, extraArgs) => {
            await expect(
                findActivity.execute(
                    { objectId: 'task-123', limit: 20, ...extraArgs },
                    mockTodoistApi,
                ),
            ).rejects.toThrow('objectId requires objectType')

            expect(mockTodoistApi.getActivityLogs).not.toHaveBeenCalled()
        })

        it.each([
            ['projectId', 'project-abc', { parentProjectId: 'project-abc' }],
            ['taskId', 'parent-task-789', { parentItemId: 'parent-task-789' }],
            ['initiatorId', 'user-alice', { initiatorId: 'user-alice' }],
        ])('should filter by %s', async (filterName, filterId, expectedApiCall) => {
            const mockEvents: ActivityEvent[] = [createMockActivityEvent()]

            mockTodoistApi.getActivityLogs.mockResolvedValue({
                results: mockEvents,
                nextCursor: null,
            })

            const args: Record<string, unknown> = { limit: 20 }
            args[filterName] = filterId

            await findActivity.execute(
                args as Parameters<typeof findActivity.execute>[0],
                mockTodoistApi,
            )

            expect(mockTodoistApi.getActivityLogs).toHaveBeenCalledWith({
                ...expectedApiCall,
                limit: 20,
                cursor: null,
            })
        })

        it('should support multiple filters simultaneously', async () => {
            const mockEvents: ActivityEvent[] = [
                createMockActivityEvent({
                    objectType: 'task',
                    eventType: 'completed',
                    parentProjectId: 'project-work',
                    initiatorId: 'user-bob',
                }),
            ]

            mockTodoistApi.getActivityLogs.mockResolvedValue({
                results: mockEvents,
                nextCursor: null,
            })

            await findActivity.execute(
                {
                    objectType: 'task',
                    eventType: 'completed',
                    projectId: 'project-work',
                    initiatorId: 'user-bob',
                    limit: 50,
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getActivityLogs).toHaveBeenCalledWith({
                objectEventTypes: 'task:completed',
                parentProjectId: 'project-work',
                initiatorId: 'user-bob',
                limit: 50,
                cursor: null,
            })
        })
    })

    describe("past the plan's activity history", () => {
        // What the API answers a free plan for a date older than the 7 days it keeps.
        function historyLimitError(overrides: Partial<Parameters<typeof createApiError>[0]> = {}) {
            return createApiError({
                status: 403,
                error: "Activity older than the plan's history limit is a premium only feature",
                tag: 'PREMIUM_ONLY',
                code: 32,
                ...overrides,
            })
        }

        it('should keep a same-day range whole after dropping dateFrom, and say how to page it', async () => {
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
            mockTodoistApi.getActivityLogs
                .mockRejectedValueOnce(historyLimitError())
                .mockResolvedValueOnce({ results: [createMockActivityEvent()], nextCursor: 'next' })

            const result = await findActivity.execute(
                { dateFrom: '2026-12-11', dateTo: '2026-12-11', limit: 20 },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getActivityLogs).toHaveBeenNthCalledWith(
                1,
                expect.objectContaining({ dateFrom: '2026-12-11', dateTo: '2026-12-12' }),
            )
            expect(mockTodoistApi.getActivityLogs).toHaveBeenNthCalledWith(2, {
                dateTo: '2026-12-12',
                cursor: null,
                limit: 20,
            })
            expect(result.structuredContent.notes.join(' ')).toContain(
                'Leave out dateFrom and pass dateTo "2026-12-12" when fetching the next page.',
            )
            warn.mockRestore()
        })

        it('should start at the oldest activity the plan keeps when dateFrom is older, and say so', async () => {
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
            const event = createMockActivityEvent()
            mockTodoistApi.getActivityLogs
                .mockRejectedValueOnce(historyLimitError())
                .mockResolvedValueOnce({ results: [event], nextCursor: 'next' })

            const result = await findActivity.execute(
                {
                    objectType: 'task',
                    eventType: 'completed',
                    dateFrom: '2026-11-01T00:00:00+01:00',
                    dateTo: '2026-12-10T00:00:00+01:00',
                    cursor: 'page-2',
                    limit: 20,
                },
                mockTodoistApi,
            )

            const kept = {
                objectEventTypes: 'task:completed',
                dateTo: '2026-12-10T00:00:00+01:00',
                cursor: 'page-2',
                limit: 20,
            }
            expect(mockTodoistApi.getActivityLogs).toHaveBeenNthCalledWith(1, {
                ...kept,
                dateFrom: '2026-11-01T00:00:00+01:00',
            })
            expect(mockTodoistApi.getActivityLogs).toHaveBeenNthCalledWith(2, kept)
            // Counted, so the logs show how often a plan cuts a range short.
            expect(warn).toHaveBeenCalledWith(
                'find-activity: searched only the activity the plan keeps',
                {
                    fallback: 'date_from_dropped',
                },
            )
            warn.mockRestore()
            expect(result.structuredContent).toMatchObject({
                events: [expect.objectContaining({ id: event.id })],
                nextCursor: 'next',
                notes: [
                    "dateFrom is older than the user's plan keeps activity (7 days on the free plan), so only the part of the range it keeps was searched. Leave out dateFrom when fetching the next page. Tell the user that older activity needs a plan upgrade.",
                    expect.stringMatching(/^Display event times in /),
                ],
            })
        })

        it('should keep the plan note when the part the plan keeps has no activity', async () => {
            mockTodoistApi.getActivityLogs
                .mockRejectedValueOnce(historyLimitError())
                .mockResolvedValueOnce({ results: [], nextCursor: null })

            const result = await findActivity.execute(
                { dateFrom: '2026-11-01', limit: 20 },
                mockTodoistApi,
            )

            expect(result.structuredContent.notes).toEqual([
                "dateFrom is older than the user's plan keeps activity (7 days on the free plan), so only the part of the range it keeps was searched. Tell the user that older activity needs a plan upgrade.",
                'Activity logs only show recent events.',
            ])
            expect(mockTodoistApi.getUser).not.toHaveBeenCalled()
        })

        it('should not mention the plan when dateFrom is within it', async () => {
            mockTodoistApi.getActivityLogs.mockResolvedValue({ results: [], nextCursor: null })

            const result = await findActivity.execute(
                { dateFrom: '2026-12-09', limit: 20 },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getActivityLogs).toHaveBeenCalledTimes(1)
            expect(result.structuredContent.notes).toEqual([
                'Activity logs only show recent events.',
            ])
        })

        it.each([
            [
                'with a dateFrom it dropped',
                { dateFrom: '2026-11-01T00:00:00Z', dateTo: '2026-11-20T00:00:00Z' },
                2,
            ],
            ['without a dateFrom', { dateTo: '2026-11-20T00:00:00Z' }, 1],
        ])(
            'should say not to retry when all of the range is too old, %s, keeping the last refusal for the logs',
            async (_label, dates, calls) => {
                const last = historyLimitError()
                if (calls === 2)
                    mockTodoistApi.getActivityLogs.mockRejectedValueOnce(historyLimitError())
                mockTodoistApi.getActivityLogs.mockRejectedValueOnce(last)

                const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

                const error = await findActivity
                    .execute({ ...dates, limit: 20 }, mockTodoistApi)
                    .catch((thrown: unknown) => thrown)

                // Nothing was searched, so the fallback isn't counted.
                expect(warn).not.toHaveBeenCalled()
                warn.mockRestore()
                expect(mockTodoistApi.getActivityLogs).toHaveBeenCalledTimes(calls)
                expect(mockTodoistApi.getActivityLogs).toHaveBeenLastCalledWith({
                    dateTo: '2026-11-20T00:00:00Z',
                    cursor: null,
                    limit: 20,
                })
                expect(error).toMatchObject({
                    name: 'ActivityHistoryLimitError',
                    tag: 'PREMIUM_ONLY',
                    code: 32,
                })
                expect((error as Error).cause).toBe(last)
                expect(formatToolExecutionError(error)).toBe(
                    "All of this range is older than the user's plan keeps activity (7 days on the free plan), so retrying will not help. Tell the user that this activity needs a plan upgrade.",
                )
            },
        )

        it('should pass on another failure of the retry as it is', async () => {
            const outage = createApiError({ status: 503, error: 'Service unavailable' })
            mockTodoistApi.getActivityLogs
                .mockRejectedValueOnce(historyLimitError())
                .mockRejectedValueOnce(outage)

            await expect(
                findActivity.execute({ dateFrom: '2026-11-01', limit: 20 }, mockTodoistApi),
            ).rejects.toBe(outage)
        })

        it.each([
            ['no activity log at all', { error: 'Activity log is a premium only feature' }],
            ['a near match', { error: 'Activity history limited to premium users' }],
            ['another status', { status: 400 }],
            ['another tag', { tag: 'INVALID_ARGUMENT_VALUE' }],
            ['another code', { code: 20 }],
        ])('should leave %s to the shared explanation', async (_label, overrides) => {
            const refusal = historyLimitError(overrides)
            mockTodoistApi.getActivityLogs.mockRejectedValue(refusal)

            await expect(
                findActivity.execute({ dateFrom: '2026-12-09', limit: 20 }, mockTodoistApi),
            ).rejects.toBe(refusal)
            // Retrying without dateFrom would widen the range for an unrelated failure.
            expect(mockTodoistApi.getActivityLogs).toHaveBeenCalledTimes(1)
        })
    })

    describe('event fields', () => {
        it('should leave a priority that is not an API priority as it is', async () => {
            mockTodoistApi.getActivityLogs.mockResolvedValue({
                results: [
                    createMockActivityEvent({
                        extraData: { priority: 0, lastPriority: 'high', order: 4 },
                    }),
                ],
                nextCursor: null,
            })

            const result = await findActivity.execute({ limit: 20 }, mockTodoistApi)

            expect(result.structuredContent.events[0]?.extraData).toEqual({
                priority: 0,
                lastPriority: 'high',
                order: 4,
            })
        })
    })
})
