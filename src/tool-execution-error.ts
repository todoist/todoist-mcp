import { ZodError } from 'zod'
import { type ToolName, ToolNames } from './utils/tool-names.js'

type ApiErrorInfo = {
    statusCode?: number
    code?: string | number
    tag?: string
    message?: string
    details?: string
    rawText?: string[]
    fieldHints: string[]
}

/** Body-provided timing only; this does not mean a whole step is safe to replay. */
export function getRateLimitDetails(
    error: unknown,
): { code: 'RATE_LIMITED'; retryAfterSeconds?: number } | undefined {
    // An error that wraps the API's failure, such as "Failed to fetch task", has no
    // status of its own, so its causes are followed, a few deep and never in a loop.
    const seen = new Set<unknown>()
    let current = error
    while (current !== undefined && !seen.has(current) && seen.size < MAX_CAUSE_DEPTH) {
        seen.add(current)
        // Each error is read for its own fields only: the loop reaches the causes.
        const { statusCode, responseData: data } = resolveApiErrorFields(current, true)
        // ErrorWithContext copies its cause's status, but not the delay.
        const wrapper =
            current instanceof UnconfirmedCreateError ||
            current instanceof ErrorWithContext ||
            (statusCode === undefined && current instanceof Error)
        if (wrapper) {
            current = (current as Error).cause
            continue
        }
        if (statusCode !== 429) return undefined
        const extra = firstRecord(data?.errorExtra, data?.error_extra)
        const delays = [extra?.retryAfter, extra?.retry_after, data?.retryAfter, data?.retry_after]
            .map(toNumber)
            .filter(
                (value): value is number =>
                    value !== undefined && Number.isFinite(value) && value >= 0,
            )
        return {
            code: 'RATE_LIMITED',
            ...(delays.length ? { retryAfterSeconds: Math.max(...delays) } : {}),
        }
    }
    return undefined
}

const MAX_CAUSE_DEPTH = 5

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null
}

function firstRecord(...values: unknown[]): Record<string, unknown> | undefined {
    return values.find(isRecord)
}

function firstDefined<T>(...values: Array<T | undefined>): T | undefined {
    return values.find((value): value is T => value !== undefined)
}

function toNumber(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value
    }

    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
        return Number(value.trim())
    }

    return undefined
}

function toStringValue(value: unknown): string | undefined {
    if (typeof value === 'string') {
        const trimmed = value.trim()
        return trimmed.length > 0 ? trimmed : undefined
    }

    if (typeof value === 'number' || typeof value === 'boolean') {
        return String(value)
    }

    return undefined
}

function coerceErrorCode(value: unknown): string | number | undefined {
    const numeric = toNumber(value)
    if (numeric !== undefined) {
        return numeric
    }

    return toStringValue(value)
}

function redactSecrets(text: string): string {
    return text
        .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
        .replace(
            /\b(token|api[_-]?key|authorization)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{6,}["']?/gi,
            '$1: [REDACTED]',
        )
        .replace(/([?&](?:token|api[_-]?key|authorization)=)[^&\s]+/gi, '$1[REDACTED]')
        .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]')
}

function sanitizeErrorText(text: string, maxLength = 220): string {
    const redacted = redactSecrets(text).replace(/\s+/g, ' ').trim()
    if (redacted.length <= maxLength) {
        return redacted
    }

    return `${redacted.slice(0, maxLength - 3)}...`
}

function isGenericHttpMessage(message: string): boolean {
    const normalized = message.trim()
    return (
        /\bHTTP\s*\d{3}\b/i.test(normalized) ||
        /\bstatus code \d{3}\b/i.test(normalized) ||
        /^bad request$/i.test(normalized) ||
        /^unauthorized$/i.test(normalized) ||
        /^forbidden$/i.test(normalized) ||
        /^not found$/i.test(normalized)
    )
}

