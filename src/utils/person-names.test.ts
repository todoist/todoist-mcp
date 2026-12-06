import { toComparablePersonName } from './person-names.js'

describe('toComparablePersonName', () => {
    it.each([
        ['Zoë Smith', 'zoe smith'],
        ['José Núñez', 'jose nunez'],
        ['Ångström', 'angstrom'],
        ['François', 'francois'],
        ['Nguyễn', 'nguyen'],
    ])('drops the accents and case from %s', (name, expected) => {
        expect(toComparablePersonName(name)).toBe(expected)
    })

    it('leaves a name without accents as it is but for case', () => {
        expect(toComparablePersonName('Alex Kim')).toBe('alex kim')
    })

    // A mark on a letter outside the Latin script is part of the letter: dropping it
    // would make "майя" and "маия", "राम" and "रमा", or "が" and "か", the same name.
    it.each(['майя', 'маия', 'ўладзь', 'їжак', 'राम', 'रमा', 'がく', 'かく', '김민준'])(
        'keeps %s as it is',
        (name) => {
            expect(toComparablePersonName(name)).toBe(name)
        },
    )
})
