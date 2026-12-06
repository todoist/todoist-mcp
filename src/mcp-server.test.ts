import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { type ColorKey, TodoistApi } from '@todoist/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getMcpServer } from './mcp-server.js'
import {
    createMockApiResponse,
    createMockProject,
    createMockTask,
    createMockTemplate,
    createMockUser,
} from './utils/test-helpers.js'

// Claude Code cuts server instructions, and the description of any tool it loads upfront, at this
// many characters, and the model sees only the text before the cut:
// https://code.claude.com/docs/en/mcp#scale-with-mcp-tool-search
const CLAUDE_CODE_DESCRIPTION_LIMIT = 4_096

async function readServerCatalogue() {
    const server = getMcpServer({ token: 'test-token' })
    const client = new Client({ name: 'mcp-server-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    try {
        const [{ prompts }, { tools }] = await Promise.all([
            client.listPrompts(),
            client.listTools(),
        ])
        return {
            promptNames: prompts.map((prompt) => prompt.name),
            tools,
            instructions: client.getInstructions() ?? '',
        }
    } finally {
        await client.close()
        await server.close()
    }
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

    // A model with only this server connected otherwise tells the user the other apps have no MCP
    // support.
    it('should point to the MCP servers of the other Todoist apps', async () => {
        const { instructions } = await readServerCatalogue()

        expect(instructions.match(/https:\/\/ai\.todoist\.net\/mcp[\w/]*/g)).toEqual([
            'https://ai.todoist.net/mcp/automations',
            'https://ai.todoist.net/mcp/comms',
        ])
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

        const server = getMcpServer({ token: 'test-token' })
        const client = new Client({ name: 'mcp-server-test', version: '1.0.0' })
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
        try {
            const result = await client.getPrompt({
                name: 'productivity-analysis',
                arguments: { period: 'today' },
            })
            const content = result.messages[0]?.content

            expect(content?.type === 'text' ? content.text : '').toContain(
                '(2026-11-24 to 2026-11-24)',
            )
        } finally {
            await client.close()
            await server.close()
        }
    })
})

describe('server info', () => {
    // The description tells the people using a client what the server is for, in a server list
    // or a connector directory, before any tool is listed or called.
    it('should describe what the server does', async () => {
        const server = getMcpServer({ token: 'test-token' })
        const client = new Client({ name: 'mcp-server-test', version: '1.0.0' })
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
        try {
            expect(client.getServerVersion()).toEqual(
                expect.objectContaining({
                    name: 'todoist-mcp-server',
                    description:
                        'The official Todoist MCP server. Add, update, schedule, complete and search tasks, with priorities, due dates, deadlines, durations, labels and assignees. Organise projects, sections and folders, personal or in a workspace. Add, edit and read comments and view their attachments, and manage labels, saved filters, reminders and templates. Find collaborators, check or set your status, and review activity, project health and productivity stats.',
                }),
            )
        } finally {
            await client.close()
            await server.close()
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
        const server = getMcpServer({ token: 'test-token' })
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
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
        try {
            const result = await client.callTool({ name, arguments: args })
            return { questions, structuredContent: result.structuredContent }
        } finally {
            await client.close()
            await server.close()
        }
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

        const server = getMcpServer({ token: 'test-token' })
        const client = new Client({ name: 'mcp-server-test', version: '1.0.0' })
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
        try {
            // The client checks a result against the tool's output schema only once it has listed it.
            await client.listTools()
            const result = await client.callTool({ name: 'find-projects', arguments: {} })

            expect(result.isError).toBeFalsy()
            const { projects } = result.structuredContent as {
                projects: Array<{ name: string; color?: string }>
            }
            expect(projects).toEqual([
                expect.not.objectContaining({ color: expect.anything() }),
                expect.objectContaining({ name: 'Work', color: 'blue' }),
            ])
            expect(projects[0]?.name).toBe('Inbox')
        } finally {
            await client.close()
            await server.close()
        }
    })
})
