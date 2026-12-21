import { inspect } from 'node:util'
import type { ContentBlock, StandardSchemaWithJSON } from '@modelcontextprotocol/server'
import { type TodoistApi, TodoistRequestError, TodoistSyncError } from '@todoist/sdk'
import { afterEach, describe, expect, it, type Mocked, onTestFinished, vi } from 'vitest'
import { z } from 'zod'
import { registerTools, stripEmailsFromObject, stripEmailsFromText } from './mcp-helpers.js'
import {
    ActivityHistoryLimitError,
    ObjectNotFoundError,
    ProjectInsightsUnavailableError,
} from './tool-execution-error.js'
import { addTasks } from './tools/add-tasks.js'
import { ColorSchema } from './utils/colors.js'
import { type LoggedError, loggedAsUserText, loggedFailure } from './utils/logged-failure.js'
import { CollaboratorSchema } from './utils/output-schemas.js'
import { TemplateContentSchema } from './utils/template-content.js'
import { answerTaskCreates } from './utils/test-helpers.js'

type RegisterToolsArgs = Parameters<typeof registerTools>[0]
type ToolFixture = RegisterToolsArgs['tools'][number]

/** String parameters with these names. */
function strings(...names: string[]): Record<string, z.ZodString> {
    return Object.fromEntries(names.map((name) => [name, z.string()]))
}

type Tree = { child?: Tree; description?: string }
const TreeSchema: z.ZodType<Tree> = z.lazy(() =>
    z.object({ child: TreeSchema.optional(), description: z.string().optional() }),
)

/**
 * Build a minimal `TodoistTool` fixture for `registerTools` tests. Returns a
 * shared scaffold (parameters, annotations, server/client casts) so individual
 * tests only have to specify the bits they actually exercise.
 */
function buildToolFixture(overrides: {
    name?: string
    description?: string
    parameters?: Record<string, unknown>
    outputSchema?: Record<string, unknown>
    execute: ToolFixture['execute']
}): ToolFixture {
    const {
        name = 'test-tool',
        description = 'Test tool',
        parameters = {},
        outputSchema,
        execute,
    } = overrides

    return {
        name,
        description,
        parameters,
        ...(outputSchema ? { outputSchema } : {}),
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
        },
        execute,
    } as unknown as ToolFixture
}

/**
 * Capture the callback `registerTools` registers with the MCP server.
 */
function captureRegisterToolMock() {
    const mock = vi.fn()
    const server = { registerTool: mock } as unknown as RegisterToolsArgs['server']
    const client = {} as RegisterToolsArgs['client']
    return { mock, server, client }
}

describe('stripEmailsFromObject', () => {
    it.each([
        [
            { id: '1', name: 'John', email: 'john@example.com' },
            { id: '1', name: 'John' },
        ],
        [
            {
                collaborators: [
                    { id: '1', name: 'Alice', email: 'alice@example.com' },
                    { id: '2', name: 'Bob', email: 'bob@example.com' },
                ],
            },
            {
                collaborators: [
                    { id: '1', name: 'Alice' },
                    { id: '2', name: 'Bob' },
                ],
            },
        ],
        [
            { collaborators: [], totalCount: 0 },
            { collaborators: [], totalCount: 0 },
        ],
        [
            { level1: { level2: { user: { id: '1', email: 'deep@example.com', name: 'Deep' } } } },
            { level1: { level2: { user: { id: '1', name: 'Deep' } } } },
        ],
    ])('strips email fields from %j', (input, expected) => {
        expect(stripEmailsFromObject(input)).toEqual(expected)
    })

    it.each([null, undefined, 'string', 123, true])('preserves primitive value %p', (value) => {
        expect(stripEmailsFromObject(value)).toBe(value)
    })
})

describe('stripEmailsFromText', () => {
    it.each([
        ['• John (john@example.com) - ID: 123', '• John - ID: 123'],
        ['• Alice (alice@example.com)\n• Bob (bob@example.com)', '• Alice\n• Bob'],
        ['Contact at john@example.com', 'Contact at [email hidden]'],
        ['User (test@domain.com) and contact@another.org', 'User and [email hidden]'],
        ['Plain text without emails', 'Plain text without emails'],
        ['assigned to: user@example.com', 'assigned to: [email hidden]'],
        ['', ''],
    ])('transforms %j to %j', (input, expected) => {
        expect(stripEmailsFromText(input)).toBe(expected)
    })
})

