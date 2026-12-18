import { z } from 'zod'
import { pageLimit } from './schema-helpers.js'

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
