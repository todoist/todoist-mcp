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
import { mkdtempSync, rmSync } from 'node:fs'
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

/**
 * Installs the published release in a directory of its own. Its MCP SDK peers are ranges, and so is
 * the Zod its schema converter resolves, and both shape the JSON Schema clients see. A newer one
 * could make the old release advertise the new schemas and hide a break, so they are pinned to the
 * versions in the release's own lockfile. Hosting builds from its own lockfile, which can differ.
 */
async function installBaseline(): Promise<{
    dir: string
    version: string
    peers: string[]
    getMcpServer: McpServerFactory
}> {
    const dir = mkdtempSync(join(tmpdir(), 'release-pair-'))
    try {
        return await loadBaseline(dir)
    } catch (error) {
        rmSync(dir, { recursive: true, force: true })
        throw error
    }
}

async function loadBaseline(dir: string) {
    const manifest: unknown = JSON.parse(
        execFileSync('npm', ['view', baselineSpec, '--json'], { encoding: 'utf8' }),
    )
    if (Array.isArray(manifest) || typeof (manifest as { version?: unknown })?.version !== 'string')
        throw new Error(
            `${baselineSpec} is not one published release; set BASELINE_VERSION to one.`,
        )
    const { version, peerDependencies = {} } = manifest as {
        version: string
        peerDependencies?: Record<string, string>
    }
    const lockUrl = `https://raw.githubusercontent.com/todoist/todoist-mcp/v${version}/package-lock.json`
    const lock = await fetchWithRetry(lockUrl)
    if (!lock.ok) {
        throw new Error(
            `Could not read ${lockUrl} (HTTP ${lock.status}), so the MCP SDK and Zod of ${version} cannot be pinned.`,
        )
    }
    const { packages } = (await lock.json()) as { packages: Record<string, { version?: string }> }
    const peers = [...Object.keys(peerDependencies), 'zod'].map((name) => {
        const locked = packages[`node_modules/${name}`]?.version
        if (!locked)
            throw new Error(
                `The v${version} lockfile has no ${name}, so its version cannot be pinned.`,
            )
        return `${name}@${locked}`
    })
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
            `@todoist/mcp@${version}`,
            ...peers,
        ],
        { stdio: ['ignore', 'ignore', 'inherit'] },
    )
    const packageDir = join(dir, 'node_modules', '@todoist', 'mcp')
    const { getMcpServer } = (await import(
        pathToFileURL(join(packageDir, 'dist', 'index.js')).href
    )) as { getMcpServer: McpServerFactory }
    return { dir, version, peers, getMcpServer }
}

/** A required CI job should not fail on one slow or failed answer from GitHub. */
async function fetchWithRetry(url: string, attempts = 3): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
        try {
            const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
            if (response.status < 500 || attempt === attempts) return response
        } catch (error) {
            if (attempt === attempts) throw error
        }
        await new Promise((resolve) => setTimeout(resolve, attempt * 2_000))
    }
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
            unexpected.add(`${request.method} ${url.pathname}`)
            response.writeHead(404, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ error: 'Not faked', error_tag: 'NOT_FAKED' }))
            return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(answer))
    })
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
    })
    const { port } = server.address() as { port: number }
    return { baseUrl: `http://127.0.0.1:${port}`, unexpected, close: () => server.close() }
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
    const call = async (name: string, args: Record<string, unknown>): Promise<CallResult> => {
        try {
            return JSON.parse(JSON.stringify(await client.callTool({ name, arguments: args })))
        } catch (error) {
            return { isError: true, content: [{ text: `the call threw: ${error}` }] }
        }
    }
    return { schemas, call, close: () => client.close() }
}

