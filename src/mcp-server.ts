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

Manage Todoist: tasks (priorities, dates, durations, assignees, labels); projects, sections and folders, personal or in workspaces; comments and attachments, filters, reminders, templates, collaborators, user status, activity, overviews and productivity stats.

**Dates**

- To move a task to a different date or time use **reschedule-tasks**, never **update-tasks**. It also sets duration, for time-blocking. update-tasks replaces the whole due string, so it refuses a dueString on a recurring task unless replaceRecurrence is true.
- Never send a task's existing projectId, sectionId or parentId back to **update-tasks** — those fields are treated as a move.
- All dates respect the user's timezone.
- Todoist apps hide durations of 24 hours or more ("36h", "3d"): only set one when the user explicitly asks for it.

**Finding things**

- For "what did I complete?", call **user-info** for the asker's user ID, then **find-activity** with objectType="task", eventType="completed", initiatorId, and dateFrom/dateTo. Without initiatorId the answer covers every collaborator. find-activity reports completion events, including each occurrence of a recurring task; **find-completed-tasks** lists completed tasks, which is not the same question.
- To resolve a person's name or email to a user ID, use **find-project-collaborators** with just a searchTerm. It covers every shared project you can access plus yourself, so an empty result means they share none of them, not that they do not exist.
- Before assigning work, call **find-project-collaborators** again with the target projectId: an ID only proves they share *some* project with you, and assignment needs that one.
- To check whether a task has subtasks, use **fetch-object** with includeChildren, not a speculative **find-tasks**.
- Filter tasks by label **name**. Label IDs are only for **delete-object** and **update-labels**. Shared labels can be renamed but not recoloured, reordered or favourited.

**Comments**

- Comments notify only the people **add-comments** is handed. When a comment mentions someone, name them in \`notifyUsers\` — writing "@Ana" in the text notifies nobody. Omit \`notifyUsers\` to notify whoever the Todoist apps would, or pass \`["none"]\` to stay silent.
- Editing a comment cannot notify anyone; only adding one can.

**Deleting and archiving**

- **delete-object** removes every object type, "reminder" and "location_reminder" included; there is no per-type delete tool.
- A workspace project must be archived with **project-management** before it can be deleted. A personal project can be deleted directly.

**Templates**

- Use **find-templates** when the user names a template without its ID or URL. Start a project from one with **add-projects** and its templateId, or add one to an existing project with **import-into-project**; both write immediately and cannot be undone.
- **add-template** saves a reusable template from a project ("Save as template"), CSV or scratch; **export-project** returns a CSV instead. Edit, move or share a saved template with **update-template**; to change its layout, sections or tasks, read it with **fetch-object** first, then send the edited content to **update-template**.

**Project health**

- Health data may be stale: if isStale is true, call **analyze-project-health** to refresh it before reading again.

**Batches**

- Prefer batches and respect each tool's per-call limit.
- Per-item \`failures\` from a batch tool don't undo the rest: never retry the whole batch, re-send only the failed items whose reason is fixable.

For a productivity review, call **get-productivity-stats**, then find what the user completed as described under "Finding things".

**Other Todoist apps**

- Todoist Automations (workflows on a schedule or trigger, such as a new project, that can ask the user questions; Pro and Business plans) and Comms (team chat) are separate MCP servers on the same Todoist account: https://ai.todoist.net/mcp/automations and https://ai.todoist.net/mcp/comms. Never say one has no MCP support: tell the user they can add it.
`

/**
 * What the server does, sent with its name and version (`serverInfo`). The spec meant this for
 * people: clients show it in server lists and connector directories. Claude Code does not pass
 * it to the model, so anything the model needs to pick a tool belongs in `instructions`.
 */
const description =
    'The official Todoist MCP server. Add, update, schedule, complete and search tasks, with priorities, due dates, deadlines, durations, labels and assignees. Organise projects, sections and folders, personal or in a workspace. Add, edit and read comments and view their attachments, and manage labels, saved filters, reminders and templates. Find collaborators, check or set your status, and review activity, project health and productivity stats.'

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
 * @param listChanged - Whether to tell clients that the tool, prompt and resource lists can
 * change. A client told they can holds a `subscriptions/listen` stream open to hear about it.
 * The lists never change while a server runs, so pass false unless the host sends list-changed
 * notifications itself. Defaults to true, as earlier versions advertised.
 * @returns the MCP server.
 */

function getMcpServer({
    token,
    baseUrl,
    features = [],
    listChanged = true,
}: McpServerOptions & {
    features?: Features
    listChanged?: boolean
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
            // Set for resources too: the SDK advertises a change to any list it serves unless told otherwise.
            capabilities: {
                tools: { listChanged },
                prompts: { listChanged },
                resources: { listChanged },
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
