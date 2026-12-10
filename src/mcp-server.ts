import { McpServer } from '@modelcontextprotocol/server'
import type { McpServerOptions } from '@todoist/mcp-core/host'
import { registerTaskListApp } from './mcp-apps/resources.js'
import {
    FEATURE_NAMES,
    type Feature,
    type FeatureName,
    type Features,
    registerTools,
} from './mcp-helpers.js'
import { productivityAnalysis } from './prompts/productivity-analysis.js'
import { registerSkills } from './skills/skills.js'
import { registeredTools } from './tool-registry.js'
import { TODOIST_MCP_VERSION, createTodoistClient } from './usage-tracking.js'
import { CATALOGUE_CACHE_HINT } from './utils/constants.js'

export const instructions = `
## Todoist

**Never get these wrong**

- Move a task to another date or time with **reschedule-tasks**, never **update-tasks**; it also sets a duration, for time-blocking.
- Never send a task's current projectId, sectionId or parentId to **update-tasks**: it treats them as a move.
- Respect each batch tool's per-call limit. Per-item \`failures\` don't undo the rest: re-send only the failed items you can fix, never the whole batch.
- "@Ana" in a comment notifies nobody: name people in **add-comments** \`notifyUsers\`. Omit it for the default recipients, or pass \`["none"]\` for silence.
- A workspace project must be archived with **project-management** before **delete-object** can delete it.
- Set a duration of 24 hours or more only when asked: Todoist apps hide it.

**Finding things**

- "What did I complete?": **user-info** for the user's ID, then **find-activity** with objectType "task", eventType "completed", initiatorId, dateFrom and dateTo. **find-completed-tasks** answers a different question.
- A person's name or email to a user ID: **find-project-collaborators** with a searchTerm. Before assigning, call it again with the target projectId.
- Whether a task has subtasks: **fetch-object** with includeChildren.
- Filter tasks by label name. Label IDs are only for **delete-object** and **update-labels**.

**Templates**

Find one by name with **find-templates**. Start a project from it with **add-projects** and templateId, or add it to a project with **import-into-project**; neither can be undone. To edit one, read it with **fetch-object**, then send the full edited content to **update-template**.

**Other**

- If project health isStale, call **analyze-project-health** to refresh it.
- For a productivity review, call **get-productivity-stats**, then find completions as above.
- Todoist Automations (scheduled or triggered workflows; Pro and Business) and Comms (team chat) are separate MCP servers: https://ai.todoist.net/mcp/automations and https://ai.todoist.net/mcp/comms. Never say they have no MCP support.
`

/**
 * What the server does, sent with its name and version (`serverInfo`). The spec meant this for
 * people: clients show it in server lists and connector directories. Claude Code does not pass
 * it to the model, so anything the model needs to pick a tool belongs in `instructions`.
 */
const description =
    "The official Todoist MCP server: lets an agent work in a person's Todoist account. Add, update, schedule, complete and search tasks, with priorities, due dates, deadlines, durations, labels and assignees. Organise projects, sections and folders, personal or in a workspace. Add, edit and read comments and view their attachments, and manage labels, saved filters, reminders and templates. Find collaborators, check or set your status, and review activity, project health and productivity stats."

/**
 * Where clients and directories send people to learn about the server and set it up.
 */
const websiteUrl = 'https://github.com/todoist/todoist-mcp'

/**
 * The Todoist logo, 512px, shown beside the server's name in clients and directories. It is the
 * plugin icon in this repository, pinned to a commit so later changes to the file can't break it.
 * Some clients only show icons hosted on the server's own domain; a Todoist-hosted copy would reach those.
 */
const icons = [
    {
        src: 'https://raw.githubusercontent.com/todoist/todoist-mcp/32d4a743847808ce93536124a87719020d81c8b2/plugins/todoist/.claude-plugin/icon.png',
        mimeType: 'image/png',
        sizes: ['512x512'],
    },
]

/**
 * Create the MCP server.
 * @param token - The user's Todoist API token.
 * @param baseUrl - The base URL for the todoist API.
 * @param features - Features to enable for the server.
 * @returns the MCP server.
 */

function getMcpServer({
    token,
    baseUrl,
    features = [],
}: McpServerOptions & {
    features?: Features
}) {
    const server = new McpServer(
        {
            name: 'todoist-mcp-server',
            title: 'Todoist',
            version: TODOIST_MCP_VERSION,
            description,
            websiteUrl,
            icons,
        },
        {
            capabilities: {
                tools: { listChanged: true },
                prompts: { listChanged: true },
            },
            instructions,
            cacheHints: {
                'server/discover': CATALOGUE_CACHE_HINT,
                'tools/list': CATALOGUE_CACHE_HINT,
                'prompts/list': CATALOGUE_CACHE_HINT,
                'resources/list': CATALOGUE_CACHE_HINT,
                'resources/templates/list': CATALOGUE_CACHE_HINT,
            },
        },
    )

    const todoist = createTodoistClient(token, { baseUrl })

    /**
     * MCP Apps
     */
    registerTaskListApp(server)

    /**
     * Tools
     *
     * The surface is defined by `registeredTools`; see `tool-registry.ts`.
     */
    registerTools({ tools: registeredTools, server, client: todoist, features })

    /**
     * Skills
     *
     * Workflows a client loads only when a task calls for them; see `skills/skills.ts`.
     */
    registerSkills(server)

    /**
     * Prompts
     */
    server.registerPrompt(
        productivityAnalysis.name,
        {
            title: productivityAnalysis.title,
            description: productivityAnalysis.description,
            argsSchema: productivityAnalysis.argsSchema,
        },
        (args) => productivityAnalysis.callback(args, todoist),
    )

    return server
}

export { FEATURE_NAMES, type Feature, type FeatureName, type Features, getMcpServer }
