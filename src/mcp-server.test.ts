import { readFileSync } from 'node:fs'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server'
import { type ColorKey, TodoistApi, TodoistRequestError } from '@todoist/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type Features, getMcpServer } from './mcp-server.js'
import { ApiLimits } from './utils/constants.js'
import {
    createMockApiResponse,
    createMockDue,
    createMockProject,
    createMockSection,
    createMockTask,
    createMockTemplate,
    createMockUser,
} from './utils/test-helpers.js'

// Claude Code cuts server instructions, and the description of any tool it loads upfront, at this
// many characters, and the model sees only the text before the cut:
// https://code.claude.com/docs/en/mcp#scale-with-mcp-tool-search
const CLAUDE_CODE_DESCRIPTION_LIMIT = 4_096

/**
 * Connects `client` to a fresh server, hands it to `use`, and closes both once `use` settles.
 */
async function withClient<T>(
    use: (client: Client) => Promise<T>,
    client = new Client({ name: 'mcp-server-test', version: '1.0.0' }),
    features: Features = [],
): Promise<T> {
    const server = getMcpServer({ token: 'test-token', features })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    try {
        return await use(client)
    } finally {
        await client.close()
        await server.close()
    }
}

function readServerCatalogue() {
    return withClient(async (client) => {
        const [{ prompts }, { tools }] = await Promise.all([
            client.listPrompts(),
            client.listTools(),
        ])
        return {
            promptNames: prompts.map((prompt) => prompt.name),
            tools,
            instructions: client.getInstructions() ?? '',
        }
    })
}

describe('server instructions', () => {
    // Some clients only ever call tools; Gemini Connected Apps never invoke MCP prompts. An
    // instruction that routes the model to a prompt leaves it planning around a step it cannot
    // take, so routing guidance has to name tools.
    it('should not route the model to an MCP prompt', async () => {
        const { promptNames, instructions } = await readServerCatalogue()

        expect(promptNames).toEqual(['productivity-analysis'])
        expect(promptNames.filter((name) => instructions.includes(name))).toEqual([])
    })

    // Past the limit the end of the instructions is silently dropped, along with whatever
    // guidance happened to sit there.
    it("should fit within Claude Code's instructions limit", async () => {
        const { instructions } = await readServerCatalogue()

        expect(instructions.length).toBeGreaterThan(0)
        expect(instructions.length).toBeLessThanOrEqual(CLAUDE_CODE_DESCRIPTION_LIMIT)
    })

    it('should not promote other MCP servers', async () => {
        const { instructions } = await readServerCatalogue()

        expect(instructions).not.toMatch(
            /other Todoist apps|Todoist Automations|\bComms\b|https?:\/\/|\bMCP servers?\b/i,
        )
    })

    it('should scope name and email lookup to Todoist project collaborators', async () => {
        const { instructions, tools } = await readServerCatalogue()
        const tool = tools.find(({ name }) => name === 'find-project-collaborators')
        const lookup = instructions
            .split('\n')
            .find(
                (line) =>
                    line.includes('find-project-collaborators') && line.includes('searchTerm'),
            )

        expect(lookup).toMatch(/Todoist project collaborators?/i)
        expect(lookup).toMatch(/outside those projects/i)
        expect(tool?.description).toMatch(/share Todoist projects/i)
        expect(tool?.inputSchema.properties?.searchTerm).toMatchObject({
            description: expect.stringMatching(/Todoist project collaborators/i),
        })
    })
})

describe('tool descriptions', () => {
    it("should each fit within Claude Code's upfront description limit", async () => {
        const { tools } = await readServerCatalogue()

        const tooLong = tools
            .filter((tool) => (tool.description ?? '').length > CLAUDE_CODE_DESCRIPTION_LIMIT)
            .map((tool) => `${tool.name} (${tool.description?.length})`)

        expect(tooLong).toEqual([])
    })
})

