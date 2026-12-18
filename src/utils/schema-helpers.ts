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

// An ISO 8601 date-time, extended, with its seconds, their fraction and an offset optional.
const DATE_TIME =
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?(Z|[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?)?$/i

/**
 * An ISO 8601 date-time as `YYYY-MM-DDTHH:MM:SS.sss`, ending in `Z` or `±HH:MM`
 * when it has an offset, or undefined for anything else. Without an offset it is
 * a wall-clock time, for the caller to place in a time zone.
 */
export function normalizeDateTime(value: string): string | undefined {
    const match = DATE_TIME.exec(value)
    if (!match) return undefined
    const [, date = '', hours = '', minutes = '', seconds = '00', fraction = '', zone] = match
    if (!ISO_DATE.safeParse(date).success || +hours > 23 || +minutes > 59 || +seconds > 59) {
        return undefined
    }
    const offset =
        zone === undefined
            ? ''
            : zone.toUpperCase() === 'Z'
              ? 'Z'
              : `${zone.slice(0, 3)}:${zone.length > 3 ? zone.slice(-2) : '00'}`
    return `${date}T${hours}:${minutes}:${seconds}.${fraction.padEnd(3, '0').slice(0, 3)}${offset}`
}

/** Whether a value `isoDateOrDateTime` accepted names a date, not a date-time. */
export function isDateOnly(value: string): boolean {
    return ISO_DATE.safeParse(value).success
}

// A normalized date-time at a day's first instant, or at the last minute, second or
// millisecond a padded date writes for its end.
const NORMALIZED_DAY_BOUNDARY =
    /^(\d{4}-\d{2}-\d{2})T(?:00:00:00\.000|23:59:(?:00\.000|59\.(?:000|900|990|999)))(?:Z|[+-]\d{2}:\d{2})?$/

/**
 * The date a normalized date-time pads, such as `2026-12-01` for
 * `2026-12-01T00:00:00.000Z` or `2026-12-01T23:59:59.999-05:00`, or undefined
 * for any other value.
 */
export function paddedDateOf(value: string): string | undefined {
    return NORMALIZED_DAY_BOUNDARY.exec(value)?.[1]
}

export const DATE_OR_DATE_TIME_MESSAGE =
    'Use a YYYY-MM-DD date, or an ISO 8601 date-time such as 2026-12-18T09:30:00Z.'

/**
 * A YYYY-MM-DD date as it is, an ISO 8601 date-time normalized by `normalizeDateTime`,
 * or a compact timestamp at a day's start or end as its date; undefined for anything
 * else. A value this returns comes back unchanged.
 */
export function normalizeDateOrDateTime(value: string): string | undefined {
    if (isDateOnly(value)) return value
    const dateTime = normalizeDateTime(value)
    if (dateTime) return dateTime
    const date = dateOfDayBoundary(value)
    return date === value ? undefined : date
}

/**
 * A YYYY-MM-DD date, or an ISO 8601 date-time, coming out of `normalizeDateOrDateTime`.
 * Whether a timestamp at a day's start or end stands for its date is the tool's call,
 * made with `paddedDateOf`.
 */
export function isoDateOrDateTime() {
    return z
        .string({ error: DATE_OR_DATE_TIME_MESSAGE })
        .overwrite((value) => normalizeDateOrDateTime(value) ?? value)
        .refine((value) => normalizeDateOrDateTime(value) === value, {
            message: DATE_OR_DATE_TIME_MESSAGE,
        })
}

/**
 * A YYYY-MM-DD date that also takes a timestamp at a day's start or end, as
 * the date it names. The advertised schema is still a plain date's.
 */
export function isoDate() {
    return z.string().overwrite(dateOfDayBoundary).check(z.iso.date())
}
