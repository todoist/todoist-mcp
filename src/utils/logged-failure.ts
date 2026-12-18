import type { z } from 'zod'

const REDACTED = '[redacted]'

/** A Todoist ID, alone or prefixed (`task:<id>`): numeric, or 16 base62 characters with a digit. */
const TODOIST_ID =
    /^(?:(?:task|project|section|comment|template):)?(?:\d{1,20}|(?=[A-Za-z]*\d)[A-Za-z0-9]{16})$/
const ID_KEY = /^(?:ids?|[a-z][a-zA-Z]*(?:Ids?|Uids?))$/
const DATE =
    /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/
const DATE_KEY = /^(?:since|until|date|dateFrom|dateTo|[a-z][a-zA-Z]*Date)$/

// Tool arguments and schemas nest only a few levels deep. Anything deeper is cut
// off, so each walk ends whatever it is given.
const MAX_DEPTH = 10

// Schema types whose value is a primitive, which the value checks handle alone.
const PRIMITIVE_TYPES = new Set([
    'string',
    'number',
    'int',
    'boolean',
    'bigint',
    'null',
    'undefined',
    'void',
    'never',
    'nan',
    'date',
    'symbol',
    'template_literal',
])

/** What a tool's input schema says about each argument name, wherever it appears. */
type ArgumentShapes = {
    /** The strings the schema allows under a name, from its enums and literals. */
    choices: Map<string, Set<string>>
    /**
     * Names whose value the schema doesn't pin down, such as a record, a transform's
     * output or a template's content: an object or array there is redacted whole.
     */
    opaque: Set<string>
    /** Names whose every value is the user's own, which is redacted whole. */
    userText: Set<string>
    /** Every key the schema declares, at any depth. */
    keys: Set<string>
}

const SHAPES = new WeakMap<object, ArgumentShapes>()
const USER_TEXT = new WeakSet<object>()

/**
 * Marks a schema whose every value is the user's own, even one shaped like an ID,
 * such as a template's content, where new tasks take any ID the caller makes up.
 */
export function loggedAsUserText<T extends object>(schema: T): T {
    USER_TEXT.add(schema)
    return schema
}

// `.describe()`, `.meta()` and `.refine()` return a copy that names its original
// as its parent, so the mark holds through them.
function isUserText(schema: z.ZodType | undefined): boolean {
    for (let current = schema; current; current = current._zod?.parent as z.ZodType | undefined) {
        if (USER_TEXT.has(current)) return true
    }
    return false
}

function shapesOf(parameters: Record<string, unknown>): ArgumentShapes {
    const cached = SHAPES.get(parameters)
    if (cached) return cached
    const shapes: ArgumentShapes = {
        choices: new Map(),
        opaque: new Set(),
        userText: new Set(),
        keys: new Set(),
    }
    for (const [name, schema] of Object.entries(parameters)) {
        shapes.keys.add(name)
        collectShapes(schema as z.ZodType, name, shapes, 0)
    }
    SHAPES.set(parameters, shapes)
    return shapes
}

function collectShapes(
    schema: z.ZodType,
    name: string,
    shapes: ArgumentShapes,
    depth: number,
): void {
    if (isUserText(schema)) {
        shapes.userText.add(name)
        return
    }
    if (depth > MAX_DEPTH || !schema?._zod) {
        shapes.opaque.add(name)
        return
    }
    const def = schema._zod.def as unknown as Record<string, unknown> & { type: string }
    // Wrappers don't nest the value, so only objects, arrays and lazy schemas count
    // toward the depth.
    const next = (inner: unknown, innerName = name, nested = false): void =>
        collectShapes(inner as z.ZodType, innerName, shapes, nested ? depth + 1 : depth)
    const choose = (values: Iterable<unknown>) => {
        const choices = shapes.choices.get(name) ?? new Set<string>()
        for (const value of values) if (typeof value === 'string') choices.add(value)
        shapes.choices.set(name, choices)
    }

    switch (def.type) {
        case 'enum':
            return choose(Object.values(def.entries as Record<string, unknown>))
        case 'literal':
            return choose(def.values as Iterable<unknown>)
        case 'optional':
        case 'nullable':
        case 'default':
        case 'prefault':
        case 'nonoptional':
        case 'readonly':
        case 'catch':
            return next(def.innerType)
        case 'pipe':
            // A preprocess's choices are on the output side; a transform's output is opaque.
            next(def.in)
            return next(def.out)
        case 'lazy':
            return next((def.getter as () => unknown)(), name, true)
        case 'array':
            return next(def.element, name, true)
        case 'union':
            return (def.options as unknown[]).forEach((option) => next(option))
        case 'intersection':
            next(def.left)
            return next(def.right)
        case 'object': {
            for (const [key, inner] of Object.entries(def.shape as Record<string, unknown>)) {
                shapes.keys.add(key)
                next(inner, key, true)
            }
            const catchall = (def.catchall as z.ZodType | undefined)?._zod.def.type
            if (catchall && catchall !== 'never') shapes.opaque.add(name)
            return
        }
        default:
            // Records, maps, transforms, custom schemas and anything newer.
            if (!PRIMITIVE_TYPES.has(def.type)) shapes.opaque.add(name)
    }
}

