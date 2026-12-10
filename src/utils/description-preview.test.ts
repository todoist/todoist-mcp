import { describe, expect, it } from 'vitest'
import { previewDescription } from './description-preview.js'

const LIMIT = 200
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const countGraphemes = (text: string) => [...graphemes.segment(text)].length
const pad = (char: string) => ` ${char.repeat(LIMIT)}`

describe('previewDescription', () => {
    describe('a description that fits', () => {
        it.each([
            ['exactly the limit', 'a'.repeat(LIMIT)],
            ['the limit in emoji, each more than one code unit', '👍🏽'.repeat(LIMIT)],
            [
                'markdown that fits as written',
                `**bold** [docs](https://example.com) ${'a'.repeat(150)}`,
            ],
        ])('should return nothing for %s', (_, description) => {
            expect(previewDescription(description, LIMIT)).toBeUndefined()
        })
    })

    describe('cutting', () => {
        it('should cut to the limit, counting the closing "…"', () => {
            const preview = previewDescription('a'.repeat(LIMIT + 50), LIMIT)

            expect(preview).toBe(`${'a'.repeat(LIMIT - 1)}…`)
            expect(countGraphemes(preview ?? '')).toBe(LIMIT)
        })

        it.each([
            ['a single emoji', '🎉'],
            ['a flag', '🇯🇵'],
            ['a skin-toned emoji', '👍🏽'],
            ['a family emoji', '👨‍👩‍👧'],
        ])('should not split %s on the cut', (_, emoji) => {
            const preview = previewDescription(`${'a'.repeat(LIMIT - 2)}${emoji.repeat(3)}`, LIMIT)

            expect(preview).toBe(`${'a'.repeat(LIMIT - 2)}${emoji}…`)
        })

        it('should drop a URL the cut would leave half of', () => {
            const description = `${'a '.repeat(90)}see https://example.com/a/long/path/past/the/cut and more`

            expect(previewDescription(description, LIMIT)).toBe(`${'a '.repeat(90)}see…`)
        })

        it('should collapse line breaks and runs of spaces', () => {
            expect(previewDescription(`one\n\ntwo   three${pad('x')}`, LIMIT)).toMatch(
                /^one two three x+…$/,
            )
        })
    })

    describe('links', () => {
        it.each([
            ['a link', '[the docs](https://example.com/a_b)', 'the docs'],
            ['an image', '![diagram](https://example.com/d.png)', 'diagram'],
            ['a link with a title', '[Docs](https://example.com "Docs page")', 'Docs'],
            [
                'a destination with parentheses',
                '[Mercury](https://en.wikipedia.org/wiki/Mercury_(planet))',
                'Mercury',
            ],
            [
                'brackets in the text',
                '[[PROJ-123] Fix login](https://jira.example.com/browse/PROJ-123)',
                '[PROJ-123] Fix login',
            ],
            [
                'a linked image',
                '[![CI](https://img.example.com/ci.svg)](https://ci.example.com)',
                'CI',
            ],
            ['an angle-bracket destination', '[spec](<https://example.com/a b>)', 'spec'],
        ])('should keep the text of %s and drop its destination', (_, link, text) => {
            expect(previewDescription(`${link}${pad('x')}`, LIMIT)).toMatch(
                new RegExp(`^${text.replace(/[[\]]/g, '\\$&')} x+…$`),
            )
        })

        it('should return the text without "…" when dropping destinations makes it fit', () => {
            const description = Array.from(
                { length: 15 },
                (_, i) => `- [Doc ${i}](https://docs.example.com/d/${'k'.repeat(40)}${i}/edit)`,
            ).join('\n')

            const preview = previewDescription(description, LIMIT)

            expect(preview).toMatch(/^- Doc 0 - Doc 1 .* - Doc 14$/)
            expect(preview).not.toContain('https://')
        })
    })

    describe('text that is not a link', () => {
        it.each([
            ['emphasis', '**bold** and _italic_'],
            ['names with underscores', '__init__.py and snake_case_name'],
            ['a glob', 'src/**/*.ts'],
            ['a bare URL', 'https://example.com/_a_/b'],
            ['an escaped asterisk', '\\*literal\\*'],
            ['a line opening with an inline code span', '```foo``` is deprecated.'],
        ])('should keep %s as written', (_, text) => {
            expect(previewDescription(`${text}${pad('x')}`, LIMIT)?.startsWith(`${text} x`)).toBe(
                true,
            )
        })

        it('should keep link syntax inside a code span', () => {
            expect(
                previewDescription(`call \`handlers[event](payload)\`${pad('x')}`, LIMIT),
            ).toMatch(/^call `handlers\[event\]\(payload\)` x+…$/)
        })

        it('should keep link syntax inside fenced code, and strip links after the fence', () => {
            const description = `\`\`\`\nfoo[i](x)\n\`\`\`\nsee [docs](https://example.com)${pad('x')}`

            expect(previewDescription(description, LIMIT)).toMatch(
                /^``` foo\[i\]\(x\) ``` see docs x+…$/,
            )
        })

        it('should not close a four-backtick fence on three backticks', () => {
            const description = `\`\`\`\`\n\`\`\`\n[a](b)\n\`\`\`\`\n[c](d)${pad('x')}`

            expect(previewDescription(description, LIMIT)).toMatch(
                /^```` ``` \[a\]\(b\) ```` c x+…$/,
            )
        })
    })

    // Todoist allows descriptions of about 16,000 characters.
    it.each([
        ['opening brackets', '['.repeat(100_000)],
        ['link openers', '[a]('.repeat(25_000)],
        ['links without a closing parenthesis', '[a](b '.repeat(20_000)],
        ['nested brackets', '[[a]'.repeat(25_000)],
        ['backticks', '`a'.repeat(50_000)],
        ['parentheses in a destination', `[a](${'(b'.repeat(50_000)}`],
        ['spaces before a title', `[a](b${' '.repeat(100_000)}`],
    ])('should handle a long run of unmatched %s quickly', (_, description) => {
        const started = performance.now()
        previewDescription(description, LIMIT)
        expect(performance.now() - started).toBeLessThan(500)
    })
})