describe('registerTools config', () => {
    it('omits outputSchema when the tool does not declare one', () => {
        const { mock, server, client } = captureRegisterToolMock()

        registerTools({
            tools: [
                buildToolFixture({
                    name: 'no-schema-tool',
                    description: 'Tool without output schema',
                    execute: async () => ({ textContent: 'ok' }),
                }),
            ],
            server,
            client,
        })

        expect(mock).toHaveBeenCalledTimes(1)
        const config = mock.mock.calls[0]?.[1] as Record<string, unknown>
        expect(Object.hasOwn(config, 'outputSchema')).toBe(false)
    })

    it('includes cached standard schemas when the tool declares an output', async () => {
        const { mock, server, client } = captureRegisterToolMock()
        const outputSchema = { value: z.string() }
        const tool = buildToolFixture({
            name: 'schema-tool',
            description: 'Tool with output schema',
            parameters: { limit: z.number().default(10) },
            outputSchema,
            execute: async () => ({ textContent: 'ok' }),
        })

        registerTools({
            tools: [tool],
            server,
            client,
        })
        registerTools({ tools: [tool], server, client })

        type SchemaConfig = {
            inputSchema: StandardSchemaWithJSON<unknown, unknown>
            outputSchema: StandardSchemaWithJSON<unknown, unknown>
        }
        const firstConfig = mock.mock.calls[0]?.[1] as SchemaConfig
        const secondConfig = mock.mock.calls[1]?.[1] as SchemaConfig
        expect(firstConfig.inputSchema).toBe(secondConfig.inputSchema)
        expect(firstConfig.outputSchema).toBe(secondConfig.outputSchema)
        expect(
            firstConfig.outputSchema['~standard'].jsonSchema.output({
                target: 'draft-2020-12',
            }),
        ).toMatchObject({ type: 'object', properties: { value: { type: 'string' } } })
        expect(await firstConfig.inputSchema['~standard'].validate({})).toEqual({
            value: { limit: 10 },
        })
    })

    it('preserves the uncached side of piped input and output schemas', () => {
        const { mock, server, client } = captureRegisterToolMock()
        const pipedDate = z.string().pipe(z.iso.date())
        const tool = buildToolFixture({
            name: 'piped-schema-tool',
            description: 'Tool with different input and output schemas',
            parameters: { date: pipedDate },
            outputSchema: { date: pipedDate },
            execute: async () => ({ textContent: 'ok' }),
        })

        registerTools({ tools: [tool], server, client })

        type SchemaConfig = {
            inputSchema: StandardSchemaWithJSON<unknown, unknown>
            outputSchema: StandardSchemaWithJSON<unknown, unknown>
        }
        const config = mock.mock.calls[0]?.[1] as SchemaConfig
        const options = { target: 'draft-2020-12' as const }

        expect(config.inputSchema['~standard'].jsonSchema.input(options)).not.toMatchObject({
            properties: { date: { format: 'date' } },
        })
        expect(config.inputSchema['~standard'].jsonSchema.output(options)).toMatchObject({
            properties: { date: { format: 'date' } },
        })
        expect(config.outputSchema['~standard'].jsonSchema.input(options)).not.toMatchObject({
            properties: { date: { format: 'date' } },
        })
        expect(config.outputSchema['~standard'].jsonSchema.output(options)).toMatchObject({
            properties: { date: { format: 'date' } },
        })
    })

    it('delegates conversions that do not match the cached options', () => {
        const { mock, server, client } = captureRegisterToolMock()
        const parameters = { tuple: z.tuple([z.string(), z.number()]) }
        const tool = buildToolFixture({
            parameters,
            execute: async () => ({ textContent: 'ok' }),
        })

        registerTools({ tools: [tool], server, client })

        const config = mock.mock.calls[0]?.[1] as {
            inputSchema: StandardSchemaWithJSON<unknown, unknown>
        }
        const converter = config.inputSchema['~standard'].jsonSchema.input

        expect(converter({ target: 'draft-07' })).toEqual(
            z.toJSONSchema(z.object(parameters), { target: 'draft-07', io: 'input' }),
        )

        const withLibraryOptions = converter({
            target: 'draft-2020-12',
            libraryOptions: {
                override: (context: { jsonSchema: Record<string, unknown> }) => {
                    context.jsonSchema.description = 'custom conversion'
                },
            },
        })
        expect(withLibraryOptions.description).toBe('custom conversion')
    })
})

describe('registerTools strip_emails', () => {
    // The schema `find-project-collaborators` advertises.
    const collaboratorOutputSchema = { collaborators: z.array(CollaboratorSchema) }
    const collaboratorResult = {
        structuredContent: { collaborators: [{ id: '1', name: 'Ada', email: 'ada@example.com' }] },
    }
    const stripped = { collaborators: [{ id: '1', name: 'Ada' }] }
    const asContent = (structured: object) => [{ type: 'text', text: JSON.stringify(structured) }]

    async function callWith(toolName: string, features: RegisterToolsArgs['features']) {
        const { mock, server, client } = captureRegisterToolMock()
        registerTools({
            tools: [
                buildToolFixture({
                    name: toolName,
                    outputSchema: collaboratorOutputSchema,
                    execute: async () => collaboratorResult,
                }),
            ],
            server,
            client,
            features,
        })
        const callback = mock.mock.calls[0]?.[2] as (
            args: Record<string, unknown>,
            context: unknown,
        ) => Promise<unknown>
        return callback({}, {})
    }

    it('strips emails from a collaborator tool when the feature is on', async () => {
        expect(await callWith('find-project-collaborators', [{ name: 'strip_emails' }])).toEqual({
            content: asContent(stripped),
            structuredContent: stripped,
        })
    })

    // The SDK validates a result against the tool's output schema and fails the whole call when
    // it does not match, so a stripped collaborator must still be a valid one.
    it('leaves a result that still matches the collaborator schema', () => {
        expect(z.object(collaboratorOutputSchema).safeParse(stripped).success).toBe(true)
    })

    it('leaves tools outside the email list alone when the feature is on', async () => {
        expect(await callWith('find-tasks', [{ name: 'strip_emails' }])).toEqual({
            content: asContent(collaboratorResult.structuredContent),
            structuredContent: collaboratorResult.structuredContent,
        })
    })

    it('decides per tool when one call registers several', async () => {
        const { mock, server, client } = captureRegisterToolMock()
        registerTools({
            tools: ['find-tasks', 'find-project-collaborators'].map((name) =>
                buildToolFixture({
                    name,
                    outputSchema: collaboratorOutputSchema,
                    execute: async () => collaboratorResult,
                }),
            ),
            server,
            client,
            features: [{ name: 'strip_emails' }],
        })
        const [tasks, collaborators] = mock.mock.calls.map(
            (call) =>
                call[2] as (args: Record<string, unknown>, context: unknown) => Promise<unknown>,
        )

        expect(await tasks?.({}, {})).toEqual({
            content: asContent(collaboratorResult.structuredContent),
            structuredContent: collaboratorResult.structuredContent,
        })
        expect(await collaborators?.({}, {})).toEqual({
            content: asContent(stripped),
            structuredContent: stripped,
        })
    })

    it('leaves collaborator tools alone when the feature is off', async () => {
        expect(await callWith('find-project-collaborators', [])).toEqual({
            content: asContent(collaboratorResult.structuredContent),
            structuredContent: collaboratorResult.structuredContent,
        })
    })
})

