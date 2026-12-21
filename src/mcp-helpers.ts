import type { McpServer } from '@modelcontextprotocol/server'
import { createToolRegistrar } from '@todoist/mcp-core'
import type { TodoistApi } from '@todoist/sdk'
import type { AnyTodoistTool } from './todoist-tool.js'
import { formatToolExecutionError, getRateLimitDetails } from './tool-execution-error.js'
import { runWithUsageTrackingContext } from './usage-tracking.js'
import { loggedFailure } from './utils/logged-failure.js'
import { executeWithRetry } from './utils/retry.js'
import { ToolNames } from './utils/tool-names.js'

/**
 * Supported feature names that modify tool behavior.
 *
 * Currently supported:
 * - `'strip_emails'`: Strips email addresses from collaborator tool outputs
 *   (affects: find-project-collaborators, find-completed-tasks). Useful for
 *   clients like ChatGPT that should not have access to user emails.
 */
const FEATURE_NAMES = {
    /**
     * Strips email addresses from tool outputs that expose user data.
     * Affects: find-project-collaborators, find-completed-tasks
     */
    STRIP_EMAILS: 'strip_emails',
} as const

/**
 * Valid feature name values.
 * @see FEATURE_NAMES for available options with documentation.
 */
type FeatureName = (typeof FEATURE_NAMES)[keyof typeof FEATURE_NAMES]

/**
 * A feature that modifies tool behavior.
 */
type Feature = {
    /**
     * The feature name. Use {@link FEATURE_NAMES} for available options with intellisense.
     */
    name: FeatureName
}

/**
 * Array of features to enable when creating the MCP server.
 */
type Features = Feature[]

/**
 * Tools that expose user emails in their outputs.
 * When adding new tools that return user emails, update this list
 * and the FeatureFlags.stripEmails JSDoc.
 */
const TOOLS_WITH_USER_EMAILS = [
    ToolNames.FIND_PROJECT_COLLABORATORS,
    ToolNames.FIND_COMPLETED_TASKS,
] as const

/**
 * Recursively strips email fields from an object structure.
 * Used to remove sensitive email data from tool outputs for certain clients.
 */
function stripEmailsFromObject<T>(obj: T): T {
    if (obj === null || obj === undefined) {
        return obj
    }

    if (Array.isArray(obj)) {
        return obj.map((item) => stripEmailsFromObject(item)) as T
    }

    if (typeof obj === 'object') {
        const result: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
            if (key === 'email') {
                // Skip email fields entirely
                continue
            }
            result[key] = stripEmailsFromObject(value)
        }
        return result as T
    }

    return obj
}

/**
 * Strips email patterns from text content.
 * Replaces email addresses with [email hidden] placeholder.
 */
function stripEmailsFromText(text: string): string {
    // Pattern matches common email formats in the tool output
    // e.g., "• John Doe (john@example.com) - ID: 123" -> "• John Doe - ID: 123"
    // Also handles standalone email references
    const emailInParensPattern = /\s*\([^)]*@[^)]+\)/g
    const emailPattern = /\S+@\S+\.\S+/g

    return text.replace(emailInParensPattern, '').replace(emailPattern, '[email hidden]')
}

function exposesUserEmails(toolName: string): boolean {
    return TOOLS_WITH_USER_EMAILS.includes(toolName as (typeof TOOLS_WITH_USER_EMAILS)[number])
}

/**
 * Whether `delete-object` and `import-into-project` ask the user to confirm over MCP before they
 * write. Off for now: clients that declare form elicitation don't reliably put the question to the
 * user. Headless and SDK-hosted Claude Code answers `cancel` at once, other clients never answer,
 * and an unattended run has nobody to ask, so each of those could not write at all:
 * https://github.com/todoist/todoist-mcp/issues/822
 *
 * Set it to `true` to ask again. The "irreversible writes over MCP" tests in `mcp-server.test.ts`
 * pin it off, so they change with it.
 */
const ASK_BEFORE_IRREVERSIBLE_WRITES: boolean = false

/** The `_meta` key on an error result that names what kind of error it is. */
const ERROR_KIND_META_KEY = 'com.todoist/error-kind'

/**
 * Register Todoist tools in an MCP server.
 *
 * Schema caching, annotations, MCP Apps `_meta`, result shaping and turning a thrown error into
 * an error result come from `@todoist/mcp-core`. What is Todoist's own is wired in here: the API
 * client, retries, usage tracking, `strip_emails`, and the API error formatting. One registrar
 * serves every tool, since none of that depends on the tool.
 */
function registerTools({
    tools,
    server,
    client,
    features = [],
}: {
    tools: readonly AnyTodoistTool[]
    server: McpServer
    client: TodoistApi
    features?: Features
}) {
    const stripEmails = features.some((f) => f.name === 'strip_emails')

    const register = createToolRegistrar<TodoistApi>({
        titlePrefix: 'Todoist',
        createContext: () => client,
        formatError: formatToolExecutionError,
        // Marks a rate-limited call, so a host counts it apart from a failure. Clients see it too.
        errorMeta: (error) =>
            getRateLimitDetails(error) ? { [ERROR_KIND_META_KEY]: 'rate_limited' } : undefined,
        // Clients that ignore structuredContent read this JSON block. The MCP spec asks
        // for it, and Cursor drops structured results that have no content block.
        structuredContentAsText: true,
        wrapExecute: async (tool, run) => {
            const result = await runWithUsageTrackingContext(tool.name, () => executeWithRetry(run))
            if (!stripEmails || !exposesUserEmails(tool.name)) {
                return result
            }

            // Strip emails from outputs for ChatGPT clients on collaborator-related tools
            return {
                ...result,
                textContent: result.textContent && stripEmailsFromText(result.textContent),
                structuredContent:
                    result.structuredContent && stripEmailsFromObject(result.structuredContent),
            }
        },
        // The registrar formats the client's error after this returns, so a failure to
        // log must not throw, and must not log the raw error instead.
        onError: ({ tool, args, error }) => {
            try {
                console.error(
                    `Error executing tool ${tool.name}:`,
                    loggedFailure(tool.parameters, args, error),
                )
            } catch {
                try {
                    console.error(
                        `Error executing tool ${tool.name}: the failure could not be logged`,
                    )
                } catch {
                    // Nothing can be logged, and the client still gets its error.
                }
            }
        },
    })

    for (const tool of tools) {
        register(server, ASK_BEFORE_IRREVERSIBLE_WRITES ? tool : withoutConfirmations(tool))
    }
}

const TOOLS_WITHOUT_CONFIRMATIONS = new WeakMap<AnyTodoistTool, AnyTodoistTool>()

/**
 * The tool without the `request` it would ask the user through, so it settles its question as
 * `unavailable` and writes as it does for a client that cannot ask.
 *
 * Each tool is wrapped once: mcp-core caches a tool's schemas against the tool object, and a server
 * is built for every request, so a fresh wrapper each time would rebuild every schema per request.
 */
function withoutConfirmations(tool: AnyTodoistTool): AnyTodoistTool {
    let wrapped = TOOLS_WITHOUT_CONFIRMATIONS.get(tool)
    if (!wrapped) {
        wrapped = { ...tool, execute: (args, client) => tool.execute(args, client) }
        TOOLS_WITHOUT_CONFIRMATIONS.set(tool, wrapped)
    }
    return wrapped
}

export {
    FEATURE_NAMES,
    type Feature,
    type FeatureName,
    type Features,
    registerTools,
    stripEmailsFromObject,
    stripEmailsFromText,
}
