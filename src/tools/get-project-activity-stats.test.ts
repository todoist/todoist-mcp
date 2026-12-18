import type { ProjectActivityStats, TodoistApi } from '@todoist/sdk'
import { type Mocked, vi } from 'vitest'
import { formatToolExecutionError } from '../tool-execution-error.js'
import { createApiError, TEST_ERRORS } from '../utils/test-helpers.js'
import { ToolNames } from '../utils/tool-names.js'
import { getProjectActivityStats } from './get-project-activity-stats.js'

const mockTodoistApi = {
    getProjectActivityStats: vi.fn(),
} as unknown as Mocked<TodoistApi>

function createMockStats(overrides: Partial<ProjectActivityStats> = {}): ProjectActivityStats {
    return {
        dayItems: [
            { date: '2026-03-29', totalCount: 5 },
            { date: '2026-03-28', totalCount: 8 },
            { date: '2026-03-27', totalCount: 3 },
        ],
        weekItems: null,
        ...overrides,
    }
}

describe('get-project-activity-stats tool', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('should have correct tool metadata', () => {
        expect(getProjectActivityStats.name).toBe(ToolNames.GET_PROJECT_ACTIVITY_STATS)
        expect(getProjectActivityStats.annotations).toEqual({
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
        })
    })

    it('should return daily activity stats', async () => {
        const mockStats = createMockStats()
        mockTodoistApi.getProjectActivityStats.mockResolvedValue(mockStats)

        const result = await getProjectActivityStats.execute(
            { projectId: 'proj-123' },
            mockTodoistApi,
        )

        expect(mockTodoistApi.getProjectActivityStats).toHaveBeenCalledWith('proj-123', {
            weeks: undefined,
            includeWeeklyCounts: undefined,
        })

        expect(result.structuredContent).toMatchObject({
            projectId: 'proj-123',
            dayItems: [
                { date: '2026-03-29', totalCount: 5 },
                { date: '2026-03-28', totalCount: 8 },
                { date: '2026-03-27', totalCount: 3 },
            ],
            weekItems: undefined,
        })
    })

    it('should pass weeks parameter to API', async () => {
        mockTodoistApi.getProjectActivityStats.mockResolvedValue(createMockStats())

        await getProjectActivityStats.execute({ projectId: 'proj-123', weeks: 8 }, mockTodoistApi)

        expect(mockTodoistApi.getProjectActivityStats).toHaveBeenCalledWith('proj-123', {
            weeks: 8,
            includeWeeklyCounts: undefined,
        })
    })

    it('should return weekly counts when includeWeeklyCounts is true', async () => {
        const mockStats = createMockStats({
            weekItems: [
                { fromDate: '2026-03-23', toDate: '2026-03-29', totalCount: 16 },
                { fromDate: '2026-03-16', toDate: '2026-03-22', totalCount: 22 },
            ],
        })
        mockTodoistApi.getProjectActivityStats.mockResolvedValue(mockStats)

        const result = await getProjectActivityStats.execute(
            { projectId: 'proj-123', includeWeeklyCounts: true },
            mockTodoistApi,
        )

        expect(mockTodoistApi.getProjectActivityStats).toHaveBeenCalledWith('proj-123', {
            weeks: undefined,
            includeWeeklyCounts: true,
        })

        expect(result.structuredContent).toMatchObject({
            weekItems: [
                { fromDate: '2026-03-23', toDate: '2026-03-29', totalCount: 16 },
                { fromDate: '2026-03-16', toDate: '2026-03-22', totalCount: 22 },
            ],
        })
    })

    it('should handle empty results', async () => {
        const mockStats = createMockStats({ dayItems: [], weekItems: null })
        mockTodoistApi.getProjectActivityStats.mockResolvedValue(mockStats)

        const result = await getProjectActivityStats.execute(
            { projectId: 'proj-123' },
            mockTodoistApi,
        )

        expect(result.structuredContent).toMatchObject({
            dayItems: [],
            weekItems: undefined,
        })
    })

    it('should propagate API errors', async () => {
        mockTodoistApi.getProjectActivityStats.mockRejectedValue(
            new Error(TEST_ERRORS.API_RATE_LIMIT),
        )

        await expect(
            getProjectActivityStats.execute({ projectId: 'proj-123' }, mockTodoistApi),
        ).rejects.toThrow(TEST_ERRORS.API_RATE_LIMIT)
    })

    it('should say which plans include project insights when the plan leaves them out', async () => {
        mockTodoistApi.getProjectActivityStats.mockRejectedValue(
            createApiError({
                status: 403,
                error: 'Project insights are not available on your current plan',
                tag: 'FORBIDDEN',
                code: 1,
            }),
        )

        const error = await getProjectActivityStats
            .execute({ projectId: 'proj-123' }, mockTodoistApi)
            .catch((caught: unknown) => caught)

        expect(formatToolExecutionError(error)).toBe(
            "The user's plan does not include project insights: a personal project needs Pro (not Pro Legacy), and a workspace project needs a Business workspace. It is not a permission problem, and retrying will not help. Tell the user it needs a plan upgrade.",
        )
    })

    it('should leave a bad request as it is, since only health is limited to workspace projects', async () => {
        const failure = createApiError({
            status: 400,
            error: 'Project Health is only available for workspace projects',
            tag: 'BAD_REQUEST',
            code: 42,
        })
        mockTodoistApi.getProjectActivityStats.mockRejectedValue(failure)

        await expect(
            getProjectActivityStats.execute({ projectId: 'proj-123' }, mockTodoistApi),
        ).rejects.toBe(failure)
    })
})
