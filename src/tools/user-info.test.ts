import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv'
import { getToolOutput } from '@todoist/mcp-core'
import { listAdvertisedTools } from '@todoist/mcp-core/testing'
import type { CurrentUser, TodoistApi } from '@todoist/sdk'
import { type Mocked, vi } from 'vitest'
import { z } from 'zod'
import { getMcpServer } from '../mcp-server.js'
import { TEST_ERRORS } from '../utils/test-helpers.js'
import { ToolNames } from '../utils/tool-names.js'
import { userInfo } from './user-info.js'

// Mock the Todoist API
const mockTodoistApi = {
    getUser: vi.fn(),
} as unknown as Mocked<TodoistApi>

const { USER_INFO } = ToolNames

// Helper function to create a mock user with default values that can be overridden
function createMockUser(overrides: Partial<CurrentUser> = {}): CurrentUser {
    return {
        id: '123',
        fullName: 'Test User',
        email: 'test@example.com',
        isPremium: true,
        premiumStatus: 'current_personal_plan',
        completedToday: 12,
        dailyGoal: 10,
        weeklyGoal: 100,
        startDay: 1, // Monday
        tzInfo: {
            timezone: 'Europe/Madrid',
            gmtString: '+02:00',
            hours: 2,
            minutes: 0,
            isDst: 1,
        },
        lang: 'en',
        avatarBig: 'https://example.com/avatar.jpg',
        avatarMedium: null,
        avatarS640: null,
        avatarSmall: null,
        karma: 86394.0,
        karmaTrend: 'up',
        nextWeek: 1,
        weekendStartDay: 6,
        timeFormat: 0,
        dateFormat: 0,
        daysOff: [6, 7],
        businessAccountId: null,
        completedCount: 102920,
        inboxProjectId: '6PVw8cMf7m8fWwRp',
        startPage: 'overdue',
        ...overrides,
    }
}