/**
 * A failed call as it may be logged: its arguments with every piece of the user's
 * own text, such as a search, a filter, a name, a link or a template's content,
 * replaced by `[redacted]`, and only the error's structure.
 *
 * An argument's string is kept only when the tool's schema allows nothing else
 * there (an enum or a literal), when it is a Todoist ID under an ID's name, a date
 * under a date's name, or empty. An object or array whose shape the schema doesn't
 * pin down, such as a record or a template's content, is redacted whole.
 *
 * An error's text is never logged. It often repeats what the caller sent, or what
 * the server looked up for them, such as a saved filter's query or a person's email.
 */
export function loggedFailure(
    parameters: Record<string, unknown>,
    args: unknown,
    error: unknown,
): { args: unknown; error: LoggedError } {
    return { args: redactArgs(args, '', 0, shapesOf(parameters)), error: loggedError(error, 0) }
}

function redactArgs(value: unknown, name: string, depth: number, shapes: ArgumentShapes): unknown {
    if (shapes.userText.has(name) && value !== undefined && value !== null) return REDACTED
    if (shapes.opaque.has(name) && value !== null && typeof value === 'object') return REDACTED
    if (typeof value === 'string') return isLoggable(name, value, shapes) ? value : REDACTED
    if (value === null || typeof value !== 'object') return value
    if (depth >= MAX_DEPTH) return '[truncated]'
    // Items take their argument's name: `ids` holds IDs, `labels` holds names.
    if (Array.isArray(value)) {
        return value.map((item) => redactArgs(item, name, depth + 1, shapes))
    }
    // Zod strips keys a schema doesn't declare, so one here means the arguments
    // weren't parsed, and its keys could be anything.
    if (!isPlainObject(value) || Object.keys(value).some((key) => !shapes.keys.has(key))) {
        return REDACTED
    }
    return Object.fromEntries(
        Object.entries(value).map(([key, inner]) => [
            key,
            redactArgs(inner, key, depth + 1, shapes),
        ]),
    )
}

function isLoggable(name: string, value: string, shapes: ArgumentShapes): boolean {
    if (value === '' || shapes.choices.get(name)?.has(value)) return true
    if (ID_KEY.test(name)) return TODOIST_ID.test(value)
    return DATE_KEY.test(name) && DATE.test(value)
}

// The names of the errors this server, its SDK and Node throw. A thrown value's
// name can be anything, the user's text included, so any other is logged as `Error`.
const ERROR_NAMES = new Set([
    'Error',
    'AbortError',
    'AggregateError',
    'EvalError',
    'RangeError',
    'ReferenceError',
    'SyntaxError',
    'TimeoutError',
    'TypeError',
    'URIError',
    'McpError',
    'ZodError',
    'TodoistArgumentError',
    'TodoistRequestError',
    'TodoistSyncError',
    'ActivityHistoryLimitError',
    'AmbiguousUserError',
    'DueStringParseError',
    'DurationParseError',
    'ErrorWithContext',
    'ProjectAccessError',
    'UnconfirmedCreateError',
])
// The SDK gives these the stack of a bare `new Error()`, made where the request was.
const BORROWED_STACK_NAMES = new Set(['TodoistRequestError', 'TodoistSyncError'])
// Why the API refused an activity query, which `ActivityHistoryLimitError` carries.
const REASONS = new Set(['date_from_too_old', 'date_to_too_old'])
// The Todoist API's error tags (`INVALID_SEARCH_QUERY`) and the codes Node and its
// HTTP client set (`ECONNRESET`, `UND_ERR_SOCKET`) are constants, never request text.
const API_TAG = /^[A-Z][A-Z0-9_]{1,63}$/
const NODE_CODE = /^(?:E[A-Z0-9_]{2,40}|ERR_[A-Z0-9_]{2,60}|UND_ERR_[A-Z0-9_]{2,40}|ABORT_ERR)$/
// `    at fn (path/file.js:1:2)` or `    at path/file.js:1:2`.
const FRAME =
    /^ {4}at (?:(?:async |new )?([\w$.<>[\]]+(?: \[as [\w$]+\])?) \()?(?:\S*[/\\])?([\w.-]+:\d+:\d+)\)?$/
const MAX_FRAMES = 3
const MAX_CAUSES = 3
const MAX_AGGREGATE_ERRORS = 3

