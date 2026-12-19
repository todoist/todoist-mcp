import { type TodoistApi, TodoistRequestError } from '@todoist/sdk'
import { type Mocked, vi } from 'vitest'
import {
    AssignmentErrorType,
    assignmentValidator,
    createAssignmentProjectLookup,
} from './assignment-validator.js'
import { createApiError, createMockProject, createMockUser } from './test-helpers.js'
import { userResolver } from './user-resolver.js'

const TARGET_PROJECT_ID = 'target-project'
const OTHER_PROJECT_ID = 'other-project'

const ada = { id: 'ada-id', name: 'Ada Lovelace', email: 'ada@example.com' }
const grace = { id: 'grace-id', name: 'Grace Hopper', email: 'grace@example.com' }

function page<T>(results: T[]) {
    return { results, nextCursor: null }
}

describe('assignmentValidator.validateTaskCreationAssignment', () => {
    let client: Mocked<TodoistApi>

    beforeEach(() => {
        userResolver.clearCache()
        client = {
            getUser: vi.fn().mockResolvedValue(createMockUser()),
            getProject: vi
                .fn()
                .mockResolvedValue(
                    createMockProject({ id: TARGET_PROJECT_ID, name: 'Launch', isShared: true }),
                ),
            getProjects: vi
                .fn()
                .mockResolvedValue(
                    page([
                        createMockProject({ id: TARGET_PROJECT_ID, isShared: true }),
                        createMockProject({ id: OTHER_PROJECT_ID, isShared: true }),
                    ]),
                ),
            getProjectCollaborators: vi.fn(async (projectId: string) =>
                page(projectId === TARGET_PROJECT_ID ? [ada] : [grace]),
            ),
        } as unknown as Mocked<TodoistApi>
    })

    it.each([
        { reference: 'by email', input: 'ada@example.com' },
        { reference: 'by full name, in any case', input: 'ada lovelace' },
        { reference: 'by ID', input: 'ada-id' },
    ])(
        'resolves a collaborator of the target project $reference without reading every shared project',
        async ({ input }) => {
            const result = await assignmentValidator.validateTaskCreationAssignment(
                client,
                TARGET_PROJECT_ID,
                input,
            )

            expect(result).toMatchObject({
                isValid: true,
                resolvedUser: {
                    userId: 'ada-id',
                    displayName: 'Ada Lovelace',
                    email: 'ada@example.com',
                },
            })
            expect(client.getProjects).not.toHaveBeenCalled()
            expect(client.getProjectCollaborators).not.toHaveBeenCalledWith(
                OTHER_PROJECT_ID,
                expect.anything(),
            )
        },
    )

    it('says a person from another shared project is not a collaborator on the target', async () => {
        const result = await assignmentValidator.validateTaskCreationAssignment(
            client,
            TARGET_PROJECT_ID,
            'grace@example.com',
        )

        expect(result).toMatchObject({
            isValid: false,
            resolvedUser: { userId: 'grace-id' },
            error: {
                type: AssignmentErrorType.USER_NOT_COLLABORATOR,
                message: 'User "Grace Hopper" is not a collaborator on project "Launch"',
            },
        })
    })

    it('looks the current user up once for a batch of assignments', async () => {
        await assignmentValidator.validateBulkAssignment(client, [
            { taskId: undefined, projectId: TARGET_PROJECT_ID, responsibleUid: 'ada@example.com' },
            { taskId: undefined, projectId: TARGET_PROJECT_ID, responsibleUid: 'Ada Lovelace' },
            { taskId: undefined, projectId: TARGET_PROJECT_ID, responsibleUid: 'ada-id' },
        ])

        expect(client.getUser).toHaveBeenCalledTimes(1)
    })

    it("reads the target project's collaborators once for a batch validated in parallel", async () => {
        await assignmentValidator.validateBulkAssignment(client, [
            { taskId: undefined, projectId: TARGET_PROJECT_ID, responsibleUid: 'ada@example.com' },
            { taskId: undefined, projectId: TARGET_PROJECT_ID, responsibleUid: 'Ada Lovelace' },
            { taskId: undefined, projectId: TARGET_PROJECT_ID, responsibleUid: 'ada-id' },
        ])

        expect(client.getProjectCollaborators).toHaveBeenCalledTimes(1)
    })

    it("says an unshared project has no assignees without reading anyone's collaborators", async () => {
        client.getProject.mockResolvedValue(
            createMockProject({ id: TARGET_PROJECT_ID, name: 'Launch', isShared: false }),
        )

        const results = await assignmentValidator.validateBulkAssignment(client, [
            { taskId: 't1', projectId: TARGET_PROJECT_ID, responsibleUid: 'Somebody Unknown' },
            { taskId: 't2', projectId: TARGET_PROJECT_ID, responsibleUid: 'Somebody Unknown' },
        ])

        expect(results).toEqual([
            expect.objectContaining({
                isValid: false,
                error: expect.objectContaining({
                    type: AssignmentErrorType.PROJECT_NOT_SHARED,
                    message: expect.stringContaining('Project "Launch" is not shared'),
                }),
            }),
            expect.objectContaining({
                error: expect.objectContaining({ type: AssignmentErrorType.PROJECT_NOT_SHARED }),
            }),
        ])
        expect(client.getProjectCollaborators).not.toHaveBeenCalled()
        expect(client.getProjects).not.toHaveBeenCalled()
    })

    it('reads each target project once for a batch', async () => {
        await assignmentValidator.validateBulkAssignment(client, [
            { taskId: undefined, projectId: TARGET_PROJECT_ID, responsibleUid: 'ada@example.com' },
            { taskId: undefined, projectId: TARGET_PROJECT_ID, responsibleUid: 'Ada Lovelace' },
            { taskId: undefined, projectId: OTHER_PROJECT_ID, responsibleUid: 'grace-id' },
        ])

        expect(client.getProject).toHaveBeenCalledTimes(2)
    })

    it('says permission was denied when the target project cannot be read', async () => {
        client.getProject.mockRejectedValue(new Error('Forbidden'))

        const result = await assignmentValidator.validateTaskCreationAssignment(
            client,
            TARGET_PROJECT_ID,
            'ada@example.com',
        )

        expect(result).toMatchObject({
            isValid: false,
            error: { type: AssignmentErrorType.PERMISSION_DENIED },
        })
        expect(client.getProjectCollaborators).not.toHaveBeenCalled()
    })

    it('says permission was denied for every task in a project the batch cannot read, reading it once', async () => {
        client.getProject.mockRejectedValue(new Error('Forbidden'))

        const results = await assignmentValidator.validateBulkAssignment(client, [
            { taskId: 't1', projectId: TARGET_PROJECT_ID, responsibleUid: 'ada@example.com' },
            { taskId: 't2', projectId: TARGET_PROJECT_ID, responsibleUid: 'ada@example.com' },
        ])

        expect(results.map((result) => result.error?.type)).toEqual([
            AssignmentErrorType.PERMISSION_DENIED,
            AssignmentErrorType.PERMISSION_DENIED,
        ])
        expect(client.getProject).toHaveBeenCalledTimes(1)
    })

    it('passes a rate limit on the target project through rather than calling it a refusal', async () => {
        const tooManyRequests = new TodoistRequestError('Too many requests', 429, {
            error_extra: { retry_after: 60 },
        })
        client.getProject.mockRejectedValue(tooManyRequests)

        await expect(
            assignmentValidator.validateBulkAssignment(client, [
                { taskId: 't1', projectId: TARGET_PROJECT_ID, responsibleUid: 'ada@example.com' },
                { taskId: 't2', projectId: TARGET_PROJECT_ID, responsibleUid: 'ada@example.com' },
            ]),
        ).rejects.toBe(tooManyRequests)
        expect(client.getProject).toHaveBeenCalledTimes(1)
    })

    it('reads no other project once the batch is rate limited', async () => {
        const tooManyRequests = new TodoistRequestError('Too many requests', 429, {
            error_extra: { retry_after: 60 },
        })
        client.getProject.mockImplementation(async (id: string) => {
            throw id === TARGET_PROJECT_ID
                ? tooManyRequests
                : createApiError({ status: 503, error: 'Unavailable' })
        })
        vi.useFakeTimers()
        try {
            const pending = assignmentValidator
                .validateBulkAssignment(client, [
                    { taskId: 't1', projectId: TARGET_PROJECT_ID, responsibleUid: 'ada-id' },
                    { taskId: 't2', projectId: OTHER_PROJECT_ID, responsibleUid: 'ada-id' },
                ])
                .catch((error: unknown) => error)
            // No time passes, so a 503 backoff would leave the batch unsettled.
            await vi.advanceTimersByTimeAsync(0)

            expect(await Promise.race([pending, Promise.resolve('unsettled')])).toBe(
                tooManyRequests,
            )
            // One read each: the 503 on the other project is not retried after the 429.
            expect(client.getProject).toHaveBeenCalledTimes(2)
        } finally {
            vi.useRealTimers()
        }
    })

    it('reports the longest wait when two projects are rate limited at once', async () => {
        const limit = (retryAfter: number) =>
            new TodoistRequestError('Too many requests', 429, {
                error_extra: { retry_after: retryAfter },
            })
        const longer = limit(1280)
        client.getProject.mockImplementation(async (id: string) => {
            throw id === TARGET_PROJECT_ID ? limit(60) : longer
        })

        await expect(
            assignmentValidator.validateBulkAssignment(client, [
                { taskId: 't1', projectId: TARGET_PROJECT_ID, responsibleUid: 'ada-id' },
                { taskId: 't2', projectId: OTHER_PROJECT_ID, responsibleUid: 'ada-id' },
            ]),
        ).rejects.toBe(longer)
    })

    it('passes a rate limit on reading an updated task through, rather than calling it missing', async () => {
        const tooManyRequests = new TodoistRequestError('Too many requests', 429, {
            error_extra: { retry_after: 60 },
        })
        client.getTask = vi.fn().mockRejectedValue(tooManyRequests)

        await expect(
            assignmentValidator.validateTaskUpdateAssignment(client, 't1', 'ada-id'),
        ).rejects.toBe(tooManyRequests)
    })

    it('passes a rate limit on checking the task through, rather than calling it missing', async () => {
        const tooManyRequests = limitedFor(60)
        client.getTask = vi.fn().mockRejectedValue(tooManyRequests)

        await expect(
            assignmentValidator.validateBulkAssignment(client, [
                { taskId: 't1', projectId: TARGET_PROJECT_ID, responsibleUid: 'ada-id' },
            ]),
        ).rejects.toBe(tooManyRequests)
    })

    it('passes a rate limit on re-reading an updated task through', async () => {
        const tooManyRequests = limitedFor(60)
        client.getTask = vi
            .fn()
            .mockResolvedValueOnce({ id: 't1', projectId: TARGET_PROJECT_ID })
            .mockRejectedValueOnce(tooManyRequests)

        await expect(
            assignmentValidator.validateTaskUpdateAssignment(client, 't1', 'ada-id'),
        ).rejects.toBe(tooManyRequests)
    })

    it('reads no collaborators for a project whose read lands after the rate limit', async () => {
        client.getProject.mockImplementation(async (id: string) => {
            if (id === TARGET_PROJECT_ID) throw limitedFor(60)
            return createMockProject({ id, name: 'Other', isShared: true })
        })

        await expect(
            assignmentValidator.validateBulkAssignment(client, [
                { taskId: 't1', projectId: TARGET_PROJECT_ID, responsibleUid: 'ada-id' },
                { taskId: 't2', projectId: OTHER_PROJECT_ID, responsibleUid: 'grace-id' },
            ]),
        ).rejects.toMatchObject({ httpStatusCode: 429 })
        expect(client.getProjectCollaborators).not.toHaveBeenCalled()
    })

    it("passes a rate limit on an updated task's project through", async () => {
        const tooManyRequests = new TodoistRequestError('Too many requests', 429, {
            error_extra: { retry_after: 60 },
        })
        client.getTask = vi.fn().mockResolvedValue({ id: 't1', projectId: TARGET_PROJECT_ID })
        client.getProject.mockRejectedValue(tooManyRequests)

        await expect(
            assignmentValidator.validateTaskUpdateAssignment(client, 't1', 'ada-id'),
        ).rejects.toBe(tooManyRequests)
    })

    it('retries a passing server failure on the target project rather than failing the batch', async () => {
        client.getProject
            .mockRejectedValueOnce(createApiError({ status: 503, error: 'Unavailable' }))
            .mockResolvedValue(
                createMockProject({ id: TARGET_PROJECT_ID, name: 'Launch', isShared: true }),
            )
        vi.useFakeTimers()
        try {
            const pending = assignmentValidator.validateBulkAssignment(client, [
                { taskId: undefined, projectId: TARGET_PROJECT_ID, responsibleUid: 'ada-id' },
                { taskId: undefined, projectId: TARGET_PROJECT_ID, responsibleUid: 'ada-id' },
            ])
            await vi.runAllTimersAsync()

            expect((await pending).map((result) => result.isValid)).toEqual([true, true])
            expect(client.getProject).toHaveBeenCalledTimes(2)
        } finally {
            vi.useRealTimers()
        }
    })

    it('tells an Inbox task to move to a shared project, since the Inbox cannot be shared', async () => {
        client.getProject.mockResolvedValue(
            createMockProject({ id: TARGET_PROJECT_ID, name: 'Inbox', inboxProject: true }),
        )

        const result = await assignmentValidator.validateTaskCreationAssignment(
            client,
            TARGET_PROJECT_ID,
            'ada@example.com',
        )

        expect(result).toMatchObject({
            isValid: false,
            error: {
                type: AssignmentErrorType.PROJECT_NOT_SHARED,
                message:
                    'Tasks in the Inbox cannot have assignees: the Inbox cannot be shared. Move the task to a shared project first.',
            },
        })
        expect(result.error?.suggestions).toBeUndefined()
    })

    it("keeps a project name's own double quotes from closing its quotes", async () => {
        client.getProject.mockResolvedValue(
            createMockProject({ id: TARGET_PROJECT_ID, name: 'Test "Example"', isShared: false }),
        )

        const result = await assignmentValidator.validateTaskCreationAssignment(
            client,
            TARGET_PROJECT_ID,
            'ada@example.com',
        )

        expect(result.error?.message).toMatch(/^Project "Test 'Example'" is not shared\./)
    })

    it("reads an updated task's project through the lookup it is given", async () => {
        client.getTask = vi.fn().mockResolvedValue({ id: 't1', projectId: TARGET_PROJECT_ID })
        const lookUpProject = vi
            .fn()
            .mockResolvedValue(
                createMockProject({ id: TARGET_PROJECT_ID, name: 'Launch', isShared: true }),
            )

        const result = await assignmentValidator.validateTaskUpdateAssignment(
            client,
            't1',
            'ada-id',
            { lookUpProject },
        )

        expect(result.isValid).toBe(true)
        expect(lookUpProject).toHaveBeenCalledWith(TARGET_PROJECT_ID)
        expect(client.getProject).not.toHaveBeenCalled()
    })

    it('prefers an exact name on another project over a partial match on the target', async () => {
        client.getProjectCollaborators.mockImplementation(async (projectId: string) =>
            page(
                projectId === TARGET_PROJECT_ID
                    ? [{ id: 'annabel-id', name: 'Annabel Lee', email: 'annabel@example.com' }]
                    : [{ id: 'ann-id', name: 'Ann', email: 'ann@example.com' }],
            ),
        )

        const result = await assignmentValidator.validateTaskCreationAssignment(
            client,
            TARGET_PROJECT_ID,
            'Ann',
        )

        expect(result).toMatchObject({
            isValid: false,
            resolvedUser: { userId: 'ann-id' },
            error: { type: AssignmentErrorType.USER_NOT_COLLABORATOR },
        })
    })

    it('says a person nobody in the account knows was not found', async () => {
        const result = await assignmentValidator.validateTaskCreationAssignment(
            client,
            TARGET_PROJECT_ID,
            'nobody@example.com',
        )

        expect(result).toMatchObject({
            isValid: false,
            error: {
                type: AssignmentErrorType.USER_NOT_FOUND,
                message: 'User "nobody@example.com" not found',
            },
        })
    })

    it('names the people a partial name fits rather than saying nobody was found', async () => {
        const adam = { id: 'adam-id', name: 'Adam Smith', email: 'adam@example.com' }
        client.getProjectCollaborators.mockImplementation(async (projectId: string) =>
            page(projectId === TARGET_PROJECT_ID ? [ada] : [grace, adam]),
        )

        const result = await assignmentValidator.validateTaskCreationAssignment(
            client,
            TARGET_PROJECT_ID,
            'Ada',
        )

        expect(result).toEqual({
            isValid: false,
            projectId: TARGET_PROJECT_ID,
            error: {
                type: AssignmentErrorType.USER_AMBIGUOUS,
                message:
                    '"Ada" matches 2 people: "Ada Lovelace" (ID ada-id), "Adam Smith" (ID adam-id). Retry with the ID of the one you mean.',
            },
        })
    })

    it('names only the target project people when two of them share a full name', async () => {
        const otherAda = { id: 'ada-2-id', name: 'Ada Lovelace', email: 'a.lovelace@example.org' }
        const adaElsewhere = { id: 'ada-3-id', name: 'Ada Lovelace', email: 'al@example.net' }
        client.getProjectCollaborators.mockImplementation(async (projectId: string) =>
            page(projectId === TARGET_PROJECT_ID ? [ada, otherAda] : [grace, adaElsewhere]),
        )

        const result = await assignmentValidator.validateTaskCreationAssignment(
            client,
            TARGET_PROJECT_ID,
            'Ada Lovelace',
        )

        expect(result).toEqual({
            isValid: false,
            projectId: TARGET_PROJECT_ID,
            error: {
                type: AssignmentErrorType.USER_AMBIGUOUS,
                message:
                    '"Ada Lovelace" matches 2 people: "Ada Lovelace" (ID ada-id), "Ada Lovelace" (ID ada-2-id). Retry with the ID of the one you mean.',
            },
        })
        expect(client.getProjects).not.toHaveBeenCalled()
    })

    it('resolves "me" to the current user', async () => {
        client.getProjectCollaborators.mockResolvedValue(
            page([ada, { id: createMockUser().id, name: 'Test User', email: 'test@example.com' }]),
        )

        const result = await assignmentValidator.validateTaskCreationAssignment(
            client,
            TARGET_PROJECT_ID,
            'me',
        )

        expect(result).toMatchObject({
            isValid: true,
            resolvedUser: { userId: createMockUser().id, email: 'test@example.com' },
        })
    })
})

