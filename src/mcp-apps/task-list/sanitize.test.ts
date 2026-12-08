import { describe, expect, it, vi } from 'vitest'

import {
    runWithAnchorAttributesHook,
    setAnchorAttributesHook,
    TASK_CONTENT_SANITIZE_CONFIG,
    type AnchorHookPurifier,
} from './sanitize.js'

function createMockElement(tagName: string, attrs: Record<string, string> = {}): Element {
    const attributes = new Map(Object.entries(attrs))
    return {
        tagName,
        hasAttribute: (name: string) => attributes.has(name),
        getAttribute: (name: string) => attributes.get(name) ?? null,
        setAttribute: (name: string, value: string) => {
            attributes.set(name, value)
        },
    } as unknown as Element
}

describe('setAnchorAttributesHook', () => {
    it.each(['A', 'a'])(
        'adds target="_blank" and rel="noopener noreferrer" to <%s> elements with href',
        (tagName) => {
            const anchor = createMockElement(tagName, { href: 'https://example.com' })

            setAnchorAttributesHook(anchor)

            expect(anchor.getAttribute('target')).toBe('_blank')
            expect(anchor.getAttribute('rel')).toBe('noopener noreferrer')
            expect(anchor.getAttribute('href')).toBe('https://example.com')
        },
    )

    it('preserves href containing "<a " without breaking out of the attribute', () => {
        const href = 'https://example.com/?q=<a onmouseover=alert(1)'
        const anchor = createMockElement('A', { href })

        setAnchorAttributesHook(anchor)

        expect(anchor.getAttribute('href')).toBe(href)
        expect(anchor.getAttribute('target')).toBe('_blank')
        expect(anchor.getAttribute('rel')).toBe('noopener noreferrer')
    })

    it('does not add link attributes to anchor elements without href', () => {
        const anchor = createMockElement('A')

        setAnchorAttributesHook(anchor)

        expect(anchor.hasAttribute('target')).toBe(false)
        expect(anchor.hasAttribute('rel')).toBe(false)
    })

    it.each(['STRONG', 'EM', 'CODE', 'DEL', 'S', 'DIV'])(
        'ignores non-anchor %s elements',
        (tagName) => {
            const element = createMockElement(tagName, { href: 'https://example.com' })

            setAnchorAttributesHook(element)

            expect(element.hasAttribute('target')).toBe(false)
            expect(element.hasAttribute('rel')).toBe(false)
        },
    )
})

describe('runWithAnchorAttributesHook', () => {
    it('registers and removes the afterSanitizeAttributes hook around the callback', () => {
        const callOrder: string[] = []
        const purifier: AnchorHookPurifier = {
            addHook: vi.fn((entryPoint, hook) => {
                callOrder.push(`add:${entryPoint}`)
                expect(hook).toBe(setAnchorAttributesHook)
            }),
            removeHook: vi.fn((entryPoint, hook) => {
                callOrder.push(`remove:${entryPoint}`)
                expect(hook).toBe(setAnchorAttributesHook)
                return undefined
            }),
        }

        const result = runWithAnchorAttributesHook(purifier, () => {
            callOrder.push('run')
            return '<a href="https://todoist.com" target="_blank" rel="noopener noreferrer">Todoist</a>'
        })

        expect(result).toBe(
            '<a href="https://todoist.com" target="_blank" rel="noopener noreferrer">Todoist</a>',
        )
        expect(callOrder).toEqual([
            'add:afterSanitizeAttributes',
            'run',
            'remove:afterSanitizeAttributes',
        ])
    })

    it('removes the hook in finally even if the callback throws', () => {
        const removeHook = vi.fn()
        const purifier: AnchorHookPurifier = {
            addHook: vi.fn(),
            removeHook,
        }

        expect(() =>
            runWithAnchorAttributesHook(purifier, () => {
                throw new Error('sanitizer failure')
            }),
        ).toThrow('sanitizer failure')
        expect(removeHook).toHaveBeenCalledWith('afterSanitizeAttributes', setAnchorAttributesHook)
    })

    it('restricts allowed tags and attributes to the task content allowlist', () => {
        expect(TASK_CONTENT_SANITIZE_CONFIG).toEqual({
            ALLOWED_TAGS: ['strong', 'em', 'a', 'code', 'del', 's'],
            ALLOWED_ATTR: ['href'],
        })
    })
})
