import type { TodoistApi } from '@todoist/sdk'
import { type Mocked, vi } from 'vitest'
import { formatToolExecutionError } from '../tool-execution-error.js'
import { ObjectNotFoundError } from '../tool-execution-error.js'
import {
    createApiError,
    createMockProject,
    createMockTask,
    createMockWorkspaceProjectSummary,
    mockUnjoinedWorkspaceProject,
    TEST_IDS,
} from '../utils/test-helpers.js'
import { ToolNames } from '../utils/tool-names.js'
import { fetch } from './fetch.js'

// Mock the Todoist API
const mockTodoistApi = {
    getTask: vi.fn(),
    getProject: vi.fn(),
    getWorkspaces: vi.fn(),
    getWorkspaceActiveProjects: vi.fn(),
} as unknown as Mocked<TodoistApi>

const { FETCH } = ToolNames
const taskMiss = createApiError({ status: 404, error: 'Task not found' })

describe(`${FETCH} tool`, () => {
    beforeEach(() => {
        vi.resetAllMocks()
    })

    describe('fetching tasks', () => {
        it('should fetch a task by composite ID and return full content', async () => {
            const mockTask = createMockTask({
                id: TEST_IDS.TASK_1,
                content: 'Important meeting with team',
                description: 'Discuss project roadmap and timeline',
                labels: ['work', 'urgent'],
                priority: 'p3',
                projectId: TEST_IDS.PROJECT_WORK,
                sectionId: TEST_IDS.SECTION_1,
                due: {
                    date: '2025-10-15',
                    isRecurring: false,
                    datetime: null,
                    string: '2025-10-15',
                    timezone: null,
                    lang: 'en',
                },
            })

            mockTodoistApi.getTask.mockResolvedValue(mockTask)

            const result = await fetch.execute({ id: `task:${TEST_IDS.TASK_1}` }, mockTodoistApi)

            // Verify API was called correctly
            expect(mockTodoistApi.getTask).toHaveBeenCalledWith(TEST_IDS.TASK_1)

            // Parse the JSON response
            const jsonResponse = result.structuredContent
            expect(jsonResponse).toEqual({
                id: `task:${TEST_IDS.TASK_1}`,
                title: 'Important meeting with team',
                text: 'Important meeting with team\n\nDescription: Discuss project roadmap and timeline\nDue: 2025-10-15\nLabels: work, urgent',
                url: `https://app.todoist.com/app/task/${TEST_IDS.TASK_1}`,
                metadata: {
                    priority: 'p3',
                    projectId: TEST_IDS.PROJECT_WORK,
                    sectionId: TEST_IDS.SECTION_1,
                },
            })
        })

        it('should fetch a task without optional fields', async () => {
            const mockTask = createMockTask({
                id: TEST_IDS.TASK_2,
                content: 'Simple task',
                description: '',
                labels: [],
                due: null,
            })

            mockTodoistApi.getTask.mockResolvedValue(mockTask)

            const result = await fetch.execute({ id: `task:${TEST_IDS.TASK_2}` }, mockTodoistApi)

            const jsonResponse = result.structuredContent
            expect(jsonResponse.title).toBe('Simple task')
            expect(jsonResponse.text).toBe('Simple task')
            expect(jsonResponse.metadata).toEqual({
                priority: 'p4',
                projectId: TEST_IDS.PROJECT_TEST,
            })
        })

        it('should handle tasks with recurring due dates', async () => {
            const mockTask = createMockTask({
                id: TEST_IDS.TASK_3,
                content: 'Weekly meeting',
                due: {
                    date: '2025-10-15',
                    isRecurring: true,
                    datetime: null,
                    string: 'every monday',
                    timezone: null,
                    lang: 'en',
                },
            })

            mockTodoistApi.getTask.mockResolvedValue(mockTask)

            const result = await fetch.execute({ id: `task:${TEST_IDS.TASK_3}` }, mockTodoistApi)

            const jsonResponse = result.structuredContent
            expect(jsonResponse.metadata?.recurring).toBe('every monday')
        })

        it('should handle tasks with duration', async () => {
            const mockTask = createMockTask({
                id: TEST_IDS.TASK_1,
                content: 'Task with duration',
                duration: {
                    amount: 90,
                    unit: 'minute',
                },
            })

            mockTodoistApi.getTask.mockResolvedValue(mockTask)

            const result = await fetch.execute({ id: `task:${TEST_IDS.TASK_1}` }, mockTodoistApi)

            const jsonResponse = result.structuredContent
            expect(jsonResponse.metadata?.duration).toBe('1h30m')
        })

        it('should keep the day unit on a day-based duration', async () => {
            const mockTask = createMockTask({
                id: TEST_IDS.TASK_1,
                content: 'Four day task',
                duration: { amount: 4, unit: 'day' },
            })

            mockTodoistApi.getTask.mockResolvedValue(mockTask)

            const result = await fetch.execute({ id: `task:${TEST_IDS.TASK_1}` }, mockTodoistApi)

            const jsonResponse = result.structuredContent
            expect(jsonResponse.metadata?.duration).toBe('4d')
        })

        it('should handle tasks with assignments', async () => {
            const mockTask = createMockTask({
                id: TEST_IDS.TASK_1,
                content: 'Assigned task',
                responsibleUid: 'user-123',
                assignedByUid: 'user-456',
            })

            mockTodoistApi.getTask.mockResolvedValue(mockTask)

            const result = await fetch.execute({ id: `task:${TEST_IDS.TASK_1}` }, mockTodoistApi)

            const jsonResponse = result.structuredContent
            expect(jsonResponse.metadata?.responsibleUid).toBe('user-123')
            expect(jsonResponse.metadata?.assignedByUid).toBe('user-456')
        })
    })

    describe('fetching projects', () => {
        it('should fetch a project by composite ID and return full content', async () => {
            const mockProject = createMockProject({
                id: TEST_IDS.PROJECT_WORK,
                name: 'Work Project',
                color: 'blue',
                isFavorite: true,
                isShared: true,
                viewStyle: 'board',
                parentId: null,
                inboxProject: false,
            })

            mockTodoistApi.getProject.mockResolvedValue(mockProject)

            const result = await fetch.execute(
                { id: `project:${TEST_IDS.PROJECT_WORK}` },
                mockTodoistApi,
            )

            // Verify API was called correctly
            expect(mockTodoistApi.getProject).toHaveBeenCalledWith(TEST_IDS.PROJECT_WORK)

            // Parse the JSON response
            const jsonResponse = result.structuredContent
            expect(jsonResponse).toEqual({
                id: `project:${TEST_IDS.PROJECT_WORK}`,
                title: 'Work Project',
                text: 'Work Project\n\nShared project\nFavorite: Yes',
                url: `https://app.todoist.com/app/project/${TEST_IDS.PROJECT_WORK}`,
                metadata: {
                    color: 'blue',
                    isFavorite: true,
                    isShared: true,
                    inboxProject: false,
                    viewStyle: 'board',
                },
            })
        })

        it('surfaces the project description in the fetched text', async () => {
            const mockProject = createMockProject({
                id: TEST_IDS.PROJECT_WORK,
                name: 'Work Project',
                description: 'Quarterly OKRs',
            })
            mockTodoistApi.getProject.mockResolvedValue(mockProject)

            const result = await fetch.execute(
                { id: `project:${TEST_IDS.PROJECT_WORK}` },
                mockTodoistApi,
            )

            const jsonResponse = result.structuredContent
            expect(jsonResponse.text).toContain('Description: Quarterly OKRs')
        })

        it('should fetch a project without optional flags', async () => {
            const mockProject = createMockProject({
                id: TEST_IDS.PROJECT_TEST,
                name: 'Simple Project',
                isFavorite: false,
                isShared: false,
            })

            mockTodoistApi.getProject.mockResolvedValue(mockProject)

            const result = await fetch.execute(
                { id: `project:${TEST_IDS.PROJECT_TEST}` },
                mockTodoistApi,
            )

            const jsonResponse = result.structuredContent
            expect(jsonResponse.title).toBe('Simple Project')
            expect(jsonResponse.text).toBe('Simple Project')
            expect(jsonResponse.metadata?.isFavorite).toBe(false)
            expect(jsonResponse.metadata?.isShared).toBe(false)
        })

        it('should fetch inbox project', async () => {
            const mockProject = createMockProject({
                id: TEST_IDS.PROJECT_INBOX,
                name: 'Inbox',
                inboxProject: true,
            })

            mockTodoistApi.getProject.mockResolvedValue(mockProject)

            const result = await fetch.execute(
                { id: `project:${TEST_IDS.PROJECT_INBOX}` },
                mockTodoistApi,
            )

            const jsonResponse = result.structuredContent
            expect(jsonResponse.metadata?.inboxProject).toBe(true)
        })

        it('should fetch project with parent ID', async () => {
            const mockProject = createMockProject({
                id: 'sub-project-id',
                name: 'Sub Project',
                parentId: TEST_IDS.PROJECT_WORK,
            })

            mockTodoistApi.getProject.mockResolvedValue(mockProject)

            const result = await fetch.execute({ id: 'project:sub-project-id' }, mockTodoistApi)

            const jsonResponse = result.structuredContent
            expect(jsonResponse.metadata?.parentId).toBe(TEST_IDS.PROJECT_WORK)
        })
    })

    describe('error handling', () => {
        it('should throw error for invalid ID format (missing colon)', async () => {
            await expect(fetch.execute({ id: 'invalid-id' }, mockTodoistApi)).rejects.toThrow(
                'Invalid ID format',
            )
        })

        it('should throw error for invalid ID format (missing type)', async () => {
            await expect(fetch.execute({ id: ':8485093748' }, mockTodoistApi)).rejects.toThrow(
                'Invalid ID format',
            )
        })

        it('should throw error for invalid ID format (missing object ID)', async () => {
            await expect(fetch.execute({ id: 'task:' }, mockTodoistApi)).rejects.toThrow(
                'Invalid ID format',
            )
        })

        it.each([
            'task::8485093748',
            'project::',
            'task:a b',
            'task:6cfCcrrCFg2xP94Q:extra',
            'task:   ',
            '   ',
            '8485093748',
            '6cfCcrrCFg2xP94',
            '6cfCcrrCFg2xP94QQ',
            '6cfCcrrCFg2xP94_',
            '0000008485093748',
        ])('should refuse %j without a lookup', async (id) => {
            await expect(fetch.execute({ id }, mockTodoistApi)).rejects.toThrow('Invalid ID format')
            expect(mockTodoistApi.getTask).not.toHaveBeenCalled()
            expect(mockTodoistApi.getProject).not.toHaveBeenCalled()
        })

        it('should throw error for invalid type', async () => {
            await expect(fetch.execute({ id: 'section:123' }, mockTodoistApi)).rejects.toThrow(
                'Invalid ID format',
            )
        })

        it('should throw error for task fetch failure', async () => {
            mockTodoistApi.getTask.mockRejectedValue(new Error('Task not found'))

            await expect(
                fetch.execute({ id: `task:${TEST_IDS.TASK_1}` }, mockTodoistApi),
            ).rejects.toThrow('Task not found')
        })

        it('should explain a 404 for a workspace project the user has not joined', async () => {
            const expected = mockUnjoinedWorkspaceProject(mockTodoistApi)

            const error = await fetch
                .execute({ id: 'project:unjoined-project-id' }, mockTodoistApi)
                .catch((caught: unknown) => caught)

            expect(formatToolExecutionError(error)).toBe(expected)
            expect(mockTodoistApi.getTask).not.toHaveBeenCalled()
        })

        it('should explain an unjoined workspace project after a 16-character ID misses both types', async () => {
            const id = '6cfCcrrCFg2xP94Q'
            mockUnjoinedWorkspaceProject(mockTodoistApi)
            mockTodoistApi.getWorkspaceActiveProjects.mockResolvedValue({
                results: [createMockWorkspaceProjectSummary({ id })],
                nextCursor: null,
                hasMore: false,
            })
            mockTodoistApi.getTask.mockRejectedValue(taskMiss)

            const error = await fetch
                .execute({ id: `task:${id}` }, mockTodoistApi)
                .catch((caught: unknown) => caught)

            expect(formatToolExecutionError(error)).toContain(
                `Project ${id} ("Sales Pipeline") is a workspace project the user hasn't joined`,
            )
            expect(mockTodoistApi.getTask).toHaveBeenCalledWith(id)
            expect(mockTodoistApi.getProject).toHaveBeenCalledWith(id)
        })

        // Regression guard for todoist/Issues#20642: the API answers 200 for a
        // soft-deleted task, and fetch used to return it as ordinary content.
        it('should throw error for a deleted task', async () => {
            mockTodoistApi.getTask.mockResolvedValue(
                createMockTask({ id: TEST_IDS.TASK_1, content: 'Deleted task', isDeleted: true }),
            )

            await expect(
                fetch.execute({ id: `task:${TEST_IDS.TASK_1}` }, mockTodoistApi),
            ).rejects.toThrow(`Task ${TEST_IDS.TASK_1} not found: it has been deleted.`)
        })

        it('should throw error for project fetch failure', async () => {
            mockTodoistApi.getProject.mockRejectedValue(new Error('Project not found'))

            await expect(
                fetch.execute({ id: `project:${TEST_IDS.PROJECT_WORK}` }, mockTodoistApi),
            ).rejects.toThrow('Project not found')
        })
    })

    describe('IDs without the right type', () => {
        const ID = '6cfCcrrCFg2xP94Q'
        const projectMiss = createApiError({ status: 404, error: 'Project not found' })

        it.each([
            ['a bare ID', ID],
            ['a bare ID with spaces around it', `  ${ID} `],
            ['a padded composite ID', `  task:${ID} `],
        ])('should fetch the task %s names', async (_, id) => {
            mockTodoistApi.getTask.mockResolvedValue(createMockTask({ id: ID }))

            const result = await fetch.execute({ id }, mockTodoistApi)

            expect(result.structuredContent.id).toBe(`task:${ID}`)
            expect(mockTodoistApi.getTask).toHaveBeenCalledWith(ID)
            expect(mockTodoistApi.getProject).not.toHaveBeenCalled()
        })

        it.each([
            ['a bare ID', ID],
            ['a task ID', `task:${ID}`],
        ])('should fetch the project %s names when no task has it', async (_, id) => {
            mockTodoistApi.getTask.mockRejectedValue(taskMiss)
            mockTodoistApi.getProject.mockResolvedValue(createMockProject({ id: ID }))

            const result = await fetch.execute({ id }, mockTodoistApi)

            expect(result.structuredContent.id).toBe(`project:${ID}`)
            expect(mockTodoistApi.getTask).toHaveBeenCalledWith(ID)
            expect(mockTodoistApi.getProject).toHaveBeenCalledWith(ID)
            expect(mockTodoistApi.getTask.mock.invocationCallOrder[0]).toBeLessThan(
                mockTodoistApi.getProject.mock.invocationCallOrder[0] ?? 0,
            )
            expect(mockTodoistApi.getWorkspaces).not.toHaveBeenCalled()
        })

        it('should fetch the task a project ID names when no project has it', async () => {
            mockTodoistApi.getProject.mockRejectedValue(projectMiss)
            mockTodoistApi.getTask.mockResolvedValue(createMockTask({ id: ID }))

            const result = await fetch.execute({ id: `project:${ID}` }, mockTodoistApi)

            expect(result.structuredContent.id).toBe(`task:${ID}`)
            expect(mockTodoistApi.getProject).toHaveBeenCalledWith(ID)
            expect(mockTodoistApi.getTask).toHaveBeenCalledWith(ID)
            expect(mockTodoistApi.getProject.mock.invocationCallOrder[0]).toBeLessThan(
                mockTodoistApi.getTask.mock.invocationCallOrder[0] ?? 0,
            )
            expect(mockTodoistApi.getWorkspaces).not.toHaveBeenCalled()
        })

        it('should say nothing has the ID when neither a task nor a project does', async () => {
            mockTodoistApi.getTask.mockRejectedValue(taskMiss)
            mockTodoistApi.getProject.mockRejectedValue(projectMiss)
            mockTodoistApi.getWorkspaces.mockResolvedValue([])

            const error = await fetch
                .execute({ id: `task:${ID}` }, mockTodoistApi)
                .catch((caught: unknown) => caught)

            expect(error).toBeInstanceOf(ObjectNotFoundError)
            expect((error as Error).cause).toBe(taskMiss)
            expect((error as Error).message).toBe(
                `No task or project the user can see has the ID ${ID}.`,
            )
        })

        it('should keep the project miss as the cause when the project was asked for first', async () => {
            mockTodoistApi.getTask.mockRejectedValue(taskMiss)
            mockTodoistApi.getProject.mockRejectedValue(projectMiss)
            mockTodoistApi.getWorkspaces.mockResolvedValue([])

            const error = await fetch
                .execute({ id: `project:${ID}` }, mockTodoistApi)
                .catch((caught: unknown) => caught)

            expect(error).toBeInstanceOf(ObjectNotFoundError)
            expect((error as Error).cause).toBe(projectMiss)
            expect((error as Error).message).toBe(
                `No project or task the user can see has the ID ${ID}.`,
            )
        })

        it.each([
            ['task', 'getTask', taskMiss, '8485093748'],
            ['project', 'getProject', projectMiss, '8485093748'],
            ['task', 'getTask', taskMiss, '0000008485093748'],
        ] as const)(
            'should look up the numeric %s ID %s only as the type given',
            async (type, lookup, miss, numericId) => {
                mockTodoistApi[lookup].mockRejectedValue(miss)
                mockTodoistApi.getWorkspaces.mockResolvedValue([])

                const error = await fetch
                    .execute({ id: `${type}:${numericId}` }, mockTodoistApi)
                    .catch((caught: unknown) => caught)

                expect(error).toBeInstanceOf(ObjectNotFoundError)
                expect((error as Error).message).toBe(
                    `No ${type} the user can see has the ID ${numericId}.`,
                )
                expect(
                    mockTodoistApi[lookup === 'getTask' ? 'getProject' : 'getTask'],
                ).not.toHaveBeenCalled()
                expect(mockTodoistApi.getWorkspaces).toHaveBeenCalledTimes(
                    type === 'project' ? 1 : 0,
                )
            },
        )

        it('should hedge when it could not check for a workspace project to join', async () => {
            mockTodoistApi.getTask.mockRejectedValue(taskMiss)
            mockTodoistApi.getProject.mockRejectedValue(projectMiss)
            mockTodoistApi.getWorkspaces.mockRejectedValue(new Error('Service Unavailable'))

            const error = await fetch
                .execute({ id: ID }, mockTodoistApi)
                .catch((caught: unknown) => caught)

            expect(error).toBeInstanceOf(ObjectNotFoundError)
            expect((error as Error).cause).toBe(taskMiss)
            expect((error as Error).message).toBe(
                `No task or project the user can see has the ID ${ID}. It may be a workspace project they haven't joined: ${ToolNames.FIND_PROJECTS} with includeUnjoined lists those.`,
            )
        })

        it.each([
            ['a server error', createApiError({ status: 503, error: 'Service Unavailable' })],
            ['a rate limit', createApiError({ status: 429, error: 'Too many requests' })],
            ['a bad request', createApiError({ status: 400, error: 'Invalid argument value' })],
            ['a refusal', createApiError({ status: 403, error: 'Forbidden' })],
        ])('should not look further after %s', async (_, failure) => {
            mockTodoistApi.getTask.mockRejectedValue(failure)

            const error = await fetch
                .execute({ id: ID }, mockTodoistApi)
                .catch((caught: unknown) => caught)

            expect(error).toBe(failure)
            expect(mockTodoistApi.getProject).not.toHaveBeenCalled()
        })

        it.each([
            ['a server error', createApiError({ status: 503, error: 'Service Unavailable' })],
            ['a bad request', createApiError({ status: 400, error: 'Invalid argument value' })],
            ['a refusal', createApiError({ status: 403, error: 'Forbidden' })],
        ])('should keep %s from the second lookup as it is', async (_, failure) => {
            mockTodoistApi.getTask.mockRejectedValue(taskMiss)
            mockTodoistApi.getProject.mockRejectedValue(failure)

            const error = await fetch
                .execute({ id: ID }, mockTodoistApi)
                .catch((caught: unknown) => caught)

            expect(error).toBe(failure)
            expect(mockTodoistApi.getWorkspaces).not.toHaveBeenCalled()
        })

        it('should not look for a project when the task was deleted', async () => {
            mockTodoistApi.getTask.mockResolvedValue(createMockTask({ id: ID, isDeleted: true }))

            await expect(fetch.execute({ id: ID }, mockTodoistApi)).rejects.toThrow(
                `Task ${ID} not found: it has been deleted.`,
            )
            expect(mockTodoistApi.getProject).not.toHaveBeenCalled()
        })
    })

    describe('OpenAI MCP spec compliance', () => {
        it('should include all required fields (id, title, text, url)', async () => {
            const mockTask = createMockTask({ id: TEST_IDS.TASK_1, content: 'Test' })
            mockTodoistApi.getTask.mockResolvedValue(mockTask)

            const result = await fetch.execute({ id: `task:${TEST_IDS.TASK_1}` }, mockTodoistApi)

            const jsonResponse = result.structuredContent
            expect(jsonResponse).toHaveProperty('id')
            expect(jsonResponse).toHaveProperty('title')
            expect(jsonResponse).toHaveProperty('text')
            expect(jsonResponse).toHaveProperty('url')
            expect(typeof jsonResponse.id).toBe('string')
            expect(typeof jsonResponse.title).toBe('string')
            expect(typeof jsonResponse.text).toBe('string')
            expect(typeof jsonResponse.url).toBe('string')
        })

        it('should include optional metadata field', async () => {
            const mockTask = createMockTask({ id: TEST_IDS.TASK_1, content: 'Test' })
            mockTodoistApi.getTask.mockResolvedValue(mockTask)

            const result = await fetch.execute({ id: `task:${TEST_IDS.TASK_1}` }, mockTodoistApi)

            const jsonResponse = result.structuredContent
            expect(jsonResponse).toHaveProperty('metadata')
            expect(typeof jsonResponse.metadata).toBe('object')
        })
    })
})
