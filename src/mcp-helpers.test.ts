import { inspect } from 'node:util'
import type { ContentBlock, StandardSchemaWithJSON } from '@modelcontextprotocol/server'
import type { TodoistApi } from '@todoist/sdk'
import { afterEach, describe, expect, it, type Mocked, onTestFinished, vi } from 'vitest'
import { z } from 'zod'
import { registerTools, stripEmailsFromObject, stripEmailsFromText } from './mcp-helpers.js'
import { addTasks } from './tools/add-tasks.js'
import { CollaboratorSchema } from './utils/output-schemas.js'
import { answerTaskCreates } from './utils/test-helpers.js'

type RegisterToolsArgs = Parameters<typeof registerTools>[0]
type ToolFixture = RegisterToolsArgs['tools'][number]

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
                error: Error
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
                searchText: z.string().optional(),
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
                projectIds: ['6X7rfEVP8hvv25ZQ', 'project:8485093748', 'inbox'],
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
            projectIds: ['6X7rfEVP8hvv25ZQ', 'project:8485093748', '[redacted]'],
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

    it('removes the arguments an error repeats from everything it logs', async () => {
        const echo = Object.assign(new Error('Invalid filter query: #Private & today'), {
            responseData: { error: 'Invalid query #Private', httpCode: 400 },
        })
        const { logged, printed } = await loggedFailureOf({}, { filter: '#Private & today' }, echo)

        expect(logged.error.message).toBe('Invalid filter query: #[redacted] & [redacted]')
        expect(logged.error).toMatchObject({
            responseData: { error: 'Invalid query #[redacted]', httpCode: 400 },
        })
        expect(logged.error.stack?.split('\n')[0]).toBe(
            'Error: Invalid filter query: #[redacted] & [redacted]',
        )
        expect(printed).not.toMatch(/Private/)
    })

    it('redacts the arguments a thrown non-error repeats', async () => {
        const { printed } = await loggedFailureOf(
            {},
            { searchText: 'Private search' },
            { httpStatusCode: 400, responseData: { error: 'No match for Private search' } },
        )

        expect(printed).toContain('httpStatusCode: 400')
        expect(printed).not.toMatch(/Private/)
    })

    it('cuts off arguments nested deeper than any tool takes', async () => {
        const { mock, server, client } = captureRegisterToolMock()
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

        registerTools({
            tools: [
                buildToolFixture({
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

        const loggedArgs = JSON.stringify(consoleError.mock.calls[0]?.[1])
        expect(loggedArgs).toContain('"[truncated]"')
        expect(loggedArgs).not.toContain('Secret detail')

        consoleError.mockRestore()
    })

    it('keeps quoted text in a thrown error out of error logs', async () => {
        const { mock, server, client } = captureRegisterToolMock()
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
        const thrown = Object.assign(
            new Error('"Ann" matches 2 people: "Joanne Smith" (ID u1), "Ann Lee" (ID u2).', {
                cause: new Error('Lookup of "Ann" failed'),
            }),
            { httpStatusCode: 409 },
        )

        registerTools({
            tools: [
                buildToolFixture({
                    outputSchema: {},
                    execute: async () => {
                        throw thrown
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

        await callback({ responsibleUser: 'Ann' }, {})

        const logged = consoleError.mock.calls[0]?.[1] as { error: Error }
        expect(logged.error).toMatchObject({
            message: '"[redacted]" matches 2 people: "[redacted]" (ID u1), "[redacted]" (ID u2).',
            httpStatusCode: 409,
            cause: { message: 'Lookup of "[redacted]" failed' },
        })
        // The stack is the thrown error's own, so it still points at where it was thrown.
        const [, throwSite] = thrown.stack?.split('\n') ?? []
        expect(logged.error.stack?.split('\n').slice(0, 2)).toEqual([
            'Error: "[redacted]" matches 2 people: "[redacted]" (ID u1), "[redacted]" (ID u2).',
            throwSite,
        ])
        expect(inspect(consoleError.mock.calls[0])).not.toMatch(/Joanne Smith|Ann Lee|"Ann"/)

        consoleError.mockRestore()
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
