import { z } from 'zod'
import { dateOfDayBoundary, isoDate, paddedDateOf, pageLimit } from './schema-helpers.js'

describe('pageLimit', () => {
    const limit = pageLimit(100)

    it('should cut a number above the maximum to the maximum', () => {
        expect(limit.parse(500)).toBe(100)
    })

    it('should keep a number within the range', () => {
        expect(limit.parse(1)).toBe(1)
        expect(limit.parse(100)).toBe(100)
    })

    it.each([0, -1, 2.5, 500.5])('should still reject %s', (value) => {
        expect(limit.safeParse(value).success).toBe(false)
    })

    it('should still advertise the maximum', () => {
        expect(z.toJSONSchema(limit)).toEqual(z.toJSONSchema(z.number().int().min(1).max(100)))
    })
})

describe('isoDate', () => {
    const date = isoDate()

    it.each([
        ['2026-12-01', '2026-12-01'],
        ['2026-12-01T00:00:00Z', '2026-12-01'],
        ['2026-12-01T23:59:59-05:00', '2026-12-01'],
        ['2026-12-01 00:00', '2026-12-01'],
        ['2026-12-01t00:00:00.000z', '2026-12-01'],
        ['2026-12-01T23:59:59,999999+0100', '2026-12-01'],
        ['2026-12-01T23:59:59.000Z', '2026-12-01'],
        ['2026-12-01T00:00+09', '2026-12-01'],
        ['20261201T000000Z', '2026-12-01'],
        ['20261201T235959', '2026-12-01'],
        ['20261201T235959.000Z', '2026-12-01'],
    ])('should take %s as %s', (value, expected) => {
        expect(date.parse(value)).toBe(expected)
    })

    it.each([
        // A time within the day may be a local day converted to UTC.
        '2026-12-01T09:30:00Z',
        '2026-12-18T15:00:00Z',
        '2026-12-01T00:00:01Z',
        '2026-12-01T23:59:59.500Z',
        '2026-12-01T24:00:00Z',
        '2026-12-01T25:00',
        '2026-12-01T00:00:00+25:00',
        '2026-1201T00:00:00Z',
        '2026-1201T000000Z',
        '2026-12-01T000000Z',
        '2026-12-01T0000:00',
        '20261201 000000',
        '2026-13-01T00:00:00Z',
        '2025-02-29T00:00:00Z',
        '20250229T000000Z',
        '2026-12-01Tnoon',
        '2026-12-01T00:00:00Z/2026-12-02T00:00:00Z',
        'yesterday',
        '12/01/2026',
    ])('should still reject %s', (value) => {
        expect(date.safeParse(value).success).toBe(false)
    })

    it('should still advertise a plain date', () => {
        expect(z.toJSONSchema(date, { io: 'input' })).toEqual(
            z.toJSONSchema(z.iso.date(), { io: 'input' }),
        )
    })
})

describe('dateOfDayBoundary', () => {
    it.each(['today', '2026-12-01', '2026-12-01T12:00:00Z', '2026-02-30T00:00:00Z', ''])(
        'should leave %j unchanged',
        (value) => {
            expect(dateOfDayBoundary(value)).toBe(value)
        },
    )
})

describe('paddedDateOf', () => {
    it.each([
        ['2026-08-09T00:00:00.000Z', '2026-08-09'],
        ['2026-08-09T00:00:00.000+05:30', '2026-08-09'],
        ['2026-08-09T23:59:00.000-04:00', '2026-08-09'],
        ['2026-08-09T23:59:59.000Z', '2026-08-09'],
        ['2026-08-09T23:59:59.900Z', '2026-08-09'],
        ['2026-08-09T23:59:59.990Z', '2026-08-09'],
        ['2026-08-09T23:59:59.999', '2026-08-09'],
        ['2026-08-09T00:00:00.001Z', undefined],
        ['2026-08-09T23:58:59.999Z', undefined],
        ['2026-08-09T23:59:00.001Z', undefined],
        ['2026-08-09T23:59:59.901Z', undefined],
        ['2026-08-09T12:00:00.000Z', undefined],
    ])('should read %s as %s', (value, date) => {
        expect(paddedDateOf(value)).toBe(date)
    })
})
