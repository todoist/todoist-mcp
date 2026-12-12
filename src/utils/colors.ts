import type { ColorKey } from '@todoist/sdk'
import { colors } from '@todoist/sdk'
import { z } from 'zod'

const colorKeys = colors.map((c) => c.key) as [ColorKey, ...ColorKey[]]

function normalizeColor(val: unknown): string | undefined {
    if (typeof val !== 'string') return undefined
    const lower = val.toLowerCase()
    const found =
        colors.find((c) => c.key === lower) ??
        colors.find((c) => c.displayName.toLowerCase() === lower)
    return found?.key // undefined if not recognized
}

// Only the keys are advertised. A display name ("Berry Red") is still normalised to its key, and an
// unrecognised color is still dropped, but the schema is an enum of keys, so a description offering
// anything else would tell the model to send a value the schema rejects.
const colorChoices = `Color for the entity. Valid colors: ${colorKeys.join(', ')}.`

// For INPUT: normalizes key or display name → canonical key (or undefined if unrecognized)
export const ColorSchema = z
    .preprocess(normalizeColor, z.enum(colorKeys).optional())
    .describe(colorChoices)

/**
 * ColorSchema with a sentence on its default: keeps the list of valid colors and adds the sentence,
 * since `.describe()` replaces the whole description.
 */
export function colorSchemaWithDefault(defaultText: string) {
    return ColorSchema.describe(`${colorChoices} ${defaultText}`)
}

// For OUTPUT: strict enum. Kept for reference — output schemas use ColorOutputSchema.
export const ColorKeySchema = z.enum(colorKeys)

// For OUTPUT (tolerant): accepts valid color keys and silently coerces unrecognised values
// to undefined instead of raising a validation error.  Fixes both failure modes described in issue #343:
//   1. Full list — loud MCP output-validation error (-32602)
//   2. Name search — silent empty result set due to swallowed validation error
// This is the output-side counterpart to ColorSchema, which uses .preprocess()/.catch() for
// input normalisation (added in PR #328).
export const ColorOutputSchema = z
    .enum(colorKeys)
    .optional()
    .catch(undefined)
    .describe('Todoist color key.')