function extractStatusCodeFromText(message: string | undefined): number | undefined {
    if (!message) {
        return undefined
    }

    const match = message.match(/\b(?:HTTP|status code)\s*[:#-]?\s*(\d{3})\b/i)
    if (!match?.[1]) {
        return undefined
    }

    return toNumber(match[1])
}

function summarizeDetails(value: unknown, skip?: ReadonlySet<string>): string | undefined {
    const primitive = toStringValue(value)
    if (primitive) {
        return sanitizeErrorText(primitive)
    }

    if (Array.isArray(value)) {
        const entries = value
            .map((entry) => {
                if (isRecord(entry)) {
                    return toStringValue(entry.message) || toStringValue(entry.error)
                }
                return toStringValue(entry)
            })
            .filter((entry): entry is string => Boolean(entry))

        if (entries.length > 0) {
            return sanitizeErrorText(entries.slice(0, 2).join('; '))
        }

        return undefined
    }

    if (!isRecord(value)) {
        return undefined
    }

    const detailText = firstDefined(
        toStringValue(value.detail),
        toStringValue(value.details),
        toStringValue(value.message),
        toStringValue(value.error),
        toStringValue(value.description),
    )
    if (detailText) {
        return sanitizeErrorText(detailText)
    }

    const parts: string[] = []
    for (const [key, entry] of Object.entries(value)) {
        const asText = toStringValue(entry)
        if (!asText || skip?.has(key)) {
            continue
        }

        parts.push(`${key}: ${asText}`)
        if (parts.length >= 2) {
            break
        }
    }

    return parts.length > 0 ? sanitizeErrorText(parts.join('; ')) : undefined
}

function extractFieldHints(responseData: Record<string, unknown> | undefined): string[] {
    if (!responseData) {
        return []
    }

    const hints = new Set<string>()
    const addHint = (hint: string | undefined) => {
        if (!hint) {
            return
        }
        hints.add(sanitizeErrorText(hint, 120))
    }

    const singleFieldHint = firstDefined(
        toStringValue(responseData.field),
        toStringValue(responseData.parameter),
        toStringValue(responseData.param),
        toStringValue(responseData.path),
    )
    addHint(singleFieldHint)

    const detailsRecord = firstRecord(
        responseData.details,
        responseData.errorDetails,
        responseData.errorExtra,
        responseData.error_extra,
    )
    if (detailsRecord) {
        const detailFieldHint = firstDefined(
            toStringValue(detailsRecord.field),
            toStringValue(detailsRecord.parameter),
            toStringValue(detailsRecord.param),
            toStringValue(detailsRecord.path),
            toStringValue(detailsRecord.argument),
        )
        addHint(detailFieldHint)
    }

    const errors = responseData.errors
    if (Array.isArray(errors)) {
        for (const entry of errors) {
            if (!isRecord(entry)) {
                addHint(toStringValue(entry))
                continue
            }

            const field = firstDefined(
                toStringValue(entry.field),
                toStringValue(entry.parameter),
                toStringValue(entry.param),
                toStringValue(entry.path),
                toStringValue(entry.name),
            )
            const message = firstDefined(
                toStringValue(entry.message),
                toStringValue(entry.error),
                toStringValue(entry.detail),
                toStringValue(entry.description),
            )

            if (field && message) {
                addHint(`${field}: ${message}`)
            } else {
                addHint(field || message)
            }
        }
    } else if (isRecord(errors)) {
        for (const [key, value] of Object.entries(errors)) {
            const asText = toStringValue(value)
            if (asText) {
                addHint(`${key}: ${asText}`)
                continue
            }

            if (Array.isArray(value)) {
                const valueText = value
                    .map((entry) => toStringValue(entry))
                    .filter((entry): entry is string => Boolean(entry))
                    .join(', ')
                addHint(valueText ? `${key}: ${valueText}` : key)
            }
        }
    }

    return Array.from(hints).slice(0, 3)
}

/**
 * Canonical Todoist API error keys from docs:
 * - error, error_code, error_tag, http_code, error_extra
 *
 * Compatibility keys support SDK/client normalization to camelCase.
 * We read both formats because this module can receive either raw API payloads
 * (snake_case) or transformed payloads (camelCase), depending on the caller.
 */
const KNOWN_TODOIST_API_ERROR_KEYS = [
    'error',
    'error_code',
    'error_tag',
    'http_code',
    'error_extra',
    'errorCode',
    'errorTag',
    'httpCode',
    'errorExtra',
] as const

function hasKnownApiErrorKeys(responseData: Record<string, unknown> | undefined): boolean {
    if (!responseData) {
        return false
    }

    return KNOWN_TODOIST_API_ERROR_KEYS.some((key) => responseData[key] !== undefined)
}

/**
 * What a parseable due string looks like. "this week" and its translations are the
 * most common due string Todoist rejects from this server.
 */
const DUE_STRING_GUIDANCE =
    'A due string must name one specific date or recurrence, such as "tomorrow", "Friday at 3pm", "2026-12-01" or "every weekday"; a period such as "this week" is not a date.'

/**
 * Targeted guidance for specific Todoist API errors, keyed by canonical
 * `error_tag`. These take precedence over the generic status-code hints:
 * e.g. a full project surfaces as HTTP 403, and without this mapping the
 * error would be indistinguishable from an auth/permission failure.
 *
 * Batch tools give the hint for a tag once per response, on the first item that
 * failed with it; see `describeBatchItemError`.
 */
const TODOIST_ERROR_TAG_HINTS: Record<string, string> = {
    // Seen for a deadline sent by a free-plan user (task creates and updates), for
    // activity older than the plan's history limit, and for location reminders.
    PREMIUM_ONLY:
        "The user's Todoist plan does not include a feature this request used. " +
        'It is not an authentication or permission problem, and retrying the same request will not help. ' +
        'Most often it is a deadline on a free plan: retry without `deadlineDate`. ' +
        'Activity history only goes back as far as the plan allows: retry with a more recent date range. ' +
        'Tell the user what was left out and that it needs a plan upgrade.',
    // Seen on every kind of request from an account whose email address is unverified.
    AUTH_EMAIL_NOT_VERIFIED:
        'The Todoist account has not verified its email address, and Todoist refuses requests until it does. ' +
        'It is not a token or permission problem: reconnecting will not help, and neither will retrying. ' +
        'Ask the user to verify the email address on their Todoist account, using the verification email Todoist sent them, then try again.',
    // Seen for an unparseable due string on a create, and for a reschedule sent
    // "today" or a malformed time where an ISO date belongs.
    INVALID_DATE:
        `Todoist could not parse a date in this request. ${DUE_STRING_GUIDANCE} ` +
        'Where a field asks for YYYY-MM-DD or YYYY-MM-DDTHH:MM:SS, send exactly that, not words such as "today". ' +
        'Change only the date and retry.',
    MAX_ITEMS_LIMIT_REACHED:
        'This project has reached the maximum number of active tasks per project (subtasks count toward it; completed tasks do not). ' +
        'The cap is the same on every Todoist plan — upgrading will not raise it — and it is not an authentication or permission problem. ' +
        'Complete, delete, or move existing tasks out of the project, or add the task to a different project, then retry.',
    // Seen for a raw or saved filter query on find-tasks: most often the words AND, OR
    // or NOT, or a query for completed tasks.
    INVALID_SEARCH_QUERY:
        'Todoist could not parse the filter query. ' +
        'Join conditions with & (and), | (or) and ! (not), never the words AND, OR or NOT, and close every parenthesis. ' +
        'Name a project with # and a label with @, as in "#Inbox" or "@urgent". ' +
        `A filter finds active tasks only, so there is no is:, status: or completed filter: use ${ToolNames.FIND_COMPLETED_TASKS} for finished tasks. ` +
        'Fix the query and retry.',
    USER_CANNOT_VIEW_TEMPLATE:
        'This template exists but belongs to another account. Personal templates are private to whoever saved them, and a link to one cannot be used by anyone else. ' +
        'Use a public gallery template instead, or ask the owner to export the project with export-project and share the CSV.',
}

/**
 * Wording for a tag when it is reported against one item of a batch, where the
 * shared hint would give advice no batch tool can act on. No batch tool reads
 * the activity log, so the plan hint leaves out its date-range advice.
 */
const BATCH_ITEM_TAG_HINTS: Record<string, string> = {
    PREMIUM_ONLY:
        "The user's Todoist plan does not include a feature this item used. " +
        'It is not an authentication or permission problem, and retrying the same item will not help. ' +
        'On a task it is most often a deadline on a free plan: retry without `deadlineDate`. ' +
        'Tell the user what was left out and that it needs a plan upgrade.',
}

function findKnownTagInText(...texts: Array<string | undefined>): string | undefined {
    for (const text of texts) {
        if (!text) {
            continue
        }

        const normalized = text.toUpperCase()
        const tag = Object.keys(TODOIST_ERROR_TAG_HINTS).find((knownTag) =>
            normalized.includes(knownTag),
        )
        if (tag) {
            return tag
        }
    }

    return undefined
}

/** The error's tag, when it is one `TODOIST_ERROR_TAG_HINTS` explains. */
function findKnownTag(error: ApiErrorInfo): string | undefined {
    const tag = error.tag?.toUpperCase()
    if (tag && TODOIST_ERROR_TAG_HINTS[tag]) {
        return tag
    }

    // Wrapper errors (e.g. batch tools embedding per-item failures into a new
    // Error) lose the structured fields; recover known tags from raw text
    // before sanitized display text can truncate the tag.
    return findKnownTagInText(...(error.rawText ?? []), error.message, error.details)
}

function getKnownErrorHint(error: ApiErrorInfo): string | undefined {
    const tag = findKnownTag(error)
    return tag ? TODOIST_ERROR_TAG_HINTS[tag] : undefined
}

function getNextStepHint(error: ApiErrorInfo, rateLimit?: RateLimitDetails): string {
    if (rateLimit) {
        return rateLimitHint(rateLimit.retryAfterSeconds)
    }
    const knownErrorHint = getKnownErrorHint(error)
    if (knownErrorHint) {
        return knownErrorHint
    }

    const { statusCode } = error
    const hasFieldHints = error.fieldHints.length > 0

    if (statusCode === 401) {
        return 'Authentication failed. Verify your API token, then retry.'
    }

    if (statusCode === 403) {
        // 403 is not transient. It can denote either a scope/access denial (use a
        // token/account with the required access) or a permission decision such as a
        // workspace-boundary move (change the request or target).
        return "Access denied. Retrying the same request will not help. If it's a scope/access problem (for example, insufficient token scope), use a token or account with the required access. Otherwise, change the request or target instead."
    }

    if (statusCode === 404) {
        return 'Confirm the referenced IDs exist and are accessible, then retry.'
    }

    // A 429 read from message text alone may not be one, so it gets no stop.
    if (statusCode === 429) {
        return 'The request may have been rate limited. Do not retry it right away.'
    }

    if (statusCode !== undefined && statusCode >= 500) {
        return 'Todoist API may be temporarily unavailable. Retry shortly.'
    }

    if (hasFieldHints) {
        return 'Fix the field hints above and retry.'
    }

    if (statusCode === 400 || statusCode === 422) {
        return 'Check parameter values and formats, then retry.'
    }

    return 'Check the request parameters and retry.'
}

type RateLimitDetails = NonNullable<ReturnType<typeof getRateLimitDetails>>

const STOP_CALLING =
    "don't retry, and don't switch to other Todoist tools, since most of them share this limit. Tell the user what is unfinished and when to try again."
/** Longer than any real limit: a delay past it is a malformed response. */
const MAX_RATE_LIMIT_SECONDS = 86_400

/** The seconds a rate-limited error asks to wait, when it gives a delay that can be used. */
export function usableRetryAfter(error: unknown): number | undefined {
    const seconds = getRateLimitDetails(error)?.retryAfterSeconds
    return seconds !== undefined && seconds <= MAX_RATE_LIMIT_SECONDS ? seconds : undefined
}

/** The rate limit with the longer usable wait, so the model isn't told to resume too early. */
export function longerRateLimit(current: unknown, next: unknown): unknown {
    if (current === undefined) return next
    return (usableRetryAfter(next) ?? -1) > (usableRetryAfter(current) ?? -1) ? next : current
}

/**
 * Every Todoist REST endpoint draws on one quota per user, so once it runs out
 * most other Todoist tools fail too until it refills. A model can't wait between
 * calls, and its retries only add failures, so it is told to stop and until when.
 * The time is rounded up to the minute, so it is never before the limit lifts.
 */
function rateLimitHint(retryAfterSeconds: number | undefined): string {
    const seconds =
        retryAfterSeconds === undefined ? undefined : Math.max(1, Math.ceil(retryAfterSeconds))
    if (seconds === undefined || seconds > MAX_RATE_LIMIT_SECONDS) {
        return `Todoist is rate limiting this user. Stop calling Todoist tools for a few minutes: ${STOP_CALLING}`
    }
    const lifts = new Date(Math.ceil((Date.now() + seconds * 1000) / 60_000) * 60_000)
    const clock = [lifts.getUTCHours(), lifts.getUTCMinutes()]
        .map((part) => String(part).padStart(2, '0'))
        .join(':')
    const wait =
        seconds < 90
            ? `${seconds} second${seconds === 1 ? '' : 's'}`
            : `about ${Math.ceil(seconds / 60)} minutes`
    return `Todoist is rate limiting this user for ${wait}, until ${clock} UTC. Stop calling Todoist tools until then: ${STOP_CALLING}`
}

/** The API failure's fields on `error`, or on its direct cause unless `ownOnly`. */
function resolveApiErrorFields(error: unknown, ownOnly = false) {
    const errorRecord = isRecord(error) ? error : undefined
    const errorCauseRecord =
        !ownOnly && error instanceof Error && isRecord(error.cause)
            ? (error.cause as Record<string, unknown>)
            : undefined

    const responseRecord = firstRecord(errorRecord?.response, errorCauseRecord?.response)
    const responseData = firstRecord(
        errorRecord?.responseData,
        responseRecord?.data,
        errorRecord?.data,
        errorCauseRecord?.responseData,
        errorCauseRecord?.data,
    )

    const statusCode = firstDefined(
        toNumber(errorRecord?.httpStatusCode),
        toNumber(errorRecord?.statusCode),
        toNumber(errorRecord?.status),
        toNumber(responseRecord?.status),
        // A cause's own status outranks the status written in a response body.
        toNumber(errorCauseRecord?.httpStatusCode),
        toNumber(errorCauseRecord?.statusCode),
        toNumber(errorCauseRecord?.status),
        toNumber(responseData?.httpStatusCode),
        toNumber(responseData?.statusCode),
        toNumber(responseData?.status),
        toNumber(responseData?.httpCode),
        toNumber(responseData?.http_code),
    )

    return { errorRecord, errorCauseRecord, responseData, statusCode }
}

const RETRY_DELAY_KEYS: ReadonlySet<string> = new Set(['retry_after', 'retryAfter'])
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404, 410, 422])

