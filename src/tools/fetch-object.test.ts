import {
    type Comment,
    getProjectCommentUrl,
    getProjectUrl,
    getSectionUrl,
    getTaskCommentUrl,
    getTaskUrl,
    type Section,
    type Task,
    type TodoistApi,
    TodoistArgumentError,
    TodoistRequestError,
} from '@todoist/sdk'
import { type Mocked, vi } from 'vitest'
import { z } from 'zod'
import { formatToolExecutionError, ObjectNotFoundError } from '../tool-execution-error.js'
import {
    createApiError,
    createMockProject,
    createMockSection,
    createMockTask,
    createMockTemplate,
    createMockWorkspace,
    createMockWorkspaceProject,
    createMockWorkspaceProjectSummary,
    getAdvertisedPattern,
} from '../utils/test-helpers.js'
import { ToolNames } from '../utils/tool-names.js'
import { fetchObject } from './fetch-object.js'

// Mock the Todoist API
const mockTodoistApi = {
    getTask: vi.fn(),
    getProject: vi.fn(),
    getComment: vi.fn(),
    getSection: vi.fn(),
    getTemplate: vi.fn(),
    getTemplateContent: vi.fn(),
    getTasks: vi.fn(),
    getProjects: vi.fn(),
    getWorkspaces: vi.fn(),
    getWorkspaceActiveProjects: vi.fn(),
} as unknown as Mocked<TodoistApi>

const { FETCH_OBJECT } = ToolNames

// Test data constants
const MOCK_SECTION: Section = {
    id: 'section123',
    name: 'My Section',
    description: 'Section notes',
    projectId: 'project123',
    sectionOrder: 1,
    userId: 'user123',
    addedAt: new Date('2024-01-01T00:00:00Z'),
    updatedAt: new Date('2024-01-01T00:00:00Z'),
    archivedAt: null,
    isArchived: false,
    isDeleted: false,
    isCollapsed: false,
    url: 'https://todoist.com/sections/section123',
}

function createMockComment(overrides: Partial<Comment> = {}): Comment {
    return {
        id: 'comment123',
        content: 'Test comment content',
        postedAt: new Date('2024-01-01T12:00:00Z'),
        postedUid: 'user123',
        taskId: 'task123',
        projectId: undefined,
        fileAttachment: null,
        uidsToNotify: null,
        reactions: null,
        isDeleted: false,
        ...overrides,
    }
}

