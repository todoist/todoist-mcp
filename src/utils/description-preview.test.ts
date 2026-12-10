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

        it('should drop a URL the cut lands in the scheme of', () => {
            const description = `${'a'.repeat(LIMIT - 4)} https://example.com/a/long/path`

            expect(previewDescription(description, LIMIT)).toBe(`${'a'.repeat(LIMIT - 4)}…`)
        })

        it('should keep prose written without spaces around a URL the cut drops', () => {
            const prose = '詳細は'.repeat(30)
            const description = `${prose}：https://example.com/${'a'.repeat(LIMIT)}を参照`

            expect(previewDescription(description, LIMIT)).toBe(`${prose}：…`)
        })

        it.each(['https://example.com', 'https://example.com/a'])(
            'should keep unpunctuated Japanese prose attached to %s without showing a partial URL',
            (url) => {
                const prose = 'を参照' + '資料'.repeat(225)
                const description = '詳細は' + url + prose

                expect(previewDescription(description, LIMIT, 400)).toBe(
                    '詳細は…' + description.slice(3 + url.length, 199) + '…',
                )
            },
        )

        it.each(['https://例え.jp/', 'https://example.com/', 'https://example.com/a資料/'])(
            'should drop a Unicode URL cut inside its path after %s',
            (start) => {
                const description = 'See ' + start + '日本語'.repeat(150)

                expect(previewDescription(description, LIMIT)).toBe('See…')
            },
        )

        it.each([
            ['Japanese full stop', 'https://example.com/doc。この資料を'],
            ['Chinese comma', '请查看https://example.com/a，然后'],
            ['Unicode path before punctuation', '詳細はhttps://例え.jp/資料を参照してください。'],
        ])('should keep a short URL and following prose separated by a %s', (_, start) => {
            const description = start + '文'.repeat(450)

            expect(previewDescription(description, LIMIT, 400)).toBe(
                description.slice(0, 199) + '…',
            )
        })

        it('should drop a whole angle-bracketed Unicode URL even when its path has punctuation', () => {
            const description = 'Read <https://例え.jp/資料、目録/' + '章'.repeat(450) + '>'

            expect(previewDescription(description, LIMIT, 400)).toBe('Read…')
        })

        it('should show "…" for a description that is one long URL', () => {
            expect(previewDescription(`https://example.com/${'a'.repeat(LIMIT)}`, LIMIT)).toBe('…')
        })

        it('should still show that something was there when only link destinations made it long', () => {
            expect(previewDescription(`![](https://example.com/${'a'.repeat(LIMIT)})`, LIMIT)).toBe(
                '…',
            )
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

        it('should strip a linked image', () => {
            expect(
                previewDescription(
                    `[![logo](https://example.com/a.png)](https://example.com)${pad('x')}`,
                    LIMIT,
                ),
            ).toMatch(/^logo x+…$/)
        })

        it('should not read a stripped link and the text after it as another link', () => {
            expect(
                previewDescription(`[[AB-123]](https://example.com)(urgent)${pad('x')}`, LIMIT),
            ).toMatch(/^\[AB-123\]\(urgent\) x+…$/)
        })

        it('should leave a link whose bracket is escaped', () => {
            expect(previewDescription(`\\[sample](input)${pad('x')}`, LIMIT)).toMatch(
                /^\\\[sample\]\(input\) x+…$/,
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
        ])('should keep %s as written', (_, text) => {
            expect(previewDescription(`${text}${pad('x')}`, LIMIT)?.startsWith(`${text} x`)).toBe(
                true,
            )
        })

        it('should read a line opening with an inline code span as prose, not a fence', () => {
            expect(
                previewDescription(
                    `\`\`\`foo\`\`\` is gone, see [docs](https://example.com)${pad('x')}`,
                    LIMIT,
                ),
            ).toMatch(/^```foo``` is gone, see docs x+…$/)
        })

        it('should keep link syntax inside a code span', () => {
            expect(
                previewDescription(`call \`handlers[event](payload)\`${pad('x')}`, LIMIT),
            ).toMatch(/^call `handlers\[event\]\(payload\)` x+…$/)
        })

        it.each([
            ['indented code', 'Example:\n\n    handlers[event](payload)\n\n'],
            ['tab-indented code', 'Example:\n\n\thandlers[event](payload)\n\n'],
            ['multiline code span', 'Run `prepare()\nhandlers[event](payload)\nfinish()` then '],
        ])(
            'should preserve literal link syntax in %s and strip a prose link after it',
            (_, code) => {
                const preview = previewDescription(
                    `${code}[docs](https://example.com)${pad('x')}`,
                    LIMIT,
                )

                expect(preview).toContain('handlers[event](payload)')
                expect(preview).toContain('docs x')
                expect(preview).not.toContain('https://example.com')
            },
        )

        it.each([
            [
                'nested list',
                '- Read [spec](https://example.com)\n    - then [sub](https://example.com)',
                '- Read spec - then sub',
            ],
            [
                'loose nested list',
                '- Read [spec](https://example.com)\n\n    - then [sub](https://example.com)',
                '- Read spec - then sub',
            ],
            [
                'wrapped paragraph',
                'Read [spec](https://example.com)\n    then [docs](https://example.com)',
                'Read spec then docs',
            ],
            [
                'paragraph immediately after an indented block',
                '    handlers[event](payload)\nRead [docs](https://example.com)',
                'handlers[event](payload) Read docs',
            ],
        ])('should strip prose links in a %s', (_, markdown, expected) => {
            expect(previewDescription(markdown + pad('x'), LIMIT)).toContain(expected + ' x')
        })

        it('should keep link syntax inside fenced code, and strip links after the fence', () => {
            const description = `\`\`\`\nfoo[i](x)\n\`\`\`\nsee [docs](https://example.com)${pad('x')}`

            expect(previewDescription(description, LIMIT)).toMatch(
                /^``` foo\[i\]\(x\) ``` see docs x+…$/,
            )
        })

        it('should pair code spans by their number of backticks', () => {
            expect(
                previewDescription(
                    `Use \`\`foo\`\` and \`handlers[e](p)\`, see [docs](https://example.com) and \`\`bar\`\`${pad('x')}`,
                    LIMIT,
                ),
            ).toMatch(/^Use ``foo`` and `handlers\[e\]\(p\)`, see docs and ``bar`` x+…$/)
        })

        it('should close a fence on a line ending in CRLF', () => {
            const description = `\`\`\`\r\nfoo[i](x)\r\n\`\`\`\r\nsee [docs](https://example.com)${pad('x')}`

            expect(previewDescription(description, LIMIT)).toMatch(
                /^``` foo\[i\]\(x\) ``` see docs x+…$/,
            )
        })

        it('should close a tilde fence only on tildes', () => {
            const description = `~~~\n\`\`\`\n[a](b)\n~~~\n[c](d)${pad('x')}`

            expect(previewDescription(description, LIMIT)).toMatch(/^~~~ ``` \[a\]\(b\) ~~~ c x+…$/)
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
        ['spaces after a link opener', `[a](${' '.repeat(100_000)}`],
        ['tabs after an image opener', `![](${'\t'.repeat(100_000)}x`],
        ['URL schemes', `${'a://'.repeat(25_000)}`],
        ['combining marks on one letter', `a${'\u0301'.repeat(100_000)}${'b'.repeat(LIMIT)}`],
        [
            'backtick runs of different lengths',
            Array.from({ length: 400 }, (_, i) => '`'.repeat(i + 1)).join('a'),
        ],
    ])('should handle a long run of unmatched %s quickly', (_, description) => {
        const started = performance.now()
        previewDescription(description, LIMIT)
        expect(performance.now() - started).toBeLessThan(500)
    })
})
