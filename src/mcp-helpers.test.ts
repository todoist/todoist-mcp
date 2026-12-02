import { inspect } from 'node:util'
import type {
    CallToolResult,
    ContentBlock,
    InputRequiredResult,
    ServerContext,
    StandardSchemaWithJSON,
} from '@modelcontextprotocol/server'
import { subscribeToConfirmations } from '@todoist/mcp-core/host'
import type { TodoistApi } from '@todoist/sdk'
import { afterEach, describe, expect, it, type Mocked, vi } from 'vitest'
import { z } from 'zod'
import { registerTools, stripEmailsFromObject, stripEmailsFromText } from './mcp-helpers.js'
import { addTasks } from './tools/add-tasks.js'
import { deleteObject } from './tools/delete-object.js'
import { TODOIST_MCP_VERSION } from './usage-tracking.js'
import { answerTaskCreates, createMockProject, createMockTask } from './utils/test-helpers.js'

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
    const collaboratorResult = {
        textContent: '• Ada (ada@example.com) - ID: 1',
        structuredContent: { collaborators: [{ id: '1', name: 'Ada', email: 'ada@example.com' }] },
    }

    async function callWith(toolName: string, features: RegisterToolsArgs['features']) {
        const { mock, server, client } = captureRegisterToolMock()
        registerTools({
            tools: [
                buildToolFixture({
                    name: toolName,
                    outputSchema: {},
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
            content: [{ type: 'text', text: '• Ada - ID: 1' }],
            structuredContent: { collaborators: [{ id: '1', name: 'Ada' }] },
        })
    })

    it('leaves tools outside the email list alone when the feature is on', async () => {
        expect(await callWith('find-tasks', [{ name: 'strip_emails' }])).toEqual({
            content: [{ type: 'text', text: '• Ada (ada@example.com) - ID: 1' }],
            structuredContent: collaboratorResult.structuredContent,
        })
    })

    it('decides per tool when one call registers several', async () => {
        const { mock, server, client } = captureRegisterToolMock()
        registerTools({
            tools: ['find-tasks', 'find-project-collaborators'].map((name) =>
                buildToolFixture({
                    name,
                    outputSchema: {},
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
            content: [{ type: 'text', text: '• Ada (ada@example.com) - ID: 1' }],
            structuredContent: collaboratorResult.structuredContent,
        })
        expect(await collaborators?.({}, {})).toEqual({
            content: [{ type: 'text', text: '• Ada - ID: 1' }],
            structuredContent: { collaborators: [{ id: '1', name: 'Ada' }] },
        })
    })

    it('leaves collaborator tools alone when the feature is off', async () => {
        expect(await callWith('find-project-collaborators', [])).toEqual({
            content: [{ type: 'text', text: '• Ada (ada@example.com) - ID: 1' }],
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
                content: { tasks: [{ id: 't1', content: 'Private task' }] },
            },
            {},
        )

        const loggedArgs = consoleError.mock.calls[0]?.[1] as { args: Record<string, unknown> }
        expect(loggedArgs.args.file).toBe('[redacted]')
        expect(loggedArgs.args.csvFileContent).toBe('[redacted]')
        expect(loggedArgs.args.content).toBe('[redacted]')
        expect(loggedArgs.args.projectId).toBe('123')
        expect(JSON.stringify(loggedArgs)).not.toMatch(/Private (plans|CSV|task)/)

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
        const text = output.content.map((part) => part.text).join('\n')
        expect(text).toContain('Added tasks: 0/2 successful.')
        expect(text).toContain('`dueString` could not be parsed')
        expect(text).toContain('`every year on July 1`')
        expect(text).toContain("don't prefix it with `recurring`")
        expect(text).toContain('Change only `dueString` and retry.')
    })
})

describe('registerTools confirmation diagnostics', () => {
    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
    })

    type Callback = (
        args: Record<string, unknown>,
        context: ServerContext,
    ) => Promise<CallToolResult | InputRequiredResult>

    function contextFor(name: string, version: string, answer?: Record<string, unknown>) {
        const mcpReq: Partial<ServerContext['mcpReq']> = {
            envelope: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientInfo': { name, version },
                'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
            },
            ...(answer ? { inputResponses: { delete: answer } } : {}),
        }
        return { mcpReq } as ServerContext
    }

    function registerDelete(client: TodoistApi) {
        const { mock, server } = captureRegisterToolMock()
        registerTools({ tools: [deleteObject], server, client })
        return mock.mock.calls[0]?.[2] as Callback
    }

    it('reports one enriched settlement and host count across a retry', async () => {
        vi.useFakeTimers()
        const log = vi.spyOn(console, 'error').mockImplementation(() => {})
        const reports = vi.fn()
        const unsubscribe = subscribeToConfirmations(reports)
        const deleteTask = vi
            .fn()
            .mockRejectedValueOnce({ httpStatusCode: 503 })
            .mockResolvedValue(true)
        const invoke = registerDelete({ deleteTask } as unknown as TodoistApi)

        try {
            const pending = invoke(
                { type: 'task', id: 'PRIVATE_ENTITY_ID' },
                contextFor('Claude Code', '2.1.4', {
                    action: 'accept',
                    content: { confirm: true, private: 'PRIVATE_RESPONSE' },
                }),
            )
            await vi.runAllTimersAsync()
            expect(await pending).toMatchObject({
                structuredContent: {
                    deletedEntity: { type: 'task', id: 'PRIVATE_ENTITY_ID' },
                    success: true,
                },
            })
            expect(deleteTask).toHaveBeenCalledTimes(2)
            expect(deleteTask).toHaveBeenCalledWith('PRIVATE_ENTITY_ID')
            expect(log.mock.calls).toHaveLength(1)
            expect(JSON.parse(log.mock.calls[0]?.[0] as string)).toEqual({
                level: 'info',
                message: 'MCP tool confirmation settled',
                server: 'Todoist',
                tool: 'delete-object',
                outcome: 'confirmed',
                diagnostics: {
                    serverVersion: TODOIST_MCP_VERSION,
                    protocolEra: 'modern',
                    clientFamily: 'claude_code',
                    clientVersion: '2.1.4',
                    identitySource: 'envelope',
                    capability: 'form_explicit',
                    answerShape: 'accepted_true',
                },
            })
            expect(JSON.stringify(log.mock.calls)).not.toMatch(/PRIVATE|Claude Code/)
            expect(reports.mock.calls).toEqual([
                [{ server: 'Todoist', tool: 'delete-object', kind: 'settled', outcome: 'confirmed' }],
            ])
        } finally {
            unsubscribe()
        }
    })

    it('isolates simultaneous client identities during a project lookup', async () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {})
        let releaseProject: (project: ReturnType<typeof createMockProject>) => void = () => {}
        const project = new Promise<ReturnType<typeof createMockProject>>((resolve) => {
            releaseProject = resolve
        })
        const deleteProject = vi.fn().mockResolvedValue(true)
        const deleteTask = vi.fn()
        const invoke = registerDelete({
            getProject: vi.fn().mockReturnValue(project),
            deleteProject,
            deleteTask,
        } as unknown as TodoistApi)

        const first = invoke(
            { type: 'project', id: 'PRIVATE_PROJECT_ID' },
            contextFor('claude-code', '2.1.4', { action: 'accept', content: { confirm: true } }),
        )
        const second = await invoke(
            { type: 'task', id: 'PRIVATE_TASK_ID' },
            contextFor('claude-desktop', '1.0.123', { action: 'cancel' }),
        )
        releaseProject(createMockProject())

        expect(await first).toMatchObject({ structuredContent: { success: true } })
        expect(second).toMatchObject({ structuredContent: { success: false } })
        expect(deleteProject).toHaveBeenCalledWith('PRIVATE_PROJECT_ID')
        expect(deleteTask).not.toHaveBeenCalled()
        expect(
            log.mock.calls.map(([line]) => {
                const { outcome, diagnostics } = JSON.parse(line as string)
                const { clientFamily, clientVersion, answerShape } = diagnostics
                return { outcome, clientFamily, clientVersion, answerShape }
            }),
        ).toEqual([
            {
                outcome: 'declined',
                clientFamily: 'claude',
                clientVersion: '1.0.123',
                answerShape: 'explicit_cancel',
            },
            {
                outcome: 'confirmed',
                clientFamily: 'claude_code',
                clientVersion: '2.1.4',
                answerShape: 'accepted_true',
            },
        ])
    })

    it('preserves lookup and other-tool events without extra asks', async () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {})
        const { mock, server } = captureRegisterToolMock()
        const client = {
            getTask: vi.fn().mockRejectedValue(
                new AggregateError([
                    new Error('HTTP 503: lookup unavailable'),
                    new Error('Lookup of "PRIVATE_NAME" failed'),
                ]),
            ),
            deleteTask: vi.fn(),
        }
        registerTools({
            tools: [
                deleteObject,
                buildToolFixture({
                    name: 'other-confirming-tool',
                    execute: async (_args, _client, request) => {
                        const confirmation = await request?.confirm({
                            key: 'delete',
                            message: 'PRIVATE_QUESTION',
                        })
                        return confirmation?.status === 'asking'
                            ? confirmation.result
                            : { textContent: 'Not changed.' }
                    },
                }),
            ],
            server,
            client: client as unknown as TodoistApi,
        })
        const invokeDelete = mock.mock.calls[0]?.[2] as Callback
        const invokeOther = mock.mock.calls[1]?.[2] as Callback
        const context = contextFor('claude', '1.2.3')

        const reports = vi.fn()
        const unsubscribe = subscribeToConfirmations(reports)
        try {
            expect(await invokeDelete({ type: 'task', id: 'PRIVATE_ID' }, context)).toMatchObject({
                resultType: 'input_required',
                inputRequests: { delete: { method: 'elicitation/create' } },
            })
            expect(await invokeOther({}, context)).toMatchObject({ resultType: 'input_required' })
            await invokeOther({}, contextFor('claude', '1.2.3', { action: 'decline' }))
        } finally {
            unsubscribe()
        }
        expect(reports.mock.calls).toEqual([
            [{ server: 'Todoist', tool: 'delete-object', kind: 'lookup-failed', subject: 'task' }],
            [
                {
                    server: 'Todoist',
                    tool: 'other-confirming-tool',
                    kind: 'settled',
                    outcome: 'declined',
                },
            ],
        ])

        const events = log.mock.calls.map(([line]) => JSON.parse(line as string))
        expect(events).toHaveLength(3)
        expect(events[0]).toEqual({
            level: 'warn',
            message: 'MCP confirmation lookup failed',
            server: 'Todoist',
            tool: 'delete-object',
            subject: 'task',
            error: 'HTTP 503: lookup unavailable; Lookup of "[redacted]" failed',
        })
        expect(events[1]).toMatchObject({
            level: 'info',
            message: 'MCP tool confirmation requested',
            server: 'Todoist',
            tool: 'delete-object',
            diagnostics: { answerShape: 'missing_answer' },
        })
        expect(events[2]).toEqual({
            level: 'info',
            message: 'MCP tool confirmation settled',
            server: 'Todoist',
            tool: 'other-confirming-tool',
            outcome: 'declined',
        })
        expect(client.deleteTask).not.toHaveBeenCalled()
        expect(JSON.stringify(events)).not.toContain('PRIVATE')
    })

    it('preserves questions and refusals when logging throws', async () => {
        const log = vi
            .spyOn(console, 'error')
            .mockImplementation(() => {})
            .mockImplementationOnce(() => {
                throw new Error('Logger unavailable')
            })
        const deleteTask = vi.fn()
        const invoke = registerDelete({
            getTask: vi.fn().mockResolvedValue(createMockTask()),
            deleteTask,
        } as unknown as TodoistApi)
        const args = { type: 'task', id: 'PRIVATE_ID' }

        expect(await invoke(args, contextFor('claude', '1.2.3'))).toMatchObject({
            resultType: 'input_required',
            inputRequests: { delete: { method: 'elicitation/create' } },
        })
        log.mockImplementationOnce(() => {
            throw new Error('Logger unavailable')
        })
        expect(
            await invoke(args, contextFor('claude', '1.2.3', { action: 'decline' })),
        ).toMatchObject({ structuredContent: { success: false } })
        expect(deleteTask).not.toHaveBeenCalled()
        expect(JSON.parse(log.mock.calls.at(-1)?.[0] as string)).toMatchObject({
            message: 'MCP confirmation reporting failed',
            stage: 'onConfirmation',
        })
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
        contentItems?: ContentBlock[]
    }

    async function invokeCallback({ textContent, structuredContent, contentItems }: InvokeArgs) {
        // resetModules() before the import so the freshly-stubbed env vars
        // are read at module evaluation (the USE_STRUCTURED_CONTENT and
        // NODE_ENV checks both run at import time).
        vi.resetModules()
        const { registerTools: registerToolsFresh } = await import('./mcp-helpers.js')
        const { mock, server, client } = captureRegisterToolMock()

        registerToolsFresh({
            tools: [
                buildToolFixture({
                    name: 'ordering-tool',
                    outputSchema: {},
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

    it('puts stringified JSON first and human summary last in legacy content mode', async () => {
        // Simulate production default: USE_STRUCTURED_CONTENT unset, NODE_ENV != 'test'.
        vi.stubEnv('NODE_ENV', 'production')
        vi.stubEnv('USE_STRUCTURED_CONTENT', '')

        const structuredContent = { tasks: [{ id: '1', title: 'Buy milk' }], totalCount: 1 }
        const output = await invokeCallback({
            textContent: 'Tasks matching filter: 1.',
            structuredContent,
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

    it('keeps contentItems ahead of the JSON dup and summary in legacy content mode', async () => {
        // Same production-default env: USE_STRUCTURED_CONTENT off, not in test mode.
        vi.stubEnv('NODE_ENV', 'production')
        vi.stubEnv('USE_STRUCTURED_CONTENT', '')

        const structuredContent = { fileName: 'attachment.png' }
        const image: ContentBlock = {
            type: 'image',
            data: 'base64data',
            mimeType: 'image/png',
        }

        const output = await invokeCallback({
            textContent: 'Attachment: attachment.png',
            structuredContent,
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

    it('omits the JSON dup block when USE_STRUCTURED_CONTENT mode is on', async () => {
        // Stub NODE_ENV explicitly so the assertion exercises the env-flag
        // branch (USE_STRUCTURED_CONTENT='true') rather than relying on the
        // vitest default of NODE_ENV='test', which also enables the branch.
        vi.stubEnv('NODE_ENV', 'production')
        vi.stubEnv('USE_STRUCTURED_CONTENT', 'true')

        const structuredContent = { tasks: [], totalCount: 0 }
        const output = await invokeCallback({
            textContent: 'No tasks.',
            structuredContent,
        })

        expect(output.structuredContent).toEqual(structuredContent)
        const content = output.content ?? []
        expect(content).toHaveLength(1)
        const only = content[0] as { type: string; text: string }
        expect(only.text).toBe('No tasks.')
    })
})
