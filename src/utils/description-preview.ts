const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

// A fence opens a code block. A backtick fence's info string has no backticks, so a line that
// starts with an inline span such as ```x``` is prose, not a fence.
const OPEN_FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/
const CLOSE_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const CODE_SPAN = /`[^`\n]+`/g
// A link or image: one level of brackets in its text, one level of parentheses in its
// destination, and an optional title. Each repeated part starts with a character the others
// can't, so a long run of unmatched delimiters costs linear time.
const LINK =
    /!?\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\([ \t]*(?:<[^<>\n]*>|(?:[^()\s]|\([^()\s]*\))*)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*\)/g
const PARTIAL_URL = /\S*:\/\/\S*$/

/**
 * A preview of a description longer than `limit` graphemes, for a list of tasks: link and
 * image destinations dropped (their text stays), whitespace collapsed to single spaces, and
 * cut to `limit` graphemes, the last one "…", when it is still too long. Undefined when the
 * description fits.
 *
 * Only destinations go: they are most of a link-heavy description's length, and a URL cut in
 * half reads as a real one. Other markdown is left alone, since stripping it changes text that
 * isn't markdown, such as `__init__.py`. Code spans and fenced code keep their links.
 */
function previewDescription(description: string, limit: number): string | undefined {
    if (!exceedsGraphemes(description, limit)) {
        return undefined
    }
    const text = dropLinkDestinations(description).replace(/\s+/g, ' ').trim()
    const kept: string[] = []
    for (const { segment } of graphemes.segment(text)) {
        if (kept.length === limit) {
            return `${cutBefore(kept.slice(0, limit - 1), kept[limit - 1] ?? '')}…`
        }
        kept.push(segment)
    }
    return text
}

function exceedsGraphemes(text: string, limit: number): boolean {
    // A grapheme is at least one UTF-16 unit, so a short string fits without counting.
    if (text.length <= limit) {
        return false
    }
    let count = 0
    for (const _ of graphemes.segment(text)) {
        if (++count > limit) return true
    }
    return false
}

/** The kept text, without a URL the cut would leave half of. */
function cutBefore(kept: string[], next: string): string {
    const head = kept.join('')
    const midToken = next.trim() !== '' && !/\s$/.test(head)
    return (midToken ? head.replace(PARTIAL_URL, '') : head).trimEnd()
}

function dropLinkDestinations(markdown: string): string {
    const out: string[] = []
    let prose: string[] = []
    let fence: { marker: string; length: number } | undefined
    for (const line of markdown.split('\n')) {
        if (fence) {
            out.push(line)
            const close = CLOSE_FENCE.exec(line)?.[1]
            if (close && close[0] === fence.marker && close.length >= fence.length) {
                fence = undefined
            }
            continue
        }
        const open = OPEN_FENCE.exec(line)?.[1]
        if (open) {
            out.push(stripLinks(prose.join('\n')), line)
            prose = []
            fence = { marker: open[0] ?? '`', length: open.length }
            continue
        }
        prose.push(line)
    }
    out.push(stripLinks(prose.join('\n')))
    return out.join('\n')
}

function stripLinks(text: string): string {
    // Twice, for a linked image: the image goes first, then the link around it.
    let result = text
    for (let pass = 0; pass < 2; pass++) {
        const spans = [...result.matchAll(CODE_SPAN)]
        // Links come in offset order, so one walk through the spans serves them all.
        let span = 0
        const next = result.replace(LINK, (link: string, label: string, offset: number) => {
            while (span < spans.length && endOf(spans[span]) <= offset) span++
            const current = spans[span]
            return current && current.index <= offset ? link : label
        })
        if (next === result) break
        result = next
    }
    return result
}

function endOf(match: RegExpExecArray | undefined): number {
    return match ? match.index + match[0].length : 0
}

export { previewDescription }
