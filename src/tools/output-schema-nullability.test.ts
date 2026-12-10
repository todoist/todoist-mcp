import { describeOutputSchemaNullability } from '@todoist/mcp-core/testing'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { registeredTools } from '../tool-registry.js'

/**
 * Structured content is sanitised with `removeNullFields` on its way out, so no
 * null ever reaches a client. A tool that declares an output field as nullable
 * therefore promises a value it can never send: the MCP SDK validates the
 * sanitised payload against the declared output schema and fails the whole call
 * with "Output validation error" as soon as that field is stripped.
 *
 * The shape that survives sanitisation is `.optional()` with the key left out of
 * `structuredContent` when there is nothing to report.
 */
describeOutputSchemaNullability(registeredTools)

type JsonSchema = {
    type?: unknown
    properties?: Record<string, JsonSchema>
    required?: string[]
    items?: JsonSchema
    additionalProperties?: JsonSchema | boolean
    anyOf?: JsonSchema[]
    oneOf?: JsonSchema[]
}

function canBeEmptyObject(schema: JsonSchema): boolean {
    return schema.type === 'object' && !schema.required?.length
}

/** Every required property, at any depth, whose schema accepts `{}`. */
function findRequiredEmptyObjectPaths(schema: JsonSchema | undefined, path = ''): string[] {
    if (!schema || typeof schema !== 'object') return []
    const paths: string[] = []
    for (const [key, value] of Object.entries(schema.properties ?? {})) {
        const at = path ? `${path}.${key}` : key
        if (schema.required?.includes(key) && canBeEmptyObject(value)) paths.push(at)
        paths.push(...findRequiredEmptyObjectPaths(value, at))
    }
    paths.push(...findRequiredEmptyObjectPaths(schema.items, `${path}[]`))
    if (typeof schema.additionalProperties === 'object') {
        paths.push(...findRequiredEmptyObjectPaths(schema.additionalProperties, `${path}{}`))
    }
    for (const branch of [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]) {
        paths.push(...findRequiredEmptyObjectPaths(branch, path))
    }
    return paths
}

/**
 * `removeNullFields` also drops a key whose value is an empty object, so a required field that can
 * be `{}` (a record, or an object whose keys are all optional) is stripped whenever it is empty,
 * and the call fails output validation. Declare such a field `.optional()`.
 */
describe('tool output schemas', () => {
    it.each(registeredTools.filter((tool) => tool.outputSchema).map((tool) => [tool.name, tool]))(
        '%s requires no field that can be an empty object',
        (_name, tool) => {
            const jsonSchema = z.toJSONSchema(z.object(tool.outputSchema ?? {}), { io: 'output' })
            expect(findRequiredEmptyObjectPaths(jsonSchema as JsonSchema)).toEqual([])
        },
    )
})
