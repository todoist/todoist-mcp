import { describe, expect, it } from 'vitest'
import { markdownToText } from './markdown-to-text.js'

describe('markdownToText', () => {
    it.each([
        ['a link to its text', 'See [the docs](https://example.com/a_b) now', 'See the docs now'],
        ['an image to its alt text', '![diagram](https://example.com/d.png)', 'diagram'],
        ['bold, italic and both', '**bold** *italic* ***both***', 'bold italic both'],
        ['underscore emphasis', '__bold__ and _italic_', 'bold and italic'],
        ['strikethrough', '~~gone~~', 'gone'],
        ['inline code', 'run `npm test`', 'run npm test'],
        ['a heading marker', '### Links', 'Links'],
        ['a blockquote marker', '> quoted', 'quoted'],
        ['code fences, keeping the code', '```ts\nconst a = 1\n```', 'const a = 1'],
        ['a horizontal rule', 'above\n\n---\n\nbelow', 'above below'],
        ['line breaks to single spaces', 'one\n\ntwo\n  three', 'one two three'],
    ])('should turn %s', (_, markdown, text) => {
        expect(markdownToText(markdown)).toBe(text)
    })

    it.each([
        ['underscores inside words', 'snake_case_name', 'snake_case_name'],
        ['a lone asterisk', '2 * 3 = 6', '2 * 3 = 6'],
        ['list markers', '- one\n- two', '- one - two'],
        ['a bare URL', 'https://example.com/a_b_c', 'https://example.com/a_b_c'],
        [
            'asterisks in inline code',
            "run `find . -name '*.ts' -o -name '*.js'`",
            "run find . -name '*.ts' -o -name '*.js'",
        ],
        ['markers in a fenced block', '```\n**not bold** [x](y)\n```', '**not bold** [x](y)'],
    ])('should keep %s', (_, markdown, text) => {
        expect(markdownToText(markdown)).toBe(text)
    })

    it.each([
        ['opening brackets', '['.repeat(100_000)],
        ['link openers', '[a]('.repeat(25_000)],
        ['asterisks', '*a'.repeat(50_000)],
        ['underscores', ' _a'.repeat(35_000)],
    ])('should handle a long run of unmatched %s quickly', (_, markdown) => {
        const started = performance.now()
        markdownToText(markdown)
        expect(performance.now() - started).toBeLessThan(500)
    })
})