function extractApiErrorInfo(error: unknown): ApiErrorInfo | null {
    const {
        errorRecord,
        errorCauseRecord,
        responseData,
        statusCode: structuredStatusCode,
    } = resolveApiErrorFields(error)
    const statusCode = firstDefined(
        structuredStatusCode,
        extractStatusCodeFromText(toStringValue(errorRecord?.message)),
        extractStatusCodeFromText(toStringValue(errorCauseRecord?.message)),
        extractStatusCodeFromText(typeof error === 'string' ? error : undefined),
    )

    const code = firstDefined(
        coerceErrorCode(responseData?.errorCode),
        coerceErrorCode(responseData?.error_code),
        coerceErrorCode(responseData?.code),
        coerceErrorCode(errorRecord?.errorCode),
        coerceErrorCode(errorRecord?.error_code),
        coerceErrorCode(errorRecord?.code),
    )

    const tag = firstDefined(
        toStringValue(responseData?.errorTag),
        toStringValue(responseData?.error_tag),
        toStringValue(responseData?.tag),
        toStringValue(errorRecord?.errorTag),
        toStringValue(errorRecord?.error_tag),
        toStringValue(errorRecord?.tag),
    )

    const rawMessageCandidates = [
        toStringValue(responseData?.error),
        toStringValue(responseData?.message),
        summarizeDetails(responseData?.message),
        toStringValue(errorRecord?.message),
        toStringValue(errorCauseRecord?.message),
        error instanceof Error ? error.message : toStringValue(error),
    ].filter((candidate): candidate is string => Boolean(candidate))

    const message =
        rawMessageCandidates.find((candidate) => !isGenericHttpMessage(candidate)) ||
        rawMessageCandidates[0]

    // The API sends a retry delay with every error. On a refusal that waiting can't
    // change, it reads as an invitation to send the same request again.
    const refused = statusCode !== undefined && REFUSAL_STATUSES.has(statusCode)
    const skip = refused ? RETRY_DELAY_KEYS : undefined
    const details = firstDefined(
        summarizeDetails(responseData?.errorExtra, skip),
        summarizeDetails(responseData?.error_extra, skip),
        summarizeDetails(responseData?.details, skip),
        summarizeDetails(responseData?.errorDetails, skip),
        summarizeDetails(responseData?.errors, skip),
        summarizeDetails(errorRecord?.details, skip),
    )

    const fieldHints = extractFieldHints(responseData)

    const hasApiSignals =
        statusCode !== undefined ||
        hasKnownApiErrorKeys(responseData) ||
        tag !== undefined ||
        code !== undefined ||
        (message ? isGenericHttpMessage(message) : false)

    if (!hasApiSignals) {
        return null
    }

    return {
        statusCode,
        code,
        tag: tag ? sanitizeErrorText(tag, 80) : undefined,
        message: message ? sanitizeErrorText(message) : undefined,
        details: details ? sanitizeErrorText(details) : undefined,
        rawText: rawMessageCandidates,
        fieldHints,
    }
}

