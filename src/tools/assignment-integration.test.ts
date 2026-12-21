import { type Task, type TodoistApi, TodoistRequestError } from '@todoist/sdk'
import { type Mocked, vi } from 'vitest'
import { z } from 'zod'
import { AmbiguousUserError } from '../tool-execution-error.js'
import { formatToolExecutionError } from '../tool-execution-error.js'
import { AssignmentErrorType, assignmentValidator } from '../utils/assignment-validator.js'
import {
    answerTaskCreates,
    createMockProject,
    createMockTask,
    type TaskCreateArgs,
} from '../utils/test-helpers.js'
import { userResolver } from '../utils/user-resolver.js'
import { addTasks } from './add-tasks.js'
import { findProjectCollaborators } from './find-project-collaborators.js'
import { manageAssignments } from './manage-assignments.js'
import { updateTasks } from './update-tasks.js'

// Mock the assignment validator
vi.mock('../utils/assignment-validator.js', async (importOriginal) => {
    const actual = (await importOriginal()) as typeof import('../utils/assignment-validator.js')
    return {
        ...actual,
        assignmentValidator: {
            validateTaskCreationAssignment: vi.fn(),
            validateTaskUpdateAssignment: vi.fn(),
            validateBulkAssignment: vi.fn(),
        },
    }
})

// Mock the user resolver
vi.mock('../utils/user-resolver.js', () => ({
    userResolver: {
        resolveUser: vi.fn(),
        getProjectCollaborators: vi.fn(),
    },
}))

// Longer than the 220 characters a generic error is cut to.
const AMBIGUOUS_USER_MESSAGE =
    '"Smith" matches 7 people: "Ada Smith" (ID 6Jf8VQXxpwv56VQ1), "Bo Smith" (ID 6Jf8VQXxpwv56VQ2), "Cy Smith" (ID 6Jf8VQXxpwv56VQ3), "Di Smith" (ID 6Jf8VQXxpwv56VQ4), "Ed Smith" (ID 6Jf8VQXxpwv56VQ5) and 2 more. Retry with the ID of the one you mean, or search for them with find-project-collaborators.'

