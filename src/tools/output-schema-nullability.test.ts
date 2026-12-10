import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv'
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
    $schema?: string
    $defs?: Record<string, JsonSchema>
    type?: unknown
    properties?: Record<string, JsonSchema>
    required?: string[]
    items?: JsonSchema | boolean
    prefixItems?: JsonSchema[]
    additionalProperties?: JsonSchema | boolean
    anyOf?: JsonSchema[]
    oneOf?: JsonSchema[]
    allOf?: JsonSchema[]
}

const validator = new AjvJsonSchemaValidator()

/** Every required property, at any depth, whose schema accepts `{}`. */
function findRequiredEmptyObjectPaths(root: JsonSchema): string[] {
    type ValidatorSchema = Parameters<typeof validator.getValidator>[0]
    const acceptsEmptyObject = (schema: JsonSchema) =>
        validator.getValidator({
            ...schema,
            $schema: root.$schema,
            $defs: root.$defs,
        } as ValidatorSchema)({}).valid
    const paths: string[] = []
    const visit = (schema: JsonSchema | boolean | undefined, path: string) => {
        if (!schema || typeof schema !== 'object') return
        for (const [key, value] of Object.entries(schema.properties ?? {})) {
            const at = path ? `${path}.${key}` : key
            if (schema.required?.includes(key) && acceptsEmptyObject(value)) paths.push(at)
            visit(value, at)
        }
        visit(schema.items, `${path}[]`)
        schema.prefixItems?.forEach((item, index) => visit(item, `${path}[${index}]`))
        visit(schema.additionalProperties, `${path}{}`)
        for (const branch of [
            ...(schema.anyOf ?? []),
            ...(schema.oneOf ?? []),
            ...(schema.allOf ?? []),
        ]) {
            visit(branch, path)
        }
    }
    visit(root, '')
    // Recursive schemas live in `$defs`, reached by `$ref`; visit each once instead of following refs.
    for (const [name, definition] of Object.entries(root.$defs ?? {})) {
        visit(definition, `$defs.${name}`)
    }
    return paths
}

function emptyObjectPaths(shape: z.ZodRawShape): string[] {
    return findRequiredEmptyObjectPaths(
        z.toJSONSchema(z.object(shape), { io: 'output' }) as JsonSchema,
    )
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
            expect(emptyObjectPaths(tool.outputSchema ?? {})).toEqual([])
        },
    )
})

describe('the empty-object check', () => {
    const Node: z.ZodType = z.object({
        name: z.string(),
        meta: z.record(z.string(), z.string()),
        get children() {
            return z.array(Node)
        },
    })

    it.each<[string, z.ZodRawShape, string[]]>([
        ['a record', { filters: z.record(z.string(), z.string()) }, ['filters']],
        [
            'an all-optional object',
            { filters: z.object({ a: z.string().optional() }) },
            ['filters'],
        ],
        [
            'a union with a record',
            { meta: z.union([z.string(), z.record(z.string(), z.string())]) },
            ['meta'],
        ],
        ['an untyped field', { data: z.unknown() }, ['data']],
        [
            'a required key, a string or a list',
            { a: z.object({ id: z.string() }), b: z.string(), c: z.array(z.string()) },
            [],
        ],
        ['an optional record', { filters: z.record(z.string(), z.string()).optional() }, []],
    ])('should find %s', (_shape, shape, expected) => {
        expect(emptyObjectPaths(shape)).toEqual(expected)
    })

    it('should find a field in a recursive schema', () => {
        const paths = emptyObjectPaths({ root: Node })

        expect(paths).toHaveLength(1)
        expect(paths[0]?.endsWith('.meta')).toBe(true)
    })
})