describe('productivity-analysis prompt', () => {
    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
    })

    // The prompt needs the user's timezone to know which day is today, so the server has to
    // hand it the Todoist client.
    it("should date the analysis on the user's calendar", async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(new Date('2026-11-25T02:00:00Z')) // 8 PM Nov 24 in Chicago
        vi.spyOn(TodoistApi.prototype, 'getUser').mockResolvedValue(
            createMockUser({
                tzInfo: {
                    timezone: 'America/Chicago',
                    gmtString: '-06:00',
                    hours: -6,
                    minutes: 0,
                    isDst: 0,
                },
            }),
        )

        const result = await withClient((client) =>
            client.getPrompt({ name: 'productivity-analysis', arguments: { period: 'today' } }),
        )
        const content = result.messages[0]?.content

        expect(content?.type === 'text' ? content.text : '').toContain('(2026-11-24 to 2026-11-24)')
    })
})

describe('server info', () => {
    // Directories show the icon beside the server's name and want a vector or at least 128px.
    // The icon is the plugin's own, served from this repository, so moving it breaks the link.
    it('should advertise a high-resolution icon that this repository serves', async () => {
        const { icons } = (await withClient(async (client) => client.getServerVersion())) ?? {}
        const repoPrefix =
            'https://raw.githubusercontent.com/todoist/todoist-mcp/32d4a743847808ce93536124a87719020d81c8b2/'

        expect(icons).toEqual([
            {
                src: `${repoPrefix}plugins/todoist/.claude-plugin/icon.png`,
                mimeType: 'image/png',
                sizes: ['512x512'],
            },
        ])
        const iconPath = icons?.[0]?.src.slice(repoPrefix.length) ?? ''
        const png = readFileSync(new URL(`../${iconPath}`, import.meta.url))
        // A PNG's IHDR chunk holds its width and height at bytes 16 and 20.
        expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([512, 512])
    })

    // The description tells the people using a client what the server is for, in a server list
    // or a connector directory, before any tool is listed or called.
    it('should describe what the server does', async () => {
        const serverVersion = await withClient(async (client) => client.getServerVersion())

        expect(serverVersion).toEqual(
            expect.objectContaining({
                name: 'todoist-mcp-server',
                title: 'Todoist',
                websiteUrl: 'https://github.com/todoist/todoist-mcp',
                description:
                    'The official Todoist MCP server. Add, update, schedule, complete and search tasks, with priorities, due dates, deadlines, durations, labels and assignees. Organise projects, sections and folders, personal or in a workspace. Add, edit and read comments and view their attachments, and manage labels, saved filters, reminders and templates. Find collaborators, check or set your status, and review activity, project health and productivity stats.',
            }),
        )
    })
})

