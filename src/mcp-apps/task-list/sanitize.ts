import type { DOMPurify as DOMPurifyInstance } from 'dompurify'

export const TASK_CONTENT_SANITIZE_CONFIG = {
    ALLOWED_TAGS: ['strong', 'em', 'a', 'code', 'del', 's'],
    ALLOWED_ATTR: ['href'],
}

export type AnchorHookPurifier = Pick<DOMPurifyInstance, 'addHook' | 'removeHook'>

/**
 * Sets external link attributes directly on sanitized anchor DOM nodes
 * during DOMPurify's `afterSanitizeAttributes` phase, avoiding post-sanitization
 * HTML string mutation.
 */
export function setAnchorAttributesHook(node: Element): void {
    if (node.tagName.toUpperCase() === 'A' && node.hasAttribute('href')) {
        node.setAttribute('target', '_blank')
        node.setAttribute('rel', 'noopener noreferrer')
    }
}

export function runWithAnchorAttributesHook<T>(purify: AnchorHookPurifier, run: () => T): T {
    purify.addHook('afterSanitizeAttributes', setAnchorAttributesHook)
    try {
        return run()
    } finally {
        purify.removeHook('afterSanitizeAttributes', setAnchorAttributesHook)
    }
}