describe('registerTools error path', () => {
    it('keeps raw file content out of error logs', async () => {
        const { mock, server, client } = captureRegisterToolMock()
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

        registerTools({
            tools: [
                buildToolFixture({
                    parameters: {
                        ...strings('projectId', 'file', 'csvFileContent'),
                        content: z.object({ tasks: z.array(z.object(strings('id', 'content'))) }),
                    },
                    outputSchema: {},
                    execute: async () => {
                        throw new Error('boom')
                    },
                }),
            ],
            server,
            client,
        })

        const callback = mock.mock.calls[0]?.[2] as (
            args: Record<string, unknown>,
            context: unknown,
        ) => Promise<unknown>

        await callback(
            {
                projectId: '123',
                file: 'TYPE,CONTENT\ntask,Private plans',
                csvFileContent: 'TYPE,CONTENT\ntask,Private CSV',
                content: { tasks: [{ id: '6X7rM8997g3RQmvh', content: 'Private task' }] },
            },
            {},
        )

        const loggedArgs = consoleError.mock.calls[0]?.[1] as { args: Record<string, unknown> }
        expect(loggedArgs.args.file).toBe('[redacted]')
        expect(loggedArgs.args.csvFileContent).toBe('[redacted]')
        expect(loggedArgs.args.content).toEqual({
            tasks: [{ id: '6X7rM8997g3RQmvh', content: '[redacted]' }],
        })
        expect(loggedArgs.args.projectId).toBe('123')
        expect(JSON.stringify(loggedArgs)).not.toMatch(/Private (plans|CSV|task)/)

        consoleError.mockRestore()
    })

    it('recursively redacts nested user content and descriptions while preserving diagnostic IDs', async () => {
        const { mock, server, client } = captureRegisterToolMock()
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

        registerTools({
            tools: [
                buildToolFixture({
                    parameters: {
                        limit: z.number(),
                        cursor: z.string(),
                        tasks: z.array(
                            z.object(
                                strings(
                                    'id',
                                    'projectId',
                                    'sectionId',
                                    'parentId',
                                    'content',
                                    'description',
                                ),
                            ),
                        ),
                        comments: z.array(z.object(strings('taskId', 'content'))),
                    },
                    outputSchema: {},
                    execute: async () => {
                        throw new Error('boom')
                    },
                }),
            ],
            server,
            client,
        })

        const callback = mock.mock.calls[0]?.[2] as (
            args: Record<string, unknown>,
            context: unknown,
        ) => Promise<unknown>

        await callback(
            {
                limit: 10,
                cursor: 'cursor-1',
                tasks: [
                    {
                        id: '6X7rM8997g3RQmvh',
                        projectId: '6X7rfEVP8hvv25ZQ',
                        sectionId: '6X7rfFVPjhvv84XG',
                        parentId: '8485093748',
                        content: 'Private task',
                        description: 'Private notes',
                    },
                ],
                comments: [{ taskId: '6X7rM8997g3RQmvh', content: 'Private comment' }],
            },
            {},
        )

        const loggedArgs = consoleError.mock.calls[0]?.[1] as {
            args: {
                limit: number
                cursor: string
                tasks: Array<Record<string, unknown>>
                comments: Array<Record<string, unknown>>
            }
        }
        expect(loggedArgs.args.limit).toBe(10)
        // A cursor is opaque, so only an empty one is logged as it is.
        expect(loggedArgs.args.cursor).toBe('[redacted]')
        expect(loggedArgs.args.tasks[0]).toEqual({
            id: '6X7rM8997g3RQmvh',
            projectId: '6X7rfEVP8hvv25ZQ',
            sectionId: '6X7rfFVPjhvv84XG',
            parentId: '8485093748',
            content: '[redacted]',
            description: '[redacted]',
        })
        expect(loggedArgs.args.comments[0]).toEqual({
            taskId: '6X7rM8997g3RQmvh',
            content: '[redacted]',
        })
        expect(JSON.stringify(loggedArgs)).not.toMatch(/Private (task|notes|comment)/)

        consoleError.mockRestore()
    })

    /** Registers a tool with these parameters that throws `error`, and returns what it logs. */
    async function loggedFailureOf(
        parameters: Record<string, z.ZodType>,
        args: Record<string, unknown>,
        error: unknown = new Error('boom'),
    ) {
        const { mock, server, client } = captureRegisterToolMock()
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
        onTestFinished(() => consoleError.mockRestore())
        registerTools({
            tools: [
                buildToolFixture({
                    parameters,
                    outputSchema: {},
                    execute: async () => {
                        throw error
                    },
                }),
            ],
            server,
            client,
        })
        const callback = mock.mock.calls[0]?.[2] as (
            args: Record<string, unknown>,
            context: unknown,
        ) => Promise<unknown>
        await callback(args, {})
        return {
            logged: consoleError.mock.calls[0]?.[1] as {
                args: Record<string, unknown>
                error: LoggedError
            },
            printed: inspect(consoleError.mock.calls, { depth: null }),
        }
    }

    it("logs only strings that cannot be the user's own text", async () => {
        const { logged, printed } = await loggedFailureOf(
            {
                type: z.enum(['task', 'project']),
                objectTypes: z.array(z.enum(['task', 'comment'])).optional(),
                action: z.literal('move').optional(),
                ...strings(
                    'searchText',
                    'filter',
                    'responsibleUser',
                    'id',
                    'taskId',
                    'projectId',
                    'locationReminderId',
                    'responsibleUid',
                    'cursor',
                    'since',
                    'until',
                    'description',
                    'dueDate',
                ),
                labels: z.array(z.string()),
                projectIds: z.array(z.string()),
                limit: z.number(),
                includeChildren: z.boolean(),
            },
            {
                type: 'task',
                objectTypes: ['comment'],
                action: 'move',
                searchText: 'Private search',
                filter: '#Private & today',
                responsibleUser: 'private@example.com',
                labels: ['Private'],
                id: 'https://app.todoist.com/app/task/private-plans-6X7rM8997g3RQmvh',
                taskId: 'private-plans-6X7rM8997g3RQmvh',
                projectId: 'Private',
                locationReminderId: '8485093748',
                responsibleUid: '6X7rfEVP8hvv25ZQ',
                projectIds: ['6X7rfEVP8hvv25ZQ', 'project:8485093748', 'inbox', 'private:123'],
                cursor: '',
                since: '2026-12-01',
                until: '2026-12-18T09:00:00Z',
                description: '2026-12-01 2025550112',
                dueDate: '2026-12-01 Private',
                limit: 50,
                includeChildren: true,
            },
        )

        expect(logged.args).toEqual({
            type: 'task',
            objectTypes: ['comment'],
            action: 'move',
            searchText: '[redacted]',
            filter: '[redacted]',
            responsibleUser: '[redacted]',
            labels: ['[redacted]'],
            id: '[redacted]',
            taskId: '[redacted]',
            projectId: '[redacted]',
            locationReminderId: '8485093748',
            responsibleUid: '6X7rfEVP8hvv25ZQ',
            projectIds: ['6X7rfEVP8hvv25ZQ', 'project:8485093748', '[redacted]', '[redacted]'],
            cursor: '',
            since: '2026-12-01',
            until: '2026-12-18T09:00:00Z',
            description: '[redacted]',
            dueDate: '[redacted]',
            limit: 50,
            includeChildren: true,
        })
        expect(printed).not.toMatch(/[Pp]rivate|2025550112/)
    })

    // A template's content lets the caller name keys, and its fields need not be enums.
    it('redacts a value whose schema lets the caller choose its keys', async () => {
        const { logged, printed } = await loggedFailureOf(
            { content: z.object({ fileAttachment: z.record(z.string(), z.unknown()) }) },
            { content: { fileAttachment: { 'Private plan.pdf': { type: 'Private' } } } },
        )

        expect(logged.args).toEqual({ content: { fileAttachment: '[redacted]' } })
        expect(printed).not.toMatch(/Private/)
    })

    // The API's message repeats the query, and a saved filter's query was never an argument.
    it("keeps the Todoist API's status, tag and code but not its message", async () => {
        const apiError = Object.assign(new Error('Invalid filter query: #Private & today'), {
            name: 'TodoistRequestError',
            httpStatusCode: 400,
            responseData: {
                error: 'Invalid query #Private',
                error_code: 55,
                error_tag: 'INVALID_SEARCH_QUERY',
                error_extra: { retry_after: 12, query: '#Private' },
                http_code: 400,
            },
        })
        const { logged, printed } = await loggedFailureOf({}, { filterIdOrName: 'Mine' }, apiError)

        expect(logged.error).toEqual({
            name: 'TodoistRequestError',
            httpStatusCode: 400,
            tag: 'INVALID_SEARCH_QUERY',
            errorCode: 55,
            retryAfter: 12,
            at: expect.any(Array),
        })
        expect(printed).not.toMatch(/Private|Mine/)
    })

    it('logs no name, tag, code or frame the thrown value could have made up', async () => {
        const forged = Object.assign(
            new Error('Private plans\n    at SecretProject (mcp-server-D7cSrZaR.js:1:12345)'),
            {
                code: 'Private',
                responseData: { error_tag: 'Private project', error_code: 'Private' },
            },
        )
        const renamed = Object.assign(new Error('boom'), { name: 'SecretProject' })

        const first = await loggedFailureOf({}, {}, forged)
        vi.restoreAllMocks()
        const second = await loggedFailureOf({}, {}, renamed)

        expect(first.logged.error).toEqual({ name: 'Error', at: expect.any(Array) })
        expect(first.logged.error.at?.[0]).toMatch(/mcp-helpers\.test\.ts:\d+:\d+/)
        expect(first.logged.error.at).toHaveLength(3)
        // V8 writes the stack when it's first read, so its header carries the new name.
        expect(second.logged.error).toEqual({ name: 'Error', at: expect.any(Array) })
        expect(first.printed + second.printed).not.toMatch(/Private|Secret/)
    })

    // V8 leaves the name out of the header when it's empty.
    it('reads no frames from a message when the name is empty', async () => {
        const forged = Object.assign(
            new Error('Private\n    at SecretProject (mcp-server-D7cSrZaR.js:1:12345)'),
            { name: '' },
        )

        const { logged, printed } = await loggedFailureOf({}, {}, forged)
        const frame = '\n    at SecretProject (mcp-server-D7cSrZaR.js:1:12345)'
        const noMessage = Object.assign(new Error(''), { name: '', stack: frame })
        const colon = Object.assign(new Error('ok'), { name: '', stack: `: ok${frame}` })

        expect(logged.error).toEqual({ name: 'Error' })
        expect(printed).not.toMatch(/Private|Secret/)
        expect(loggedFailure({}, {}, noMessage).error).toEqual({ name: 'Error' })
        expect(loggedFailure({}, {}, colon).error).toEqual({ name: 'Error' })
    })

    it('reads each field once and logs the value it read', async () => {
        const read = vi.fn().mockReturnValueOnce('ECONNRESET').mockReturnValue('Private')
        const error = Object.defineProperty(new Error('boom'), 'code', { get: read })

        const logged = loggedFailure({}, {}, error)

        expect(logged.error.code).toBe('ECONNRESET')
        expect(read).toHaveBeenCalledTimes(1)
    })

    it('keeps the name and code of a timeout, which Node keeps behind getters', async () => {
        const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError')

        expect(loggedFailure({}, {}, timeout).error).toEqual({
            name: 'TimeoutError',
            code: 23,
            at: expect.any(Array),
        })
    })

    it("keeps a validation error's frames", async () => {
        // Only a thrown one has frames; `safeParse` makes its error without them.
        const thrown = (() => {
            try {
                return z.string().parse(1)
            } catch (error) {
                return error
            }
        })()

        expect(loggedFailure({}, {}, thrown).error).toEqual({
            name: 'ZodError',
            at: expect.any(Array),
        })
    })

    it('keeps a tag only from the API or an activity refusal', async () => {
        const error = Object.assign(
            new Error('failed', { cause: { tag: 'PRIVATE_PROJECT', reason: 'Private' } }),
            { tag: 'PRIVATE_PROJECT' },
        )
        const logged = loggedFailure({}, {}, error).error

        expect(logged.tag).toBeUndefined()
        expect(logged.cause).toEqual({ name: 'object' })
    })

    it.each([
        ['an activity query', ActivityHistoryLimitError, 403, 'PREMIUM_ONLY', 32],
        ['project insights', ProjectInsightsUnavailableError, 403, 'FORBIDDEN', 1],
        ['an ID no type has', ObjectNotFoundError, 404, 'NOT_FOUND', 478],
    ])('keeps why the API refused %s', async (_, Refusal, status, tag, code) => {
        const apiError = Object.assign(new Error('Refused'), {
            name: 'TodoistRequestError',
            httpStatusCode: status,
            responseData: { error_tag: tag, error_code: code },
        })
        const refusal = new Refusal('Explained', apiError)

        const { logged } = await loggedFailureOf({}, {}, refusal)

        expect(logged.error).toMatchObject({
            name: Refusal.name,
            httpStatusCode: status,
            tag,
            code,
            cause: { name: 'TodoistRequestError', httpStatusCode: status, errorCode: code },
        })
    })

    it("keeps a Sync command's tag, code and retry delay", async () => {
        const failure = {
            error: 'Too many requests for Private',
            errorCode: 35,
            errorTag: 'LIMITS_REACHED',
            httpCode: 429,
            errorExtra: { retryAfter: 10, error_tag: 'PRIVATE_PROJECT', error_code: 7 },
        }
        const raw = new TodoistSyncError(failure, {
            syncStatus: { 'command-1': 'ok', 'command-2': failure },
            tempIdMapping: {},
        })
        // The server rewraps a failed command's status as a plain request error.
        const rewrapped = new TodoistRequestError(failure.error, 429, failure)
        const expected = {
            httpStatusCode: 429,
            tag: 'LIMITS_REACHED',
            errorCode: 35,
            retryAfter: 10,
        }

        expect(loggedFailure({}, {}, raw).error).toMatchObject({
            name: 'TodoistSyncError',
            ...expected,
        })
        expect(loggedFailure({}, {}, rewrapped).error).toMatchObject({
            name: 'TodoistRequestError',
            ...expected,
        })
        // A request error may carry its retry delay at the top of its response.
        const topLevel = new TodoistRequestError('Too many requests', 429, { retry_after: 60 })
        expect(loggedFailure({}, {}, topLevel).error.retryAfter).toBe(60)
    })

    it('keeps the codes of a network failure without its addresses', async () => {
        const refused = (address: string) =>
            Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: 'ECONNREFUSED' })
        const aggregate = new AggregateError(
            ['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4'].map(refused),
            'Private',
        )
        const failure = new TypeError('fetch failed', { cause: aggregate })

        const { logged, printed } = await loggedFailureOf({}, {}, failure)

        expect(logged.error.name).toBe('TypeError')
        expect(logged.error.cause?.name).toBe('AggregateError')
        expect(logged.error.cause?.errors?.map((inner) => inner.code)).toEqual([
            'ECONNREFUSED',
            'ECONNREFUSED',
            'ECONNREFUSED',
        ])
        expect(printed).not.toMatch(/10\.0\.0|Private/)
    })

    it('keeps a JSON-RPC code', async () => {
        const rpc = Object.assign(new Error('Invalid params'), { name: 'McpError', code: -32602 })

        const { logged } = await loggedFailureOf({}, {}, rpc)

        expect(logged.error).toMatchObject({ name: 'McpError', code: -32602 })
    })

    it('reads no frames from a stack whose header is not its own', async () => {
        const borrowed = Object.assign(new Error('boom'), {
            stack: 'Secret\n    at SecretProject (mcp-server-D7cSrZaR.js:1:12345)',
        })
        // A message cut short after its stack was written leaves the rest above the frames.
        const shortened = Object.assign(new Error('ok'), {
            stack: 'Error: ok\nPrivate\n    at SecretProject (mcp-server-D7cSrZaR.js:1:12345)',
        })

        // Only the SDK's errors borrow a stack whose header is a bare `Error`.
        const bare = Object.assign(new Error('boom'), {
            stack: 'Error\n    at SecretProject (mcp-server-D7cSrZaR.js:1:12345)',
        })
        const sdk = Object.assign(new TodoistRequestError('Private', 400), {
            stack: 'Error\n    at TaskClient.getTasks (task-client.js:59:58)',
        })
        const sync = Object.assign(
            new TodoistSyncError(
                {
                    error: 'Private',
                    errorCode: 35,
                    errorTag: 'LIMITS_REACHED',
                    httpCode: 429,
                    errorExtra: {},
                },
                { syncStatus: {}, tempIdMapping: {} },
            ),
            { stack: 'Error\n    at SyncClient.sync (sync-client.js:10:5)' },
        )

        expect(loggedFailure({}, {}, borrowed).error).toEqual({ name: 'Error' })
        expect(loggedFailure({}, {}, shortened).error).toEqual({ name: 'Error' })
        expect(loggedFailure({}, {}, bare).error).toEqual({ name: 'Error' })
        expect(loggedFailure({}, {}, sdk).error).toEqual({
            name: 'TodoistRequestError',
            httpStatusCode: 400,
            at: ['TaskClient.getTasks (task-client.js:59:58)'],
        })
        expect(loggedFailure({}, {}, sync).error.at).toEqual([
            'SyncClient.sync (sync-client.js:10:5)',
        ])
    })

    // The SDK gives its errors the stack of the call that made the request.
    it("reads the frames of a stack that doesn't repeat the message", async () => {
        const apiError = Object.assign(new Error('Private'), { name: 'TodoistRequestError' })
        apiError.stack = new Error().stack?.replace(/^Error: \n/, 'Error\n')

        const { logged, printed } = await loggedFailureOf({}, {}, apiError)

        expect(logged.error.at?.[0]).toMatch(/mcp-helpers\.test\.ts:\d+:\d+/)
        expect(printed).not.toMatch(/Private/)
    })

    /** Registers a tool that throws `error`, and calls it with console.error mocked by `log`. */
    async function callFailingTool(error: unknown, log: (...args: unknown[]) => void) {
        const { mock, server, client } = captureRegisterToolMock()
        const consoleError = vi.spyOn(console, 'error').mockImplementation(log)
        onTestFinished(() => consoleError.mockRestore())
        registerTools({
            tools: [
                buildToolFixture({
                    outputSchema: {},
                    execute: async () => {
                        throw error
                    },
                }),
            ],
            server,
            client,
        })
        const callback = mock.mock.calls[0]?.[2] as (
            args: Record<string, unknown>,
            context: unknown,
        ) => Promise<{ content: ContentBlock[] }>
        const result = await callback({}, {})
        return { consoleError, text: JSON.stringify(result.content) }
    }

    it('follows causes only three deep, even round a loop', async () => {
        const chain = (depth: number): Error =>
            depth === 0
                ? new RangeError('Private')
                : new Error('Private', { cause: chain(depth - 1) })
        const loop = new Error('Private')
        loop.cause = loop
        const depthOf = (logged: LoggedError | undefined): number =>
            logged?.cause ? 1 + depthOf(logged.cause) : 0

        expect(depthOf(loggedFailure({}, {}, chain(6)).error)).toBe(3)
        expect(depthOf(loggedFailure({}, {}, loop).error)).toBe(3)
    })

    it("returns the tool's own error when its failure can't be described", async () => {
        // Only the log reads `errors`; the client's error is formatted without it.
        const unreadable = Object.defineProperty(
            new AggregateError([], 'The original failure'),
            'errors',
            {
                get: () => {
                    throw new Error('Private getter')
                },
            },
        )

        const { consoleError, text } = await callFailingTool(unreadable, () => {})

        expect(text).toContain('The original failure')
        expect(consoleError).toHaveBeenCalledTimes(1)
        expect(consoleError).toHaveBeenCalledWith(
            'Error executing tool test-tool: the failure could not be logged',
        )
    })

    it("returns the tool's own error when nothing can be logged", async () => {
        const { text } = await callFailingTool(new Error('The original failure'), () => {
            throw new Error('stderr is closed')
        })

        expect(text).toContain('The original failure')
    })

    it("redacts an object with keys its schema doesn't declare", async () => {
        const { logged, printed } = await loggedFailureOf(
            { options: z.object({ limit: z.number() }) },
            { options: { limit: 5, 'Private plan': 1 } },
        )

        expect(logged.args).toEqual({ options: '[redacted]' })
        expect(printed).not.toMatch(/Private/)
    })

    it('keeps the user-text mark through a description and on a string', async () => {
        const { logged } = await loggedFailureOf(
            {
                content: TemplateContentSchema.describe('The content'),
                tasks: TemplateContentSchema.meta({ title: 'Tasks' }).refine(() => true),
                id: loggedAsUserText(z.string()),
                pin: loggedAsUserText(z.number()),
            },
            {
                content: { tasks: [{ id: 'SecretBudget2026' }] },
                tasks: { tasks: [{ id: 'SecretBudget2026' }] },
                id: '6X7rM8997g3RQmvh',
                pin: 1234,
            },
        )

        expect(logged.args).toEqual({
            content: '[redacted]',
            tasks: '[redacted]',
            id: '[redacted]',
            pin: '[redacted]',
        })
    })

    it('cuts off arguments nested deeper than any tool takes', async () => {
        const node: Record<string, unknown> = { description: 'Private' }
        node.child = node

        const { logged, printed } = await loggedFailureOf(
            { node: z.object({ child: z.object({}), description: z.string() }) },
            { node },
        )

        expect(printed).toContain("'[truncated]'")
        expect(printed).not.toMatch(/Private/)
        expect(logged.args).toBeDefined()
    })

    it("redacts the whole of a template's content, IDs included", async () => {
        const { logged } = await loggedFailureOf(
            { content: TemplateContentSchema.optional() },
            { content: { tasks: [{ id: 'SecretBudget2026', content: 'Plan' }] } },
        )

        expect(logged.args).toEqual({ content: '[redacted]' })
    })

    it("keeps a preprocessed enum's value and redacts a transform's object", async () => {
        const { logged, printed } = await loggedFailureOf(
            {
                color: ColorSchema,
                data: z.string().transform((text) => JSON.parse(text) as unknown),
                id: z.string().optional(),
            },
            // The ID is the caller's own, not one Todoist issued.
            { color: 'berry_red', data: { id: 'SecretBudget2026' } },
        )

        expect(logged.args).toEqual({ color: 'berry_red', data: '[redacted]' })
        expect(printed).not.toMatch(/Secret/)
    })

    it('logs only the status of a thrown non-error', async () => {
        const { logged, printed } = await loggedFailureOf(
            {},
            { searchText: 'Private search' },
            { httpStatusCode: 400, responseData: { error: 'No match for Private search' } },
        )

        expect(logged.error).toEqual({ name: 'object', httpStatusCode: 400 })
        expect(printed).not.toMatch(/Private/)
    })

    it('redacts arguments nested deeper than their schema is read', async () => {
        const { mock, server, client } = captureRegisterToolMock()
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

        registerTools({
            tools: [
                buildToolFixture({
                    parameters: { nested: TreeSchema },
                    outputSchema: {},
                    execute: async () => {
                        throw new Error('boom')
                    },
                }),
            ],
            server,
            client,
        })

        const callback = mock.mock.calls[0]?.[2] as (
            args: Record<string, unknown>,
            context: unknown,
        ) => Promise<unknown>

        let nested: Record<string, unknown> = { description: 'Secret detail' }
        for (let level = 0; level < 10_000; level++) {
            nested = { child: nested }
        }

        await callback({ nested }, {})

        const logged = consoleError.mock.calls[0]?.[1] as { args: unknown }
        expect(logged.args).toEqual({ nested: { child: '[redacted]' } })

        consoleError.mockRestore()
    })

    it("logs an error's structure, never its text", async () => {
        const thrown = Object.assign(
            new Error('"Ann" matches 2 people: Joanne Smith (ID u1), Ann Lee (ID u2).', {
                cause: new Error('Lookup of Ann failed'),
            }),
            { httpStatusCode: 409 },
        )
        const { logged, printed } = await loggedFailureOf({}, { responsibleUser: 'Ann' }, thrown)

        expect(logged.error).toEqual({
            name: 'Error',
            httpStatusCode: 409,
            at: expect.arrayContaining([expect.stringMatching(/mcp-helpers\.test\.ts:\d+:\d+/)]),
            cause: { name: 'Error', at: expect.any(Array) },
        })
        expect(printed).not.toMatch(/Ann|Joanne/)
    })

    it('applies centralized API formatting in MCP callback errors', async () => {
        const { mock, server, client } = captureRegisterToolMock()

        registerTools({
            tools: [
                buildToolFixture({
                    outputSchema: {},
                    execute: async () => {
                        throw {
                            httpStatusCode: 500,
                            responseData: {
                                error: 'Internal API failure',
                            },
                        }
                    },
                }),
            ],
            server,
            client,
        })

        expect(mock).toHaveBeenCalledTimes(1)

        const callback = mock.mock.calls[0]?.[2] as (
            args: Record<string, unknown>,
            context: unknown,
        ) => Promise<{
            content: Array<{ text: string }>
            isError: boolean
        }>

        const output = await callback({}, {})

        expect(output.isError).toBe(true)
        expect(output.content[0]?.text).toContain('Todoist API request failed (HTTP 500).')
        expect(output.content[0]?.text).toContain(
            'Try next: Todoist API may be temporarily unavailable. Retry shortly.',
        )
    })

    it('returns add-tasks dueString recovery guidance to the MCP caller', async () => {
        const { mock, server } = captureRegisterToolMock()
        const invalidDueString = Object.assign(new Error('HTTP 400: Bad Request'), {
            httpStatusCode: 400,
            responseData: { error: 'Invalid date format' },
        })
        const client = { sync: vi.fn(), getTasks: vi.fn() } as unknown as Mocked<TodoistApi>
        answerTaskCreates(client, vi.fn().mockRejectedValue(invalidDueString))

        registerTools({ tools: [addTasks], server, client })

        const callback = mock.mock.calls[0]?.[2] as (
            args: Record<string, unknown>,
            context: unknown,
        ) => Promise<{
            content: Array<{ text: string }>
            isError?: boolean
            structuredContent?: { failures?: Array<{ item: string; error: string }> }
        }>

        const output = await callback(
            {
                tasks: [
                    {
                        content: 'Lavendel abschneiden',
                        dueString: 'recurring every year on July 1',
                    },
                    {
                        content: 'Frauenmantel abschneiden',
                        dueString: 'recurring every year on July 1',
                    },
                ],
            },
            {},
        )

        // Every task failing is still a structured result, so each failure keeps its own
        // recovery guidance rather than being folded into one thrown error.
        expect(output.isError).toBeFalsy()
        expect(output.structuredContent?.failures?.map((failure) => failure.item)).toEqual([
            'Lavendel abschneiden',
            'Frauenmantel abschneiden',
        ])
        const text = output.structuredContent?.failures?.map((failure) => failure.error).join('\n')
        expect(text).toContain('`dueString` could not be parsed')
        expect(text).toContain('`every year on July 1`')
        expect(text).toContain("don't prefix it with `recurring`")
        expect(text).toContain('Change only `dueString` and retry.')
    })
})