describe(`${FETCH_OBJECT} tool`, () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    describe('fetching tasks', () => {
        it('should fetch a task by ID', async () => {
            const mockTask = createMockTask({
                id: 'task123',
                content: 'My test task',
                priority: 'p1',
                projectId: 'project123',
            })
            mockTodoistApi.getTask.mockResolvedValue(mockTask)

            const result = await fetchObject.execute(
                { type: 'task', id: 'task123' },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getTask).toHaveBeenCalledWith('task123')
            expect(result.structuredContent).toEqual({
                type: 'task',
                id: 'task123',
                object: expect.objectContaining({
                    id: 'task123',
                    content: 'My test task',
                    projectId: 'project123',
                }),
            })
        })

        it('should leave out fields that are empty or at their default', async () => {
            mockTodoistApi.getTask.mockResolvedValue(
                createMockTask({
                    id: 'task123',
                    content: 'Plain task',
                    addedAt: new Date('2024-12-01T10:30:00Z'),
                    description: '',
                    labels: [],
                    checked: false,
                    due: null,
                    projectId: 'project123',
                }),
            )

            const result = await fetchObject.execute(
                { type: 'task', id: 'task123' },
                mockTodoistApi,
            )

            expect(result.structuredContent?.object).toEqual({
                id: 'task123',
                content: 'Plain task',
                addedAt: '2024-12-01T10:30:00.000Z',
                priority: 'p4',
                projectId: 'project123',
            })
            const detail = z.object(fetchObject.outputSchema).parse(result.structuredContent)
            expect(detail.object).toHaveProperty('addedAt', '2024-12-01T10:30:00.000Z')
        })

        it('should keep fields that carry a value', async () => {
            mockTodoistApi.getTask.mockResolvedValue(
                createMockTask({
                    id: 'task123',
                    content: 'Weekly review',
                    description: 'Go through the inbox',
                    labels: ['work'],
                    checked: true,
                    due: {
                        date: '2026-12-11',
                        isRecurring: true,
                        string: 'every friday',
                        lang: 'en',
                    },
                    projectId: 'project123',
                }),
            )

            const result = await fetchObject.execute(
                { type: 'task', id: 'task123' },
                mockTodoistApi,
            )

            expect(result.structuredContent?.object).toEqual(
                expect.objectContaining({
                    description: 'Go through the inbox',
                    labels: ['work'],
                    checked: true,
                    dueDate: '2026-12-11',
                    recurring: 'every friday',
                }),
            )
        })

        it('should return a long description in full', async () => {
            const description = `${'a'.repeat(2000)} [a link](https://example.com) and **bold**`
            mockTodoistApi.getTask.mockResolvedValue(createMockTask({ id: 'task123', description }))

            const result = await fetchObject.execute(
                { type: 'task', id: 'task123' },
                mockTodoistApi,
            )

            expect(result.structuredContent?.object).toEqual(
                expect.objectContaining({ description }),
            )
        })

        it('should flag a deleted task', async () => {
            mockTodoistApi.getTask.mockResolvedValue(
                createMockTask({
                    id: 'task123',
                    content: 'Deleted task',
                    isDeleted: true,
                }),
            )

            const result = await fetchObject.execute(
                { type: 'task', id: 'task123' },
                mockTodoistApi,
            )

            expect(result.structuredContent?.object).toEqual(
                expect.objectContaining({ isDeleted: true }),
            )
        })

        it('should handle task not found', async () => {
            mockTodoistApi.getTask.mockRejectedValue(new Error('Task not found'))

            await expect(
                fetchObject.execute({ type: 'task', id: 'invalid' }, mockTodoistApi),
            ).rejects.toThrow('Failed to fetch task with id invalid')
        })
    })

    describe('naming the object', () => {
        const accepts = (type: string, id: string) =>
            z.object(fetchObject.parameters).safeParse({ type, id }).success

        it('should accept an ID behind any lowercase word and a colon', () => {
            expect(accepts('task', 'label:abc123')).toBe(true)
        })

        it.each([
            { name: 'the prefixed form', id: 'task:task123' },
            { name: 'the prefixed form with spaces around it', id: '  task:task123  ' },
            { name: 'a Todoist URL', id: getTaskUrl('task123', 'Buy milk') },
        ])('should fetch a task named by $name', async ({ id }) => {
            mockTodoistApi.getTask.mockResolvedValue(createMockTask({ id: 'task123' }))

            expect(accepts('task', id)).toBe(true)
            const result = await fetchObject.execute({ type: 'task', id }, mockTodoistApi)

            expect(mockTodoistApi.getTask).toHaveBeenCalledWith('task123')
            expect(result.structuredContent).toMatchObject({ type: 'task', id: 'task123' })
        })

        it('should fetch a project named by its prefixed form', async () => {
            mockTodoistApi.getProject.mockResolvedValue(createMockProject({ id: 'project123' }))

            const result = await fetchObject.execute(
                { type: 'project', id: 'project:project123' },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getProject).toHaveBeenCalledWith('project123')
            expect(result.structuredContent).toMatchObject({ type: 'project', id: 'project123' })
        })

        it.each([
            { on: 'task', url: getTaskCommentUrl('task123', 'comment456', 'Buy milk') },
            { on: 'project', url: getProjectCommentUrl('project123', 'comment456', 'Work') },
        ])(
            'should fetch the comment a $on comment link points at, not the $on',
            async ({ url }) => {
                mockTodoistApi.getComment.mockResolvedValue(
                    createMockComment({ id: 'comment456', taskId: 'task123' }),
                )

                const result = await fetchObject.execute(
                    { type: 'comment', id: url },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.getComment).toHaveBeenCalledWith('comment456')
                expect(result.structuredContent).toMatchObject({
                    type: 'comment',
                    id: 'comment456',
                })
            },
        )

        it('should follow the URL when a prefix in front of it disagrees', async () => {
            mockTodoistApi.getProject.mockResolvedValue(createMockProject({ id: 'project123' }))

            await fetchObject.execute(
                { type: 'project', id: `task:${getProjectUrl('project123', 'Work')}` },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getProject).toHaveBeenCalledWith('project123')
        })

        it.each([
            {
                type: 'task',
                id: 'project:project123',
                message: 'not a task. Call fetch-object again with type "project".',
            },
            {
                type: 'task',
                id: getProjectUrl('project123', 'Work'),
                message: 'not a task. Call fetch-object again with type "project".',
            },
            {
                type: 'template',
                id: getTaskUrl('task123', 'Buy milk'),
                message: 'not a template. Call fetch-object again with type "task".',
            },
            {
                type: 'task',
                id: 'label:123',
                message: 'The ID names a label, which fetch-object cannot fetch.',
            },
            { type: 'task', id: 'task:', message: "The ID is empty. Pass the task's ID." },
            {
                type: 'task',
                id: `task:${getProjectUrl('project123', 'Work')}`,
                message: 'not a task. Call fetch-object again with type "project".',
            },
            {
                type: 'task',
                id: getTaskCommentUrl('task123', 'comment456', 'Buy milk'),
                message: 'not a task. Call fetch-object again with type "comment".',
            },
            {
                type: 'project',
                id: getProjectCommentUrl('project123', 'comment456', 'Work'),
                message: 'not a project. Call fetch-object again with type "comment".',
            },
            {
                type: 'template',
                id: `comment:${getTaskCommentUrl('task123', 'comment456', 'Buy milk')}`,
                message: 'not a template. Call fetch-object again with type "comment".',
            },
            {
                type: 'task',
                id: 'https:task123',
                message:
                    "Could not read a task ID from that URL. Pass the task's ID or its https://app.todoist.com/app link.",
            },
            {
                type: 'template',
                id: 'https:task123',
                message:
                    "Could not read a template ID from that URL. Pass the template's ID or its https://app.todoist.com/app link.",
            },
            ...[
                'https://attacker.example/app/task/buy-milk-task123',
                'https://nottodoist.com/app/task/buy-milk-task123',
                'https://todoist.com.attacker.example/app/task/buy-milk-task123',
                'https://todoist.com@attacker.example/app/task/buy-milk-task123',
                'https://app.todoist.com.attacker.example/app/task/buy-milk-task123',
                'https://app.todoist.com@attacker.example/app/task/buy-milk-task123',
                // Only links from the app are read.
                'http://app.todoist.com/app/task/buy-milk-task123',
                'https://todoist.com/app/task/buy-milk-task123',
                'https://unlisted.todoist.com/app/task/buy-milk-task123',
                // The SDK reads this one, so it fails only on the /app boundary.
                'https://app.todoist.com/application#task/123',
                // The SDK reads the path as sent, so dot segments don't leave /app.
                'https://app.todoist.com/app/../showTask?id=123',
                'https://app.todoist.com/app/%2e%2e/showTask?id=123',
                // Template links are read off the app, so these rely on the SDK's host check.
                'http://www.todoist.com/templates/product-launch',
                'https://attacker.example/templates/product-launch',
                'https://todoist.com@attacker.example/templates/product-launch',
                'https://todoist.com.attacker.example/templates/product-launch',
                'https://unlisted.todoist.com/templates/product-launch',
            ].map((id) => ({
                type: 'task',
                id,
                message:
                    "Could not read a task ID from that URL. Pass the task's ID or its https://app.todoist.com/app link.",
            })),
            {
                type: 'task',
                id: 'https://app.todoist.com/app/today',
                message:
                    "Could not read a task ID from that URL. Pass the task's ID or its https://app.todoist.com/app link.",
            },
        ])('should explain why $id cannot be fetched as a $type', async ({ type, id, message }) => {
            await expect(
                fetchObject.execute({ type: type as 'task', id }, mockTodoistApi),
            ).rejects.toThrow(message)
            expect(mockTodoistApi.getTask).not.toHaveBeenCalled()
            expect(mockTodoistApi.getTemplate).not.toHaveBeenCalled()
            expect(mockTodoistApi.getTemplateContent).not.toHaveBeenCalled()
            expect(mockTodoistApi.getProject).not.toHaveBeenCalled()
        })

        it.each(['task:', 'task: task123', ''])(
            'should tell a caller passing %j which forms the ID takes',
            (id) => {
                const parsed = z.object(fetchObject.parameters).safeParse({ type: 'task', id })

                expect(parsed.error?.issues[0]?.message).toBe(
                    'Pass the ID, a prefixed form ("task:<id>"), or its https://app.todoist.com/app link. Templates also take a gallery slug or an https link on todoist.com.',
                )
            },
        )

        it.each([
            { name: 'its URL', id: getSectionUrl(MOCK_SECTION.id, MOCK_SECTION.name) },
            { name: 'its prefixed form', id: `section:${MOCK_SECTION.id}` },
        ])('should fetch a section named by $name', async ({ id }) => {
            mockTodoistApi.getSection.mockResolvedValue(MOCK_SECTION)

            const result = await fetchObject.execute({ type: 'section', id }, mockTodoistApi)

            expect(mockTodoistApi.getSection).toHaveBeenCalledWith(MOCK_SECTION.id)
            expect(result.structuredContent).toMatchObject({ type: 'section', id: MOCK_SECTION.id })
        })

        it('should fetch a comment named by its prefixed form', async () => {
            mockTodoistApi.getComment.mockResolvedValue(createMockComment({ id: 'comment456' }))

            const result = await fetchObject.execute(
                { type: 'comment', id: 'comment:comment456' },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getComment).toHaveBeenCalledWith('comment456')
            expect(result.structuredContent).toMatchObject({ type: 'comment', id: 'comment456' })
        })

        // Scheme and host are case-insensitive; the path is not.
        it('should read an app link whose scheme and host are in upper case', async () => {
            mockTodoistApi.getTask.mockResolvedValue(createMockTask({ id: 'task123' }))
            const id = 'HTTPS://APP.TODOIST.COM/app/task/buy-milk-task123'

            expect(accepts('task', id)).toBe(true)
            await fetchObject.execute({ type: 'task', id }, mockTodoistApi)

            expect(mockTodoistApi.getTask).toHaveBeenCalledWith('task123')
        })

        // Old links name an object by its numeric ID in the fragment.
        it.each(['task', 'project'] as const)(
            'should read a legacy #%s/<id> fragment on the app root',
            async (type) => {
                mockTodoistApi.getTask.mockResolvedValue(createMockTask({ id: '123' }))
                mockTodoistApi.getProject.mockResolvedValue(createMockProject({ id: '123' }))
                const id = `https://app.todoist.com/app#${type}/123`

                expect(accepts(type, id)).toBe(true)
                await fetchObject.execute({ type, id }, mockTodoistApi)

                expect(
                    type === 'task' ? mockTodoistApi.getTask : mockTodoistApi.getProject,
                ).toHaveBeenCalledWith('123')
            },
        )

        it.each(['task', 'project'] as const)(
            'should read a legacy #%s/<id> fragment behind a non-ASCII path',
            async (type) => {
                mockTodoistApi.getTask.mockResolvedValue(createMockTask({ id: '123' }))
                mockTodoistApi.getProject.mockResolvedValue(createMockProject({ id: '123' }))
                const id = `https://app.todoist.com/app/search/café#${type}/123`

                expect(accepts(type, id)).toBe(true)
                await fetchObject.execute({ type, id }, mockTodoistApi)

                expect(
                    type === 'task' ? mockTodoistApi.getTask : mockTodoistApi.getProject,
                ).toHaveBeenCalledWith('123')
            },
        )
    })

    describe('without a type', () => {
        const ID = 'a1B2c3D4e5F6g7H8'
        const missing = () => createApiError({ status: 404, error: 'Not found' })

        it('should advertise type as optional', () => {
            expect(z.object(fetchObject.parameters).safeParse({ id: ID }).success).toBe(true)
        })

        it('should find a task with one request', async () => {
            mockTodoistApi.getTask.mockResolvedValue(createMockTask({ id: ID }))

            const result = await fetchObject.execute({ id: ID }, mockTodoistApi)

            expect(mockTodoistApi.getTask).toHaveBeenCalledTimes(1)
            expect(mockTodoistApi.getProject).not.toHaveBeenCalled()
            expect(result.structuredContent).toMatchObject({ type: 'task', id: ID })
        })

        it('should find a project after the task lookup misses, without explaining the miss', async () => {
            mockTodoistApi.getTask.mockRejectedValue(missing())
            mockTodoistApi.getProject.mockResolvedValue(createMockProject({ id: ID }))

            const result = await fetchObject.execute({ id: ID }, mockTodoistApi)

            expect(mockTodoistApi.getProject).toHaveBeenCalledTimes(1)
            expect(mockTodoistApi.getSection).not.toHaveBeenCalled()
            expect(mockTodoistApi.getWorkspaces).not.toHaveBeenCalled()
            expect(result.structuredContent).toMatchObject({ type: 'project', id: ID })
        })

        it('should find a section, then a comment, trying them in turn', async () => {
            mockTodoistApi.getTask.mockRejectedValue(missing())
            mockTodoistApi.getProject.mockRejectedValue(missing())
            mockTodoistApi.getSection.mockResolvedValueOnce({ ...MOCK_SECTION, id: ID })

            expect(
                (await fetchObject.execute({ id: ID }, mockTodoistApi)).structuredContent,
            ).toMatchObject({ type: 'section', id: ID, object: { name: 'My Section' } })
            expect(mockTodoistApi.getComment).not.toHaveBeenCalled()
            // The project miss is expected here, so it is not explained.
            expect(mockTodoistApi.getWorkspaces).not.toHaveBeenCalled()
            expect(mockTodoistApi.getProjects).not.toHaveBeenCalled()

            vi.clearAllMocks()
            mockTodoistApi.getTask.mockRejectedValue(missing())
            mockTodoistApi.getProject.mockRejectedValue(missing())
            mockTodoistApi.getSection.mockRejectedValue(missing())
            mockTodoistApi.getComment.mockResolvedValue(createMockComment({ id: ID }))

            expect(
                (await fetchObject.execute({ id: ID }, mockTodoistApi)).structuredContent,
            ).toMatchObject({ type: 'comment', id: ID })
            // Each type is asked once, for this ID, and the comment found is the one returned.
            for (const lookup of [
                mockTodoistApi.getTask,
                mockTodoistApi.getProject,
                mockTodoistApi.getSection,
                mockTodoistApi.getComment,
            ]) {
                expect(lookup).toHaveBeenCalledTimes(1)
                expect(lookup).toHaveBeenCalledWith(ID)
            }
        })

        describe('when every lookup misses', () => {
            beforeEach(() => {
                mockTodoistApi.getTask.mockRejectedValue(missing())
                mockTodoistApi.getProject.mockRejectedValue(missing())
                mockTodoistApi.getSection.mockRejectedValue(missing())
                mockTodoistApi.getComment.mockRejectedValue(missing())
                mockTodoistApi.getWorkspaces.mockResolvedValue([
                    createMockWorkspace({ id: 'ws-acme' }),
                ])
            })

            it('should say nothing has the ID', async () => {
                mockTodoistApi.getWorkspaceActiveProjects.mockResolvedValue({
                    results: [],
                    nextCursor: null,
                    hasMore: false,
                })

                await expect(fetchObject.execute({ id: ID }, mockTodoistApi)).rejects.toThrow(
                    `No task, project, section or comment the user can see has the ID ${ID}. For a template, pass type "template".`,
                )
            })

            it('should say when the ID is a workspace project the user can join', async () => {
                mockTodoistApi.getWorkspaceActiveProjects.mockResolvedValue({
                    results: [
                        createMockWorkspaceProjectSummary({
                            id: ID,
                            name: 'Sales Pipeline',
                            workspaceId: 'ws-acme',
                        }),
                    ],
                    nextCursor: null,
                    hasMore: false,
                })

                const error = await fetchObject
                    .execute({ id: ID }, mockTodoistApi)
                    .catch((caught: unknown) => caught)

                expect(formatToolExecutionError(error)).toBe(
                    `Project ${ID} ("Sales Pipeline") is a workspace project the user hasn't joined, so it can't be read yet. Ask the user whether to join it. If they agree, join it with project-management (action: "join"), then retry.`,
                )
            })

            it.each([
                ['no type', {}],
                ['a project', { type: 'project' as const }],
            ])(
                'should say it may be an unjoined project when the scan fails, with %s',
                async (_, typed) => {
                    mockTodoistApi.getWorkspaces.mockRejectedValue(
                        new Error('workspaces unavailable'),
                    )

                    const error = await fetchObject
                        .execute({ ...typed, id: ID }, mockTodoistApi)
                        .catch((thrown: unknown) => thrown)

                    expect(formatToolExecutionError(error)).toBe(
                        `No task, project, section or comment the user can see has the ID ${ID}. It may be a workspace project they haven't joined: find-projects with includeUnjoined lists those. For a template, pass type "template".`,
                    )
                    expect((error as Error).cause).toMatchObject({ httpStatusCode: 404 })
                },
            )

            it('should report a rate limit hit while scanning, rather than a miss', async () => {
                const limited = createApiError({ status: 429, error: 'Too many requests' })
                mockTodoistApi.getWorkspaces.mockRejectedValue(limited)

                await expect(fetchObject.execute({ id: ID }, mockTodoistApi)).rejects.toBe(limited)
            })
        })

        it('should stop at a failure that is not a miss, rather than report a miss', async () => {
            const limited = createApiError({ status: 429, error: 'Too many requests' })
            mockTodoistApi.getTask.mockRejectedValue(missing())
            mockTodoistApi.getProject.mockRejectedValue(limited)

            await expect(fetchObject.execute({ id: ID }, mockTodoistApi)).rejects.toBe(limited)
            expect(mockTodoistApi.getSection).not.toHaveBeenCalled()
        })

        it('should look up children once the ID turns out to be a task', async () => {
            mockTodoistApi.getTask.mockResolvedValue(createMockTask({ id: ID }))
            mockTodoistApi.getTasks.mockResolvedValue({ results: [], nextCursor: null })

            const result = await fetchObject.execute(
                { id: ID, includeChildren: true },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getTask).toHaveBeenCalledTimes(1)
            expect(mockTodoistApi.getTasks).toHaveBeenCalledTimes(1)
            expect(result.structuredContent).toMatchObject({ type: 'task', childCount: 0 })
        })

        it.each([
            { name: 'a prefix', id: `project:${ID}` },
            { name: 'a link', id: getProjectUrl(ID, 'Work') },
        ])('should take the type $name names, without trying others', async ({ id }) => {
            mockTodoistApi.getProject.mockResolvedValue(createMockProject({ id: ID }))

            const result = await fetchObject.execute({ id }, mockTodoistApi)

            expect(mockTodoistApi.getTask).not.toHaveBeenCalled()
            expect(result.structuredContent).toMatchObject({ type: 'project', id: ID })
        })

        it('should fetch the comment a comment link names', async () => {
            mockTodoistApi.getComment.mockResolvedValue(createMockComment({ id: 'comment456' }))

            const result = await fetchObject.execute(
                { id: getTaskCommentUrl('task123', 'comment456', 'Buy milk') },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getTask).not.toHaveBeenCalled()
            expect(result.structuredContent).toMatchObject({ type: 'comment', id: 'comment456' })
        })

        it('should refuse a prefix it cannot fetch', async () => {
            await expect(
                fetchObject.execute({ id: `label:${ID}` }, mockTodoistApi),
            ).rejects.toThrow('The ID names a label, which fetch-object cannot fetch.')
            expect(mockTodoistApi.getTask).not.toHaveBeenCalled()
        })

        it.each(['product-launch', '1234567890', 'UT_28Ex1'])(
            'should ask for the type of %s, which could be a template or an old ID',
            async (id) => {
                await expect(fetchObject.execute({ id }, mockTodoistApi)).rejects.toThrow(
                    `Pass type to say what "${id}" names`,
                )
                expect(mockTodoistApi.getTask).not.toHaveBeenCalled()
            },
        )
    })

    describe('with a type that may be a guess', () => {
        const ID = 'a1B2c3D4e5F6g7H8'
        const missing = () => createApiError({ status: 404, error: 'Not found', tag: 'NOT_FOUND' })
        const noWorkspaceProjects = () => {
            mockTodoistApi.getWorkspaces.mockResolvedValue([createMockWorkspace({ id: 'ws-acme' })])
            mockTodoistApi.getWorkspaceActiveProjects.mockResolvedValue({
                results: [],
                nextCursor: null,
                hasMore: false,
            })
        }

        it('should return what the ID names, and say so, when the typed lookup misses', async () => {
            mockTodoistApi.getTask.mockRejectedValue(missing())
            mockTodoistApi.getProject.mockRejectedValue(missing())
            mockTodoistApi.getSection.mockResolvedValue({ ...MOCK_SECTION, id: ID })

            const result = await fetchObject.execute({ type: 'task', id: ID }, mockTodoistApi)

            expect(result.structuredContent).toMatchObject({
                type: 'section',
                id: ID,
                object: { name: 'My Section' },
                notes: ['The ID names a section, not a task.'],
            })
            expect(mockTodoistApi.getTask).toHaveBeenCalledTimes(1)
            expect(mockTodoistApi.getComment).not.toHaveBeenCalled()
            // The project miss is expected here, so it is not explained.
            expect(mockTodoistApi.getWorkspaces).not.toHaveBeenCalled()
        })

        it('should skip the type that already missed', async () => {
            mockTodoistApi.getSection.mockRejectedValue(missing())
            mockTodoistApi.getTask.mockResolvedValue(createMockTask({ id: ID }))

            const result = await fetchObject.execute({ type: 'section', id: ID }, mockTodoistApi)

            expect(result.structuredContent).toMatchObject({
                type: 'task',
                notes: ['The ID names a task, not a section.'],
            })
            expect(mockTodoistApi.getSection).toHaveBeenCalledTimes(1)
        })

        it('should look past a project miss before scanning workspaces', async () => {
            mockTodoistApi.getProject.mockRejectedValue(missing())
            mockTodoistApi.getTask.mockRejectedValue(missing())
            mockTodoistApi.getSection.mockRejectedValue(missing())
            mockTodoistApi.getComment.mockResolvedValue(createMockComment({ id: ID }))
            noWorkspaceProjects()

            const result = await fetchObject.execute({ type: 'project', id: ID }, mockTodoistApi)

            expect(result.structuredContent).toMatchObject({
                type: 'comment',
                notes: ['The ID names a comment, not a project.'],
            })
            // The project is looked up first, and raw, so its miss is not explained.
            expect(mockTodoistApi.getProject).toHaveBeenCalledTimes(1)
            expect(mockTodoistApi.getProject.mock.invocationCallOrder[0]).toBeLessThan(
                mockTodoistApi.getTask.mock.invocationCallOrder[0] ?? 0,
            )
            expect(mockTodoistApi.getWorkspaces).not.toHaveBeenCalled()
        })

        it('should list the children of the object the ID names', async () => {
            mockTodoistApi.getTask.mockRejectedValue(missing())
            mockTodoistApi.getTasks.mockResolvedValue({ results: [], nextCursor: null })
            mockTodoistApi.getProject.mockResolvedValue(createMockProject({ id: ID }))
            mockTodoistApi.getProjects.mockResolvedValue({
                results: [createMockProject({ id: 'child', name: 'Child', parentId: ID })],
                nextCursor: null,
            })

            const result = await fetchObject.execute(
                { type: 'task', id: ID, includeChildren: true },
                mockTodoistApi,
            )

            expect(result.structuredContent).toMatchObject({
                type: 'project',
                childCount: 1,
                children: [{ id: 'child', name: 'Child' }],
                notes: ['The ID names a project, not a task.'],
            })
        })

        it('should keep a failed children lookup beside the correction', async () => {
            mockTodoistApi.getSection.mockRejectedValue(missing())
            mockTodoistApi.getTask.mockResolvedValue(createMockTask({ id: ID }))
            mockTodoistApi.getTasks.mockRejectedValue(new Error('Rate limited'))

            const result = await fetchObject.execute(
                { type: 'section', id: ID, includeChildren: true },
                mockTodoistApi,
            )

            expect(result.structuredContent).toMatchObject({
                type: 'task',
                childrenError: 'Rate limited',
                notes: ['The ID names a task, not a section.'],
            })
        })

        describe('when no type has the ID', () => {
            beforeEach(() => {
                for (const lookup of [
                    mockTodoistApi.getTask,
                    mockTodoistApi.getProject,
                    mockTodoistApi.getSection,
                    mockTodoistApi.getComment,
                ]) {
                    lookup.mockRejectedValue(missing())
                }
                noWorkspaceProjects()
            })

            it('should say nothing has it, over the miss that started the search', async () => {
                const error = await fetchObject
                    .execute({ type: 'task', id: ID }, mockTodoistApi)
                    .catch((thrown: unknown) => thrown)

                expect(formatToolExecutionError(error)).toBe(
                    `No task, project, section or comment the user can see has the ID ${ID}. For a template, pass type "template".`,
                )
                // The logs read status and tag from the API's failure, right under it.
                expect((error as Error).cause).toMatchObject({ httpStatusCode: 404 })
                expect(mockTodoistApi.getWorkspaceActiveProjects).toHaveBeenCalledTimes(1)
            })

            it.each([
                ['a project', { type: 'project' as const }, 'getProject'],
                ['a task', { type: 'task' as const }, 'getTask'],
                ['a section', { type: 'section' as const }, 'getSection'],
                ['no type', {}, 'getTask'],
            ] as const)(
                'should keep the first miss as the cause with %s, scanning once',
                async (_, typed, first) => {
                    const misses = new Map(
                        (['getTask', 'getProject', 'getSection', 'getComment'] as const).map(
                            (lookup) => [lookup, createApiError({ status: 404, error: lookup })],
                        ),
                    )
                    for (const [lookup, miss] of misses) {
                        mockTodoistApi[lookup].mockRejectedValue(miss)
                    }

                    const error = await fetchObject
                        .execute({ ...typed, id: ID }, mockTodoistApi)
                        .catch((thrown: unknown) => thrown)

                    expect(error).toBeInstanceOf(ObjectNotFoundError)
                    expect((error as ObjectNotFoundError).httpStatusCode).toBe(404)
                    expect((error as Error).cause).toBe(misses.get(first))
                    expect(mockTodoistApi.getWorkspaceActiveProjects).toHaveBeenCalledTimes(1)
                },
            )

            it('should report a rate limit hit while scanning after a task miss', async () => {
                const limited = createApiError({ status: 429, error: 'Too many requests' })
                mockTodoistApi.getWorkspaces.mockRejectedValue(limited)

                await expect(
                    fetchObject.execute({ type: 'task', id: ID }, mockTodoistApi),
                ).rejects.toBe(limited)
            })

            it('should say when the ID is a workspace project the user can join', async () => {
                mockTodoistApi.getWorkspaceActiveProjects.mockResolvedValue({
                    results: [
                        createMockWorkspaceProjectSummary({
                            id: ID,
                            name: 'Sales Pipeline',
                            workspaceId: 'ws-acme',
                        }),
                    ],
                    nextCursor: null,
                    hasMore: false,
                })

                const error = await fetchObject
                    .execute({ type: 'task', id: ID }, mockTodoistApi)
                    .catch((thrown: unknown) => thrown)

                expect(formatToolExecutionError(error)).toContain(
                    "is a workspace project the user hasn't joined",
                )
            })
        })

        it('should stop at a failure that is not a miss while looking', async () => {
            const limited = createApiError({ status: 429, error: 'Too many requests' })
            mockTodoistApi.getTask.mockRejectedValue(missing())
            mockTodoistApi.getProject.mockRejectedValue(limited)

            await expect(
                fetchObject.execute({ type: 'task', id: ID }, mockTodoistApi),
            ).rejects.toBe(limited)
            expect(mockTodoistApi.getSection).not.toHaveBeenCalled()
        })

        it.each([
            {
                name: 'a prefix names the type',
                id: `task:${ID}`,
                failure: createApiError({ status: 404, error: 'Not found' }),
            },
            {
                name: 'the failure is not a miss',
                id: ID,
                failure: createApiError({ status: 503, error: 'Unavailable' }),
            },
            {
                name: 'the ID is an old one, which needs its type',
                id: '1234567890',
                failure: createApiError({ status: 404, error: 'Not found' }),
            },
        ])('should not look further when $name', async ({ id, failure }) => {
            mockTodoistApi.getTask.mockRejectedValue(failure)

            const error = await fetchObject
                .execute({ type: 'task', id }, mockTodoistApi)
                .catch((thrown: unknown) => thrown)

            expect(mockTodoistApi.getProject).not.toHaveBeenCalled()
            expect((error as Error).message).toMatch(/^Failed to fetch task with id /)
            expect((error as Error).cause).toBe(failure)
        })

        it.each([
            ['task', 'getTask'],
            ['project', 'getProject'],
            ['section', 'getSection'],
        ] as const)(
            'should name the %s asked for when another type fails with something other than a miss',
            async (type, typedLookup) => {
                const failure = createApiError({ status: 503, error: 'Service Unavailable' })
                for (const lookup of [
                    'getTask',
                    'getProject',
                    'getSection',
                    'getComment',
                ] as const) {
                    mockTodoistApi[lookup].mockRejectedValue(
                        lookup === typedLookup
                            ? createApiError({ status: 404, error: 'Not found' })
                            : failure,
                    )
                }

                const error = await fetchObject
                    .execute({ type, id: ID }, mockTodoistApi)
                    .catch((thrown: unknown) => thrown)

                expect((error as Error).message).toMatch(
                    new RegExp(`^Failed to fetch ${type} with id ${ID}: `),
                )
                expect((error as Error).cause).toBe(failure)
            },
        )

        it.each([
            ['project', 'getProject', createMockProject({ id: ID })],
            ['section', 'getSection', createMockSection({ id: ID })],
            ['comment', 'getComment', createMockComment({ id: ID })],
        ] as const)(
            'should return a %s found as typed without a note or other lookups',
            async (type, lookup, object) => {
                mockTodoistApi[lookup].mockResolvedValue(object as never)

                const result = await fetchObject.execute({ type, id: ID }, mockTodoistApi)

                expect(result.structuredContent).toMatchObject({ type, id: ID })
                expect(result.structuredContent.notes ?? []).toEqual([])
                for (const other of [
                    'getTask',
                    'getProject',
                    'getSection',
                    'getComment',
                ] as const) {
                    if (other !== lookup) expect(mockTodoistApi[other]).not.toHaveBeenCalled()
                }
            },
        )

        it.each(['project', 'section', 'comment'] as const)(
            'should name the %s lookup that failed with something other than a miss',
            async (type) => {
                const failure = createApiError({ status: 500, error: 'Internal Server Error' })
                const lookup = {
                    project: mockTodoistApi.getProject,
                    section: mockTodoistApi.getSection,
                    comment: mockTodoistApi.getComment,
                }[type]
                lookup.mockRejectedValue(failure)

                const error = await fetchObject
                    .execute({ type, id: ID }, mockTodoistApi)
                    .catch((thrown: unknown) => thrown)

                expect((error as Error).message).toMatch(
                    new RegExp(`^Failed to fetch ${type} with id ${ID}: `),
                )
                expect((error as Error).cause).toBe(failure)
                expect(mockTodoistApi.getTask).not.toHaveBeenCalled()
            },
        )

        it('should show a rate limit on a typed lookup as the API gave it', async () => {
            const limited = new TodoistRequestError('Too many requests', 429, {
                error_extra: { retry_after: 60 },
            })
            mockTodoistApi.getTask.mockRejectedValue(limited)

            await expect(
                fetchObject.execute({ type: 'task', id: ID }, mockTodoistApi),
            ).rejects.toBe(limited)
        })

        it('should not look past a template that is not found, but say how to', async () => {
            const failure = createApiError({ status: 404, error: 'Template not found' })
            mockTodoistApi.getTemplate.mockRejectedValue(failure)
            mockTodoistApi.getTemplateContent.mockRejectedValue(failure)

            const error = await fetchObject
                .execute({ type: 'template', id: ID }, mockTodoistApi)
                .catch((thrown: unknown) => thrown)

            expect(mockTodoistApi.getTask).not.toHaveBeenCalled()
            expect((error as Error).cause).toBe(failure)
            expect(
                formatToolExecutionError(error).endsWith(
                    'If the type was a guess, call fetch-object again without type.',
                ),
            ).toBe(true)
        })
    })

    describe('fetching projects', () => {
        it('should fetch a project by ID', async () => {
            const mockProject = createMockProject({
                id: 'project123',
                name: 'My Project',
                color: 'red',
                viewStyle: 'board',
            })
            mockTodoistApi.getProject.mockResolvedValue(mockProject)

            const result = await fetchObject.execute(
                { type: 'project', id: 'project123' },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getProject).toHaveBeenCalledWith('project123')
            expect(result.structuredContent).toEqual({
                type: 'project',
                id: 'project123',
                object: expect.objectContaining({
                    id: 'project123',
                    name: 'My Project',
                    color: 'red',
                    viewStyle: 'board',
                }),
            })
        })

        it("should show the project's icon", async () => {
            mockTodoistApi.getProject.mockResolvedValue(
                createMockProject({
                    id: 'project123',
                    name: 'Trips',
                    icon: 'airplane',
                }),
            )

            const result = await fetchObject.execute(
                { type: 'project', id: 'project123' },
                mockTodoistApi,
            )

            expect(result.structuredContent.object).toEqual(
                expect.objectContaining({ id: 'project123', icon: 'airplane' }),
            )
        })

        it('should handle project not found', async () => {
            mockTodoistApi.getProject.mockRejectedValue(new Error('Project not found'))

            await expect(
                fetchObject.execute({ type: 'project', id: 'invalid' }, mockTodoistApi),
            ).rejects.toThrow('Failed to fetch project with id invalid')
        })

        describe('when the project is not found', () => {
            // What the model reads: the error as the server formats it for the reply.
            async function fetchErrorText(id: string): Promise<string> {
                const error = await fetchObject
                    .execute({ type: 'project', id }, mockTodoistApi)
                    .then(() => {
                        throw new Error('expected fetch-object to fail')
                    })
                    .catch((caught: unknown) => caught)
                return formatToolExecutionError(error)
            }

            beforeEach(() => {
                mockTodoistApi.getProject.mockRejectedValue(
                    createApiError({ status: 404, error: 'Project not found' }),
                )
                mockTodoistApi.getWorkspaces.mockResolvedValue([
                    createMockWorkspace({ id: 'ws-acme' }),
                ])
                mockTodoistApi.getWorkspaceActiveProjects.mockResolvedValue({
                    results: [
                        createMockWorkspaceProjectSummary({
                            id: 'sales-pipeline-id',
                            name: 'Sales Pipeline',
                            workspaceId: 'ws-acme',
                        }),
                        createMockWorkspaceProjectSummary({
                            id: 'sales-ops-id',
                            name: 'Sales Ops',
                            workspaceId: 'ws-acme',
                            role: 'READ_WRITE',
                        }),
                    ],
                    nextCursor: null,
                    hasMore: false,
                })
            })

            it('should say when it is a workspace project the user has not joined', async () => {
                await expect(fetchErrorText('sales-pipeline-id')).resolves.toBe(
                    'Project sales-pipeline-id ("Sales Pipeline") is a workspace project the user hasn\'t joined, so it can\'t be read yet. Ask the user whether to join it. If they agree, join it with project-management (action: "join"), then retry.',
                )
                expect(mockTodoistApi.getWorkspaceActiveProjects).toHaveBeenCalledWith({
                    workspaceId: 'ws-acme',
                    cursor: null,
                    limit: 200,
                })
            })

            it('should say it was not found when no workspace project the user can join has that ID', async () => {
                await expect(fetchErrorText('missing-id')).resolves.toBe(
                    "Project missing-id was not found. It isn't one of the user's projects or a workspace project they can join: the ID may be wrong, the project may have been archived or deleted, or it may be restricted to people who were invited.",
                )
            })

            it('should say a bare ID no type has is a workspace project the user can join', async () => {
                const missing = createApiError({ status: 404, error: 'Not found' })
                mockTodoistApi.getTask.mockRejectedValue(missing)
                mockTodoistApi.getSection.mockRejectedValue(missing)
                mockTodoistApi.getComment.mockRejectedValue(missing)
                mockTodoistApi.getWorkspaceActiveProjects.mockResolvedValue({
                    results: [
                        createMockWorkspaceProjectSummary({
                            id: 'b1B2c3D4e5F6g7H8',
                            name: 'Sales Pipeline',
                            workspaceId: 'ws-acme',
                        }),
                    ],
                    nextCursor: null,
                    hasMore: false,
                })

                await expect(fetchErrorText('b1B2c3D4e5F6g7H8')).resolves.toBe(
                    'Project b1B2c3D4e5F6g7H8 ("Sales Pipeline") is a workspace project the user hasn\'t joined, so it can\'t be read yet. Ask the user whether to join it. If they agree, join it with project-management (action: "join"), then retry.',
                )
            })

            it('should not blame membership when the lookup fails', async () => {
                mockTodoistApi.getWorkspaces.mockRejectedValue(new Error('workspaces unavailable'))

                await expect(fetchErrorText('sales-pipeline-id')).resolves.toBe(
                    "Project sales-pipeline-id was not found or the user can't access it. If it's a workspace project they haven't joined, find-projects with includeUnjoined lists the ones they can join.",
                )
            })

            it('should report a rate limit hit while scanning, rather than a miss', async () => {
                const limited = createApiError({ status: 429, error: 'Too many requests' })
                mockTodoistApi.getWorkspaces.mockRejectedValue(limited)

                await expect(
                    fetchObject.execute(
                        { type: 'project', id: 'sales-pipeline-id' },
                        mockTodoistApi,
                    ),
                ).rejects.toBe(limited)
            })

            it('should not look up workspace projects for other errors', async () => {
                mockTodoistApi.getProject.mockRejectedValue(
                    createApiError({ status: 500, error: 'Internal Server Error' }),
                )

                await expect(
                    fetchObject.execute(
                        { type: 'project', id: 'sales-pipeline-id' },
                        mockTodoistApi,
                    ),
                ).rejects.toThrow('Failed to fetch project with id sales-pipeline-id')
                expect(mockTodoistApi.getWorkspaces).not.toHaveBeenCalled()
            })
        })
    })

    describe('fetching comments', () => {
        it('should fetch a comment by ID', async () => {
            const mockComment = createMockComment({
                id: 'comment123',
                content: 'This is a test comment',
            })
            mockTodoistApi.getComment.mockResolvedValue(mockComment)

            const result = await fetchObject.execute(
                { type: 'comment', id: 'comment123' },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getComment).toHaveBeenCalledWith('comment123')
            expect(result.structuredContent).toEqual({
                type: 'comment',
                id: 'comment123',
                object: expect.objectContaining({
                    id: 'comment123',
                    content: 'This is a test comment',
                    postedAt: '2024-01-01T12:00:00.000Z',
                }),
            })
        })

        it('should return the full content of a long comment', async () => {
            const longContent =
                'This is a very long comment that exceeds fifty characters and should be truncated'
            const mockComment = createMockComment({
                id: 'comment123',
                content: longContent,
            })
            mockTodoistApi.getComment.mockResolvedValue(mockComment)

            const result = await fetchObject.execute(
                { type: 'comment', id: 'comment123' },
                mockTodoistApi,
            )

            expect(result.structuredContent?.object).toMatchObject({
                content: longContent,
            })
        })

        it('should handle comment not found', async () => {
            mockTodoistApi.getComment.mockRejectedValue(new Error('Comment not found'))

            await expect(
                fetchObject.execute({ type: 'comment', id: 'invalid' }, mockTodoistApi),
            ).rejects.toThrow('Failed to fetch comment with id invalid')
        })
    })

    describe('fetching sections', () => {
        it('should fetch a section by ID', async () => {
            mockTodoistApi.getSection.mockResolvedValue(MOCK_SECTION)

            const result = await fetchObject.execute(
                { type: 'section', id: 'section123' },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getSection).toHaveBeenCalledWith('section123')
            expect(result.structuredContent).toEqual({
                type: 'section',
                id: 'section123',
                object: {
                    id: 'section123',
                    name: 'My Section',
                    sectionOrder: 1,
                    description: 'Section notes',
                },
            })
        })

        it('should handle section not found (null response)', async () => {
            mockTodoistApi.getSection.mockResolvedValue(null as unknown as Section)

            await expect(
                fetchObject.execute({ type: 'section', id: 'section123' }, mockTodoistApi),
            ).rejects.toThrow('Section section123 not found.')
        })

        it('should handle API error when fetching sections', async () => {
            mockTodoistApi.getSection.mockRejectedValue(new Error('API error'))

            await expect(
                fetchObject.execute({ type: 'section', id: 'section123' }, mockTodoistApi),
            ).rejects.toThrow('Failed to fetch section with id section123: API error')
        })
    })

    describe('includeChildren', () => {
        /**
         * The children fields only exist on the task and project branches of the
         * structured content union, so narrow to them before asserting on one.
         */
        function childrenOf(result: Awaited<ReturnType<typeof fetchObject.execute>>) {
            return (result.structuredContent ?? {}) as {
                childCount?: number
                children?: Record<string, unknown>[]
                hasMoreChildren?: boolean
                childrenError?: string
            }
        }

        /** Answers the direct-children call for `parentId`, and treats every other task as a leaf. */
        function mockSubtasksOf(
            parentId: string,
            subtasks: Task[],
            nextCursor: string | null = null,
        ) {
            mockTodoistApi.getTasks.mockImplementation(async (args) =>
                args?.parentId === parentId
                    ? { results: subtasks, nextCursor }
                    : { results: [], nextCursor: null },
            )
        }

        describe('for tasks', () => {
            beforeEach(() => {
                mockTodoistApi.getTask.mockResolvedValue(createMockTask({ id: 'task123' }))
            })

            it('should not look up children unless asked', async () => {
                const result = await fetchObject.execute(
                    { type: 'task', id: 'task123' },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.getTasks).not.toHaveBeenCalled()
                expect(result.structuredContent).not.toHaveProperty('childCount')
                expect(result.structuredContent).not.toHaveProperty('children')
            })

            it('should report zero children for a leaf task', async () => {
                mockSubtasksOf('task123', [])

                const result = await fetchObject.execute(
                    { type: 'task', id: 'task123', includeChildren: true },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.getTasks).toHaveBeenCalledTimes(1)
                expect(mockTodoistApi.getTasks).toHaveBeenCalledWith({
                    parentId: 'task123',
                    limit: 25,
                })
                expect(result.structuredContent).toMatchObject({
                    childCount: 0,
                    children: [],
                })
            })

            it('should return compact subtasks and flag the ones that nest further', async () => {
                const undatedSubtask = createMockTask({
                    id: 'sub1',
                    content: 'Undated subtask',
                })
                const datedSubtask = createMockTask({
                    id: 'sub2',
                    content: 'Dated subtask',
                    checked: true,
                    due: {
                        isRecurring: false,
                        string: '2 Aug',
                        date: '2026-08-02',
                        timezone: null,
                        lang: 'en',
                    },
                })
                mockTodoistApi.getTasks.mockImplementation(async (args) => {
                    if (args?.parentId === 'task123') {
                        return {
                            results: [undatedSubtask, datedSubtask],
                            nextCursor: null,
                        }
                    }
                    if (args?.parentId === 'sub1') {
                        return {
                            results: [createMockTask({ id: 'grandchild' })],
                            nextCursor: null,
                        }
                    }
                    return { results: [], nextCursor: null }
                })

                const result = await fetchObject.execute(
                    { type: 'task', id: 'task123', includeChildren: true },
                    mockTodoistApi,
                )

                // One call for the children, then one cheap probe per child.
                expect(mockTodoistApi.getTasks).toHaveBeenCalledTimes(3)
                expect(mockTodoistApi.getTasks).toHaveBeenCalledWith({
                    parentId: 'sub1',
                    limit: 1,
                })
                expect(result.structuredContent).toMatchObject({
                    childCount: 2,
                    children: [
                        {
                            id: 'sub1',
                            content: 'Undated subtask',
                            checked: undefined,
                            hasChildren: true,
                        },
                        {
                            id: 'sub2',
                            content: 'Dated subtask',
                            dueDate: '2026-08-02',
                            checked: true,
                            hasChildren: false,
                        },
                    ],
                })
                expect(childrenOf(result).children?.[0]).toHaveProperty('dueDate', undefined)
            })

            it('should flag a truncated child list', async () => {
                const subtasks = Array.from({ length: 25 }, (_, index) =>
                    createMockTask({ id: `sub${index}` }),
                )
                mockSubtasksOf('task123', subtasks, 'next-page')

                const result = await fetchObject.execute(
                    { type: 'task', id: 'task123', includeChildren: true },
                    mockTodoistApi,
                )

                expect(childrenOf(result).children).toHaveLength(25)
                expect(result.structuredContent).toMatchObject({
                    childCount: 25,
                    hasMoreChildren: true,
                })
            })

            it('should report a failed children lookup without failing the fetch', async () => {
                mockTodoistApi.getTasks.mockRejectedValue(new Error('Rate limited'))

                const result = await fetchObject.execute(
                    { type: 'task', id: 'task123', includeChildren: true },
                    mockTodoistApi,
                )

                expect(result.structuredContent?.object).toMatchObject({
                    id: 'task123',
                })
                expect(childrenOf(result).childrenError).toBe('Rate limited')
                expect(result.structuredContent).not.toHaveProperty('childCount')
            })

            it('should keep the subtask list when a grandchild probe fails', async () => {
                mockTodoistApi.getTasks.mockImplementation(async (args) => {
                    if (args?.parentId === 'task123') {
                        return {
                            results: [
                                createMockTask({ id: 'sub1' }),
                                createMockTask({ id: 'sub2' }),
                            ],
                            nextCursor: null,
                        }
                    }
                    if (args?.parentId === 'sub2') {
                        return { results: [], nextCursor: null }
                    }
                    throw new Error('Probe failed')
                })

                const result = await fetchObject.execute(
                    { type: 'task', id: 'task123', includeChildren: true },
                    mockTodoistApi,
                )

                expect(childrenOf(result)).toMatchObject({
                    childCount: 2,
                    children: [
                        { id: 'sub1', hasChildren: false },
                        { id: 'sub2', hasChildren: false },
                    ],
                    childrenError:
                        'Could not check 1 of 2 subtasks for subtasks of their own; those are reported as hasChildren=false.',
                })
            })

            it('should fetch the task and its children concurrently', async () => {
                const calls: string[] = []
                mockTodoistApi.getTask.mockImplementation(async () => {
                    calls.push('getTask')
                    return createMockTask({ id: 'task123' })
                })
                mockTodoistApi.getTasks.mockImplementation(async () => {
                    calls.push('getTasks')
                    return { results: [], nextCursor: null }
                })

                await fetchObject.execute(
                    { type: 'task', id: 'task123', includeChildren: true },
                    mockTodoistApi,
                )

                // Both requests are issued before either has resolved.
                expect(calls).toEqual(['getTask', 'getTasks'])
            })
        })

        describe('for projects', () => {
            it('should return sub-projects in child order, flagging the ones that nest further', async () => {
                mockTodoistApi.getProject.mockResolvedValue(createMockProject({ id: 'parent' }))
                mockTodoistApi.getProjects.mockResolvedValue({
                    results: [
                        createMockProject({
                            id: 'childB',
                            name: 'B',
                            parentId: 'parent',
                            childOrder: 2,
                        }),
                        createMockProject({
                            id: 'childA',
                            name: 'A',
                            parentId: 'parent',
                            childOrder: 1,
                        }),
                        createMockProject({
                            id: 'grandchild',
                            name: 'A1',
                            parentId: 'childA',
                        }),
                        createMockProject({ id: 'unrelated', name: 'Elsewhere' }),
                    ],
                    nextCursor: null,
                })

                const result = await fetchObject.execute(
                    { type: 'project', id: 'parent', includeChildren: true },
                    mockTodoistApi,
                )

                expect(result.structuredContent).toMatchObject({
                    childCount: 2,
                    children: [
                        { id: 'childA', name: 'A', hasChildren: true },
                        { id: 'childB', name: 'B', hasChildren: false },
                    ],
                })
            })

            it('should report zero sub-projects for a leaf project', async () => {
                mockTodoistApi.getProject.mockResolvedValue(createMockProject({ id: 'parent' }))
                mockTodoistApi.getProjects.mockResolvedValue({
                    results: [createMockProject({ id: 'unrelated' })],
                    nextCursor: null,
                })

                const result = await fetchObject.execute(
                    { type: 'project', id: 'parent', includeChildren: true },
                    mockTodoistApi,
                )

                expect(result.structuredContent).toMatchObject({
                    childCount: 0,
                    children: [],
                })
            })

            it('should flag a truncated sub-project list', async () => {
                mockTodoistApi.getProject.mockResolvedValue(createMockProject({ id: 'parent' }))
                mockTodoistApi.getProjects.mockResolvedValue({
                    results: Array.from({ length: 30 }, (_, index) =>
                        createMockProject({
                            id: `child${index}`,
                            parentId: 'parent',
                            childOrder: index,
                        }),
                    ),
                    nextCursor: null,
                })

                const result = await fetchObject.execute(
                    { type: 'project', id: 'parent', includeChildren: true },
                    mockTodoistApi,
                )

                expect(childrenOf(result).children).toHaveLength(25)
                expect(result.structuredContent).toMatchObject({
                    childCount: 25,
                    hasMoreChildren: true,
                })
            })

            it('should short-circuit workspace projects, which nest under folders', async () => {
                mockTodoistApi.getProject.mockResolvedValue(
                    createMockWorkspaceProject({ id: 'workspace-project' }),
                )

                const result = await fetchObject.execute(
                    { type: 'project', id: 'workspace-project', includeChildren: true },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.getProjects).not.toHaveBeenCalled()
                expect(result.structuredContent).toMatchObject({
                    childCount: 0,
                    children: [],
                })
            })

            it('should report a failed children lookup without failing the fetch', async () => {
                mockTodoistApi.getProject.mockResolvedValue(createMockProject({ id: 'parent' }))
                mockTodoistApi.getProjects.mockRejectedValue(new Error('Rate limited'))

                const result = await fetchObject.execute(
                    { type: 'project', id: 'parent', includeChildren: true },
                    mockTodoistApi,
                )

                expect(result.structuredContent?.object).toMatchObject({
                    id: 'parent',
                })
                expect(childrenOf(result).childrenError).toBe('Rate limited')
            })
        })

        it.each(['comment', 'section'] as const)(
            'should ignore includeChildren for a %s',
            async (type) => {
                mockTodoistApi.getComment.mockResolvedValue(createMockComment())
                mockTodoistApi.getSection.mockResolvedValue(MOCK_SECTION)

                const result = await fetchObject.execute(
                    { type, id: `${type}123`, includeChildren: true },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.getTasks).not.toHaveBeenCalled()
                expect(mockTodoistApi.getProjects).not.toHaveBeenCalled()
                expect(result.structuredContent).not.toHaveProperty('childCount')
                expect(result.structuredContent).not.toHaveProperty('children')
            },
        )
    })

    describe('error handling', () => {
        it('should format error messages correctly', async () => {
            mockTodoistApi.getTask.mockRejectedValue(new Error('Network timeout'))

            await expect(
                fetchObject.execute({ type: 'task', id: 'task123' }, mockTodoistApi),
            ).rejects.toThrow('Failed to fetch task with id task123: Network timeout')
        })

        it('should handle non-Error objects in catch block', async () => {
            mockTodoistApi.getProject.mockRejectedValue('String error')

            await expect(
                fetchObject.execute({ type: 'project', id: 'project123' }, mockTodoistApi),
            ).rejects.toThrow('Failed to fetch project with id project123: String error')
        })
    })

    describe('fetching templates', () => {
        const TEMPLATE = createMockTemplate({
            templateColor: 'sky_blue',
            creator: null,
            workspaceId: '111',
            canEdit: true,
        })

        beforeEach(() => {
            mockTodoistApi.getTemplate.mockResolvedValue(TEMPLATE)
            mockTodoistApi.getTemplateContent.mockResolvedValue({
                templateType: 'project',
                workspaceId: '111',
                content: {
                    projects: [{ viewStyle: 'board', description: null, icon: null }],
                    sections: [{ id: 's1', name: 'Week 1', description: null }],
                    tasks: [
                        {
                            id: 't1',
                            content: 'Plan',
                            sectionId: 's1',
                            parentId: null,
                            priority: 4,
                            due: {
                                date: '2026-11-23T09:00:00',
                                string: 'every monday at 9am',
                                lang: 'en',
                                isRecurring: true,
                                timezone: 'Europe/Rome',
                            },
                            responsibleUid: '42',
                        },
                        { id: 't2', content: 'Details', parentId: 't1', priority: 1 },
                    ],
                    comments: [{ taskId: 't1', content: 'Check this', postedUid: null }],
                    projectComments: [],
                    projectViewOptionsDefaults: [],
                },
            })
        })

        // id can be a template URL, so the schema narrows it to Todoist hosts, as
        // import-into-project's templateId does. Clients read the advertised pattern.
        it('should fetch a template whose link has a non-ASCII path, as the redirect says', async () => {
            const id = 'https://app.todoist.com/app/templates/category/café/UT_28Ex1/view'

            await expect(fetchObject.execute({ type: 'task', id }, mockTodoistApi)).rejects.toThrow(
                'Call fetch-object again with type "template".',
            )
            await fetchObject.execute({ type: 'template', id }, mockTodoistApi)

            expect(mockTodoistApi.getTemplate).toHaveBeenCalledWith('UT_28Ex1')
        })

        describe('id validation', () => {
            const schema = z.object(fetchObject.parameters)
            const pattern = getAdvertisedPattern(fetchObject.parameters, 'id')

            it.each([
                ['task', '6X7rM8997g3RQmvh'],
                ['task', 'task:6X7rM8997g3RQmvh'],
                ['task', 'https://app.todoist.com/app/task/buy-milk-6X7rM8997g3RQmvh'],
                ['comment', getTaskCommentUrl('6X7rM8997g3RQmvh', '6X7rfFVPjhvv84XG', 'Buy milk')],
                ['comment', getProjectCommentUrl('6X7rfEVP8hvv25ZQ', '6X7rfFVPjhvv84XG', 'Work')],
                ['template', 'product-launch'],
                [
                    'template',
                    'https://app.todoist.com/app/templates/category/my-templates/UT_28Ex1/view',
                ],
            ])('accepts a %s id %s', (type, id) => {
                expect(schema.safeParse({ type, id }).success).toBe(true)
                expect(pattern.test(id)).toBe(true)
            })

            it.each([
                'https://attacker.example/templates/product-launch',
                'https://todoist.com.attacker.example/templates/product-launch',
                'http://todoist.com/templates/product-launch',
            ])('rejects %s', (id) => {
                expect(schema.safeParse({ type: 'template', id }).success).toBe(false)
                expect(pattern.test(id)).toBe(false)
            })

            it.each([
                'task:https://attacker.example/app/task/123',
                'task:https://todoist.com.attacker.example/app/task/123',
                'task:http://todoist.com/app/task/123',
            ])('rejects the prefixed %s', (id) => {
                expect(schema.safeParse({ type: 'task', id }).success).toBe(false)
                expect(pattern.test(id)).toBe(false)
            })
        })

        it('should tell a caller to ask for a template when passing a gallery link as a task', async () => {
            await expect(
                fetchObject.execute(
                    { type: 'task', id: 'https://www.todoist.com/templates/product-launch' },
                    mockTodoistApi,
                ),
            ).rejects.toThrow('Call fetch-object again with type "template".')
        })

        it('should read a gallery link with a non-ASCII path', async () => {
            await fetchObject.execute(
                {
                    type: 'template',
                    id: 'https://www.todoist.com/templates/category/café/UT_28Ex1/view',
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getTemplate).toHaveBeenCalledWith('UT_28Ex1')
        })

        // The SDK doesn't list this host, so the link reaches the template reader as sent.
        it('should read an in-app template link on local.todoist.com', async () => {
            await fetchObject.execute(
                {
                    type: 'template',
                    id: 'https://local.todoist.com/app/templates/category/my-templates/UT_28Ex1/view',
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getTemplate).toHaveBeenCalledWith('UT_28Ex1')
        })

        it('should still read a gallery link on www.todoist.com', async () => {
            await fetchObject.execute(
                { type: 'template', id: 'https://www.todoist.com/templates/product-launch' },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getTemplate).toHaveBeenCalledWith('product-launch')
        })

        it('returns the details and the content in the shape update-template takes', async () => {
            const result = await fetchObject.execute(
                {
                    type: 'template',
                    id: 'https://app.todoist.com/app/templates/category/my-templates/UT_28Ex1/view',
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getTemplate).toHaveBeenCalledWith('UT_28Ex1')
            expect(mockTodoistApi.getTemplateContent).toHaveBeenCalledWith('UT_28Ex1')
            expect(result.structuredContent).toMatchObject({
                type: 'template',
                id: 'UT_28Ex1',
                object: {
                    id: 'UT_28Ex1',
                    name: 'Launch plan',
                    description: 'Everything for a launch',
                    color: 'sky_blue',
                    source: 'user',
                    workspaceId: '111',
                    canEdit: true,
                },
            })
            const { content } = result.structuredContent.object as {
                content: Record<string, unknown>
            }
            expect(content.projects).toEqual([{ viewStyle: 'board' }])
            expect(content.tasks).toEqual([
                {
                    id: 't1',
                    content: 'Plan',
                    sectionId: 's1',
                    priority: 'p1',
                    due: {
                        date: '2026-11-23T09:00:00',
                        string: 'every monday at 9am',
                        lang: 'en',
                        isRecurring: true,
                        timezone: 'Europe/Rome',
                    },
                    responsibleUid: '42',
                },
                { id: 't2', content: 'Details', parentId: 't1', priority: 'p4' },
            ])
            expect(content.comments).toEqual([{ taskId: 't1', content: 'Check this' }])
            expect(result.structuredContent.notes).toBeUndefined()
        })

        it('reads a gallery template, which has no workspace and says nothing about editing', async () => {
            mockTodoistApi.getTemplate.mockResolvedValue(
                createMockTemplate({
                    id: 'product-launch',
                    name: 'Product launch',
                    templateSource: 'todoist',
                    workspaceId: null,
                    canEdit: undefined,
                }),
            )

            const result = await fetchObject.execute(
                { type: 'template', id: 'product-launch' },
                mockTodoistApi,
            )

            const object = result.structuredContent.object as Record<string, unknown>
            expect(object).toMatchObject({ id: 'product-launch', source: 'todoist' })
            expect(object.workspaceId).toBeUndefined()
            expect(object.canEdit).toBeUndefined()
        })

        // A setup template creates several projects and labels, which template content
        // can't describe, so the SDK refuses to read it.
        it('returns a setup template without its content', async () => {
            mockTodoistApi.getTemplate.mockResolvedValue(
                createMockTemplate({
                    id: 'kirsti-lang',
                    name: 'Kirsti Lang',
                    templateType: 'setup',
                    templateSource: 'todoist',
                    workspaceId: null,
                }),
            )
            mockTodoistApi.getTemplateContent.mockRejectedValue(
                new TodoistArgumentError('kirsti-lang is a setup template.'),
            )

            const result = await fetchObject.execute(
                { type: 'template', id: 'kirsti-lang' },
                mockTodoistApi,
            )

            const object = result.structuredContent.object as Record<string, unknown>
            expect(object).toMatchObject({ id: 'kirsti-lang', name: 'Kirsti Lang' })
            expect(object.content).toBeUndefined()
            expect(result.structuredContent.notes).toEqual([
                'A setup template, which creates several projects and labels; its content cannot be read.',
            ])
        })

        it('fails when a project template content cannot be read', async () => {
            mockTodoistApi.getTemplateContent.mockRejectedValue(new Error('Server error'))

            await expect(
                fetchObject.execute({ type: 'template', id: 'UT_28Ex1' }, mockTodoistApi),
            ).rejects.toThrow('Failed to fetch template with id UT_28Ex1: Server error')
        })
    })
})
