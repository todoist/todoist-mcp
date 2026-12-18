import { z } from 'zod'

/**
 * An optional string schema that converts empty strings to `undefined`.
 * LLMs often send `""` for optional fields instead of omitting them,
 * which causes the Todoist API to reject the request.
 *
 * `.optional()` must be outermost so the field stays optional in `z.infer` output types.
 */
export function optionalString(description: string) {
    return z
        .string()
        .transform((v) => (v === '' ? undefined : v))
        .optional()
        .describe(description)
}

/**
 * A page size from 1 to `max`. Models often ask for more than a page holds, so a
 * larger number is cut to `max` instead of rejected, and the result's cursor
 * fetches the rest. The advertised schema still states the maximum.
 */
export function pageLimit(max: number) {
    return z
        .number()
        .int()
        .min(1)
        .overwrite((n) => Math.min(n, max))
        .max(max)
}