describe('change notifications', () => {
    /** A 2026-07-28 request, with the envelope these clients send on every request. */
    function modernRequest(method: string, params: Record<string, unknown> = {}) {
        return new Request('http://localhost/mcp', {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                'mcp-protocol-version': '2026-07-28',
                'mcp-method': method,
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method,
                params: {
                    ...params,
                    _meta: {
                        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                        'io.modelcontextprotocol/clientInfo': {
                            name: 'mcp-server-test',
                            version: '1.0.0',
                        },
                        'io.modelcontextprotocol/clientCapabilities': {},
                    },
                },
            }),
        })
    }

    function sseMessages(text: string) {
        return text
            .split('\n')
            .filter((line) => line.startsWith('data: '))
            .map((line) => JSON.parse(line.slice('data: '.length)))
    }

    /**
     * Listens for a change to any list and reads the stream's first event, the acknowledgement,
     * leaving the stream open. `readToEnd` reads on until it closes and returns every message.
     */
    async function listen(handler: McpHttpHandler) {
        const response = await handler.fetch(
            modernRequest('subscriptions/listen', {
                notifications: {
                    toolsListChanged: true,
                    promptsListChanged: true,
                    resourcesListChanged: true,
                },
            }),
        )
        expect(response.status).toBe(200)
        const reader = response.body?.getReader()
        if (!reader) {
            throw new Error('The listen was answered without a stream')
        }
        const decoder = new TextDecoder()
        let text = ''
        const read = async () => {
            const chunk = await reader.read()
            text += decoder.decode(chunk.value, { stream: !chunk.done })
            return !chunk.done
        }
        while (!text.includes('\n\n') && (await read())) {}
        const [ack] = sseMessages(text.slice(0, text.indexOf('\n\n')))
        const readToEnd = async () => {
            while (await read()) {}
            return sseMessages(text)
        }
        return { ack, reader, readToEnd }
    }

    async function advertisedCapabilities(options: { listChanged?: boolean }) {
        const handler = createMcpHandler(() => getMcpServer({ token: 'test-token', ...options }))
        try {
            const response = await handler.fetch(modernRequest('server/discover'))
            const text = await response.text()
            const [message] = text.startsWith('{') ? [JSON.parse(text)] : sseMessages(text)
            return message.result.capabilities
        } finally {
            await handler.close()
        }
    }

    // Pinned whole: a listen is acknowledged only for what the client asked about, so it can't
    // show anything else the server advertises.
    it('should advertise the lists as fixed only when told to', async () => {
        const extensions = { 'io.modelcontextprotocol/skills': {} }

        expect(await advertisedCapabilities({})).toEqual({
            tools: { listChanged: true },
            prompts: { listChanged: true },
            resources: { listChanged: true },
            extensions,
        })
        expect(await advertisedCapabilities({ listChanged: false })).toEqual({
            tools: { listChanged: false },
            prompts: { listChanged: false },
            resources: { listChanged: false },
            extensions,
        })
    })

    // This server never sends a change notification, so a stream held open for one only ties up
    // a connection until the client gives up on it.
    it('should end a listen stream at once when the lists are advertised as fixed', async () => {
        const handler = createMcpHandler(() =>
            getMcpServer({ token: 'test-token', listChanged: false }),
        )
        try {
            const { ack, readToEnd } = await listen(handler)
            expect(ack.params.notifications).toEqual({})

            expect(await readToEnd()).toEqual([
                expect.objectContaining({ method: 'notifications/subscriptions/acknowledged' }),
                expect.objectContaining({
                    result: expect.objectContaining({ resultType: 'complete' }),
                }),
            ])
        } finally {
            await handler.close()
        }
    })

    it('should offer a change to any list by default', async () => {
        const handler = createMcpHandler(() => getMcpServer({ token: 'test-token' }))
        try {
            const { ack, reader } = await listen(handler)
            await reader.cancel()

            expect(ack.params.notifications).toEqual({
                toolsListChanged: true,
                promptsListChanged: true,
                resourcesListChanged: true,
            })
        } finally {
            await handler.close()
        }
    })
})

// Clients that declare form elicitation don't reliably put the question to the user: headless and
// SDK-hosted Claude Code answers `cancel` at once, other clients never answer, and an unattended run
// has nobody to ask. So no tool asks, and a write goes through as it does for a client that cannot
// ask: https://github.com/todoist/todoist-mcp/issues/822
describe('irreversible writes over MCP', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    /**
     * Calls a tool over MCP with a client that cancels every question it is asked, as headless
     * Claude Code does, or that declares no elicitation at all. Returns the questions it was asked.
     */
    async function callAnswering(
        answer: 'cancel' | 'cannot ask',
        name: string,
        args: Record<string, unknown>,
    ) {
        const questions: string[] = []
        const client = new Client(
            { name: 'mcp-server-test', version: '1.0.0' },
            answer === 'cannot ask' ? {} : { capabilities: { elicitation: {} } },
        )
        if (answer === 'cancel') {
            client.setRequestHandler('elicitation/create', async (request) => {
                questions.push(request.params.message)
                return { action: 'cancel' }
            })
        }
        const result = await withClient(
            (connected) => connected.callTool({ name, arguments: args }),
            client,
        )
        return { questions, structuredContent: result.structuredContent }
    }

    it.each(['cancel', 'cannot ask'] as const)(
        'should delete without asking when the client answers %s',
        async (answer) => {
            // Only the question names the task, so nothing should look it up.
            const getTask = vi
                .spyOn(TodoistApi.prototype, 'getTask')
                .mockResolvedValue(createMockTask({ content: 'Buy milk' }))
            const deleteTask = vi.spyOn(TodoistApi.prototype, 'deleteTask').mockResolvedValue(true)

            const { questions, structuredContent } = await callAnswering(answer, 'delete-object', {
                type: 'task',
                id: '8485093748',
            })

            expect(questions).toEqual([])
            expect(getTask).not.toHaveBeenCalled()
            expect(deleteTask).toHaveBeenCalledWith('8485093748')
            expect(structuredContent).toEqual({
                deletedEntity: { type: 'task', id: '8485093748' },
                success: true,
            })
        },
    )

    it('should import without asking when the client cancels every question', async () => {
        // Only the question names the project and the template, so nothing should look them up.
        const getProject = vi
            .spyOn(TodoistApi.prototype, 'getProject')
            .mockResolvedValue(createMockProject({ id: '6Jf8VQXxpwv56VQ7', name: 'Q3 Plan' }))
        const getTemplate = vi
            .spyOn(TodoistApi.prototype, 'getTemplate')
            .mockResolvedValue(createMockTemplate({ name: 'Product launch' }))
        const importTemplate = vi
            .spyOn(TodoistApi.prototype, 'importTemplateFromId')
            .mockResolvedValue({
                status: 'ok',
                templateType: 'project',
                projects: [],
                sections: [],
                tasks: [],
                comments: [],
            })

        const { questions, structuredContent } = await callAnswering(
            'cancel',
            'import-into-project',
            { projectId: '6Jf8VQXxpwv56VQ7', templateId: 'product-launch' },
        )

        expect(questions).toEqual([])
        expect(getProject).not.toHaveBeenCalled()
        expect(getTemplate).not.toHaveBeenCalled()
        expect(importTemplate).toHaveBeenCalledWith({
            projectId: '6Jf8VQXxpwv56VQ7',
            templateId: 'product-launch',
            locale: undefined,
        })
        expect(structuredContent).toEqual({ sections: [], tasks: [], comments: [], totalCount: 0 })
    })
})

