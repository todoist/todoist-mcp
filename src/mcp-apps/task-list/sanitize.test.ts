// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'

import { sanitizeTaskContent } from './sanitize.js'

/** The first link's attributes, once the HTML is parsed the way the widget inserts it. */
function linkAttributes(html: string): Record<string, string> {
    const template = document.createElement('template')
    template.innerHTML = html
    const link = template.content.querySelector('a')
    return Object.fromEntries([...(link?.attributes ?? [])].map(({ name, value }) => [name, value]))
}

describe('sanitizeTaskContent', () => {
    it('opens links in a new tab', () => {
        expect(sanitizeTaskContent('Read [the docs](https://todoist.com/help)')).toBe(
            'Read <a href="https://todoist.com/help" target="_blank" rel="noopener noreferrer">the docs</a>',
        )
    })

    it('keeps "<a " in a link URL inside its href', () => {
        const html = sanitizeTaskContent(
            '[click](https://example.com/?q=<a onmouseover=alert.call b)',
        )

        expect(linkAttributes(html)).toEqual({
            href: 'https://example.com/?q=<a onmouseover=alert.call b',
            target: '_blank',
            rel: 'noopener noreferrer',
        })
    })

    it('keeps inline formatting', () => {
        expect(sanitizeTaskContent('**bold** _em_ `code` ~~gone~~')).toBe(
            '<strong>bold</strong> <em>em</em> <code>code</code> <s>gone</s>',
        )
    })

    it('strips tags outside the allowlist, keeping their text', () => {
        expect(
            sanitizeTaskContent(
                '<img src=x onerror=alert(1)><script>alert(1)</script><div>Hi</div>',
            ),
        ).toBe('Hi')
    })

    it('drops a javascript: URL and leaves the link without new-tab attributes', () => {
        expect(sanitizeTaskContent('[run](javascript:void0)')).toBe('<a>run</a>')
    })
})