function limitedFor(retryAfter: number | undefined) {
    return new TodoistRequestError('Too many requests', 429, {
        error_extra: retryAfter === undefined ? {} : { retry_after: retryAfter },
    })
}

describe('createAssignmentProjectLookup', () => {
    it('rejects every lookup after a rate limit, a project already read included', async () => {
        const tooManyRequests = limitedFor(60)
        const client = {
            getProject: vi.fn(async (id: string) => {
                if (id === 'limited') throw tooManyRequests
                return createMockProject({ id })
            }),
        } as unknown as Mocked<TodoistApi>
        const lookUpProject = createAssignmentProjectLookup(client)

        await expect(lookUpProject('read')).resolves.toMatchObject({ id: 'read' })
        await expect(lookUpProject('limited')).rejects.toBe(tooManyRequests)
        await expect(lookUpProject('read')).rejects.toBe(tooManyRequests)
        await expect(lookUpProject('unread')).rejects.toBe(tooManyRequests)
        expect(client.getProject).toHaveBeenCalledTimes(2)
    })

    it.each([
        [1280, 60, 1280],
        [60, 1280, 1280],
        [86_401, 60, 60],
        [undefined, 60, 60],
    ] as const)(
        'keeps the longest usable wait of concurrent rate limits %s and %s',
        async (first, second, kept) => {
            const client = {
                getProject: vi.fn(async (id: string) => {
                    throw limitedFor(id === 'first' ? first : second)
                }),
            } as unknown as Mocked<TodoistApi>
            const lookUpProject = createAssignmentProjectLookup(client)

            await Promise.allSettled([lookUpProject('first'), lookUpProject('second')])

            await expect(lookUpProject('later')).rejects.toMatchObject({
                responseData: { error_extra: { retry_after: kept } },
            })
        },
    )
})