describe('Assignment Integration Tests', () => {
    let mockTodoistApi: Mocked<TodoistApi>
    // Answers each task add-tasks creates through Sync, like a create endpoint would
    const createTask = vi.fn<(args: TaskCreateArgs) => Promise<Task>>()

    const mockValidUser = {
        userId: 'user-123',
        name: 'John Doe',
        email: 'john@example.com',
        displayName: 'John Doe',
    }

    const mockTask: Task = createMockTask({
        id: 'task-123',
        content: 'Test task',
        projectId: 'project-123',
        url: 'https://todoist.com/showTask?id=task-123',
        addedByUid: 'creator-123',
        addedAt: new Date(),
        updatedAt: new Date(),
        userId: 'creator-123',
        completedAt: null,
    })

    const mockProject = createMockProject({
        id: 'project-123',
        name: 'Test Project',
        color: 'blue',
        isShared: true,
        canAssignTasks: true,
        url: 'https://todoist.com/showProject?id=project-123',
    })

    beforeEach(() => {
        vi.clearAllMocks()

        mockTodoistApi = {
            sync: vi.fn(),
            getTasks: vi.fn(),
            updateTask: vi.fn(),
            getTask: vi.fn(),
            getProjects: vi.fn(),
            getProject: vi.fn(),
        } as unknown as Mocked<TodoistApi>

        // Mock assignment validator responses
        const mockAssignmentValidator = vi.mocked(assignmentValidator)
        mockAssignmentValidator.validateTaskCreationAssignment.mockResolvedValue({
            isValid: true,
            resolvedUser: mockValidUser,
        })
        mockAssignmentValidator.validateTaskUpdateAssignment.mockResolvedValue({
            isValid: true,
            resolvedUser: mockValidUser,
        })
        mockAssignmentValidator.validateBulkAssignment.mockResolvedValue([
            { isValid: true, resolvedUser: mockValidUser },
            { isValid: true, resolvedUser: mockValidUser },
            { isValid: true, resolvedUser: mockValidUser },
        ])

        // Mock user resolver
        const mockUserResolver = vi.mocked(userResolver)
        mockUserResolver.resolveUser.mockResolvedValue(mockValidUser)
        mockUserResolver.getProjectCollaborators.mockResolvedValue([
            { id: 'user-123', name: 'John Doe', email: 'john@example.com' },
            { id: 'user-456', name: 'Jane Smith', email: 'jane@example.com' },
        ])

        // Mock API responses
        mockTodoistApi.getProjects.mockResolvedValue({
            results: [mockProject],
            nextCursor: null,
        })
        mockTodoistApi.getProject.mockResolvedValue(mockProject)
        createTask.mockResolvedValue({ ...mockTask, responsibleUid: 'user-123' })
        answerTaskCreates(mockTodoistApi, createTask)
        mockTodoistApi.updateTask.mockResolvedValue({ ...mockTask, responsibleUid: 'user-123' })
        mockTodoistApi.getTask.mockResolvedValue(mockTask)
    })

    describe('Task Creation with Assignment', () => {
        it('should assign task during creation', async () => {
            const result = await addTasks.execute(
                {
                    tasks: [
                        {
                            content: 'New assigned task',
                            projectId: 'project-123',
                            responsibleUser: 'john@example.com',
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(createTask).toHaveBeenCalledWith(
                expect.objectContaining({
                    content: 'New assigned task',
                    projectId: 'project-123',
                    responsibleUid: 'user-123', // Should be resolved user ID
                }),
            )

            expect(result.structuredContent).toMatchObject({ successCount: 1, failures: [] })
        })

        it('should validate assignment before creating task', async () => {
            const mockAssignmentValidator = vi.mocked(assignmentValidator)
            mockAssignmentValidator.validateTaskCreationAssignment.mockResolvedValueOnce({
                isValid: false,
                error: {
                    type: AssignmentErrorType.USER_NOT_COLLABORATOR,
                    message: 'User not found in project collaborators',
                    suggestions: ['Use find-project-collaborators to see valid assignees'],
                },
            })

            const result = await addTasks.execute(
                {
                    tasks: [
                        {
                            content: 'Invalid assignment task',
                            projectId: 'project-123',
                            responsibleUser: 'nonexistent@example.com',
                        },
                    ],
                },
                mockTodoistApi,
            )
            expect(result.structuredContent.tasks).toEqual([])
            expect(result.structuredContent.failures[0]?.error).toContain(
                'Task "Invalid assignment task": User not found in project collaborators. Use find-project-collaborators to see valid assignees',
            )

            expect(createTask).not.toHaveBeenCalled()
        })

        it('reports every person an ambiguous assignee fits, uncut', async () => {
            vi.mocked(assignmentValidator).validateTaskCreationAssignment.mockResolvedValueOnce({
                isValid: false,
                projectId: 'project-123',
                error: {
                    type: AssignmentErrorType.USER_AMBIGUOUS,
                    message: AMBIGUOUS_USER_MESSAGE,
                },
            })

            const result = await addTasks.execute(
                {
                    tasks: [
                        { content: 'Plan', projectId: 'project-123', responsibleUser: 'Smith' },
                    ],
                },
                mockTodoistApi,
            )

            expect(result.structuredContent.failures).toEqual([
                { item: 'Plan', error: `Task "Plan": ${AMBIGUOUS_USER_MESSAGE}` },
            ])
            expect(createTask).not.toHaveBeenCalled()
        })

        it('should handle assignment for subtasks', async () => {
            mockTodoistApi.getTask.mockResolvedValueOnce({
                ...mockTask,
                id: 'parent-123',
                projectId: 'project-123',
            })

            await addTasks.execute(
                {
                    tasks: [
                        {
                            content: 'Subtask with assignment',
                            parentId: 'parent-123',
                            responsibleUser: 'john@example.com',
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(createTask).toHaveBeenCalledWith(
                expect.objectContaining({
                    content: 'Subtask with assignment',
                    parentId: 'parent-123',
                    responsibleUid: 'user-123',
                }),
            )
        })
    })

    describe('Task Update with Assignment', () => {
        it('should update task assignment', async () => {
            const result = await updateTasks.execute(
                { tasks: [{ id: 'task-123', responsibleUser: 'jane@example.com' }] },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith(
                'task-123',
                expect.objectContaining({ assigneeId: 'user-123' }),
            )

            expect(result.structuredContent.updatedTaskIds).toEqual(['task-123'])
        })

        it('should unassign task when responsibleUser is "unassign"', async () => {
            await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: 'task-123',
                            responsibleUser: 'unassign',
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith(
                'task-123',
                expect.objectContaining({
                    assigneeId: null,
                }),
            )
        })

        it('should unassign task when responsibleUser is null (backward compatibility)', async () => {
            await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: 'task-123',
                            responsibleUser: null as unknown as string,
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith(
                'task-123',
                expect.objectContaining({ assigneeId: null }),
            )
        })

        it('should validate assignment changes', async () => {
            const mockAssignmentValidator = vi.mocked(assignmentValidator)
            mockAssignmentValidator.validateTaskUpdateAssignment.mockResolvedValueOnce({
                isValid: false,
                error: {
                    type: AssignmentErrorType.USER_NOT_COLLABORATOR,
                    message: 'User cannot be assigned to this project',
                },
            })

            const result = await updateTasks.execute(
                { tasks: [{ id: 'task-123', responsibleUser: 'invalid@example.com' }] },
                mockTodoistApi,
            )

            // Invalid assignment is reported per-item in `failures`, not thrown.
            const { structuredContent } = result
            expect(structuredContent.tasks).toHaveLength(0)
            expect(structuredContent.failures).toHaveLength(1)
            expect(structuredContent.failures[0]?.item).toBe('task-123')
            expect(structuredContent.failures[0]?.error).toContain(
                'Task task-123: User cannot be assigned to this project',
            )
            expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()
        })
    })

    describe('Task Update with an ambiguous assignee', () => {
        it('reports every person the assignee fits, uncut', async () => {
            vi.mocked(assignmentValidator).validateTaskUpdateAssignment.mockResolvedValueOnce({
                isValid: false,
                error: {
                    type: AssignmentErrorType.USER_AMBIGUOUS,
                    message: AMBIGUOUS_USER_MESSAGE,
                },
            })

            const result = await updateTasks.execute(
                { tasks: [{ id: 'task-123', responsibleUser: 'Smith' }] },
                mockTodoistApi,
            )

            expect(result.structuredContent.failures).toEqual([
                { item: 'task-123', error: `Task task-123: ${AMBIGUOUS_USER_MESSAGE}` },
            ])
            expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()
        })
    })

    describe('Bulk Assignment Operations', () => {
        const outputSchema = z.object(manageAssignments.outputSchema).strict()

        beforeEach(() => {
            mockTodoistApi.getTask.mockImplementation(async (id) => ({ ...mockTask, id }))
        })

        it('should perform bulk assignment', async () => {
            const result = await manageAssignments.execute(
                {
                    operation: 'assign',
                    taskIds: ['task-1', 'task-2', 'task-3'],
                    responsibleUser: 'john@example.com',
                    dryRun: false,
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).toHaveBeenCalledTimes(3)
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('task-1', {
                assigneeId: 'user-123',
            })
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('task-2', {
                assigneeId: 'user-123',
            })
            expect(mockTodoistApi.updateTask).toHaveBeenCalledWith('task-3', {
                assigneeId: 'user-123',
            })

            expect(outputSchema.parse(result.structuredContent)).toMatchObject({
                operation: 'assign',
                totalRequested: 3,
                successful: 3,
                failed: 0,
                dryRun: false,
            })
        })

        it.each([
            {
                dryRun: false,
                updates: [
                    ['task-1', { assigneeId: null }],
                    ['task-2', { assigneeId: null }],
                ],
            },
            {
                dryRun: true,
                updates: [],
            },
        ])('returns bulk unassignment results with dryRun=$dryRun', async ({ dryRun, updates }) => {
            const result = await manageAssignments.execute(
                {
                    operation: 'unassign',
                    taskIds: ['task-1', 'task-2'],
                    dryRun,
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask.mock.calls).toEqual(updates)
            expect(outputSchema.parse(result.structuredContent)).toMatchObject({
                operation: 'unassign',
                results: [
                    { taskId: 'task-1', success: true },
                    { taskId: 'task-2', success: true },
                ],
                totalRequested: 2,
                successful: 2,
                failed: 0,
                dryRun,
            })
        })

        it.each([
            {
                fromAssigneeUser: 'previous-assignee',
                results: [
                    {
                        taskId: 'task-1',
                        success: true,
                        originalAssigneeId: 'previous-assignee',
                        newAssigneeId: 'user-123',
                    },
                ],
                updates: [['task-1', { assigneeId: 'user-123' }]],
            },
            { fromAssigneeUser: 'absent-assignee', results: [], updates: [] },
        ])(
            'counts all requested tasks when reassigning from $fromAssigneeUser',
            async ({ fromAssigneeUser, results, updates }) => {
                mockTodoistApi.getTask
                    .mockResolvedValueOnce({
                        ...mockTask,
                        id: 'task-1',
                        responsibleUid: 'previous-assignee',
                    })
                    .mockResolvedValueOnce({
                        ...mockTask,
                        id: 'task-2',
                        responsibleUid: 'other-assignee',
                    })
                vi.mocked(userResolver.resolveUser).mockResolvedValueOnce({
                    ...mockValidUser,
                    userId: fromAssigneeUser,
                })

                const result = await manageAssignments.execute(
                    {
                        operation: 'reassign',
                        taskIds: ['task-1', 'task-2'],
                        responsibleUser: 'john@example.com',
                        fromAssigneeUser,
                        dryRun: false,
                    },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.updateTask.mock.calls).toEqual(updates)
                expect(outputSchema.parse(result.structuredContent)).toEqual({
                    operation: 'reassign',
                    results,
                    totalRequested: 2,
                    successful: results.length,
                    failed: 0,
                    dryRun: false,
                })
            },
        )

        it('should handle dry-run mode', async () => {
            // Mock validation for 2 tasks
            const mockAssignmentValidator = vi.mocked(assignmentValidator)
            mockAssignmentValidator.validateBulkAssignment.mockResolvedValueOnce([
                { isValid: true, resolvedUser: mockValidUser },
                { isValid: true, resolvedUser: mockValidUser },
            ])

            const result = await manageAssignments.execute(
                {
                    operation: 'assign',
                    taskIds: ['task-1', 'task-2'],
                    responsibleUser: 'john@example.com',
                    dryRun: true,
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()
            expect(outputSchema.parse(result.structuredContent)).toEqual({
                operation: 'assign',
                results: [
                    { taskId: 'task-1', success: true, newAssigneeId: 'user-123' },
                    { taskId: 'task-2', success: true, newAssigneeId: 'user-123' },
                ],
                totalRequested: 2,
                successful: 2,
                failed: 0,
                dryRun: true,
            })
        })

        it('returns mixed assignment results that match the closed MCP output schema', async () => {
            // Mock validation for 3 tasks - 2 valid, 1 invalid
            const mockAssignmentValidator = vi.mocked(assignmentValidator)
            mockAssignmentValidator.validateBulkAssignment.mockResolvedValueOnce([
                { isValid: true, resolvedUser: mockValidUser },
                {
                    isValid: false,
                    error: { type: AssignmentErrorType.PERMISSION_DENIED, message: 'API Error' },
                },
                { isValid: true, resolvedUser: mockValidUser },
            ])

            mockTodoistApi.updateTask
                .mockResolvedValueOnce({ ...mockTask, id: 'task-1' })
                .mockResolvedValueOnce({ ...mockTask, id: 'task-3' })

            const result = await manageAssignments.execute(
                {
                    operation: 'assign',
                    taskIds: ['task-1', 'task-2', 'task-3'],
                    responsibleUser: 'john@example.com',
                    dryRun: false,
                },
                mockTodoistApi,
            )

            expect(outputSchema.parse(result.structuredContent)).toEqual({
                operation: 'assign',
                results: [
                    { taskId: 'task-1', success: true, newAssigneeId: 'user-123' },
                    { taskId: 'task-3', success: true, newAssigneeId: 'user-123' },
                    { taskId: 'task-2', success: false, error: 'API Error' },
                ],
                totalRequested: 3,
                successful: 2,
                failed: 1,
                dryRun: false,
            })
        })
        const tooManyRequests = () =>
            new TodoistRequestError('Too many requests', 429, {
                error_extra: { retry_after: 1280 },
            })
        const stopHint = 'Try next: Todoist is rate limiting this user for about 22 minutes'

        it.each(['assign', 'unassign'] as const)(
            'should say to stop when a rate limit fails every %s update',
            async (operation) => {
                mockTodoistApi.updateTask.mockRejectedValue(tooManyRequests())

                const error = await manageAssignments
                    .execute(
                        {
                            operation,
                            taskIds: ['task-1', 'task-2'],
                            responsibleUser:
                                operation === 'assign' ? 'john@example.com' : undefined,
                            dryRun: false,
                        },
                        mockTodoistApi,
                    )
                    .catch((thrown: unknown) => thrown)

                expect(formatToolExecutionError(error)).toContain(
                    `All 2 ${operation} operation(s) failed: "task-1": Too many requests`,
                )
                expect(formatToolExecutionError(error)).toContain(stopHint)
            },
        )

        it('should keep every task failure beside the stop hint', async () => {
            mockTodoistApi.updateTask.mockImplementation(async (id) => {
                throw id === 'task-1'
                    ? new TodoistRequestError('Forbidden', 403, { error: 'Forbidden' })
                    : tooManyRequests()
            })

            const output = formatToolExecutionError(
                await manageAssignments
                    .execute(
                        {
                            operation: 'assign',
                            taskIds: ['task-1', 'task-2'],
                            responsibleUser: 'john@example.com',
                            dryRun: false,
                        },
                        mockTodoistApi,
                    )
                    .catch((thrown: unknown) => thrown),
            )

            expect(output).toContain(stopHint)
            expect(output).toMatch(
                /All 2 assign operation\(s\) failed: "task-1": Forbidden; "task-2": Too many requests$/,
            )
        })

        it('should say to stop when a rate limit fails every task lookup', async () => {
            mockTodoistApi.getTask.mockRejectedValue(tooManyRequests())

            const error = await manageAssignments
                .execute(
                    { operation: 'unassign', taskIds: ['task-1', 'task-2'], dryRun: true },
                    mockTodoistApi,
                )
                .catch((thrown: unknown) => thrown)

            expect(formatToolExecutionError(error)).toContain(
                'All 2 task(s) failed: "task-1": Too many requests',
            )
            expect(formatToolExecutionError(error)).toContain(stopHint)
        })

        it("should keep a task lookup's longer wait when a project lookup is rate limited too", async () => {
            mockTodoistApi.getTask.mockImplementation(async (id) => {
                if (id === 'task-1') throw tooManyRequests()
                return { ...mockTask, id }
            })
            vi.mocked(assignmentValidator).validateBulkAssignment.mockRejectedValueOnce(
                new TodoistRequestError('Too many requests', 429, {
                    error_extra: { retry_after: 60 },
                }),
            )

            const error = await manageAssignments
                .execute(
                    {
                        operation: 'assign',
                        taskIds: ['task-1', 'task-2'],
                        responsibleUser: 'john@example.com',
                        dryRun: true,
                    },
                    mockTodoistApi,
                )
                .catch((thrown: unknown) => thrown)

            expect(formatToolExecutionError(error)).toContain(stopHint)
            expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()
        })

        it("should keep a project lookup's longer wait, writing nothing", async () => {
            mockTodoistApi.getTask.mockImplementation(async (id) => {
                if (id === 'task-1') {
                    throw new TodoistRequestError('Too many requests', 429, {
                        error_extra: { retry_after: 60 },
                    })
                }
                return { ...mockTask, id }
            })
            vi.mocked(assignmentValidator).validateBulkAssignment.mockRejectedValueOnce(
                tooManyRequests(),
            )

            const error = await manageAssignments
                .execute(
                    {
                        operation: 'assign',
                        taskIds: ['task-1', 'task-2'],
                        responsibleUser: 'john@example.com',
                        dryRun: false,
                    },
                    mockTodoistApi,
                )
                .catch((thrown: unknown) => thrown)

            expect(formatToolExecutionError(error)).toContain(stopHint)
            expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()
        })

        it.each([
            [[1280, undefined], 'this user for about 22 minutes'],
            [[undefined, 1280], 'this user for about 22 minutes'],
            [[60, 1280], 'this user for about 22 minutes'],
            [[1280, 60], 'this user for about 22 minutes'],
            [[86_401, 1280], 'this user for about 22 minutes'],
            [[1280, 86_401], 'this user for about 22 minutes'],
            [[86_400, 86_401], 'this user for about 1440 minutes'],
            [[undefined, 0], 'this user for 1 second'],
            [[undefined, undefined], 'Stop calling Todoist tools for a few minutes'],
        ] as const)('should give the longest usable delay of %j', async (delays, shown) => {
            mockTodoistApi.getTask.mockImplementation(async (id) => {
                const retryAfter = delays[id === 'task-1' ? 0 : 1]
                throw new TodoistRequestError(
                    'Too many requests',
                    429,
                    retryAfter === undefined ? {} : { error_extra: { retry_after: retryAfter } },
                )
            })

            const error = await manageAssignments
                .execute(
                    { operation: 'unassign', taskIds: ['task-1', 'task-2'], dryRun: true },
                    mockTodoistApi,
                )
                .catch((thrown: unknown) => thrown)

            expect(formatToolExecutionError(error)).toContain(shown)
        })

        it('should redact secrets in the task failures beside a rate limit', async () => {
            mockTodoistApi.getTask.mockImplementation(async (id) => {
                if (id === 'task-1') throw tooManyRequests()
                return { ...mockTask, id, responsibleUid: 'user-123' }
            })
            mockTodoistApi.updateTask.mockRejectedValue(
                new Error('Request failed with Authorization: Bearer abc123secret'),
            )

            const output = formatToolExecutionError(
                await manageAssignments
                    .execute(
                        { operation: 'unassign', taskIds: ['task-1', 'task-2'], dryRun: false },
                        mockTodoistApi,
                    )
                    .catch((thrown: unknown) => thrown),
            )

            expect(output).toContain(stopHint)
            expect(output).toContain('"task-2": Request failed with')
            expect(output).not.toContain('abc123secret')
        })

        it('should not give a failure that is not a rate limit a cause', async () => {
            mockTodoistApi.getTask.mockRejectedValue(new Error('gone'))

            const error = await manageAssignments
                .execute(
                    { operation: 'unassign', taskIds: ['task-1'], dryRun: true },
                    mockTodoistApi,
                )
                .catch((thrown: unknown) => thrown)

            expect(error).toBeInstanceOf(Error)
            expect(Object.hasOwn(error as Error, 'cause')).toBe(false)
            const output = formatToolExecutionError(error)
            expect(output).toContain('"task-1": Task task-1 not found or not accessible')
            expect(output).not.toContain('rate limit')
        })
    })

    describe('Project Collaborators Discovery', () => {
        it('should find project collaborators', async () => {
            const result = await findProjectCollaborators.execute(
                {
                    projectId: 'project-123',
                },
                mockTodoistApi,
            )

            expect(result.structuredContent.collaborators).toEqual([
                { id: 'user-123', name: 'John Doe', email: 'john@example.com' },
                { id: 'user-456', name: 'Jane Smith', email: 'jane@example.com' },
            ])
        })

        it('should filter collaborators by search term', async () => {
            const result = await findProjectCollaborators.execute(
                {
                    projectId: 'project-123',
                    searchTerm: 'John',
                },
                mockTodoistApi,
            )

            expect(result.structuredContent.collaborators).toEqual([
                expect.objectContaining({ email: 'john@example.com' }),
            ])
        })

        it('should handle non-shared projects', async () => {
            mockTodoistApi.getProject.mockResolvedValueOnce({ ...mockProject, isShared: false })

            const result = await findProjectCollaborators.execute(
                { projectId: 'project-123' },
                mockTodoistApi,
            )

            expect(result.structuredContent.collaborators).toEqual([])
        })

        it('should handle project not found', async () => {
            mockTodoistApi.getProject.mockRejectedValueOnce(new Error('Project not found'))

            await expect(
                findProjectCollaborators.execute(
                    { projectId: 'nonexistent-project' },
                    mockTodoistApi,
                ),
            ).rejects.toThrow('Failed to access project "nonexistent-project"')
        })
    })

    describe('Error Handling and Edge Cases', () => {
        it('should handle assignment validation errors gracefully', async () => {
            const mockAssignmentValidator = vi.mocked(assignmentValidator)
            mockAssignmentValidator.validateTaskCreationAssignment.mockResolvedValueOnce({
                isValid: false,
                error: {
                    type: AssignmentErrorType.PROJECT_NOT_SHARED,
                    message: 'Project not shared',
                    suggestions: ['Share the project to enable assignments'],
                },
            })

            const result = await addTasks.execute(
                {
                    tasks: [
                        {
                            content: 'Task in unshared project',
                            projectId: 'project-123',
                            responsibleUser: 'john@example.com',
                        },
                    ],
                },
                mockTodoistApi,
            )
            expect(result.structuredContent.tasks).toEqual([])
            expect(result.structuredContent.failures[0]?.error).toContain(
                'Task "Task in unshared project": Project not shared. Share the project to enable assignments',
            )
        })

        it('should handle inbox assignment restriction', async () => {
            const result = await addTasks.execute(
                {
                    tasks: [
                        {
                            content: 'Inbox task with assignment',
                            responsibleUser: 'john@example.com',
                        },
                    ],
                },
                mockTodoistApi,
            )
            expect(result.structuredContent.tasks).toEqual([])
            expect(result.structuredContent.failures[0]?.error).toContain(
                'Task "Inbox task with assignment": Cannot assign tasks without specifying project context. Please specify a projectId, sectionId, or parentId.',
            )
        })

        it('should handle parent task not found', async () => {
            mockTodoistApi.getTask.mockRejectedValueOnce(new Error('Task not found'))

            const result = await addTasks.execute(
                {
                    tasks: [
                        {
                            content: 'Subtask with bad parent',
                            parentId: 'nonexistent-parent',
                            responsibleUser: 'john@example.com',
                        },
                    ],
                },
                mockTodoistApi,
            )
            expect(result.structuredContent.tasks).toEqual([])
            expect(result.structuredContent.failures[0]?.error).toContain(
                'Task "Subtask with bad parent": Parent task "nonexistent-parent" not found',
            )
        })

        it('should throw when all task fetches fail', async () => {
            mockTodoistApi.getTask.mockReset()
            mockTodoistApi.getTask.mockRejectedValue(new Error('Not found'))

            await expect(
                manageAssignments.execute(
                    {
                        operation: 'assign',
                        taskIds: ['bad-1', 'bad-2'],
                        responsibleUser: 'john@example.com',
                        dryRun: false,
                    },
                    mockTodoistApi,
                ),
            ).rejects.toThrow('All 2 task(s) failed')
        })

        it('should throw when all assign validations fail', async () => {
            mockTodoistApi.getTask.mockReset()
            mockTodoistApi.getTask.mockResolvedValue(mockTask)

            const mockAssignmentValidator = vi.mocked(assignmentValidator)
            mockAssignmentValidator.validateBulkAssignment.mockResolvedValueOnce([
                {
                    isValid: false,
                    error: {
                        type: AssignmentErrorType.PROJECT_NOT_SHARED,
                        message: 'Project is not shared',
                    },
                },
            ])

            await expect(
                manageAssignments.execute(
                    {
                        operation: 'assign',
                        taskIds: ['task-123'],
                        responsibleUser: 'john@example.com',
                        dryRun: false,
                    },
                    mockTodoistApi,
                ),
            ).rejects.toThrow('All 1 assign operation(s) failed')
        })

        it('should throw when all unassign operations fail', async () => {
            mockTodoistApi.getTask.mockReset()
            mockTodoistApi.getTask.mockResolvedValue(mockTask)
            mockTodoistApi.updateTask.mockRejectedValue(new Error('API error'))

            await expect(
                manageAssignments.execute(
                    {
                        operation: 'unassign',
                        taskIds: ['task-123'],
                        dryRun: false,
                    },
                    mockTodoistApi,
                ),
            ).rejects.toThrow('All 1 unassign operation(s) failed')
        })

        it('should require responsibleUser for assign operations', async () => {
            await expect(
                manageAssignments.execute(
                    {
                        operation: 'assign',
                        taskIds: ['task-1'],
                        dryRun: false,
                    },
                    mockTodoistApi,
                ),
            ).rejects.toThrow('assign operation requires responsibleUser parameter')
        })

        it('should require responsibleUser for reassign operations', async () => {
            await expect(
                manageAssignments.execute(
                    {
                        operation: 'reassign',
                        taskIds: ['task-1'],
                        dryRun: false,
                    },
                    mockTodoistApi,
                ),
            ).rejects.toThrow('reassign operation requires responsibleUser parameter')
        })

        it('refuses a reassign from an ambiguous assignee before changing any task', async () => {
            const message =
                '"Ann" matches 2 people: "Joanne Smith" (ID u1), "Ann Lee" (ID u2). Retry with the ID of the one you mean.'
            vi.mocked(userResolver).resolveUser.mockRejectedValueOnce(
                new AmbiguousUserError(message),
            )

            await expect(
                manageAssignments.execute(
                    {
                        operation: 'reassign',
                        taskIds: ['task-123'],
                        responsibleUser: 'jane@example.com',
                        fromAssigneeUser: 'Ann',
                        dryRun: false,
                    },
                    mockTodoistApi,
                ),
            ).rejects.toThrow(message)
            expect(mockTodoistApi.updateTask).not.toHaveBeenCalled()
        })
    })

    describe('End-to-End Assignment Workflows', () => {
        it('should support complete assignment lifecycle', async () => {
            // 1. Create assigned task
            const createResult = await addTasks.execute(
                {
                    tasks: [
                        {
                            content: 'Task for lifecycle test',
                            projectId: 'project-123',
                            responsibleUser: 'john@example.com',
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(createResult.structuredContent).toMatchObject({ successCount: 1, failures: [] })

            // 2. Update assignment
            const updateResult = await updateTasks.execute(
                { tasks: [{ id: 'task-123', responsibleUser: 'jane@example.com' }] },
                mockTodoistApi,
            )

            expect(updateResult.structuredContent.updatedTaskIds).toEqual(['task-123'])

            // 3. Unassign task
            const unassignResult = await updateTasks.execute(
                {
                    tasks: [
                        {
                            id: 'task-123',
                            responsibleUser: null as unknown as string,
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(unassignResult.structuredContent.updatedTaskIds).toEqual(['task-123'])
        })
    })
})