function buildErrorContext(error: ApiErrorInfo): string[] {
    const context: string[] = []
    if (error.statusCode !== undefined) {
        context.push(`HTTP ${error.statusCode}`)
    }
    if (error.code !== undefined) {
        context.push(`code ${error.code}`)
    }
    if (error.tag) {
        context.push(`tag ${error.tag}`)
    }

    return context
}

function formatApiErrorMessage(error: ApiErrorInfo, rateLimit?: RateLimitDetails): string {
    const context = buildErrorContext(error)

    const lines = [
        context.length > 0
            ? `Todoist API request failed (${context.join(', ')}).`
            : 'Todoist API request failed.',
    ]

    if (error.message) {
        lines.push(`Message: ${error.message}`)
    }

    if (error.details && error.details !== error.message) {
        lines.push(`Details: ${error.details}`)
    }

    if (error.fieldHints.length > 0) {
        lines.push(`Field hints: ${error.fieldHints.join('; ')}`)
    }

    lines.push(`Try next: ${getNextStepHint(error, rateLimit)}`)

    return lines.join('\n')
}

function formatGenericError(error: unknown): string {
    if (error instanceof Error) {
        return sanitizeErrorText(error.message)
    }

    if (typeof error === 'string') {
        return sanitizeErrorText(error)
    }

    return 'An unknown error occurred'
}

