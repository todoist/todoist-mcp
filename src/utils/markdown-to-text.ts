const FENCE = /^ {0,3}(`{3,}|~{3,})/
const INLINE_CODE = /(`[^`\n]+`)/

/**
 * Turns markdown into one line of plain text, for a preview: link and image
 * syntax collapse to their text, and emphasis, heading, quote and rule markers are
 * dropped. Code is kept as written, without its backticks or fences. Bare URLs and
 * list markers stay as they are.
 *
 * Every pattern stops at the next delimiter it could match, so the time taken grows
 * with the length of the text, not its square, even when delimiters are unmatched.
 */
function markdownToText(markdown: string): string {
    const parts: string[] = []
    let prose: string[] = []
    let inFence = false
    for (const line of markdown.split('\n')) {
        if (FENCE.test(line)) {
            parts.push(stripProse(prose.join('\n')))
            prose = []
            inFence = !inFence
        } else if (inFence) {
            parts.push(line)
        } else {
            prose.push(line)
        }
    }
    parts.push(stripProse(prose.join('\n')))
    return parts.join(' ').replace(/\s+/g, ' ').trim()
}

function stripProse(text: string): string {
    const withoutLinks = text.replace(/!?\[([^[\]\n]*)\]\([^()[\]\s]*\)/g, '$1')
    return withoutLinks
        .split(INLINE_CODE)
        .map((part, index) => (index % 2 === 1 ? part.slice(1, -1) : stripFormatting(part)))
        .join('')
}

function stripFormatting(text: string): string {
    return text
        .replace(/^ {0,3}([-*_])([ \t]*\1){2,}[ \t]*$/gm, '')
        .replace(/^ {0,3}#{1,6}[ \t]+/gm, '')
        .replace(/^ {0,3}>[ \t]?/gm, '')
        .replace(/(\*{1,3})([^*\s](?:[^*\n]*[^*\s])?)\1/g, '$2')
        .replace(/(^|\W)(_{1,3})([^_\s](?:[^_\n]*[^_\s])?)\2(?=\W|$)/g, '$1$3')
        .replace(/~~([^~\n]+)~~/g, '$1')
}

export { markdownToText }
