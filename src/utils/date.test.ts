import {
    formatLocalIsoDateTime,
    formatZonedInstant,
    getStartOfDay,
    getZonedDateTime,
} from './date.js'

describe('getStartOfDay', () => {
    it.each([
        { name: 'summer in Chicago', date: '2026-07-04', expected: '2026-07-04T00:00:00-05:00' },
        { name: 'winter in Chicago', date: '2026-01-15', expected: '2026-01-15T00:00:00-06:00' },
        {
            name: 'the day daylight saving begins',
            date: '2026-03-08',
            expected: '2026-03-08T00:00:00-06:00',
        },
        {
            name: 'the day daylight saving ends',
            date: '2026-11-01',
            expected: '2026-11-01T00:00:00-05:00',
        },
    ])('gives the start of $name', ({ date, expected }) => {
        expect(getStartOfDay({ date, timeZone: 'America/Chicago', fallbackOffset: '-06:00' })).toBe(
            expected,
        )
    })

    it.each([
        // Cairo jumps from 00:00 to 01:00, so the day starts at 01:00 +03:00, which is
        // midnight at +02:00.
        {
            timeZone: 'Africa/Cairo',
            date: '2026-04-24',
            currentOffsets: ['+03:00', '+02:00'],
            expected: '2026-04-24T00:00:00+02:00',
        },
        {
            timeZone: 'America/Santiago',
            date: '2026-09-06',
            currentOffsets: ['-03:00', '-04:00'],
            expected: '2026-09-06T00:00:00-04:00',
        },
    ])(
        'starts the day at the jump when $timeZone skips midnight, whatever the current offset',
        ({ timeZone, date, currentOffsets, expected }) => {
            for (const fallbackOffset of currentOffsets) {
                expect(getStartOfDay({ date, timeZone, fallbackOffset })).toBe(expected)
            }
        },
    )

    it('starts the day at the first midnight when midnight happens twice', () => {
        // The Azores go back from 01:00 to 00:00 on 2026-10-25.
        for (const fallbackOffset of ['+00:00', '-01:00']) {
            expect(
                getStartOfDay({ date: '2026-10-25', timeZone: 'Atlantic/Azores', fallbackOffset }),
            ).toBe('2026-10-25T00:00:00+00:00')
        }
    })

    it.each([
        { timeZone: 'Asia/Kolkata', expected: '2026-01-15T00:00:00+05:30' },
        { timeZone: 'Asia/Kathmandu', expected: '2026-01-15T00:00:00+05:45' },
        { timeZone: 'UTC', expected: '2026-01-15T00:00:00+00:00' },
        { timeZone: 'Australia/Sydney', expected: '2026-01-15T00:00:00+11:00' },
    ])('formats the offset of $timeZone', ({ timeZone, expected }) => {
        expect(getStartOfDay({ date: '2026-01-15', timeZone, fallbackOffset: '+00:00' })).toBe(
            expected,
        )
    })

    it.each([
        { name: 'no time zone', timeZone: undefined },
        { name: 'a null time zone', timeZone: null },
        { name: 'an unknown time zone', timeZone: 'Not/AZone' },
    ])('falls back to the given offset with $name', ({ timeZone }) => {
        expect(getStartOfDay({ date: '2026-07-04', timeZone, fallbackOffset: '+02:00' })).toBe(
            '2026-07-04T00:00:00+02:00',
        )
    })
})

describe('formatLocalIsoDateTime', () => {
    it.each([
        // 01:30 happens twice in Los Angeles when DST ends: once at -07:00, then at -08:00.
        {
            instant: '2026-11-01T08:30:00Z',
            zone: 'America/Los_Angeles',
            expected: '2026-11-01T01:30:00-07:00',
        },
        {
            instant: '2026-11-01T09:30:00Z',
            zone: 'America/Los_Angeles',
            expected: '2026-11-01T01:30:00-08:00',
        },
        // Just after 02:00 local skips to 03:00 when DST starts.
        {
            instant: '2026-03-08T10:00:00Z',
            zone: 'America/Los_Angeles',
            expected: '2026-03-08T03:00:00-07:00',
        },
        {
            instant: '2026-12-10T05:57:07Z',
            zone: 'America/St_Johns',
            expected: '2026-12-10T02:27:07-03:30',
        },
        {
            instant: '2026-12-10T05:57:07Z',
            zone: 'Asia/Kathmandu',
            expected: '2026-12-10T11:42:07+05:45',
        },
        {
            instant: '2026-12-31T23:30:00Z',
            zone: 'Asia/Tokyo',
            expected: '2027-01-01T08:30:00+09:00',
        },
        { instant: '2026-12-10T05:57:07.999Z', zone: 'UTC', expected: '2026-12-10T05:57:07+00:00' },
        {
            instant: '2026-12-10T05:57:07Z',
            zone: 'Not/AZone',
            expected: '2026-12-10T05:57:07+00:00',
        },
    ])('gives $expected for $instant in $zone', ({ instant, zone, expected }) => {
        expect(formatLocalIsoDateTime(new Date(instant), zone)).toBe(expected)
    })
})

describe('getZonedDateTime', () => {
    const zoned = (dateTime: string, timeZone?: string) =>
        getZonedDateTime({ dateTime, timeZone, fallbackOffset: '-05:00' })

    it('should read a time the clocks skip at the offset before the jump', () => {
        expect(zoned('2026-03-08T02:30:00', 'America/New_York')).toBe('2026-03-08T02:30:00-05:00')
    })

    it('should read a time that happens twice as the first', () => {
        expect(zoned('2026-11-01T01:30:00', 'America/New_York')).toBe('2026-11-01T01:30:00-04:00')
    })

    it.each([undefined, 'Not/AZone'])('should fall back to the given offset for %j', (zone) => {
        expect(zoned('2026-07-01T09:00:00', zone)).toBe('2026-07-01T09:00:00-05:00')
    })
})

describe('formatZonedInstant', () => {
    const format = (iso: string, timeZone?: string) =>
        formatZonedInstant({ instant: Date.parse(iso), timeZone, fallbackOffset: '+05:30' })

    it.each([
        ['winter', '2026-01-08T05:00:00.001Z', '2026-01-08T00:00:00.001-05:00'],
        ['summer', '2026-07-08T04:00:00.000Z', '2026-07-08T00:00:00.000-04:00'],
    ])('should show an instant in the offset its zone has in %s', (_, iso, shown) => {
        expect(format(iso, 'America/New_York')).toBe(shown)
    })

    it('should show the second pass of a repeated hour with its own offset', () => {
        expect(format('2026-11-01T06:30:00.000Z', 'America/New_York')).toBe(
            '2026-11-01T01:30:00.000-05:00',
        )
    })

    it('should use the fallback offset without a zone it knows', () => {
        expect(format('2026-01-08T05:00:00.000Z', 'Not/AZone')).toBe(
            '2026-01-08T10:30:00.000+05:30',
        )
    })

    it('should give what getZonedDateTime reads back to the same instant', () => {
        const shown = format('2026-11-01T05:30:00.000Z', 'America/New_York')

        expect(
            Date.parse(
                getZonedDateTime({
                    dateTime: shown.slice(0, 23),
                    timeZone: 'America/New_York',
                    fallbackOffset: '+05:30',
                }),
            ),
        ).toBe(Date.parse('2026-11-01T05:30:00.000Z'))
    })
})