describe(`${USER_INFO} tool`, () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('should generate user info with all required fields', async () => {
        const mockUser = createMockUser()

        mockTodoistApi.getUser.mockResolvedValue(mockUser)

        const result = await userInfo.execute({}, mockTodoistApi)

        expect(mockTodoistApi.getUser).toHaveBeenCalledWith()

        // Test structured content
        const structuredContent = result.structuredContent
        expect(structuredContent).toEqual(
            expect.objectContaining({
                type: 'user_info',
                userId: '123',
                fullName: 'Test User',
                email: 'test@example.com',
                timezone: 'Europe/Madrid',
                lang: 'en',
                startDay: 1,
                startDayName: 'Monday',
                completedToday: 12,
                dailyGoal: 10,
                weeklyGoal: 100,
                plan: 'Todoist Pro',
                currentLocalTime: expect.any(String),
                weekStartDate: expect.any(String),
                weekEndDate: expect.any(String),
                currentWeekNumber: expect.any(Number),
            }),
        )

        // Verify date formats
        expect(structuredContent.weekStartDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
        expect(structuredContent.weekEndDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
        expect(structuredContent.currentLocalTime).toMatch(
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/,
        )
    })

    it('should handle missing timezone info', async () => {
        const mockUser = createMockUser({
            isPremium: false,
            tzInfo: {
                timezone: 'UTC',
                gmtString: '+00:00',
                hours: 0,
                minutes: 0,
                isDst: 0,
            },
        })

        mockTodoistApi.getUser.mockResolvedValue(mockUser)

        const result = await userInfo.execute({}, mockTodoistApi)

        const structuredContent = result.structuredContent
        expect(structuredContent.timezone).toBe('UTC')
        expect(structuredContent.startDay).toBe(1)
        expect(structuredContent.startDayName).toBe('Monday')
        expect(structuredContent.plan).toBe('Todoist Free')
    })

    it('should handle invalid timezone and fallback to UTC', async () => {
        const mockUser = createMockUser({
            startDay: 2, // Tuesday
            tzInfo: {
                timezone: 'Invalid/Timezone',
                gmtString: '+05:30',
                hours: 5,
                minutes: 30,
                isDst: 0,
            },
        })

        mockTodoistApi.getUser.mockResolvedValue(mockUser)

        const result = await userInfo.execute({}, mockTodoistApi)

        const structuredContent = result.structuredContent
        expect(structuredContent.timezone).toBe('UTC') // Should be UTC, not the invalid timezone
        expect(structuredContent.startDay).toBe(2)
        expect(structuredContent.startDayName).toBe('Tuesday')
        expect(structuredContent.currentLocalTime).toMatch(
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/,
        )
    })

    // Todoist writes regional variants with an underscore, which the tool passes on as it is.
    it.each(['en', 'pt_BR', 'zh_TW'])('should return the user’s language, %s', async (lang) => {
        mockTodoistApi.getUser.mockResolvedValue(createMockUser({ lang }))

        const { structuredContent } = await userInfo.execute({}, mockTodoistApi)

        expect(structuredContent.lang).toBe(lang)
    })

    // Clients cache the tool list for up to an hour and reject a result carrying a field their
    // cached output schema doesn't declare, so the schema declared `lang` a release before the
    // tool returned it.
    it('should advertise an output schema that accepts the user’s language', async () => {
        const tools = await listAdvertisedTools(getMcpServer({ token: 'test-token' }))
        const schema = tools.find((tool) => tool.name === USER_INFO)?.outputSchema
        mockTodoistApi.getUser.mockResolvedValue(createMockUser({ lang: 'pt_BR' }))
        const { structuredContent } = await userInfo.execute({}, mockTodoistApi)

        expect(schema).toBeDefined()
        const check = new AjvJsonSchemaValidator().getValidator(schema ?? {})(structuredContent)
        expect(structuredContent.lang).toBe('pt_BR')
        expect(check).toEqual(expect.objectContaining({ valid: true, errorMessage: undefined }))
    })

    it('should propagate API errors', async () => {
        const apiError = new Error(TEST_ERRORS.API_UNAUTHORIZED)
        mockTodoistApi.getUser.mockRejectedValue(apiError)

        await expect(userInfo.execute({}, mockTodoistApi)).rejects.toThrow(
            TEST_ERRORS.API_UNAUTHORIZED,
        )
    })

    describe('current local time', () => {
        afterEach(() => {
            vi.useRealTimers()
        })

        // ISO 8601 with the offset, so "12/09/2026" can't be read as 12 September, and a model
        // can compare it with dates and turn it into ranges without guessing the zone.
        it.each([
            { timezone: 'UTC', expected: '2026-12-10T05:57:07+00:00' },
            { timezone: 'Asia/Kolkata', expected: '2026-12-10T11:27:07+05:30' },
            { timezone: 'America/Los_Angeles', expected: '2026-12-09T21:57:07-08:00' },
            { timezone: 'Pacific/Auckland', expected: '2026-12-10T18:57:07+13:00' },
            { timezone: 'Not/AZone', expected: '2026-12-10T05:57:07+00:00' },
        ])('gives $expected in $timezone', async ({ timezone, expected }) => {
            vi.useFakeTimers({ toFake: ['Date'] })
            vi.setSystemTime(new Date('2026-12-10T05:57:07Z'))
            mockTodoistApi.getUser.mockResolvedValue(
                createMockUser({
                    tzInfo: { timezone, gmtString: '+00:00', hours: 0, minutes: 0, isDst: 0 },
                }),
            )

            const result = await userInfo.execute({}, mockTodoistApi)

            expect(result.structuredContent.currentLocalTime).toBe(expected)
            const { content } = getToolOutput(result, {
                outputSchema: z.object(userInfo.outputSchema),
            })
            expect(content[0]).toMatchObject({
                type: 'text',
                text: expect.stringContaining(expected),
            })
        })
    })

    describe('fixed-offset time zones', () => {
        afterEach(() => {
            vi.useRealTimers()
        })

        // Todoist names some zones by their offset, which Intl does not accept as a name.
        it.each([
            {
                timezone: 'GMT -6:00',
                gmtString: '-06:00',
                hours: -6,
                expected: {
                    timezone: '-06:00',
                    currentLocalTime: '2026-12-12T19:00:00-06:00',
                    weekStartDate: '2026-12-06',
                    weekEndDate: '2026-12-12',
                    currentWeekNumber: 49,
                },
            },
            {
                timezone: 'GMT +5:00',
                gmtString: '+05:00',
                hours: 5,
                expected: {
                    timezone: '+05:00',
                    currentLocalTime: '2026-12-13T06:00:00+05:00',
                    weekStartDate: '2026-12-13',
                    weekEndDate: '2026-12-19',
                    currentWeekNumber: 50,
                },
            },
            {
                timezone: 'GMT +13:00',
                gmtString: '+13:00',
                hours: 13,
                expected: {
                    timezone: '+13:00',
                    currentLocalTime: '2026-12-13T14:00:00+13:00',
                    weekStartDate: '2026-12-13',
                    weekEndDate: '2026-12-19',
                    currentWeekNumber: 50,
                },
            },
        ])('reads $timezone as that offset', async ({ timezone, gmtString, hours, expected }) => {
            vi.useFakeTimers({ toFake: ['Date'] })
            vi.setSystemTime(new Date('2026-12-13T01:00:00Z'))
            mockTodoistApi.getUser.mockResolvedValue(
                createMockUser({
                    startDay: 7,
                    tzInfo: { timezone, gmtString, hours, minutes: 0, isDst: 0 },
                }),
            )

            const { structuredContent } = await userInfo.execute({}, mockTodoistApi)

            expect(structuredContent).toEqual(expect.objectContaining(expected))
        })
    })

    describe('week number', () => {
        afterEach(() => {
            vi.useRealTimers()
        })

        // Noon in Chicago on each date, so the server's own time zone cannot move the day.
        it.each([
            {
                name: 'a Sunday, the last day of a Monday-start week',
                now: '2026-11-22T18:00:00Z',
                startDay: 1,
                expected: {
                    currentWeekNumber: 47,
                    weekStartDate: '2026-11-16',
                    weekEndDate: '2026-11-22',
                },
            },
            {
                name: 'the Monday after it',
                now: '2026-11-23T18:00:00Z',
                startDay: 1,
                expected: {
                    currentWeekNumber: 48,
                    weekStartDate: '2026-11-23',
                    weekEndDate: '2026-11-29',
                },
            },
            {
                name: "New Year's Day in a week that belongs to the year before",
                now: '2027-01-01T18:00:00Z',
                startDay: 1,
                expected: {
                    currentWeekNumber: 53,
                    weekStartDate: '2026-12-28',
                    weekEndDate: '2027-01-03',
                },
            },
            {
                name: "New Year's Eve in a week that belongs to the year after",
                now: '2024-12-31T18:00:00Z',
                startDay: 1,
                expected: {
                    currentWeekNumber: 1,
                    weekStartDate: '2024-12-30',
                    weekEndDate: '2025-01-05',
                },
            },
            {
                name: 'the first day of a Sunday-start week',
                now: '2026-11-22T18:00:00Z',
                startDay: 7,
                expected: {
                    currentWeekNumber: 47,
                    weekStartDate: '2026-11-22',
                    weekEndDate: '2026-11-28',
                },
            },
            {
                name: 'the last day of the same Sunday-start week',
                now: '2026-11-28T18:00:00Z',
                startDay: 7,
                expected: {
                    currentWeekNumber: 47,
                    weekStartDate: '2026-11-22',
                    weekEndDate: '2026-11-28',
                },
            },
        ])('numbers the week shown on $name', async ({ now, startDay, expected }) => {
            vi.useFakeTimers({ toFake: ['Date'] })
            vi.setSystemTime(new Date(now))
            mockTodoistApi.getUser.mockResolvedValue(
                createMockUser({
                    startDay,
                    tzInfo: {
                        timezone: 'America/Chicago',
                        gmtString: '-06:00',
                        hours: -6,
                        minutes: 0,
                        isDst: 0,
                    },
                }),
            )

            const { structuredContent } = await userInfo.execute({}, mockTodoistApi)

            expect(structuredContent).toEqual(expect.objectContaining(expected))
        })
    })
})
