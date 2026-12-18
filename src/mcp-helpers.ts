import type { McpServer } from '@modelcontextprotocol/server'
import { createToolRegistrar } from '@todoist/mcp-core'
import type { TodoistApi } from '@todoist/sdk'
import type { AnyTodoistTool } from './todoist-tool.js'
import { formatToolExecutionError } from './tool-execution-error.js'
import { runWithUsageTrackingContext } from './usage-tracking.js'
import { redactQuotedText } from './utils/batch-failures.js'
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
 * A failed call's arguments are logged with every string that could be the
 * user's own text, such as a search, a filter, a name or an assignee, replaced
 * by `[redacted]`. A string is kept only when it is an identifier under an
 * identifier's key (`id`, `ids`, `…Id`, `…Ids`, `type`, `…Type`), a cursor, or a
 * date.
 * Links count as text: a Todoist link carries its item's title.
 */
const IDENTIFIER_KEY = /^(?:ids?|[a-z]+Ids?|type|[a-z]+Type)$/
const IDENTIFIER = /^[\w:-]{0,64}$/
const CURSOR = /^[\w+/=.-]{0,512}$/
const DATE = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/

function isLoggable(key: string, value: string): boolean {
    if (DATE.test(value)) return true
    if (key === 'cursor') return CURSOR.test(value)
    return IDENTIFIER_KEY.test(key) && IDENTIFIER.test(value)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false
    }
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
}

// Tool arguments nest only a few levels deep. Anything deeper is cut off, so the
// walk always ends, whatever it is given.
const MAX_LOGGED_ARG_DEPTH = 10

function redactArgs(args: unknown, key = '', depth = 0): unknown {
    if (typeof args === 'string') {
        return isLoggable(key, args) ? args : '[redacted]'
    }

    if (args === null || typeof args !== 'object') {
        return args
    }

    if (depth >= MAX_LOGGED_ARG_DEPTH) {
        return '[truncated]'
    }

    // Items take their argument's key: `ids` holds identifiers, `labels` holds names.
    if (Array.isArray(args)) {
        return args.map((item) => redactArgs(item, key, depth + 1))
    }

    if (!isPlainObject(args)) {
        return '[redacted]'
    }

    return Object.fromEntries(
        Object.entries(args).map(([name, value]) => [name, redactArgs(value, name, depth + 1)]),
    )
}

/**
 * The error as logged, with quoted text redacted from its message, its stack and
 * its cause. Messages quote what the caller asked for and the people a lookup
 * matched, which must not reach server logs; batch failures are logged the same
 * way. The error's own fields, such as an HTTP status, are kept.
 */
function redactLoggedError(error: unknown): unknown {
    if (!(error instanceof Error)) {
        return error
    }

    const cause = error.cause === undefined ? undefined : redactLoggedError(error.cause)
    const redacted = new Error('', cause === undefined ? undefined : { cause })
    Object.assign(redacted, error)
    redacted.name = error.name
    redacted.message = redactQuotedText(error.message)
    redacted.stack = error.stack && redactQuotedText(error.stack)
    return redacted
}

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
        onError: ({ tool, args, error }) => {
            console.error(`Error executing tool ${tool.name}:`, {
                args: redactArgs(args),
                error: redactLoggedError(error),
            })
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
