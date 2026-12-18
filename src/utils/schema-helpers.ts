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

// A day's first or last minute, extended or compact, with its seconds, their
// fraction and an offset optional: how a date is padded into a timestamp.
const DAY_BOUNDARY =
    /^(?:(\d{4})-(\d{2})-(\d{2})[T ](?:00:00(?::00(?:[.,]0{1,9})?)?|23:59(?::59(?:[.,](?:9{1,9}|0{1,9}))?)?)|(\d{4})(\d{2})(\d{2})T(?:0000(?:00(?:[.,]0{1,9})?)?|2359(?:59(?:[.,](?:9{1,9}|0{1,9}))?)?))(?:Z|[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?)?$/i
const ISO_DATE = z.iso.date()

/**
 * The date of a timestamp at the very start or end of a day, such as
 * `2026-12-01` for `2026-12-01T00:00:00Z` or `2026-12-01T23:59:59-05:00`;
 * anything else unchanged. Models pad a date this way where a plain date
 * belongs, and mean the day as written. A time within the day is left alone,
 * and so still rejected: it may be a local day converted to UTC, such as
 * `2026-12-18T15:00:00Z` for midnight in Tokyo, whose date is the wrong day.
 */
export function dateOfDayBoundary(value: string): string {
    const match = DAY_BOUNDARY.exec(value)
    if (!match) return value
    const date = match[1]
        ? `${match[1]}-${match[2]}-${match[3]}`
        : `${match[4]}-${match[5]}-${match[6]}`
    return ISO_DATE.safeParse(date).success ? date : value
}

/**
 * A YYYY-MM-DD date that also takes a timestamp at a day's start or end, as
 * the date it names. The advertised schema is still a plain date's.
 */
export function isoDate() {
    return z.string().overwrite(dateOfDayBoundary).check(z.iso.date())
}
