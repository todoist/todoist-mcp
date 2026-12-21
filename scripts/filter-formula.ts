/**
 * Reads a filter written with priorities (p1 to p4) and the Inbox (#Inbox or ##Inbox) as
 * a boolean formula, so an eval can judge what it selects rather than how it is spelled.
 * As in Todoist, ! binds tightest, then &, then |, and a comma separates lists, which
 * only works outside parentheses.
 */
type Task = { priority: number; inInbox: boolean }
type Formula = (task: Task) => boolean

const TOKEN = /\s*(p[1-4]\b|##?inbox\b|[()&|!,])/iy

function tokenize(filter: string): string[] | string {
    const tokens: string[] = []
    TOKEN.lastIndex = 0
    while (TOKEN.lastIndex < filter.trimEnd().length) {
        const start = TOKEN.lastIndex
        const match = TOKEN.exec(filter)
        if (!match) return `unexpected text at "${filter.slice(start).trim()}"`
        tokens.push(match[1].toLowerCase())
    }
    return tokens
}

function parse(tokens: string[]): Formula | string {
    let at = 0
    const lists = (): Formula => {
        const parts = [any()]
        while (tokens[at] === ',') {
            at++
            parts.push(any())
        }
        return (task) => parts.some((part) => part(task))
    }
    const any = (): Formula => {
        const parts = [all()]
        while (tokens[at] === '|') {
            at++
            parts.push(all())
        }
        return (task) => parts.some((part) => part(task))
    }
    const all = (): Formula => {
        const parts = [not()]
        while (tokens[at] === '&') {
            at++
            parts.push(not())
        }
        return (task) => parts.every((part) => part(task))
    }
    const not = (): Formula => {
        if (tokens[at] !== '!') return term()
        at++
        const inner = not()
        return (task) => !inner(task)
    }
    const term = (): Formula => {
        const token = tokens[at++]
        if (token === '(') {
            const inner = any()
            if (tokens[at++] !== ')') throw new Error('unclosed parenthesis')
            return inner
        }
        if (token?.startsWith('p')) {
            const priority = Number(token.slice(1))
            return (task) => task.priority === priority
        }
        if (token?.endsWith('inbox')) return (task) => task.inInbox
        throw new Error(token ? `unexpected "${token}"` : 'unexpected end')
    }
    try {
        const formula = lists()
        return at === tokens.length ? formula : `unexpected "${tokens[at]}"`
    } catch (error) {
        return (error as Error).message
    }
}

/**
 * Null when `filter` selects exactly the tasks `expected` picks, among every priority
 * inside and outside the Inbox; otherwise why not.
 */
export function judgeFilterFormula(filter: string, expected: Formula): string | null {
    const tokens = tokenize(filter)
    if (typeof tokens === 'string') return tokens
    const formula = parse(tokens)
    if (typeof formula === 'string') return formula
    for (const priority of [1, 2, 3, 4]) {
        for (const inInbox of [false, true]) {
            const task = { priority, inInbox }
            if (formula(task) !== expected(task)) {
                const where = inInbox ? 'in the Inbox' : 'outside the Inbox'
                return `${formula(task) ? 'selects' : 'misses'} p${priority} tasks ${where}`
            }
        }
    }
    return null
}
