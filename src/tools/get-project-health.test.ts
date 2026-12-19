import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import {
    HEALTH_STATUSES,
    type ProjectHealth,
    type ProjectProgress,
    type TodoistApi,
} from '@todoist/sdk'
import { type Mocked, vi } from 'vitest'
import { registerTools } from '../mcp-helpers.js'
import { formatToolExecutionError } from '../tool-execution-error.js'
import { createApiError, TEST_ERRORS } from '../utils/test-helpers.js'
import { ToolNames } from '../utils/tool-names.js'
import { getProjectHealth } from './get-project-health.js'

const mockTodoistApi = {
    getProjectProgress: vi.fn(),
    getProjectHealth: vi.fn(),
} as unknown as Mocked<TodoistApi>

const { GET_PROJECT_HEALTH } = ToolNames

function createMockProgress(overrides: Partial<ProjectProgress> = {}): ProjectProgress {
    return {
        projectId: 'proj-123',
        completedCount: 15,
        activeCount: 10,
        progressPercent: 60,
        ...overrides,
    }
}

function createMockHealth(overrides: Partial<ProjectHealth> = {}): ProjectHealth {
    return {
        status: 'ON_TRACK',
        description: 'Project is progressing well.',
        descriptionSummary: 'On track',
        projectId: 'proj-123',
        updatedAt: new Date('2026-03-28T10:00:00Z'),
        isStale: false,
        updateInProgress: false,
        ...overrides,
    }
}

