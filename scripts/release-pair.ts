/**
 * Release-pair contract check.
 *
 * MCP clients cache `tools/list`, output schemas included, for up to an hour and check each
 * result against the schema they cached. While a release rolls out, and after a rollback, one
 * release's results meet the other's schemas. This runs the published release and this checkout
 * through the same tool calls, each on its own server and SDK against one fake Todoist API, and
 * checks every result against the other release's schema, the way a client does.
 *
 * Usage: npm run test:release-pair
 *        BASELINE_VERSION=24.0.0 npm run test:release-pair   (default: the latest on npm)
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv'
import { getMcpServer as getCandidateServer } from '../src/mcp-server.js'
import { apiRoutes, CASES, NOT_CALLED } from './release-pair-cases.js'

type McpServerFactory = typeof getCandidateServer
type CallResult = {
    isError?: boolean
    structuredContent?: unknown
    content?: Array<{ text?: string }>
}

const baselineSpec = `@todoist/mcp@${process.env.BASELINE_VERSION || 'latest'}`

/** Installs the published release with its own locked dependencies, SDK included. */
function installBaseline(): {
    dir: string
    version: string
    getMcpServer: Promise<McpServerFactory>
} {
    const dir = mkdtempSync(join(tmpdir(), 'release-pair-'))
    execFileSync(
        'npm',
        [
            'install',
            '--prefix',
            dir,
            '--no-save',
            '--no-audit',
            '--no-fund',
            '--ignore-scripts',
            baselineSpec,
        ],
        { stdio: ['ignore', 'ignore', 'inherit'] },
    )
    const packageDir = join(dir, 'node_modules', '@todoist', 'mcp')
    const { version } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
        version: string
    }
    const getMcpServer = import(pathToFileURL(join(packageDir, 'dist', 'index.js')).href).then(
        (module: { getMcpServer: McpServerFactory }) => module.getMcpServer,
    )
    return { dir, version, getMcpServer }
}

/** A fake Todoist API on a local port. Requests it has no route for, or fails on, are collected as failures. */
async function startFakeApi() {
    const unexpected = new Set<string>()
    const server = createServer(async (request, response) => {
        const body = await text(request)
        const url = new URL(request.url ?? '/', 'http://fake')
        let answer: unknown
        try {
            answer = apiRoutes({ method: request.method ?? 'GET', url, body })
        } catch (error) {
            unexpected.add(`${request.method} ${url.pathname}, which the fake failed on: ${error}`)
            response.writeHead(500).end()
            return
        }
        if (answer === null) {
            response.writeHead(204).end()
            return
        }
        if (answer === undefined) {
            unexpected.add(`${request.method} ${url.pathname}${describeSync(url, body)}`)
            response.writeHead(404, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ error: 'Not faked', error_tag: 'NOT_FAKED' }))
            return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(answer))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    return { baseUrl: `http://127.0.0.1:${port}`, unexpected, close: () => server.close() }
}

function describeSync(url: URL, body: string): string {
    if (!url.pathname.endsWith('/sync')) return ''
    try {
        const parsed = JSON.parse(body) as {
            commands?: Array<{ type: string }>
            resource_types?: unknown
        }
        const commands = parsed.commands?.map((command) => command.type).join(',')
        return commands
            ? ` commands=${commands}`
            : ` resources=${JSON.stringify(parsed.resource_types)}`
    } catch {
        return ` body=${body.slice(0, 80)}`
    }
}

async function connect(getMcpServer: McpServerFactory, baseUrl: string) {
    const server = getMcpServer({ token: 'release-pair', baseUrl })
    const client = new Client({ name: 'release-pair', version: '1' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const { tools } = await client.listTools()
    const schemas = new Map(tools.map((tool) => [tool.name, tool.outputSchema]))
    // Results cross the wire as JSON, which drops undefined properties.
    const call = async (name: string, args: Record<string, unknown>) =>
        JSON.parse(JSON.stringify(await client.callTool({ name, arguments: args }))) as CallResult
    return { schemas, call, close: () => client.close() }
}

async function main() {
    const baseline = installBaseline()
    const api = await startFakeApi()
    const failures: string[] = []
    try {
        const [candidate, published] = await Promise.all([
            connect(getCandidateServer, api.baseUrl),
            connect(await baseline.getMcpServer, api.baseUrl),
        ])
        const validator = new AjvJsonSchemaValidator()
        console.log(`Checking this checkout against ${baselineSpec} (${baseline.version})`)

        for (const removed of [...published.schemas.keys()].filter(
            (name) => !candidate.schemas.has(name),
        )) {
            failures.push(
                `${removed}: removed, but clients holding ${baseline.version}'s tool list still call it`,
            )
        }

        for (const { tool, args, populated } of CASES) {
            const label = `${tool} ${JSON.stringify(args)}`
            const results = {
                candidate: await candidate.call(tool, args),
                published: undefined as CallResult | undefined,
            }
            if (published.schemas.has(tool)) results.published = await published.call(tool, args)

            for (const [side, result] of Object.entries(results)) {
                if (!result) continue
                if (result.isError) {
                    failures.push(
                        `${label}: ${side} failed: ${result.content?.[0]?.text?.slice(0, 200)}`,
                    )
                } else if (
                    populated !== 'failures' &&
                    isPopulated(result.structuredContent, 'failures')
                ) {
                    failures.push(
                        `${label}: ${side} reported failures the case did not expect: ${JSON.stringify(result.structuredContent).slice(0, 300)}`,
                    )
                } else if (populated && !isPopulated(result.structuredContent, populated)) {
                    failures.push(
                        `${label}: ${side} returned no ${populated}, so the case checks nothing: ${JSON.stringify(result.structuredContent).slice(0, 300)}`,
                    )
                }
            }

            const pairs = [
                [
                    'this checkout',
                    results.candidate,
                    `${baseline.version}'s schema`,
                    published.schemas.get(tool),
                ],
                [
                    baseline.version,
                    results.published,
                    "this checkout's schema",
                    candidate.schemas.get(tool),
                ],
            ] as const
            for (const [from, result, against, schema] of pairs) {
                if (!result || result.isError || !schema) continue
                const check = validator.getValidator(schema)(result.structuredContent)
                if (!check.valid)
                    failures.push(
                        `${label}: ${from}'s result fails ${against}: ${check.errorMessage}`,
                    )
            }
        }

        for (const request of api.unexpected) failures.push(`fake API has no route for ${request}`)

        const called = new Set(CASES.map((c) => c.tool))
        for (const name of candidate.schemas.keys()) {
            if (!called.has(name) && !(name in NOT_CALLED))
                failures.push(
                    `${name}: no case calls it; add one, or list it in NOT_CALLED with the reason`,
                )
        }
        console.log(
            `${CASES.length} calls on ${called.size} tools. Not called: ${Object.entries(NOT_CALLED)
                .map(([name, why]) => `${name} (${why})`)
                .join('; ')}`,
        )
        await Promise.all([candidate.close(), published.close()])
    } finally {
        api.close()
        rmSync(baseline.dir, { recursive: true, force: true })
    }

    if (failures.length) {
        console.error(
            `\n${failures.length} problem(s):\n${failures.map((f) => `- ${f}`).join('\n')}`,
        )
        process.exit(1)
    }
    console.log('Both releases accept each other’s results.')
}

function isPopulated(content: unknown, path: string): boolean {
    const value = path
        .split('.')
        .reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], content)
    return Array.isArray(value) ? value.length > 0 : value !== undefined
}

await main()
