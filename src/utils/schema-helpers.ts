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

// A whole ISO 8601 timestamp, extended or compact, with seconds, fractions and an offset optional.
const ISO_TIMESTAMP =
    /^(\d{4})-?(\d{2})-?(\d{2})[T ]\d{2}:?\d{2}(?::?\d{2}(?:[.,]\d{1,9})?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?$/i

/**
 * The date a whole ISO timestamp was written for, such as `2026-12-01` for
 * `2026-12-01T23:30:00-05:00`; anything else unchanged. Models often send a
 * timestamp where a date belongs, and they mean the day as written, not that
 * day in UTC or in the user's time zone.
 */
export function dateOfTimestamp(value: string): string {
    const match = ISO_TIMESTAMP.exec(value)
    return match ? `${match[1]}-${match[2]}-${match[3]}` : value
}

/**
 * A YYYY-MM-DD date that also takes a whole ISO timestamp, cut to its date
 * instead of rejected. The advertised schema is still a plain date's.
 */
export function isoDate() {
    return z.string().overwrite(dateOfTimestamp).check(z.iso.date())
}