export class DueStringParseError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'DueStringParseError'
    }
}

/**
 * A project lookup that failed for a reason the server could explain, such as
 * a workspace project the user hasn't joined. The message is the full recovery
 * guidance for the model, so it is shown as written rather than reformatted or
 * truncated. `unjoined` says the project exists and the user can join it.
 */
export class ProjectAccessError extends Error {
    /**
     * @param unjoined - It is a workspace project the user can join.
     * @param scanFailed - The workspace projects could not be read, so it may still be one.
     */
    constructor(
        message: string,
        readonly unjoined = false,
        readonly scanFailed = false,
    ) {
        super(message)
        this.name = 'ProjectAccessError'
    }
}

/**
 * An API refusal no retry gets past. The message is the recovery advice, shown as
 * written. The refusal is kept as the cause, and its status, tag and code are copied
 * up, since a logged cause's response sits deeper than the log line prints.
 */
abstract class ExplainedRefusalError extends Error {
    readonly httpStatusCode?: number
    readonly tag?: string
    readonly code?: string | number

    constructor(message: string, cause: unknown) {
        super(message, { cause })
        const info = extractApiErrorInfo(cause)
        this.httpStatusCode = info?.statusCode
        this.tag = info?.tag
        this.code = info?.code
    }
}

/** The activity log refused a date older than the user's plan keeps. */
export class ActivityHistoryLimitError extends ExplainedRefusalError {
    constructor(message: string, cause: unknown) {
        super(message, cause)
        this.name = 'ActivityHistoryLimitError'
    }
}

