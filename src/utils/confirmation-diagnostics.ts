import {
    CLIENT_CAPABILITIES_META_KEY,
    CLIENT_INFO_META_KEY,
    type ClientCapabilities,
    type McpServer,
    PROTOCOL_VERSION_META_KEY,
    type ServerContext,
} from '@modelcontextprotocol/server'
import { TODOIST_MCP_VERSION } from '../usage-tracking.js'

type ClientFamily = 'claude_code' | 'claude' | 'other' | 'missing'
type Capability =
    | 'no_declaration'
    | 'no_elicitation'
    | 'url_only'
    | 'form_implicit'
    | 'form_explicit'
type AnswerShape =
    | 'explicit_decline'
    | 'explicit_cancel'
    | 'accepted_true'
    | 'accepted_false'
    | 'accepted_missing_content'
    | 'accepted_missing_confirm'
    | 'accepted_invalid_confirm'
    | 'missing_answer'
    | 'dropped_answer'
    | 'invalid_response'

export type ConfirmationDiagnostics = {
    serverVersion: string
    protocolEra: 'modern' | 'legacy'
    clientFamily: ClientFamily
    clientVersion: string
    identitySource: 'envelope' | 'connection' | 'absent'
    capability: Capability
    answerShape: AnswerShape
}

const MAX_CLIENT_NAME_LENGTH = 64
const MAX_CLIENT_VERSION_LENGTH = 32

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clientFamily(name: unknown): ClientFamily {
    if (typeof name !== 'string') return 'missing'
    if (name.length > MAX_CLIENT_NAME_LENGTH) return 'other'

    const normalized = name.trim().toLowerCase()
    if (normalized === '') return 'missing'
    if (/^claude[-_ ]code(?:[-_ ](?:vscode|vs[-_ ]code))?$/.test(normalized)) {
        return 'claude_code'
    }
    if (/^claude(?:[-_ ](?:ai|desktop))?$/.test(normalized)) return 'claude'
    return 'other'
}

function clientVersion(version: unknown, family: ClientFamily): string {
    // Reject rather than trim or truncate: suffixes can contain arbitrary customer metadata.
    if (
        (family === 'claude_code' || family === 'claude') &&
        typeof version === 'string' &&
        version.length <= MAX_CLIENT_VERSION_LENGTH &&
        version === version.trim() &&
        /^[0-9]+(?:\.[0-9]+){1,3}$/.test(version)
    ) {
        return version
    }
    return 'unknown'
}

function capability(declared: ClientCapabilities | undefined): Capability {
    // Keep the precedence and form-mode test in sync with mcp-core's canAskWithForm.
    if (declared === undefined) return 'no_declaration'
    const elicitation = declared.elicitation
    if (elicitation === undefined) return 'no_elicitation'
    if (elicitation.form !== undefined) return 'form_explicit'
    return elicitation.url === undefined ? 'form_implicit' : 'url_only'
}

function answerShape({
    inputResponses,
    droppedInputResponseKeys,
}: ServerContext['mcpReq']): AnswerShape {
    // Only this fixed question key is inspected. Never retain or serialize any content or keys.
    if (inputResponses === undefined || !Object.hasOwn(inputResponses, 'delete')) {
        return droppedInputResponseKeys?.includes('delete') ? 'dropped_answer' : 'missing_answer'
    }

    const response = inputResponses.delete
    if (!isRecord(response)) return 'invalid_response'
    if (response.action === 'decline') return 'explicit_decline'
    if (response.action === 'cancel') return 'explicit_cancel'
    if (response.action !== 'accept') return 'invalid_response'

    const content = response.content
    if (content === undefined || content === null) return 'accepted_missing_content'
    if (!isRecord(content)) return 'invalid_response'
    if (!Object.hasOwn(content, 'confirm')) return 'accepted_missing_confirm'
    if (content.confirm === true) return 'accepted_true'
    if (content.confirm === false) return 'accepted_false'
    return 'accepted_invalid_confirm'
}

/** A synchronous, bounded projection only; the invocation must not retain the SDK context. */
export function getConfirmationDiagnostics(
    server: McpServer,
    context: ServerContext,
): ConfirmationDiagnostics | undefined {
    try {
        const envelope = context.mcpReq.envelope
        const envelopeIdentity = envelope?.[CLIENT_INFO_META_KEY]
        const identity = envelopeIdentity ?? server.server.getClientVersion()
        const family = clientFamily(identity?.name)
        const declared =
            envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? server.server.getClientCapabilities()
        const revision =
            envelope?.[PROTOCOL_VERSION_META_KEY] ?? server.server.getNegotiatedProtocolVersion()

        return {
            serverVersion: TODOIST_MCP_VERSION,
            protocolEra: revision !== undefined && revision >= '2026-07-28' ? 'modern' : 'legacy',
            clientFamily: family,
            clientVersion: clientVersion(identity?.version, family),
            identitySource:
                envelopeIdentity != null ? 'envelope' : identity != null ? 'connection' : 'absent',
            capability: capability(declared),
            answerShape: answerShape(context.mcpReq),
        }
    } catch {
        // Diagnostics, including unexpected metadata shapes, must never prevent a tool call.
        return undefined
    }
}
