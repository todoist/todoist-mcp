import {
    CLIENT_CAPABILITIES_META_KEY,
    CLIENT_INFO_META_KEY,
    type ClientCapabilities,
    type Implementation,
    type McpServer,
    PROTOCOL_VERSION_META_KEY,
    type ServerContext,
} from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'
import { TODOIST_MCP_VERSION } from '../usage-tracking.js'
import { getConfirmationDiagnostics } from './confirmation-diagnostics.js'

function project(
    mcpReq: Partial<ServerContext['mcpReq']> = {},
    connection: {
        identity?: Implementation
        capabilities?: ClientCapabilities
        revision?: string
    } = {},
) {
    const server = {
        server: {
            getClientVersion: () => connection.identity,
            getClientCapabilities: () => connection.capabilities,
            getNegotiatedProtocolVersion: () => connection.revision,
        },
    } as unknown as McpServer
    return getConfirmationDiagnostics(server, { mcpReq } as ServerContext)
}

const MODERN_ENVELOPE = { [PROTOCOL_VERSION_META_KEY]: '2026-07-28' }

describe('confirmation diagnostics', () => {
    it('projects per-request identity and capabilities ahead of connection metadata', () => {
        expect(
            project(
                {
                    envelope: {
                        ...MODERN_ENVELOPE,
                        [CLIENT_INFO_META_KEY]: {
                            name: 'Claude Code',
                            version: '2.1.4',
                            title: 'PRIVATE_CLIENT_METADATA',
                        },
                        [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {}, url: {} } },
                    },
                    inputResponses: {
                        delete: { action: 'accept', content: { confirm: true, private: 'PRIVATE' } },
                    },
                },
                {
                    identity: { name: 'claude-desktop', version: '1.0.0' },
                    capabilities: { elicitation: { url: {} } },
                    revision: '2025-11-25',
                },
            ),
        ).toEqual({
            serverVersion: TODOIST_MCP_VERSION,
            protocolEra: 'modern',
            clientFamily: 'claude_code',
            clientVersion: '2.1.4',
            identitySource: 'envelope',
            capability: 'form_explicit',
            answerShape: 'accepted_true',
        })
        expect(project()).toEqual({
            serverVersion: TODOIST_MCP_VERSION,
            protocolEra: 'legacy',
            clientFamily: 'missing',
            clientVersion: 'unknown',
            identitySource: 'absent',
            capability: 'no_declaration',
            answerShape: 'missing_answer',
        })
    })

    it.each([
        [undefined, 'no_declaration'],
        [{}, 'no_elicitation'],
        [{ elicitation: { url: {} } }, 'url_only'],
        [{ elicitation: {} }, 'form_implicit'],
        [{ elicitation: { form: {}, url: {} } }, 'form_explicit'],
    ] as const)('classifies the connection fallback %j as %s', (capabilities, expected) => {
        expect(
            project(
                {},
                {
                    identity: { name: 'claude-desktop', version: '1.2.3' },
                    revision: '2025-11-25',
                    capabilities,
                },
            ),
        ).toMatchObject({
            protocolEra: 'legacy',
            identitySource: 'connection',
            clientFamily: 'claude',
            clientVersion: '1.2.3',
            capability: expected,
        })
    })

    it.each([
        ['claude-code-private-customer', '1.2.3', 'other'],
        ['claude-code', '1.2.3\nPRIVATE_VERSION', 'claude_code'],
        ['claude', '1.2.3\n', 'claude'],
        ['claude', `1.2.${'9'.repeat(512)}`, 'claude'],
        [`claude${'PRIVATE_NAME'.repeat(512)}`, '1.2.3', 'other'],
    ])('does not copy arbitrary client metadata (case %#)', (name, version, family) => {
        const diagnostics = project(
            {
                envelope: {
                    ...MODERN_ENVELOPE,
                    [CLIENT_INFO_META_KEY]: { name, version },
                    // An empty envelope declaration must not inherit connection form support.
                    [CLIENT_CAPABILITIES_META_KEY]: {},
                },
            },
            { capabilities: { elicitation: {} } },
        )
        expect(diagnostics).toMatchObject({
            clientFamily: family,
            clientVersion: 'unknown',
            identitySource: 'envelope',
            capability: 'no_elicitation',
        })
        expect(JSON.stringify(diagnostics)).not.toMatch(/PRIVATE|claude-code-private-customer/)
    })

    it.each([
        [{ action: 'decline' }, 'explicit_decline'],
        [{ action: 'cancel' }, 'explicit_cancel'],
        [{ action: 'accept', content: { confirm: true } }, 'accepted_true'],
        [{ action: 'accept', content: { confirm: false } }, 'accepted_false'],
        [{ action: 'accept' }, 'accepted_missing_content'],
        [{ action: 'accept', content: {} }, 'accepted_missing_confirm'],
        [{ action: 'accept', content: { confirm: 'true' } }, 'accepted_invalid_confirm'],
        [{ action: 'accept', content: 'PRIVATE_CONTENT' }, 'invalid_response'],
        [{ action: 'PRIVATE_ACTION' }, 'invalid_response'],
    ] as const)('classifies the fixed delete answer %j as %s', (response, expected) => {
        const diagnostics = project({
            inputResponses: {
                delete: { ...response, private: 'PRIVATE_RESPONSE'.repeat(1_000) },
                PRIVATE_OTHER_KEY: { action: 'accept', content: { confirm: true } },
            },
        })
        expect(diagnostics?.answerShape).toBe(expected)
        expect(JSON.stringify(diagnostics)).not.toContain('PRIVATE')
    })

    it('distinguishes an SDK-dropped delete answer from unrelated or missing answers', () => {
        const mcpReq = {
            inputResponses: { other: { action: 'decline' } },
            droppedInputResponseKeys: ['PRIVATE_OTHER_KEY'],
        }
        expect(project(mcpReq)?.answerShape).toBe('missing_answer')
        expect(
            project({ ...mcpReq, droppedInputResponseKeys: ['delete', 'PRIVATE_OTHER_KEY'] })
                ?.answerShape,
        ).toBe('dropped_answer')
    })
})