/** Project insights refused the kind of project, or the plan it is on. */
export class ProjectInsightsUnavailableError extends ExplainedRefusalError {
    constructor(message: string, cause: unknown) {
        super(message, cause)
        this.name = 'ProjectInsightsUnavailableError'
    }
}

/** No task, project, section or comment the user can see has the ID. */
export class ObjectNotFoundError extends ExplainedRefusalError {
    constructor(message: string, cause?: unknown) {
        super(message, cause)
        this.name = 'ObjectNotFoundError'
    }
}

const NO_RETRY = 'It is not a permission problem, and retrying will not help.'
const INSIGHTS_PLAN_REFUSALS = {
    project: `The user's plan does not include project insights: a personal project needs Pro (not Pro Legacy), and a workspace project needs a Business workspace. ${NO_RETRY} Tell the user it needs a plan upgrade.`,
    health: `The workspace's plan does not include project health, which needs Business. ${NO_RETRY} Tell the user it needs a plan upgrade.`,
    personal: `This is a personal project: health covers only workspace projects on a Business plan, and progress needs Pro (not Pro Legacy), which the user's plan does not include. ${NO_RETRY} Tell the user Pro adds progress, and health needs a Business workspace.`,
    workspace: `The workspace's plan does not include project insights, which need Business. ${NO_RETRY} Tell the user it needs a plan upgrade.`,
}

/**
 * Whether project health refused a project for not being in a workspace: a personal
 * project, or an ID that matches none. Progress tells the two apart.
 */
export function isPersonalProjectHealthRefusal(error: unknown): boolean {
    const info = extractApiErrorInfo(error)
    return (
        info?.statusCode === 400 &&
        info.tag?.toUpperCase() === 'BAD_REQUEST' &&
        /only available for workspace projects/i.test(info.message ?? '')
    )
}

/**
 * Explains project insights' refusals of a project's kind or plan, so the model stops
 * and tells the user rather than retrying. Project health covers only workspace
 * projects; the rest needs Pro for a personal project and Business for a workspace.
 * FORBIDDEN also covers a disabled feature and a non-member, so the generic tags are
 * matched with the API's explanation; should its wording change, the API's own error
 * is shown. Any other error is returned as it is.
 */
