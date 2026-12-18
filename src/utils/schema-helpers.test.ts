import { z } from 'zod'
import { dateOfTimestamp, isoDate, pageLimit } from './schema-helpers.js'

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
        ['2026-12-01T23:30:00-05:00', '2026-12-01'],
        ['2026-12-01 09:30', '2026-12-01'],
        ['2026-12-01t09:30:00.123z', '2026-12-01'],
        ['20261201T000000Z', '2026-12-01'],
    ])('should take %s as %s', (value, expected) => {
        expect(date.parse(value)).toBe(expected)
    })

    it.each([
        '2026-13-01T00:00:00Z',
        '2026-02-30T10:00',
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

describe('dateOfTimestamp', () => {
    it.each(['today', '2026-12-01', '2026-12-01T25', ''])('should leave %j unchanged', (value) => {
        expect(dateOfTimestamp(value)).toBe(value)
    })
})
