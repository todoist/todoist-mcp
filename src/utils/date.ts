/**
 * Format a Date using local calendar components (YYYY-MM-DD).
 */
export function getDateString(date: Date = new Date()): string {
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
}

/**
 * Format a Date using UTC calendar components (YYYY-MM-DD).
 */
export function formatUtcDate(date: Date): string {
    const year = date.getUTCFullYear()
    const month = String(date.getUTCMonth() + 1).padStart(2, '0')
    const day = String(date.getUTCDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
}

/**
 * Parse a GMT offset string (+HH:MM or -HH:MM) to total minutes.
 * Falls back to 0 for malformed offsets.
 */
export function parseGmtOffsetToMinutes(gmtOffset: string): number {
    const match = /^([+-])(\d{2}):(\d{2})$/.exec(gmtOffset)
    if (!match) {
        return 0
    }

    const [, sign, hours, minutes] = match
    const totalMinutes = Number(hours) * 60 + Number(minutes)
    return sign === '-' ? -totalMinutes : totalMinutes
}

/**
 * Return the date string (YYYY-MM-DD) in a provided GMT offset.
 */
export function getDateInOffset(date: Date, offsetMinutes: number): string {
    const shiftedDate = new Date(date.getTime() + offsetMinutes * 60 * 1000)
    return formatUtcDate(shiftedDate)
}

/**
 * Shift a YYYY-MM-DD date string by the specified number of days in UTC.
 */
export function shiftDateStringByDays(dateString: string, days: number): string {
    const [yearPart, monthPart, dayPart] = dateString.split('-')
    const year = Number(yearPart)
    const month = Number(monthPart)
    const day = Number(dayPart)

    if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
        throw new Error(`Invalid date format: ${dateString}. Expected YYYY-MM-DD.`)
    }

    const date = new Date(Date.UTC(year, month - 1, day))
    date.setUTCDate(date.getUTCDate() + days)
    return formatUtcDate(date)
}

/**
 * The days a search of `daysCount` days from `startDate` covers, as "YYYY-MM-DD" or
 * "YYYY-MM-DD to YYYY-MM-DD". The search stops before the day after the range, so
 * the last day named is `daysCount - 1` days after the start.
 */
export function describeDateRange(startDate: string, daysCount: number): string {
    return daysCount > 1
        ? `${startDate} to ${shiftDateStringByDays(startDate, daysCount - 1)}`
        : startDate
}

/**
 * The days a search of `daysCount` days from today covers: "Today", "Today and
 * Tomorrow", or "Today and the next N days".
 */
export function describeDaysFromToday(daysCount: number): string {
    if (daysCount <= 1) return 'Today'
    if (daysCount === 2) return 'Today and Tomorrow'
    return `Today and the next ${daysCount - 1} days`
}

/**
 * Format a number of minutes east of UTC as a GMT offset string (+HH:MM or -HH:MM).
 */
function formatGmtOffset(offsetMinutes: number): string {
    const sign = offsetMinutes < 0 ? '-' : '+'
    const total = Math.abs(offsetMinutes)
    const hours = String(Math.floor(total / 60)).padStart(2, '0')
    const minutes = String(total % 60).padStart(2, '0')
    return `${sign}${hours}:${minutes}`
}

/**
 * Minutes east of UTC that `timeZone` observes at `instant`, or undefined when the
 * runtime does not know the zone.
 */
export function getZoneOffsetMinutes(instant: number, timeZone: string): number | undefined {
    try {
        const zoneName = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
            .formatToParts(instant)
            .find((part) => part.type === 'timeZoneName')?.value
        if (zoneName === undefined) return undefined
        // "GMT" alone means UTC; otherwise "GMT+05:30" or "GMT-06:00"
        return zoneName === 'GMT' ? 0 : parseGmtOffsetToMinutes(zoneName.slice(3))
    } catch {
        return undefined
    }
}

