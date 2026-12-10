const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

// A fence opens a code block. A backtick fence's info string has no backticks, so a line that
// starts with an inline span such as ```x``` is prose, not a fence.
const OPEN_FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/
const CLOSE_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const BACKTICK_RUN = /`+/g
// A link or image not escaped by a backslash: one level of brackets in its text, a non-empty
// destination with one level of parentheses, and an optional title. Each repeated part starts with
// a character the others can't, so a long run of unmatched delimiters or spaces costs linear time.
const LINK =
    /(?<!\\)!?\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\([ \t]*(?:<[^<>\n]+>|(?:[^()\s]|\([^()\s]*\))+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*\)/g
const SCHEME_CHAR = /[A-Za-z0-9+.-]/
const URL_CHAR = /[^\s<>"]/u

/**
 * A preview of a description longer than `threshold` graphemes, for a list of tasks: link and
 * image destinations dropped (their text stays), whitespace collapsed to single spaces, and
 * cut to `limit` graphemes, the last one "…", when it is still too long. Undefined when the
 * description fits.
 *
 * Only destinations go: they are most of a link-heavy description's length, and a URL cut in
 * half reads as a real one. Other markdown is left alone, since stripping it changes text that
 * isn't markdown, such as `__init__.py`. Code spans and code blocks keep their links.
 */
function previewDescription(
    description: string,
    limit: number,
    threshold = limit,
): string | undefined {
    if (!exceedsGraphemes(description, threshold)) {
        return undefined
    }
    const text = dropLinkDestinations(description).replace(/\s+/g, ' ').trim()
    if (!text) {
        return '…'
    }
    const end = cutOffset(text, limit)
    return end === undefined ? text : `${text.slice(0, urlAcross(text, end) ?? end).trimEnd()}…`
}

/** Where the first `limit - 1` graphemes end, when the text has more than `limit`. */
function cutOffset(text: string, limit: number): number | undefined {
    let count = 0
    let end = 0
    for (const { index } of graphemes.segment(text)) {
        if (count === limit) return end
        if (count === limit - 1) end = index
        count++
    }
    return undefined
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

/**
 * Where a URL that a cut at `end` would halve begins, so the cut can drop all of it rather than
 * leave a URL that reads as a real one. The scheme is ASCII, so adjacent prose before it is kept.
 * The host, path and query may contain Unicode.
 */
function urlAcross(text: string, end: number): number | undefined {
    let at = text.indexOf('://', text.lastIndexOf(' ', end - 1) + 1)
    while (at !== -1) {
        let start = at
        while (start > 0 && SCHEME_CHAR.test(text[start - 1] ?? '')) start--
        if (start >= end) return undefined
        let urlEnd = at + 3
        while (urlEnd < text.length && URL_CHAR.test(text[urlEnd] ?? '')) urlEnd++
        if (start < at && end < urlEnd) return start
        at = text.indexOf('://', urlEnd)
    }
    return undefined
}

function dropLinkDestinations(markdown: string): string {
    let fence: { marker: string; length: number } | undefined
    const parts: string[] = []
    const prose: string[] = []
    function flushProse() {
        if (prose.length === 0) return
        const paragraph = prose.join('\n')
        // An indented block may contain literal Markdown examples.
        parts.push(/^(?: {4}| {0,3}\t)/m.test(paragraph) ? paragraph : stripLinks(paragraph))
        prose.length = 0
    }

    for (const line of markdown.split(/\r?\n/)) {
        if (fence) {
            const close = CLOSE_FENCE.exec(line)?.[1]
            if (close && close[0] === fence.marker && close.length >= fence.length) {
                fence = undefined
            }
            parts.push(line)
            continue
        }
        const open = OPEN_FENCE.exec(line)?.[1]
        if (open || !line.trim()) {
            flushProse()
            if (open) fence = { marker: open[0] ?? '`', length: open.length }
            parts.push(line)
        } else {
            // Inline code can span any number of lines within the paragraph.
            prose.push(line)
        }
    }
    flushProse()
    return parts.join('\n')
}

function stripLinks(text: string, inLabel = false): string {
    const spans = codeSpans(text)
    // Links come in offset order, so one walk through the spans serves them all.
    let span = 0
    return text.replace(LINK, (link: string, label: string, offset: number) => {
        while (span < spans.length && (spans[span]?.end ?? 0) <= offset) span++
        const current = spans[span]
        if (current && current.start <= offset) return link
        // A linked image is an image inside a link's text.
        return inLabel ? label : stripLinks(label, true)
    })
}

/**
 * The text's code spans, in order. As in CommonMark, a run of backticks opens a span that the
 * next run of the same length closes; a run with no such partner is plain text.
 */
function codeSpans(text: string): Array<{ start: number; end: number }> {
    const runs = [...text.matchAll(BACKTICK_RUN)]
    const nextOfSameLength: number[] = []
    const latest = new Map<number, number>()
    for (let i = runs.length - 1; i >= 0; i--) {
        const length = runs[i]?.[0].length ?? 0
        nextOfSameLength[i] = latest.get(length) ?? -1
        latest.set(length, i)
    }
    const spans: Array<{ start: number; end: number }> = []
    for (let i = 0; i < runs.length; i++) {
        const close = runs[nextOfSameLength[i] ?? -1]
        if (!close) continue
        spans.push({ start: runs[i]?.index ?? 0, end: close.index + close[0].length })
        i = nextOfSameLength[i] ?? i
    }
    return spans
}

export { previewDescription }