export function explainProjectInsightsRefusal(
    error: unknown,
    scope: keyof typeof INSIGHTS_PLAN_REFUSALS,
): unknown {
    const info = extractApiErrorInfo(error)
    const tag = info?.tag?.toUpperCase()
    const says = (explanation: RegExp) => explanation.test(info?.message ?? '')
    if (scope === 'health' && isPersonalProjectHealthRefusal(error)) {
        return new ProjectInsightsUnavailableError(
            'Project health only covers workspace projects on a Business plan, and this is not one: it is a personal project, or the ID is wrong. Retrying will not help.',
            error,
        )
    }
    if (
        info?.statusCode === 403 &&
        tag === 'FORBIDDEN' &&
        says(/not available on your current plan/i)
    ) {
        return new ProjectInsightsUnavailableError(INSIGHTS_PLAN_REFUSALS[scope], error)
    }
    if (info?.statusCode === 403 && tag === 'PROJECT_INSIGHTS_NOT_ENABLED') {
        return new ProjectInsightsUnavailableError(
            `Project insights are turned off for this project. ${NO_RETRY} Tell the user they need turning on for the project in Todoist.`,
            error,
        )
    }
    return error
}

/**
 * A reference to a person that fits more than one of them. The message names
 * who it could mean and how to pick one, so it is shown as written rather than
 * truncated: cut short, it could end partway through a user ID that the model
 * then retries with.
 */
export class AmbiguousUserError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'AmbiguousUserError'
    }
}

/** What a create makes, and the tool that lists them. */
export type CreatedItem = {
    /** e.g. "project". */
    noun: string
    findWith: ToolName
}

/**
 * A create that failed after it may have reached Todoist, so the item may have
 * been saved anyway. Its failure keeps the cause's status and says where to
 * check: the next call would send a new request that Todoist cannot recognise
 * as a repeat, so creating the item again without looking can make a duplicate.
 */
export class UnconfirmedCreateError extends Error {
    readonly hint: string

    constructor(cause: unknown, { noun, findWith }: CreatedItem) {
        super(cause instanceof Error ? cause.message : String(cause), { cause })
        this.name = 'UnconfirmedCreateError'
        this.hint = `The ${noun} may have been saved anyway. Check with ${findWith} before adding it again.`
    }
}

/**
 * The refusal the activity log gives a request for activity older than the plan keeps.
 * Its status, tag and code are those of any plan refusal, so only the API's explanation
 * tells it apart; should that wording change, the error keeps the general PREMIUM_ONLY advice.
 */
export function isActivityHistoryLimitError(error: unknown): boolean {
    const info = extractApiErrorInfo(error)
    return (
        info?.statusCode === 403 &&
        info.tag === 'PREMIUM_ONLY' &&
        Number(info.code) === 32 &&
        (info.message ?? '').startsWith("Activity older than the plan's history limit")
    )
}

/** The API could not parse a filter query. */
export function isInvalidSearchQueryError(error: unknown): boolean {
    return extractApiErrorInfo(error)?.tag === 'INVALID_SEARCH_QUERY'
}

/**
 * A failed call, with a sentence of context the API's error cannot carry, such
 * as which object the call was acting on. It formats as its cause followed by
 * the context, and keeps the cause's status, so a retry treats it as the cause.
 */
export class ErrorWithContext extends Error {
    readonly context: string
    readonly httpStatusCode?: number

    constructor(cause: unknown, context: string) {
        super(cause instanceof Error ? cause.message : String(cause), { cause })
        this.name = 'ErrorWithContext'
        this.context = context
        this.httpStatusCode = resolveApiErrorFields(cause).statusCode
    }
}

/**
 * Compact single-line variant of {@link formatToolExecutionError} for batch
 * tools that report per-item failures. Unlike `error.message` (which for SDK
 * errors is just "HTTP 403: Forbidden"), this preserves the API error signals
 * (status, code, tag) so failures like MAX_ITEMS_LIMIT_REACHED stay
 * recognizable after aggregation, and explains a tag that has a hint in
 * `TODOIST_ERROR_TAG_HINTS`.
 *
 * A tool that reports many items in one response should give each tag's hint
 * once: `partitionSettled` does, through {@link describeBatchItemError}.
 */
export function formatBatchItemError(error: unknown): string {
    const { summary, hint } = describeBatchItemError(error)
    return hint ? `${summary}. ${hint.text}` : summary
}

/** One item's failure, with the explanation of its error tag kept apart. */
type BatchItemErrorDescription = {
    /** The error with its API signals: `Message (HTTP 403, tag PREMIUM_ONLY)`. */
    summary: string
    /** What a known tag means and how to recover, when the error carries one. */
    hint?: { tag: string; text: string }
}

/**
 * The parts of {@link formatBatchItemError}, for callers that report several
 * items at once. These tags reject whole batches (a full project, a free plan),
 * so repeating the hint on every item would return the same paragraph up to a
 * hundred times.
 */
