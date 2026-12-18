import type { Comment, TodoistApi } from '@todoist/sdk'
import { type Mocked, vi } from 'vitest'
import { formatToolExecutionError, ObjectNotFoundError } from '../tool-execution-error.js'
import {
    createApiError,
    createMockUser,
    createMockWorkspaceProjectSummary,
    mockUnjoinedWorkspaceProject,
} from '../utils/test-helpers.js'
import { ToolNames } from '../utils/tool-names.js'
import { findComments } from './find-comments.js'

// Mock the Todoist API
const mockTodoistApi = {
    getComment: vi.fn(),
    getComments: vi.fn(),
    getProject: vi.fn(),
    getUser: vi.fn(),
    getWorkspaces: vi.fn(),
    getWorkspaceActiveProjects: vi.fn(),
} as unknown as Mocked<TodoistApi>

const { FIND_COMMENTS } = ToolNames

function createMockComment(overrides: Partial<Comment> = {}): Comment {
    return {
        id: '12345',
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

describe(`${FIND_COMMENTS} tool`, () => {
    beforeEach(() => {
        vi.resetAllMocks()
        mockTodoistApi.getUser.mockResolvedValue(createMockUser())
    })

    describe('finding comments by task', () => {
        it('should find comments for a task', async () => {
            const mockComments = [
                createMockComment({ id: '1', content: 'First comment', taskId: 'task123' }),
                createMockComment({ id: '2', content: 'Second comment', taskId: 'task123' }),
            ]

            mockTodoistApi.getComments.mockResolvedValue({
                results: mockComments,
                nextCursor: null,
            })

            const result = await findComments.execute({ taskId: 'task123' }, mockTodoistApi)

            expect(mockTodoistApi.getComments).toHaveBeenCalledWith({
                taskId: 'task123',
                cursor: null,
                limit: 10,
            })

            const structuredContent = result.structuredContent
            expect(structuredContent).toEqual(
                expect.objectContaining({
                    comments: expect.arrayContaining([
                        expect.objectContaining({ id: '1', content: 'First comment' }),
                        expect.objectContaining({ id: '2', content: 'Second comment' }),
                    ]),
                    searchType: 'task',
                    searchId: 'task123',
                    hasMore: false,
                }),
            )
        })

        it('should handle pagination', async () => {
            const mockComments = [createMockComment({ id: '1', content: 'Comment 1' })]

            mockTodoistApi.getComments.mockResolvedValue({
                results: mockComments,
                nextCursor: 'next_page_token',
            })

            const result = await findComments.execute(
                {
                    taskId: 'task123',
                    limit: 1,
                    cursor: 'current_cursor',
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getComments).toHaveBeenCalledWith({
                taskId: 'task123',
                cursor: 'current_cursor',
                limit: 1,
            })

            // Verify structured content includes pagination
            const structuredContent = result.structuredContent
            expect(structuredContent).toEqual(
                expect.objectContaining({
                    comments: expect.arrayContaining([
                        expect.objectContaining({ id: '1', content: 'Comment 1' }),
                    ]),
                    searchType: 'task',
                    searchId: 'task123',
                    hasMore: true,
                    nextCursor: 'next_page_token',
                }),
            )
        })

        it.each(['   ', '0'])('should omit first-page cursor sentinel %j', async (cursor) => {
            mockTodoistApi.getComments.mockResolvedValue({
                results: [],
                nextCursor: null,
            })

            await findComments.execute({ taskId: 'task123', cursor }, mockTodoistApi)

            expect(mockTodoistApi.getComments).toHaveBeenCalledWith({
                taskId: 'task123',
                cursor: null,
                limit: 10,
            })
        })
    })

    describe('finding comments by project', () => {
        it('should find comments for a project', async () => {
            const mockComments = [
                createMockComment({
                    id: '1',
                    content: 'Project comment',
                    taskId: undefined,
                    projectId: 'project456',
                }),
            ]

            mockTodoistApi.getComments.mockResolvedValue({
                results: mockComments,
                nextCursor: null,
            })

            const result = await findComments.execute({ projectId: 'project456' }, mockTodoistApi)

            expect(mockTodoistApi.getComments).toHaveBeenCalledWith({
                projectId: 'project456',
                cursor: null,
                limit: 10,
            })

            const structuredContent = result.structuredContent
            expect(structuredContent).toEqual(
                expect.objectContaining({
                    comments: expect.arrayContaining([
                        expect.objectContaining({
                            id: '1',
                            content: 'Project comment',
                            projectId: 'project456',
                        }),
                    ]),
                    searchType: 'project',
                    searchId: 'project456',
                    hasMore: false,
                }),
            )
        })

        it.each(['   ', '0'])('should omit first-page cursor sentinel %j', async (cursor) => {
            mockTodoistApi.getComments.mockResolvedValue({
                results: [],
                nextCursor: null,
            })

            await findComments.execute({ projectId: 'project456', cursor }, mockTodoistApi)

            expect(mockTodoistApi.getComments).toHaveBeenCalledWith({
                projectId: 'project456',
                cursor: null,
                limit: 10,
            })
        })
    })

    describe('finding single comment', () => {
        it('should find comment by ID', async () => {
            const mockComment = createMockComment({
                id: 'comment789',
                content: 'Single comment content',
                taskId: 'task123',
            })

            mockTodoistApi.getComment.mockResolvedValue(mockComment)

            const result = await findComments.execute({ commentId: 'comment789' }, mockTodoistApi)

            expect(mockTodoistApi.getComment).toHaveBeenCalledWith('comment789')

            const structuredContent = result.structuredContent
            expect(structuredContent).toEqual(
                expect.objectContaining({
                    comments: expect.arrayContaining([
                        expect.objectContaining({
                            id: 'comment789',
                            content: 'Single comment content',
                            taskId: 'task123',
                        }),
                    ]),
                    searchType: 'single',
                    searchId: 'comment789',
                    hasMore: false,
                }),
            )
        })

        it('should handle comment with attachment', async () => {
            const mockComment = createMockComment({
                id: 'comment789',
                content: 'Comment with file',
                fileAttachment: {
                    resourceType: 'file',
                    fileName: 'document.pdf',
                    fileUrl: 'https://example.com/document.pdf',
                    fileType: 'application/pdf',
                },
            })

            mockTodoistApi.getComment.mockResolvedValue(mockComment)

            const result = await findComments.execute(
                {
                    commentId: 'comment789',
                },
                mockTodoistApi,
            )

            // Verify structured content includes attachment
            const structuredContent = result.structuredContent
            expect(structuredContent).toEqual(
                expect.objectContaining({
                    comments: expect.arrayContaining([
                        expect.objectContaining({
                            id: 'comment789',
                            content: 'Comment with file',
                            fileAttachment: expect.objectContaining({
                                resourceType: 'file',
                                fileName: 'document.pdf',
                                fileUrl: 'https://example.com/document.pdf',
                                fileType: 'application/pdf',
                            }),
                        }),
                    ]),
                    searchType: 'single',
                    searchId: 'comment789',
                    hasMore: false,
                }),
            )
        })
    })

    describe('validation', () => {
        it('should say how to get an ID when no search parameter is provided, since comments cannot be listed across the account', async () => {
            await expect(findComments.execute({}, mockTodoistApi)).rejects.toThrow(
                'Provide exactly one of taskId, projectId or commentId: comments cannot be listed across the whole account. For a task or project you know by name, get its ID with find-tasks or find-projects first.',
            )
            expect(mockTodoistApi.getComments).not.toHaveBeenCalled()
        })

        it('should throw error when multiple search parameters provided', async () => {
            await expect(
                findComments.execute(
                    {
                        taskId: 'task123',
                        projectId: 'project456',
                    },
                    mockTodoistApi,
                ),
            ).rejects.toThrow('Cannot provide multiple search parameters.')
        })
    })

    describe('IDs of another type or form', () => {
        const ID = '6cfCcrrCFg2xP94Q'
        const page = { results: [createMockComment({ id: 'c1' })], nextCursor: null }
        const empty = { results: [], nextCursor: null }
        const taskMiss = createApiError({ status: 404, error: 'Task not found' })
        const projectMiss = createApiError({ status: 404, error: 'Project not found' })

        it.each([
            ['a task: prefix', { taskId: `task:${ID}` }, { taskId: ID }, 'task'],
            ['spaces around the ID', { taskId: `  ${ID} ` }, { taskId: ID }, 'task'],
            [
                'a project: prefix on a task ID',
                { taskId: `project:${ID}` },
                { projectId: ID },
                'project',
            ],
        ])('should read %s', async (_, args, sent, searchType) => {
            mockTodoistApi.getComments.mockResolvedValue(page)

            const result = await findComments.execute(args, mockTodoistApi)

            expect(mockTodoistApi.getComments).toHaveBeenCalledTimes(1)
            expect(mockTodoistApi.getComments).toHaveBeenCalledWith(expect.objectContaining(sent))
            expect(result.structuredContent).toMatchObject({ searchType, searchId: ID })
        })

        it.each([['a whitespace-only ID', { taskId: '   ' }]])(
            'should refuse %s as no ID',
            async (_, args) => {
                await expect(findComments.execute(args, mockTodoistApi)).rejects.toThrow(
                    'Provide exactly one of taskId, projectId or commentId',
                )
                expect(mockTodoistApi.getComments).not.toHaveBeenCalled()
            },
        )

        it('should not count a whitespace-only ID beside a real one', async () => {
            mockTodoistApi.getComments.mockResolvedValue(page)

            const result = await findComments.execute(
                { taskId: ' ', projectId: ID },
                mockTodoistApi,
            )

            expect(result.structuredContent).toMatchObject({ searchType: 'project', searchId: ID })
        })

        it('should get the comment a comment: prefix names', async () => {
            mockTodoistApi.getComment.mockResolvedValue(createMockComment({ id: 'c1' }))

            const result = await findComments.execute(
                { commentId: `comment:${ID}` },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getComment).toHaveBeenCalledWith(ID)
            expect(result.structuredContent.searchType).toBe('single')
        })

        it('should list the project a task ID names when no task has it', async () => {
            mockTodoistApi.getComments.mockRejectedValueOnce(taskMiss).mockResolvedValueOnce(page)
            mockTodoistApi.getProject.mockResolvedValue({ id: ID } as never)

            const result = await findComments.execute({ taskId: ID }, mockTodoistApi)

            expect(mockTodoistApi.getComments).toHaveBeenNthCalledWith(
                1,
                expect.objectContaining({ taskId: ID }),
            )
            expect(mockTodoistApi.getComments).toHaveBeenNthCalledWith(
                2,
                expect.objectContaining({ projectId: ID }),
            )
            expect(result.structuredContent).toMatchObject({
                searchType: 'project',
                searchId: ID,
                comments: [expect.objectContaining({ id: 'c1' })],
            })
            expect(mockTodoistApi.getProject).not.toHaveBeenCalled()
        })

        // The API lists no comments, with a 200, for a project ID that names no project.
        it('should list the task a project ID names when no project has it', async () => {
            mockTodoistApi.getComments.mockResolvedValueOnce(empty).mockResolvedValueOnce(page)
            mockTodoistApi.getProject.mockRejectedValue(projectMiss)

            const result = await findComments.execute({ projectId: ID }, mockTodoistApi)

            expect(mockTodoistApi.getComments).toHaveBeenNthCalledWith(
                2,
                expect.objectContaining({ taskId: ID }),
            )
            expect(result.structuredContent).toMatchObject({
                searchType: 'task',
                searchId: ID,
                comments: [expect.objectContaining({ id: 'c1' })],
            })
        })

        it('should say nothing has the ID when neither a task nor a project does', async () => {
            mockTodoistApi.getComments.mockRejectedValueOnce(taskMiss).mockResolvedValueOnce(empty)
            mockTodoistApi.getProject.mockRejectedValue(projectMiss)
            mockTodoistApi.getWorkspaces.mockResolvedValue([])

            const error = await findComments
                .execute({ taskId: ID }, mockTodoistApi)
                .catch((caught: unknown) => caught)

            expect(error).toBeInstanceOf(ObjectNotFoundError)
            expect((error as Error).message).toBe(
                `No task or project the user can see has the ID ${ID}.`,
            )
            expect((error as Error).cause).toBe(taskMiss)
        })

        it('should name both types the same way when the project was asked for first', async () => {
            mockTodoistApi.getComments.mockResolvedValueOnce(empty).mockRejectedValueOnce(taskMiss)
            mockTodoistApi.getProject.mockRejectedValue(projectMiss)
            mockTodoistApi.getWorkspaces.mockResolvedValue([])

            const error = await findComments
                .execute({ projectId: ID }, mockTodoistApi)
                .catch((caught: unknown) => caught)

            expect((error as Error).message).toBe(
                `No task or project the user can see has the ID ${ID}.`,
            )
            expect((error as Error).cause).toBe(projectMiss)
        })

        it('should list an empty project that exists', async () => {
            mockTodoistApi.getComments.mockResolvedValue(empty)
            mockTodoistApi.getProject.mockResolvedValue({ id: ID } as never)

            const result = await findComments.execute({ projectId: ID }, mockTodoistApi)

            expect(mockTodoistApi.getProject).toHaveBeenCalledWith(ID)
            expect(mockTodoistApi.getComments).toHaveBeenCalledTimes(1)
            expect(result.structuredContent).toMatchObject({
                searchType: 'project',
                comments: [],
            })
        })

        it.each([
            ['the inbox', { projectId: 'inbox' }],
            ['a later page', { projectId: ID, cursor: 'next-page' }],
            ['a legacy numeric ID', { projectId: '8485093748' }],
        ])('should not check an empty project for %s', async (_, args) => {
            mockTodoistApi.getComments.mockResolvedValue(empty)
            mockTodoistApi.getUser.mockResolvedValue(createMockUser({ inboxProjectId: 'inbox-id' }))

            const result = await findComments.execute(args, mockTodoistApi)

            expect(mockTodoistApi.getProject).not.toHaveBeenCalled()
            expect(mockTodoistApi.getComments).toHaveBeenCalledTimes(1)
            expect(result.structuredContent.comments).toEqual([])
        })

        it('should keep a failure to check an empty project as it is', async () => {
            const failure = createApiError({ status: 503, error: 'Service Unavailable' })
            mockTodoistApi.getComments.mockResolvedValue(empty)
            mockTodoistApi.getProject.mockRejectedValue(failure)

            const error = await findComments
                .execute({ projectId: ID }, mockTodoistApi)
                .catch((caught: unknown) => caught)

            expect(error).toBe(failure)
            expect(mockTodoistApi.getComments).toHaveBeenCalledTimes(1)
        })

        it('should explain a workspace project the user has not joined', async () => {
            mockUnjoinedWorkspaceProject(mockTodoistApi)
            mockTodoistApi.getWorkspaceActiveProjects.mockResolvedValue({
                results: [createMockWorkspaceProjectSummary({ id: ID })],
                nextCursor: null,
                hasMore: false,
            })
            mockTodoistApi.getComments.mockRejectedValueOnce(taskMiss).mockResolvedValueOnce(empty)

            const error = await findComments
                .execute({ taskId: ID }, mockTodoistApi)
                .catch((caught: unknown) => caught)

            expect(formatToolExecutionError(error)).toContain(
                `Project ${ID} ("Sales Pipeline") is a workspace project the user hasn't joined`,
            )
        })

        it('should say a missing ID may be an unjoined project when the projects cannot be listed', async () => {
            mockTodoistApi.getComments.mockRejectedValueOnce(taskMiss).mockResolvedValueOnce(empty)
            mockTodoistApi.getProject.mockRejectedValue(projectMiss)
            mockTodoistApi.getWorkspaces.mockRejectedValue(new Error('Service Unavailable'))

            const error = await findComments
                .execute({ taskId: ID }, mockTodoistApi)
                .catch((caught: unknown) => caught)

            expect((error as Error).message).toBe(
                `No task or project the user can see has the ID ${ID}. It may be a workspace project they haven't joined: ${ToolNames.FIND_PROJECTS} with includeUnjoined lists those.`,
            )
        })

        it.each([
            ['a later page', { taskId: ID, cursor: 'next-page' }],
            ['a legacy numeric ID', { taskId: '8485093748' }],
        ])('should not try the other type for %s', async (_, args) => {
            mockTodoistApi.getComments.mockRejectedValue(taskMiss)

            const error = await findComments
                .execute(args, mockTodoistApi)
                .catch((caught: unknown) => caught)

            expect(error).toBe(taskMiss)
            expect(mockTodoistApi.getComments).toHaveBeenCalledTimes(1)
        })

        it.each([
            ['a server error', createApiError({ status: 503, error: 'Service Unavailable' })],
            ['a rate limit', createApiError({ status: 429, error: 'Too many requests' })],
        ])('should not try the other type after %s', async (_, failure) => {
            mockTodoistApi.getComments.mockRejectedValue(failure)

            const error = await findComments
                .execute({ taskId: ID }, mockTodoistApi)
                .catch((caught: unknown) => caught)

            expect(error).toBe(failure)
            expect(mockTodoistApi.getComments).toHaveBeenCalledTimes(1)
        })

        it.each([
            ['the project lookup', 'getProject'],
            ['the project comments', 'getComments'],
        ] as const)('should keep a failure of %s as it is', async (_, failing) => {
            const failure = createApiError({ status: 503, error: 'Service Unavailable' })
            mockTodoistApi.getComments.mockRejectedValueOnce(taskMiss)
            if (failing === 'getProject') {
                mockTodoistApi.getComments.mockResolvedValueOnce(empty)
                mockTodoistApi.getProject.mockRejectedValue(failure)
            } else {
                mockTodoistApi.getComments.mockRejectedValueOnce(failure)
            }

            const error = await findComments
                .execute({ taskId: ID }, mockTodoistApi)
                .catch((caught: unknown) => caught)

            expect(error).toBe(failure)
        })
    })

    describe('empty results', () => {
        it('should handle no comments found', async () => {
            mockTodoistApi.getComments.mockResolvedValue({
                results: [],
                nextCursor: null,
            })

            const result = await findComments.execute(
                {
                    taskId: 'task123',
                },
                mockTodoistApi,
            )

            // Verify structured content
            const structuredContent = result.structuredContent
            expect(structuredContent).toEqual({
                searchType: 'task',
                searchId: 'task123',
                hasMore: false,
                comments: [], // comments array is now kept as empty array
                nextCursor: undefined,
            })
        })
    })
})
