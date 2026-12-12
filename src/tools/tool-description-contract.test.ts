import { listAdvertisedTools } from '@todoist/mcp-core/testing'
import { describe, expect, it } from 'vitest'
import { getMcpServer } from '../mcp-server.js'
import { registeredTools } from '../tool-registry.js'

type JsonNode = { [key: string]: unknown }

type DescribedNode = {
    /** Where the description sits, such as `add-tasks.input.tasks[].dueString`. */
    path: string
    description: string
    node: JsonNode
}

function isJsonNode(value: unknown): value is JsonNode {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Include every named property, even when its description is missing. */
function describedNodes(node: unknown, path: string, isProperty = false): DescribedNode[] {
    if (Array.isArray(node)) {
        return node.flatMap((child, index) => describedNodes(child, `${path}<${index}>`))
    }
    if (!isJsonNode(node)) {
        return []
    }
    const description = typeof node.description === 'string' ? node.description : ''
    const own = isProperty || description ? [{ path, description, node }] : []
    const children = Object.entries(node).flatMap(([key, child]) => {
        if (key === 'description') return []
        if (key === 'properties' && isJsonNode(child)) {
            return Object.entries(child).flatMap(([name, property]) =>
                describedNodes(property, `${path}.${name}`, true),
            )
        }
        if (key === 'items') return describedNodes(child, `${path}[]`)
        return describedNodes(child, path)
    })
    return [...own, ...children]
}

async function advertisedDescriptions() {
    const tools = await listAdvertisedTools(getMcpServer({ token: 'test-token' }))
    // An empty or partial surface would leave nothing to flag and pass vacuously.
    expect(tools).toHaveLength(registeredTools.length)
    return {
        tools,
        descriptions: tools.flatMap((tool) => [
            { tool: tool.name, path: tool.name, description: tool.description ?? '', node: {} },
            ...describedNodes(tool.inputSchema, `${tool.name}.input`).map((described) => ({
                tool: tool.name,
                ...described,
            })),
            ...describedNodes(tool.outputSchema, `${tool.name}.output`).map((described) => ({
                tool: tool.name,
                ...described,
            })),
        ]),
    }
}

function acceptsNull(node: JsonNode): boolean {
    const { type } = node
    return type === 'null' || (Array.isArray(type) && type.includes('null'))
}

// Directory reviews (Google's Connected Apps among them) read each tool on its own: its
// description and its schemas. These pin what those reviews reject.
describe('advertised descriptions', () => {
    it('describe every tool and every input and output property, including union variants', async () => {
        const { descriptions } = await advertisedDescriptions()
        const missing = descriptions.filter(({ description }) => !description.trim())

        expect(missing.map(({ path }) => path)).toEqual([])
    })

    // A tool that names another tool reads as steering the model's planning, or as promising an
    // operation it does not perform itself. Routing between tools belongs in the server
    // instructions. One-word tool names (`search`, `fetch`) are left out: they are ordinary words.
    it('name no other tool', async () => {
        const { tools, descriptions } = await advertisedDescriptions()
        const names = tools.map((tool) => tool.name).filter((name) => name.includes('-'))

        const crossReferences = descriptions.flatMap(({ tool, path, description }) =>
            names
                .filter(
                    (name) =>
                        name !== tool &&
                        new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(description),
                )
                .map((name) => `${path} names ${name}`),
        )

        expect(crossReferences).toEqual([])
    })

    // Gemini refuses nullable input schemas, so clearing uses a string such as "remove", and
    // output nulls are stripped before they leave the server. A description that mentions null
    // describes a value the schema cannot carry, wherever it sits.
    it('mention null only where the schema accepts it', async () => {
        const { descriptions } = await advertisedDescriptions()

        const nullInDescription = descriptions
            .filter(({ description, node }) => /\bnull\b/i.test(description) && !acceptsNull(node))
            .map(({ path }) => path)

        expect(nullInDescription).toEqual([])
    })

    // A quoted example in an enum's description that the enum does not list tells the model to
    // send a value the schema rejects.
    it('quote only values an enum accepts', async () => {
        const { descriptions } = await advertisedDescriptions()

        const offList = descriptions.flatMap(({ path, description, node }) => {
            if (!path.includes('.input') || !Array.isArray(node.enum)) return []
            const values = new Set(node.enum)
            return [...description.matchAll(/"([^"]+)"|'([^']+)'/g)]
                .map((match) => match[1] ?? match[2])
                .filter((quoted) => !values.has(quoted))
                .map((quoted) => `${path} quotes ${quoted}`)
        })

        expect(offList).toEqual([])
    })
})