export function describeBatchItemError(error: unknown): BatchItemErrorDescription {
    if (error instanceof UnconfirmedCreateError) {
        const cause = describeBatchItemError(error.cause)
        return { ...cause, summary: `${cause.summary}. ${error.hint}` }
    }

    if (
        error instanceof DueStringParseError ||
        error instanceof ProjectAccessError ||
        error instanceof AmbiguousUserError
    ) {
        return { summary: error.message }
    }

    const parsedApiError = extractApiErrorInfo(error)
    if (!parsedApiError) {
        return { summary: formatGenericError(error) }
    }

    const context = buildErrorContext(parsedApiError)
    const message =
        parsedApiError.message &&
        !(context.length > 0 && isGenericHttpMessage(parsedApiError.message))
            ? parsedApiError.message
            : 'Todoist API request failed'

    const summary = context.length > 0 ? `${message} (${context.join(', ')})` : message
    // A batch tool returns its failures instead of throwing, so the failure is the
    // only place the model can learn what a known tag means.
    const tag = findKnownTag(parsedApiError)
    const text = tag ? (BATCH_ITEM_TAG_HINTS[tag] ?? TODOIST_ERROR_TAG_HINTS[tag]) : undefined
    return tag && text ? { summary, hint: { tag, text } } : { summary }
}

/**
 * Return task-specific recovery guidance only when Todoist rejected a supplied
 * natural-language due string. The REST API currently returns the generic
 * text "Invalid date format" without a stable field/tag, so callers must pass
 * the known field context before we use that fallback.
 */
export function formatDueStringParseError(
    error: unknown,
    {
        taskContent,
        dueString,
        deadlineDate,
    }: { taskContent: string; dueString: string | undefined; deadlineDate?: string },
): string | undefined {
    if (!dueString) {
        return undefined
    }

    const parsedApiError = extractApiErrorInfo(error)
    const tag = parsedApiError?.tag?.toUpperCase()
    const isStableDueStringTag = tag === 'INVALID_DUE_STRING'
    // The REST create says "Invalid date format"; a Sync `item_add` reports the same
    // problem as INVALID_DATE. Neither names the field, so they only count when no
    // deadline was sent alongside the due string.
    const isCurrentGenericDueFormatError =
        !deadlineDate &&
        (tag === 'INVALID_DATE' || /^invalid date format\.?$/i.test(parsedApiError?.message ?? ''))
    // Do not infer the field from a generic API error alone. This fallback is
    // deliberately limited to the exact API errors observed for due-string
    // parsing and is only used by add-tasks after it supplied dueString.
    if (!isStableDueStringTag && !isCurrentGenericDueFormatError) {
        return undefined
    }

    const withoutRecurringPrefix = dueString
        .trim()
        .replace(/^recurring(?:\s+|$)/i, '')
        .trim()

    if (withoutRecurringPrefix !== dueString.trim() && withoutRecurringPrefix) {
        return `Task "${taskContent}" wasn't created because \`dueString\` could not be parsed. Use Todoist recurrence syntax, for example \`${withoutRecurringPrefix}\`; don't prefix it with \`recurring\`. Change only \`dueString\` and retry.`
    }

    if (withoutRecurringPrefix !== dueString.trim()) {
        return `Task "${taskContent}" wasn't created because \`dueString\` could not be parsed. Use a complete Todoist recurrence expression; \`recurring\` alone is not valid. Change only \`dueString\` and retry.`
    }

    return `Task "${taskContent}" wasn't created because \`dueString\` could not be parsed. ${DUE_STRING_GUIDANCE} Change only \`dueString\` and retry.`
}

/**
 * Format tool execution errors in a consistent, actionable format.
 */
export function formatToolExecutionError(error: unknown): string {
    if (error instanceof ZodError) {
        return error.message
    }

    if (error instanceof ErrorWithContext) {
        return `${formatToolExecutionError(error.cause)} ${redactSecrets(error.context)}`
    }

    if (
        error instanceof DueStringParseError ||
        error instanceof ProjectAccessError ||
        error instanceof AmbiguousUserError ||
        error instanceof ExplainedRefusalError
    ) {
        return error.message
    }

    const parsedApiError = extractApiErrorInfo(error)
    // A rate limit is read from the API's structured failure, never from message text.
    const rateLimit = getRateLimitDetails(error)
    if (parsedApiError) {
        return formatApiErrorMessage(
            rateLimit ? { ...parsedApiError, statusCode: 429 } : parsedApiError,
            rateLimit,
        )
    }
    if (rateLimit) {
        return `${formatGenericError(error)}\nTry next: ${rateLimitHint(rateLimit.retryAfterSeconds)}`
    }

    return formatGenericError(error)
}