async function main() {
    // Both releases reach the fake on loopback, never through a proxy the environment names.
    // Node reads no_proxy before NO_PROXY.
    const noProxy = process.env.no_proxy ?? process.env.NO_PROXY
    process.env.no_proxy = process.env.NO_PROXY = [noProxy, '127.0.0.1'].filter(Boolean).join(',')
    const baseline = await installBaseline()
    const failures: string[] = []
    let api: Awaited<ReturnType<typeof startFakeApi>> | undefined
    try {
        api = await startFakeApi()
        const [candidate, published] = await Promise.all([
            connect(getCandidateServer, api.baseUrl),
            connect(baseline.getMcpServer, api.baseUrl),
        ])
        // One validator per release: Ajv caches compiled schemas by $id, which both may share.
        const validators = {
            candidate: new AjvJsonSchemaValidator(),
            published: new AjvJsonSchemaValidator(),
        }
        const compared = new Map([
            ['this checkout', 0],
            [baseline.version, 0],
        ])
        console.log(
            `Checking this checkout against ${baselineSpec} (${baseline.version}, with ${baseline.peers.join(', ')})`,
        )

        for (const removed of [...published.schemas.keys()].filter(
            (name) => !candidate.schemas.has(name),
        )) {
            failures.push(
                `${removed}: removed, but clients holding ${baseline.version}'s tool list still call it`,
            )
        }

        for (const { tool, args, populated, check } of CASES) {
            const label = `${tool} ${JSON.stringify(args)}`
            const paths = [populated ?? []].flat()
            const results = {
                candidate: candidate.schemas.has(tool)
                    ? await candidate.call(tool, args)
                    : undefined,
                published: undefined as CallResult | undefined,
            }
            if (!candidate.schemas.has(tool))
                failures.push(`${label}: this checkout has no tool ${tool}`)
            if (published.schemas.has(tool)) results.published = await published.call(tool, args)

            for (const [side, result] of Object.entries(results)) {
                if (!result) continue
                if (result.isError) {
                    failures.push(
                        `${label}: ${side} failed: ${result.content?.[0]?.text?.slice(0, 200)}`,
                    )
                } else if (
                    !paths.includes('failures') &&
                    isPopulated(result.structuredContent, 'failures')
                ) {
                    failures.push(
                        `${label}: ${side} reported failures the case did not expect: ${JSON.stringify(result.structuredContent).slice(0, 300)}`,
                    )
                } else {
                    for (const path of paths.filter(
                        (path) => !isPopulated(result.structuredContent, path),
                    ))
                        failures.push(
                            `${label}: ${side} returned no ${path}, so the case checks nothing: ${JSON.stringify(result.structuredContent).slice(0, 300)}`,
                        )
                    const problem = check?.(result.structuredContent as Record<string, unknown>)
                    if (problem) failures.push(`${label}: ${side}: ${problem}`)
                }
            }

            const pairs = [
                [
                    'this checkout',
                    results.candidate,
                    `${baseline.version}'s schema`,
                    published.schemas.get(tool),
                    validators.published,
                ],
                [
                    baseline.version,
                    results.published,
                    "this checkout's schema",
                    candidate.schemas.get(tool),
                    validators.candidate,
                ],
            ] as const
            for (const [from, result, against, schema, validator] of pairs) {
                if (!result || result.isError || !schema) continue
                compared.set(from, (compared.get(from) ?? 0) + 1)
                const check = validator.getValidator(schema)(result.structuredContent)
                if (!check.valid)
                    failures.push(
                        `${label}: ${from}'s result fails ${against}: ${check.errorMessage}`,
                    )
            }
        }

        for (const request of api.unexpected) failures.push(`fake API has no route for ${request}`)
        // Configured cases prove nothing on their own: a release that lists no tools compares none.
        for (const [from, count] of compared) {
            if (count === 0)
                failures.push(
                    `no result from ${from} was checked against the other release's schemas`,
                )
        }

        const called = new Set(CASES.map((c) => c.tool))
        for (const name of candidate.schemas.keys()) {
            if (!called.has(name) && !Object.hasOwn(NOT_CALLED, name)) {
                failures.push(
                    `${name}: no case calls it; add one, or list it in NOT_CALLED with the reason`,
                )
            } else if (!called.has(name) && !NOT_CALLED[name]?.trim()) {
                failures.push(`${name}: listed in NOT_CALLED without a reason`)
            }
        }
        console.log(
            `${CASES.length} calls on ${called.size} tools; ${[...compared]
                .map(([from, count]) => `${count} results from ${from}`)
                .join(' and ')} checked against the other's schemas. Not called: ${Object.entries(
                NOT_CALLED,
            )
                .map(([name, why]) => `${name} (${why})`)
                .join('; ')}`,
        )
        await Promise.all([candidate.close(), published.close()])
    } finally {
        api?.close()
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
    if (Array.isArray(value)) return value.length > 0
    if (typeof value === 'string') return value.length > 0
    if (value && typeof value === 'object') return Object.keys(value).length > 0
    return value !== undefined && value !== null
}

await main()
