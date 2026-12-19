import type { TodoistApi, Workspace } from '@todoist/sdk'
import { type Mocked, vi } from 'vitest'
import { z } from 'zod'
import { TEST_ERRORS } from '../utils/test-helpers.js'
import { ToolNames } from '../utils/tool-names.js'
import { listWorkspaces } from './list-workspaces.js'

// Mock the Todoist API
const mockTodoistApi = {
    getWorkspaces: vi.fn(),
} as unknown as Mocked<TodoistApi>

const { LIST_WORKSPACES } = ToolNames

// Helper function to create a mock workspace with default values that can be overridden
function createMockWorkspace(overrides: Partial<Workspace> = {}): Workspace {
    return {
        id: 'workspace-123',
        name: 'Test Workspace',
        plan: 'BUSINESS',
        role: 'ADMIN',
        inviteCode: 'abc123',
        isLinkSharingEnabled: true,
        isGuestAllowed: true,
        limits: { current: null, next: null },
        createdAt: new Date('2024-01-15T10:00:00Z'),
        creatorId: 'user-456',
        properties: {},
        ...overrides,
    }
}

describe(`${LIST_WORKSPACES} tool`, () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('should return workspaces when user has workspaces', async () => {
        const mockWorkspaces: Workspace[] = [
            createMockWorkspace({
                id: 'ws-1',
                name: 'Engineering Team',
                plan: 'BUSINESS',
                role: 'ADMIN',
            }),
            createMockWorkspace({
                id: 'ws-2',
                name: 'Marketing Team',
                plan: 'STARTER',
                role: 'MEMBER',
                isLinkSharingEnabled: false,
                isGuestAllowed: false,
            }),
        ]

        mockTodoistApi.getWorkspaces.mockResolvedValue(mockWorkspaces)

        const result = await listWorkspaces.execute({}, mockTodoistApi)

        expect(mockTodoistApi.getWorkspaces).toHaveBeenCalledWith()

        // Test structured content
        const structuredContent = result.structuredContent
        expect(structuredContent).toEqual({
            type: 'workspaces',
            workspaces: [
                {
                    id: 'ws-1',
                    name: 'Engineering Team',
                    plan: 'BUSINESS',
                    role: 'ADMIN',
                    isLinkSharingEnabled: true,
                    isGuestAllowed: true,
                    createdAt: '2024-01-15T10:00:00.000Z',
                    creatorId: 'user-456',
                },
                {
                    id: 'ws-2',
                    name: 'Marketing Team',
                    plan: 'STARTER',
                    role: 'MEMBER',
                    isLinkSharingEnabled: false,
                    isGuestAllowed: false,
                    createdAt: '2024-01-15T10:00:00.000Z',
                    creatorId: 'user-456',
                },
            ],
            count: 2,
        })
    })

    it("omits link sharing for a workspace the user is a guest of, which the API doesn't tell", async () => {
        mockTodoistApi.getWorkspaces.mockResolvedValue([
            createMockWorkspace({ role: 'GUEST', inviteCode: null, isLinkSharingEnabled: null }),
        ])

        const result = await listWorkspaces.execute({}, mockTodoistApi)

        const output = z.object(listWorkspaces.outputSchema).parse(result.structuredContent)
        expect(output.workspaces[0]?.isLinkSharingEnabled).toBeUndefined()
        expect(output.workspaces[0]?.role).toBe('GUEST')
    })

    it('should return empty array when user has no workspaces', async () => {
        mockTodoistApi.getWorkspaces.mockResolvedValue([])

        const result = await listWorkspaces.execute({}, mockTodoistApi)

        expect(mockTodoistApi.getWorkspaces).toHaveBeenCalledWith()

        // Test structured content
        const structuredContent = result.structuredContent
        expect(structuredContent).toEqual({
            type: 'workspaces',
            workspaces: [],
            count: 0,
        })
    })

    it('should handle GUEST role correctly', async () => {
        const mockWorkspaces: Workspace[] = [
            createMockWorkspace({
                id: 'ws-guest',
                name: 'External Project',
                role: 'GUEST',
            }),
        ]

        mockTodoistApi.getWorkspaces.mockResolvedValue(mockWorkspaces)

        const result = await listWorkspaces.execute({}, mockTodoistApi)

        const structuredContent = result.structuredContent
        expect(structuredContent.workspaces[0]?.role).toBe('GUEST')
    })

    it('should propagate API errors', async () => {
        const apiError = new Error(TEST_ERRORS.API_UNAUTHORIZED)
        mockTodoistApi.getWorkspaces.mockRejectedValue(apiError)

        await expect(listWorkspaces.execute({}, mockTodoistApi)).rejects.toThrow(
            TEST_ERRORS.API_UNAUTHORIZED,
        )
    })
})
