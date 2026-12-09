import DOMPurify from 'dompurify'
import snarkdown from 'snarkdown'

// A separate instance, so the hook below applies to task content only.
const purify = DOMPurify(window)

// Link attributes go on the sanitised element, never into the serialised HTML
// afterwards: rewriting the string can match `<a ` inside an `href` value and
// inject attributes the allowlist removed.
purify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A' && node.hasAttribute('href')) {
        node.setAttribute('target', '_blank')
        node.setAttribute('rel', 'noopener noreferrer')
    }
})

/**
 * A task's markdown content as HTML that is safe to insert: inline formatting
 * and links only, with every link opening in a new tab.
 */
export function sanitizeTaskContent(content: string): string {
    return purify.sanitize(snarkdown(content), {
        ALLOWED_TAGS: ['strong', 'em', 'a', 'code', 'del', 's'],
        ALLOWED_ATTR: ['href'],
    })
}