describe('tool results over MCP', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    // OpenAI's search and fetch read the result from a single text item holding it as JSON.
    it.each([
        ['search', { query: 'milk' }],
        ['fetch', { id: 'task:1' }],
    ])('should send the %s result as one JSON text block', async (name, args) => {
        const task = createMockTask({ id: '1', content: 'Buy milk' })
        vi.spyOn(TodoistApi.prototype, 'getTasksByFilter').mockResolvedValue({
            results: [task],
            nextCursor: null,
        })
        vi.spyOn(TodoistApi.prototype, 'searchProjects').mockResolvedValue(
            createMockApiResponse([]),
        )
        vi.spyOn(TodoistApi.prototype, 'getTask').mockResolvedValue(task)

        const result = await withClient(async (client) => {
            await client.listTools()
            return client.callTool({ name, arguments: args })
        })

        expect(result.isError).toBeFalsy()
        expect(result.content).toEqual([
            { type: 'text', text: JSON.stringify(result.structuredContent) },
        ])
    })

    it.each([
        { name: 'update-tasks', changes: { description: 'Saved description' } },
        { name: 'reschedule-tasks', changes: { date: '2026-12-31T10:00:00' } },
    ])('sends $name duration warnings in both MCP result forms', async ({ name, changes }) => {
        const stored = createMockTask({
            id: 'duration-task',
            description: 'Saved description',
            due: createMockDue('2026-12-31T10:00:00'),
            duration: { amount: 60, unit: 'minute' },
        })
        vi.spyOn(TodoistApi.prototype, 'updateTask').mockResolvedValue(stored)
        vi.spyOn(TodoistApi.prototype, 'getTask').mockResolvedValue(stored)
        vi.spyOn(TodoistApi.prototype, 'sync').mockImplementation(async ({ commands = [] }) => ({
            syncStatus: Object.fromEntries(commands.map(({ uuid }) => [uuid, 'ok' as const])),
        }))
        const getUser = vi.spyOn(TodoistApi.prototype, 'getUser').mockResolvedValue(createMockUser())

        const [warned, withoutDuration] = await withClient(async (client) => {
            const { tools } = await client.listTools()
            const advertised = tools.find((tool) => tool.name === name)?.outputSchema
            expect(advertised?.properties).toHaveProperty('notes')
            expect(advertised?.required ?? []).not.toContain('notes')
            const warned = await client.callTool({
                name,
                arguments: { tasks: [{ id: 'duration-task', ...changes, duration: '2h' }] },
            })
            const withoutDuration = await client.callTool({
                name,
                arguments: { tasks: [{ id: 'duration-task', ...changes }] },
            })
            return [warned, withoutDuration] as const
        })

        expect(warned.isError).toBeFalsy()
        expect(warned.structuredContent).toMatchObject({
            tasks: [{ id: 'duration-task', duration: '1h' }],
            failures: [],
            notes: [expect.stringContaining('Task durations require Todoist Pro or Business')],
        })
        expect(warned.content).toEqual([
            { type: 'text', text: JSON.stringify(warned.structuredContent) },
        ])
        expect(withoutDuration.isError).toBeFalsy()
        expect(withoutDuration.structuredContent).not.toHaveProperty('notes')
        expect(getUser).toHaveBeenCalledTimes(1)
    })

    it('sends section archive states after the JSON accepted by clients with cached schemas', async () => {
        vi.spyOn(TodoistApi.prototype, 'archiveSection').mockResolvedValue(
            createMockSection({ id: 's1', name: 'First', isArchived: true }),
        )
        vi.spyOn(TodoistApi.prototype, 'unarchiveSection').mockResolvedValue(
            createMockSection({ id: 's2', name: 'Second', isArchived: false }),
        )
        vi.spyOn(TodoistApi.prototype, 'updateSection').mockResolvedValue(
            createMockSection({ id: 's3', name: 'Renamed' }),
        )

        const result = await withClient(async (client) => {
            await client.listTools()
            return client.callTool({
                name: 'update-sections',
                arguments: {
                    sections: [
                        { id: 's1', isArchived: true },
                        { id: 's2', isArchived: false },
                        { id: 's3', name: 'Renamed' },
                    ],
                },
            })
        })

        expect(result.isError).toBeFalsy()
        // The last patch release allowed only id, name, sectionOrder and description per section.
        expect(result.structuredContent).toEqual({
            sections: [
                { id: 's1', name: 'First', sectionOrder: 1 },
                { id: 's2', name: 'Second', sectionOrder: 1 },
                { id: 's3', name: 'Renamed', sectionOrder: 1 },
            ],
            updatedSectionIds: ['s1', 's2', 's3'],
            failures: [],
            appliedOperations: { updateCount: 3, failureCount: 0 },
        })
        expect(result.content).toEqual([
            { type: 'text', text: JSON.stringify(result.structuredContent) },
            { type: 'text', text: 'Section s1 is archived. Section s2 is active.' },
        ])
    })

    // A host counts these apart from failures: the call was refused for its pace, not broken.
    it.each([
        ['fetch-object', 'getTask', { id: 'task:6X7rM8997g3RQmvh' }],
        ['find-comments', 'getComments', { taskId: '6X7rM8997g3RQmvh' }],
    ] as const)(
        'should mark a rate-limited %s call as rate_limited',
        async (name, method, args) => {
            vi.spyOn(TodoistApi.prototype, method).mockRejectedValue(
                new TodoistRequestError('Too many requests', 429, {
                    error_tag: 'LIMITS_REACHED',
                    error_extra: { retry_after: 30 },
                }),
            )
            vi.spyOn(console, 'error').mockImplementation(() => {})

            const result = await withClient((client) => client.callTool({ name, arguments: args }))

            expect(result.isError).toBe(true)
            expect(result._meta).toEqual({ 'com.todoist/error-kind': 'rate_limited' })
            // The client still gets the rate limit's advice, unchanged by the marker.
            expect(result.structuredContent).toBeUndefined()
            expect(result.content).toEqual([
                { type: 'text', text: expect.stringContaining('HTTP 429') },
            ])
            expect(JSON.stringify(result.content)).toContain('30 seconds')
        },
    )

    it('should send no error kind for an error that is not a rate limit', async () => {
        vi.spyOn(TodoistApi.prototype, 'getTask').mockRejectedValue(
            new TodoistRequestError('Task not found', 404, { error_tag: 'NOT_FOUND' }),
        )
        vi.spyOn(console, 'error').mockImplementation(() => {})

        const result = await withClient((client) =>
            client.callTool({
                name: 'fetch-object',
                arguments: { id: 'task:6X7rM8997g3RQmvh' },
            }),
        )

        expect(result.isError).toBe(true)
        expect(result._meta).toBeUndefined()
    })

    it('should cut a limit above the maximum to the maximum instead of rejecting the call', async () => {
        vi.spyOn(TodoistApi.prototype, 'getWorkspaces').mockResolvedValue([])
        const getProjects = vi
            .spyOn(TodoistApi.prototype, 'getProjects')
            .mockResolvedValue(createMockApiResponse([createMockProject({ id: 'work' })], 'next'))

        const result = await withClient((client) =>
            client.callTool({ name: 'find-projects', arguments: { limit: 1000 } }),
        )

        expect(result.isError).toBeFalsy()
        expect(getProjects).toHaveBeenCalledWith({ limit: ApiLimits.PROJECTS_MAX, cursor: null })
        expect(result.structuredContent).toMatchObject({ hasMore: true, nextCursor: 'next' })
    })

    // The API can send a colour the server doesn't know, and the advertised output schema lists
    // only the colours it does. A client that checks results against that schema would reject the
    // whole listing, so the server sends the project without its colour instead.
    it('should send a project with an unrecognised colour without the colour', async () => {
        vi.spyOn(TodoistApi.prototype, 'getWorkspaces').mockResolvedValue([])
        vi.spyOn(TodoistApi.prototype, 'getProjects').mockResolvedValue(
            createMockApiResponse([
                createMockProject({
                    id: 'inbox',
                    name: 'Inbox',
                    color: 'gray' as ColorKey,
                    inboxProject: true,
                }),
                createMockProject({ id: 'work', name: 'Work', color: 'blue' }),
            ]),
        )

        const result = await withClient(async (client) => {
            // The client checks a result against the tool's output schema only once it has listed it.
            await client.listTools()
            return client.callTool({ name: 'find-projects', arguments: {} })
        })

        expect(result.isError).toBeFalsy()
        const { projects } = result.structuredContent as {
            projects: Array<{ name: string; color?: string }>
        }
        expect(projects).toEqual([
            expect.not.objectContaining({ color: expect.anything() }),
            expect.objectContaining({ name: 'Work', color: 'blue' }),
        ])
        expect(projects[0]?.name).toBe('Inbox')
    })

    // strip_emails drops every `email` key from a collaborator tool's result. The SDK checks the
    // result against the advertised output schema and fails the whole call if it doesn't match.
    it('should return collaborators without their emails when the client hides emails', async () => {
        vi.spyOn(TodoistApi.prototype, 'getUser').mockResolvedValue(createMockUser({ id: 'me' }))
        vi.spyOn(TodoistApi.prototype, 'getProject').mockResolvedValue(
            createMockProject({ id: 'shared', name: 'Shared', isShared: true }),
        )
        vi.spyOn(TodoistApi.prototype, 'getProjectCollaborators').mockResolvedValue({
            results: [{ id: '1', name: 'Ada Lovelace', email: 'ada@example.com' }],
            nextCursor: null,
        })

        const result = await withClient(
            async (client) => {
                await client.listTools()
                return client.callTool({
                    name: 'find-project-collaborators',
                    arguments: { projectId: 'shared' },
                })
            },
            undefined,
            [{ name: 'strip_emails' }],
        )

        expect(result.isError).toBeFalsy()
        expect(result.structuredContent).toEqual(
            expect.objectContaining({ collaborators: [{ id: '1', name: 'Ada Lovelace' }] }),
        )
        expect(JSON.stringify(result.content)).not.toContain('ada@example.com')
    })

    // Called with no arguments, the tool echoes an empty filter object, which the server's
    // sanitiser drops; the schema required it, so the call used to fail output validation.
    it('should search every collaborator when called with no arguments', async () => {
        vi.spyOn(TodoistApi.prototype, 'getUser').mockResolvedValue(
            createMockUser({ id: 'me', fullName: 'Me Myself' }),
        )
        vi.spyOn(TodoistApi.prototype, 'getProjects').mockResolvedValue(createMockApiResponse([]))

        const result = await withClient(async (client) => {
            await client.listTools()
            return client.callTool({ name: 'find-project-collaborators', arguments: {} })
        })

        expect(result.isError).toBeFalsy()
        expect(result.structuredContent).toEqual(
            expect.objectContaining({ collaborators: [expect.objectContaining({ id: 'me' })] }),
        )
    })
})