/** What a failed call's error says without its text. */
export type LoggedError = {
    name: string
    httpStatusCode?: number
    /** The Todoist API's error tag and code. */
    tag?: string
    errorCode?: number
    retryAfter?: number
    /** Why the API refused, when the server knows it as one of a few reasons. */
    reason?: string
    /** A Node or network error code, or a JSON-RPC one. */
    code?: string | number
    /** Where it was thrown: up to three frames, as `function (file:line:column)`. */
    at?: string[]
    cause?: LoggedError
    /** An `AggregateError`'s first errors, such as each address `fetch` failed to reach. */
    errors?: LoggedError[]
}

// Errors come from this server, the SDK, Node and Zod, some of which keep a field
// behind a getter, so each field is read once, and only the value read is logged.
function loggedError(error: unknown, depth: number): LoggedError {
    if (error === null || typeof error !== 'object') return { name: typeof error }
    const fields = error as Record<string, unknown>
    const name = fields.name
    const logged: LoggedError = {
        name:
            typeof name === 'string' && ERROR_NAMES.has(name)
                ? name
                : error instanceof Error
                  ? 'Error'
                  : 'object',
    }
    const status = fields.httpStatusCode
    if (isCount(status) && status >= 100 && status < 600) logged.httpStatusCode = status
    const api = apiFailure(logged.name, fields)
    if (typeof api.tag === 'string' && API_TAG.test(api.tag)) logged.tag = api.tag
    if (isCount(api.code)) logged.errorCode = api.code
    if (isCount(api.retryAfter)) logged.retryAfter = api.retryAfter
    const reason = fields.reason
    if (typeof reason === 'string' && REASONS.has(reason)) logged.reason = reason
    const code = fields.code
    if ((typeof code === 'string' && NODE_CODE.test(code)) || Number.isSafeInteger(code)) {
        logged.code = code as string | number
    }
    const at = error instanceof Error ? framesOf(error, name, fields.message) : []
    if (at.length > 0) logged.at = at
    if (depth < MAX_CAUSES) {
        const cause = fields.cause
        if (cause !== undefined) logged.cause = loggedError(cause, depth + 1)
        const errors = error instanceof AggregateError ? fields.errors : undefined
        if (Array.isArray(errors)) {
            logged.errors = errors
                .slice(0, MAX_AGGREGATE_ERRORS)
                .map((inner: unknown) => loggedError(inner, depth + 1))
        }
    }
    return logged
}

/**
 * The Todoist API's tag, code and retry delay. The API's fields are snake_case, and
 * the SDK camel-cases a Sync command's. A `TodoistSyncError` keeps them only on its
 * failed command in `syncStatus`, its `responseData` being that command's free-form
 * extras, and `ActivityHistoryLimitError` copies the tag onto itself.
 */
function apiFailure(
    name: string,
    fields: Record<string, unknown>,
): { tag?: unknown; code?: unknown; retryAfter?: unknown } {
    const sync = name === 'TodoistSyncError'
    const source = sync
        ? asRecord(
              Object.values(asRecord(fields.syncStatus)).find(
                  (status) => typeof status === 'object' && status !== null,
              ),
          )
        : asRecord(fields.responseData)
    const extra = asRecord(source.error_extra ?? source.errorExtra)
    return {
        tag:
            source.error_tag ??
            source.errorTag ??
            (name === 'ActivityHistoryLimitError' ? fields.tag : undefined),
        code: source.error_code ?? source.errorCode,
        retryAfter:
            extra.retry_after ??
            extra.retryAfter ??
            (sync ? undefined : (source.retry_after ?? source.retryAfter)),
    }
}

/**
 * The stack's first frames. A message can hold lines that look like frames, so
 * frames are read only after the header V8 writes from the error's own name and
 * message, or after a bare `Error` on an SDK error that borrows its stack. An
 * error with no name gets none: its header is its message alone.
 */
function framesOf(error: Error, name: unknown, message: unknown): string[] {
    if (typeof name !== 'string' || !name || typeof message !== 'string') return []
    const stack: unknown = error.stack
    if (typeof stack !== 'string') return []
    const header = message ? `${name}: ${message}` : name
    let rest: string
    if (stack.startsWith(`${header}\n`)) rest = stack.slice(header.length + 1)
    else if (BORROWED_STACK_NAMES.has(name) && stack.startsWith('Error\n')) rest = stack.slice(6)
    else return []
    const frames: string[] = []
    for (const line of rest.split('\n')) {
        // Frames run to the end; any other line means this isn't the stack it seems.
        if (!line.startsWith('    at ')) break
        const match = FRAME.exec(line)
        if (!match) continue
        const [, fn, location] = match
        frames.push(fn ? `${fn} (${location})` : (location ?? ''))
        if (frames.length === MAX_FRAMES) break
    }
    return frames
}

function asRecord(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function isCount(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object') return false
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
}