describe('registerTools content ordering', () => {
    afterEach(() => {
        vi.unstubAllEnvs()
        vi.resetModules()
    })

    type InvokeArgs = {
        textContent?: string
        structuredContent?: Record<string, unknown>
        outputSchema: Record<string, unknown>
        contentItems?: ContentBlock[]
    }

    const taskListOutputSchema = {
        tasks: z.array(z.object({ id: z.string(), title: z.string() })),
        totalCount: z.number(),
    }

    async function invokeCallback({
        textContent,
        structuredContent,
        outputSchema,
        contentItems,
    }: InvokeArgs) {
        // resetModules() before the import so the freshly-stubbed env vars
        // are read at module evaluation.
        vi.resetModules()
        const { registerTools: registerToolsFresh } = await import('./mcp-helpers.js')
        const { mock, server, client } = captureRegisterToolMock()

        registerToolsFresh({
            tools: [
                buildToolFixture({
                    name: 'ordering-tool',
                    outputSchema,
                    execute: async () => ({ textContent, structuredContent, contentItems }),
                }),
            ],
            server,
            client,
        })

        const callback = mock.mock.calls[0]?.[2] as (
            args: Record<string, unknown>,
            context: unknown,
        ) => Promise<{
            content?: ContentBlock[]
            structuredContent?: Record<string, unknown>
        }>

        return callback({}, {})
    }

    it('puts stringified JSON first and human summary last ', async () => {
        vi.stubEnv('NODE_ENV', 'production')

        const structuredContent = { tasks: [{ id: '1', title: 'Buy milk' }], totalCount: 1 }
        const output = await invokeCallback({
            textContent: 'Tasks matching filter: 1.',
            structuredContent,
            outputSchema: taskListOutputSchema,
        })

        expect(output.structuredContent).toEqual(structuredContent)
        const content = output.content ?? []
        expect(content).toHaveLength(2)

        // content[0] is the stringified JSON — surfaces to clients that only
        // read the first block (e.g. OpenAI Responses API).
        const first = content[0] as { type: string; text: string }
        expect(first.type).toBe('text')
        expect(JSON.parse(first.text)).toEqual(structuredContent)

        // Last block is the prose summary.
        const last = content[content.length - 1] as { type: string; text: string }
        expect(last.text).toBe('Tasks matching filter: 1.')
    })

    it('keeps contentItems ahead of the JSON dup and summary ', async () => {
        vi.stubEnv('NODE_ENV', 'production')

        const structuredContent = { fileName: 'attachment.png' }
        const image: ContentBlock = {
            type: 'image',
            data: 'base64data',
            mimeType: 'image/png',
        }

        const output = await invokeCallback({
            textContent: 'Attachment: attachment.png',
            structuredContent,
            outputSchema: { fileName: z.string() },
            contentItems: [image],
        })

        const content = output.content ?? []
        expect(content).toHaveLength(3)

        // Order: tool-authored contentItem first, then JSON dup, then prose summary.
        expect(content[0]).toEqual(image)
        const json = content[1] as { type: string; text: string }
        expect(json.type).toBe('text')
        expect(JSON.parse(json.text)).toEqual(structuredContent)
        const summary = content[2] as { type: string; text: string }
        expect(summary.text).toBe('Attachment: attachment.png')
    })

    it.each([
        { NODE_ENV: 'production', USE_STRUCTURED_CONTENT: 'true' },
        { NODE_ENV: 'production', USE_STRUCTURED_CONTENT: undefined },
        { NODE_ENV: 'test', USE_STRUCTURED_CONTENT: undefined },
    ])('sends a structured-only result as one JSON text block (%o)', async (env) => {
        // Cursor drops a result whose content is empty, and the MCP spec asks for the JSON in
        // a text block alongside structuredContent, so no setting may leave content empty.
        // USE_STRUCTURED_CONTENT=true once did, and deployments may still set it.
        onTestFinished(() => {
            vi.unstubAllEnvs()
        })
        vi.stubEnv('NODE_ENV', env.NODE_ENV)
        vi.stubEnv('USE_STRUCTURED_CONTENT', env.USE_STRUCTURED_CONTENT)

        const structuredContent = { tasks: [{ id: '1', title: 'Buy milk' }], totalCount: 1 }
        const output = await invokeCallback({
            structuredContent,
            outputSchema: taskListOutputSchema,
        })

        expect(output.structuredContent).toEqual(structuredContent)
        expect(output.content).toEqual([{ type: 'text', text: JSON.stringify(structuredContent) }])
    })
})