describe('get-project-health tool', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('ignores the removed includeContext argument from clients on the old schema', async () => {
        mockTodoistApi.getProjectProgress.mockResolvedValue(createMockProgress())
        mockTodoistApi.getProjectHealth.mockResolvedValue(createMockHealth())
        const server = new McpServer({ name: 'test', version: '0.0.0' })
        registerTools({ tools: [getProjectHealth], server, client: mockTodoistApi })
        const client = new Client({ name: 'test-client', version: '0.0.0' })
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
        try {
            const result = await client.callTool({
                name: GET_PROJECT_HEALTH,
                arguments: { projectId: 'proj-123', includeContext: true },
            })

            expect(result.isError).toBeFalsy()
            expect(result.structuredContent).toMatchObject({ health: { status: 'ON_TRACK' } })
            expect(result.structuredContent).not.toHaveProperty('context')
        } finally {
            await client.close()
            await server.close()
        }
    })

    it('should have correct tool metadata', () => {
        expect(getProjectHealth.name).toBe(GET_PROJECT_HEALTH)
        expect(getProjectHealth.annotations).toEqual({
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
        })
    })

    it('should return combined progress and health data', async () => {
        const mockProgress = createMockProgress()
        const mockHealth = createMockHealth()

        mockTodoistApi.getProjectProgress.mockResolvedValue(mockProgress)
        mockTodoistApi.getProjectHealth.mockResolvedValue(mockHealth)

        const result = await getProjectHealth.execute({ projectId: 'proj-123' }, mockTodoistApi)

        expect(mockTodoistApi.getProjectProgress).toHaveBeenCalledWith('proj-123')
        expect(mockTodoistApi.getProjectHealth).toHaveBeenCalledWith('proj-123')

        expect(result.structuredContent).toMatchObject({
            projectId: 'proj-123',
            progress: {
                completedCount: 15,
                activeCount: 10,
                progressPercent: 60,
            },
            health: {
                status: 'ON_TRACK',
                description: 'Project is progressing well.',
                isStale: false,
                updateInProgress: false,
            },
        })
    })

    it('should name the project by its ID', async () => {
        const mockProgress = createMockProgress()
        const mockHealth = createMockHealth()

        mockTodoistApi.getProjectProgress.mockResolvedValue(mockProgress)
        mockTodoistApi.getProjectHealth.mockResolvedValue(mockHealth)

        const result = await getProjectHealth.execute({ projectId: 'proj-123' }, mockTodoistApi)

        expect(result.structuredContent).toMatchObject({
            projectName: 'Project proj-123',
        })
    })

    it.each(HEALTH_STATUSES)('should report the %s health status', async (status) => {
        mockTodoistApi.getProjectProgress.mockResolvedValue(createMockProgress())
        mockTodoistApi.getProjectHealth.mockResolvedValue(createMockHealth({ status }))

        const result = await getProjectHealth.execute({ projectId: 'proj-123' }, mockTodoistApi)

        expect(result.structuredContent).toMatchObject({
            health: { status },
        })
    })

    it('should report stale health data', async () => {
        mockTodoistApi.getProjectProgress.mockResolvedValue(createMockProgress())
        mockTodoistApi.getProjectHealth.mockResolvedValue(createMockHealth({ isStale: true }))

        const result = await getProjectHealth.execute({ projectId: 'proj-123' }, mockTodoistApi)

        expect(result.structuredContent).toMatchObject({
            health: { isStale: true },
        })
    })

    it('should report an update in progress', async () => {
        mockTodoistApi.getProjectProgress.mockResolvedValue(createMockProgress())
        mockTodoistApi.getProjectHealth.mockResolvedValue(
            createMockHealth({ updateInProgress: true }),
        )

        const result = await getProjectHealth.execute({ projectId: 'proj-123' }, mockTodoistApi)

        expect(result.structuredContent).toMatchObject({
            health: { updateInProgress: true },
        })
    })

    it('should propagate API errors', async () => {
        mockTodoistApi.getProjectProgress.mockRejectedValue(new Error(TEST_ERRORS.API_RATE_LIMIT))
        mockTodoistApi.getProjectHealth.mockResolvedValue(createMockHealth())

        await expect(
            getProjectHealth.execute({ projectId: 'proj-123' }, mockTodoistApi),
        ).rejects.toThrow(TEST_ERRORS.API_RATE_LIMIT)
    })

    describe('when project insights refuse the project', () => {
        // What the model reads: the error as the server formats it for the reply.
        async function errorText(): Promise<string> {
            const error = await getProjectHealth
                .execute({ projectId: 'proj-123' }, mockTodoistApi)
                .then(() => {
                    throw new Error('expected get-project-health to fail')
                })
                .catch((caught: unknown) => caught)
            return formatToolExecutionError(error)
        }
        const planRefusal = createApiError({
            status: 403,
            error: 'Project insights are not available on your current plan',
            tag: 'FORBIDDEN',
            code: 1,
        })

        const personalProjectRefusal = createApiError({
            status: 400,
            error: 'Project Health is only available for workspace projects',
            tag: 'BAD_REQUEST',
            code: 42,
        })

        it('should answer a personal project with its progress, saying why health is missing', async () => {
            mockTodoistApi.getProjectHealth.mockRejectedValue(personalProjectRefusal)
            mockTodoistApi.getProjectProgress.mockResolvedValue(createMockProgress())
            const server = new McpServer({ name: 'test', version: '0.0.0' })
            registerTools({ tools: [getProjectHealth], server, client: mockTodoistApi })
            const client = new Client({ name: 'test-client', version: '0.0.0' })
            const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
            await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
            try {
                const result = await client.callTool({
                    name: GET_PROJECT_HEALTH,
                    arguments: { projectId: 'proj-123' },
                })

                expect(result.isError).toBeFalsy()
                expect(result.structuredContent).toEqual({
                    projectId: 'proj-123',
                    projectName: 'Project proj-123',
                    progress: { completedCount: 15, activeCount: 10, progressPercent: 60 },
                    healthUnavailable:
                        'Project health covers only workspace projects on a Business plan, and this is a personal project.',
                })
            } finally {
                await client.close()
                await server.close()
            }
        })

        it("should say Pro adds a personal project's progress but never its health", async () => {
            mockTodoistApi.getProjectHealth.mockRejectedValue(personalProjectRefusal)
            mockTodoistApi.getProjectProgress.mockRejectedValue(planRefusal)

            await expect(errorText()).resolves.toBe(
                "This is a personal project: health covers only workspace projects on a Business plan, and progress needs Pro (not Pro Legacy), which the user's plan does not include. It is not a permission problem, and retrying will not help. Tell the user Pro adds progress, and health needs a Business workspace.",
            )
        })

        it('should say an ID that matches no project is not found', async () => {
            const notFound = createApiError({
                status: 404,
                error: 'Project not found',
                tag: 'NOT_FOUND',
                code: 478,
            })
            mockTodoistApi.getProjectHealth.mockRejectedValue(personalProjectRefusal)
            mockTodoistApi.getProjectProgress.mockRejectedValue(notFound)

            await expect(
                getProjectHealth.execute({ projectId: 'proj-123' }, mockTodoistApi),
            ).rejects.toBe(notFound)
        })

        it("should say the workspace's plan leaves out health", async () => {
            mockTodoistApi.getProjectHealth.mockRejectedValue(planRefusal)
            mockTodoistApi.getProjectProgress.mockRejectedValue(planRefusal)

            await expect(errorText()).resolves.toBe(
                "The workspace's plan does not include project health, which needs Business. It is not a permission problem, and retrying will not help. Tell the user it needs a plan upgrade.",
            )
        })

        it('should say which plans have progress when only progress is refused', async () => {
            mockTodoistApi.getProjectHealth.mockResolvedValue(createMockHealth())
            mockTodoistApi.getProjectProgress.mockRejectedValue(planRefusal)

            await expect(errorText()).resolves.toBe(
                "The user's plan does not include project insights: a personal project needs Pro (not Pro Legacy), and a workspace project needs a Business workspace. It is not a permission problem, and retrying will not help. Tell the user it needs a plan upgrade.",
            )
        })

        it('should say when insights are turned off for the project', async () => {
            mockTodoistApi.getProjectHealth.mockRejectedValue(
                createApiError({
                    status: 403,
                    error: 'Project insights are not enabled for this project',
                    tag: 'PROJECT_INSIGHTS_NOT_ENABLED',
                    code: 597,
                }),
            )
            mockTodoistApi.getProjectProgress.mockResolvedValue(createMockProgress())

            await expect(errorText()).resolves.toBe(
                'Project insights are turned off for this project. It is not a permission problem, and retrying will not help. Tell the user they need turning on for the project in Todoist.',
            )
        })

        it.each([
            createApiError({ status: 403, error: 'Feature disabled', tag: 'FORBIDDEN', code: 1 }),
            createApiError({
                status: 403,
                error: 'You do not have access to this workspace project',
                tag: 'FORBIDDEN',
                code: 1,
            }),
            createApiError({
                status: 400,
                error: 'Project is archived',
                tag: 'BAD_REQUEST',
                code: 42,
            }),
            createApiError({
                status: 400,
                error: 'Invalid argument value',
                tag: 'INVALID_ARGUMENT_VALUE',
                code: 20,
            }),
            createApiError({
                status: 404,
                error: 'Project not found',
                tag: 'NOT_FOUND',
                code: 478,
            }),
            createApiError({
                status: 403,
                error: 'Insufficient scope',
                tag: 'AUTH_INSUFFICIENT_TOKEN_SCOPE',
                code: 403,
            }),
        ])('should pass other failures through as they are', async (failure) => {
            mockTodoistApi.getProjectHealth.mockRejectedValue(failure)
            mockTodoistApi.getProjectProgress.mockResolvedValue(createMockProgress())

            await expect(
                getProjectHealth.execute({ projectId: 'proj-123' }, mockTodoistApi),
            ).rejects.toBe(failure)
        })

        it("should explain health's refusal even when progress is refused first", async () => {
            let refuseHealth: (error: Error) => void = () => {}
            mockTodoistApi.getProjectHealth.mockReturnValue(
                new Promise((_, reject) => {
                    refuseHealth = reject
                }),
            )
            mockTodoistApi.getProjectProgress.mockRejectedValue(planRefusal)

            const text = errorText()
            await new Promise((resolve) => setTimeout(resolve, 0))
            refuseHealth(planRefusal)

            await expect(text).resolves.toContain(
                "The workspace's plan does not include project health",
            )
        })

        it("should not wait for progress to explain health's refusal", async () => {
            mockTodoistApi.getProjectHealth.mockRejectedValue(planRefusal)
            mockTodoistApi.getProjectProgress.mockReturnValue(new Promise(() => {}))

            await expect(errorText()).resolves.toContain(
                "The workspace's plan does not include project health",
            )
        })

        it('should still ask for health and progress at once', async () => {
            let answerHealth: (health: ProjectHealth) => void = () => {}
            mockTodoistApi.getProjectHealth.mockReturnValue(
                new Promise((resolve) => {
                    answerHealth = resolve
                }),
            )
            mockTodoistApi.getProjectProgress.mockResolvedValue(createMockProgress())

            const result = getProjectHealth.execute({ projectId: 'proj-123' }, mockTodoistApi)
            expect(mockTodoistApi.getProjectProgress).toHaveBeenCalledWith('proj-123')
            answerHealth(createMockHealth())

            expect((await result).structuredContent).toMatchObject({
                health: { status: 'ON_TRACK' },
            })
        })
    })
})