/**
 * The date and time `timeZone` shows at `date`, in ISO 8601 with its UTC offset, such as
 * "2026-12-10T11:27:07+05:30". UTC when the runtime does not know the zone.
 */
export function formatLocalIsoDateTime(date: Date, timeZone: string): string {
    const offsetMinutes = getZoneOffsetMinutes(date.getTime(), timeZone) ?? 0
    const local = new Date(date.getTime() + offsetMinutes * 60_000).toISOString().slice(0, 19)
    return `${local}${formatGmtOffset(offsetMinutes)}`
}

const MINUTE_MS = 60_000

/**
 * A wall-clock `YYYY-MM-DDTHH:MM:SS[.sss]` in `timeZone`, with the offset that
 * names it appended. A fixed offset such as the user's current `gmtString` is
 * wrong for times on the other side of a daylight-saving change, so times in the
 * past or future use this. Falls back to `fallbackOffset` when the zone is missing
 * or unknown.
 *
 * When the clocks skip the time going forward, it is read at the offset before
 * the jump, which lands just after it. When the time happens twice, it is the
 * first.
 */
export function getZonedDateTime({
    dateTime,
    timeZone,
    fallbackOffset,
}: {
    dateTime: string
    timeZone: string | null | undefined
    fallbackOffset: string
}): string {
    const withOffset = (offset: string) => `${dateTime}${offset}`
    const wallAsUtc = Date.parse(`${dateTime}Z`)
    if (!timeZone || Number.isNaN(wallAsUtc)) return withOffset(fallbackOffset)

    // Offsets run from -12:00 to +14:00, so the offsets in force 14 hours either side of
    // the wall time read as UTC are the only ones it can have.
    const offsetAt = (instant: number) => getZoneOffsetMinutes(instant, timeZone)
    const before = offsetAt(wallAsUtc - 14 * 60 * MINUTE_MS)
    const after = offsetAt(wallAsUtc + 14 * 60 * MINUTE_MS)
    if (before === undefined || after === undefined) return withOffset(fallbackOffset)

    // The offsets at which the time really happens: one, two when it happens twice, or
    // none when the clocks skip it going forward.
    const matches = [...new Set([before, after])].filter(
        (offset) => offsetAt(wallAsUtc - offset * MINUTE_MS) === offset,
    )
    const offset = matches.length > 0 ? Math.max(...matches) : before
    return withOffset(formatGmtOffset(offset))
}

/**
 * An instant as `timeZone` shows it, `YYYY-MM-DDTHH:MM:SS.sss` with the offset in force
 * then, such as "2026-01-07T19:00:00.000-05:00", which parses back to the same instant.
 * Its wall-clock time without the offset may not: in an hour the clocks repeat,
 * `getZonedDateTime` reads it as the first. Uses `fallbackOffset` when the zone is
 * missing or unknown.
 */
export function formatZonedInstant({
    instant,
    timeZone,
    fallbackOffset,
}: {
    instant: number
    timeZone: string | null | undefined
    fallbackOffset: string
}): string {
    const offset =
        (timeZone ? getZoneOffsetMinutes(instant, timeZone) : undefined) ??
        parseGmtOffsetToMinutes(fallbackOffset)
    const local = new Date(instant + offset * MINUTE_MS).toISOString().slice(0, 23)
    return `${local}${formatGmtOffset(offset)}`
}

/**
 * The first moment of a YYYY-MM-DD date in `timeZone`, as `YYYY-MM-DDT00:00:00` with the
 * offset that names it: see `getZonedDateTime`. Some zones change their clocks at
 * midnight. When the clocks skip midnight, the day starts at the jump. When midnight
 * happens twice, the day starts at the first one.
 */
export function getStartOfDay({
    date,
    timeZone,
    fallbackOffset,
}: {
    date: string
    timeZone: string | null | undefined
    fallbackOffset: string
}): string {
    return getZonedDateTime({ dateTime: `${date}T00:00:00`, timeZone, fallbackOffset })
}
