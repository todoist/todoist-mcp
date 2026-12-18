import type { z } from 'zod'
import { redactQuotedText } from './batch-failures.js'

const REDACTED = '[redacted]'

/** A Todoist ID, alone or prefixed (`task:<id>`): numeric, or 16 base62 characters with a digit. */
const TODOIST_ID = /^(?:[a-z]+:)?(?:\d{1,20}|(?=[A-Za-z]*\d)[A-Za-z0-9]{16})$/
const ID_KEY = /^(?:ids?|[a-z][a-zA-Z]*(?:Ids?|Uids?))$/
const DATE =
    /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/
const DATE_KEY = /^(?:since|until|date|dateFrom|dateTo|[a-z][a-zA-Z]*Date)$/

// Tool arguments and schemas nest only a few levels deep. Anything deeper is cut
// off, so each walk ends whatever it is given.
const MAX_DEPTH = 10

/** What a tool's input schema says about each argument name, wherever it appears. */
type ArgumentShapes = {
    /** The strings the schema allows under a name, from its enums and literals. */
    choices: Map<string, Set<string>>
    /** Names whose value can carry keys or values the schema does not name. */
    freeForm: Set<string>
}

const SHAPES = new WeakMap<object, ArgumentShapes>()

function shapesOf(parameters: Record<string, unknown>): ArgumentShapes {
    const cached = SHAPES.get(parameters)
    if (cached) return cached
    const shapes: ArgumentShapes = { choices: new Map(), freeForm: new Set() }
    for (const [name, schema] of Object.entries(parameters)) {
        collectShapes(schema as z.ZodType, name, shapes, 0)
    }
    SHAPES.set(parameters, shapes)
    return shapes
}

function collectShapes(
    schema: z.ZodType,
    name: string,
    shapes: ArgumentShapes,
    depth: number,
): void {
    if (depth > MAX_DEPTH || !schema?._zod) return
    const def = schema._zod.def as unknown as Record<string, unknown> & { type: string }
    const next = (inner: unknown, innerName = name): void =>
        collectShapes(inner as z.ZodType, innerName, shapes, depth + 1)
    const choose = (values: Iterable<unknown>) => {
        const choices = shapes.choices.get(name) ?? new Set<string>()
        for (const value of values) if (typeof value === 'string') choices.add(value)
        shapes.choices.set(name, choices)
    }

    switch (def.type) {
        case 'enum':
            return choose(Object.values(def.entries as Record<string, unknown>))
        case 'literal':
            return choose(def.values as Iterable<unknown>)
        case 'optional':
        case 'nullable':
        case 'default':
        case 'prefault':
        case 'nonoptional':
        case 'readonly':
        case 'catch':
            return next(def.innerType)
        case 'pipe':
            return next(def.in)
        case 'lazy':
            return next((def.getter as () => unknown)())
        case 'array':
            return next(def.element)
        case 'union':
            return (def.options as unknown[]).forEach((option) => next(option))
        case 'intersection':
            next(def.left)
            return next(def.right)
        case 'object': {
            for (const [key, inner] of Object.entries(def.shape as Record<string, unknown>)) {
                next(inner, key)
            }
            const catchall = (def.catchall as z.ZodType | undefined)?._zod.def.type
            if (catchall && catchall !== 'never') shapes.freeForm.add(name)
            return
        }
        case 'record':
        case 'map':
        case 'any':
        case 'unknown':
            shapes.freeForm.add(name)
    }
}

/**
 * A failed call as it may be logged: its arguments and its error with every
 * piece of the user's own text, such as a search, a filter, a name, a link or a
 * template's content, replaced by `[redacted]`.
 *
 * An argument's string is kept only when the tool's schema allows nothing else
 * there (an enum or a literal), when it is a Todoist ID under an ID's name, a date
 * under a date's name, or empty. A value whose schema lets the caller choose its
 * keys is redacted whole. The words of every redacted string are then removed
 * from the error's message and fields, which often repeat what the caller sent.
 */
export function loggedFailure(
    parameters: Record<string, unknown>,
    args: unknown,
    error: unknown,
): { args: unknown; error: unknown } {
    const sensitive = new Set<string>()
    const loggedArgs = redactArgs(args, '', 0, shapesOf(parameters), sensitive)
    return { args: loggedArgs, error: redactError(error, wordsOf(sensitive), 0) }
}

function redactArgs(
    value: unknown,
    name: string,
    depth: number,
    shapes: ArgumentShapes,
    sensitive: Set<string>,
): unknown {
    if (shapes.freeForm.has(name)) {
        collectStrings(value, sensitive, depth)
        return REDACTED
    }
    if (typeof value === 'string') {
        if (isLoggable(name, value, shapes)) return value
        sensitive.add(value)
        return REDACTED
    }
    if (value === null || typeof value !== 'object') return value
    if (depth >= MAX_DEPTH) return '[truncated]'
    // Items take their argument's name: `ids` holds IDs, `labels` holds names.
    if (Array.isArray(value)) {
        return value.map((item) => redactArgs(item, name, depth + 1, shapes, sensitive))
    }
    if (!isPlainObject(value)) {
        collectStrings(value, sensitive, depth)
        return REDACTED
    }
    return Object.fromEntries(
        Object.entries(value).map(([key, inner]) => [
            key,
            redactArgs(inner, key, depth + 1, shapes, sensitive),
        ]),
    )
}

function isLoggable(name: string, value: string, shapes: ArgumentShapes): boolean {
    if (value === '' || shapes.choices.get(name)?.has(value)) return true
    if (ID_KEY.test(name)) return TODOIST_ID.test(value)
    return DATE_KEY.test(name) && DATE.test(value)
}

function collectStrings(value: unknown, into: Set<string>, depth: number): void {
    if (typeof value === 'string') {
        into.add(value)
    } else if (value !== null && typeof value === 'object' && depth < MAX_DEPTH) {
        for (const [key, inner] of Object.entries(value)) {
            into.add(key)
            collectStrings(inner, into, depth + 1)
        }
    }
}

// Parts of a link that say nothing about the user.
const COMMON_WORDS = new Set(['http', 'https', 'www', 'com', 'app', 'todoist', 'task', 'project'])

/** The words of each redacted string, longest first, to remove from the error. */
function wordsOf(strings: Set<string>): RegExp | null {
    const words = new Set<string>()
    for (const text of strings) {
        for (const word of text.split(/[^\p{L}\p{N}]+/u)) {
            if (word.length >= 3 && !COMMON_WORDS.has(word.toLowerCase())) words.add(word)
        }
    }
    if (words.size === 0) return null
    const sorted = [...words].sort((a, b) => b.length - a.length)
    return new RegExp(
        sorted.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
        'giu',
    )
}

function redactText(text: string, words: RegExp | null): string {
    const unquoted = redactQuotedText(text)
    return words ? unquoted.replace(words, REDACTED) : unquoted
}

/**
 * The error as logged: quoted text and the words of redacted arguments removed
 * from its message, its stack's message and every string field, its cause
 * included. Its own fields, such as an HTTP status, are kept.
 */
function redactError(error: unknown, words: RegExp | null, depth: number): unknown {
    if (typeof error === 'string') return redactText(error, words)
    if (error === null || typeof error !== 'object' || depth >= MAX_DEPTH) return error
    if (Array.isArray(error)) return error.map((item) => redactError(item, words, depth + 1))
    if (!(error instanceof Error)) {
        return Object.fromEntries(
            Object.entries(error).map(([key, value]) => [
                key,
                redactError(value, words, depth + 1),
            ]),
        )
    }

    const cause = error.cause === undefined ? undefined : redactError(error.cause, words, depth + 1)
    const redacted = new Error('', cause === undefined ? undefined : { cause })
    for (const [key, value] of Object.entries(error)) {
        ;(redacted as unknown as Record<string, unknown>)[key] = redactError(
            value,
            words,
            depth + 1,
        )
    }
    redacted.name = error.name
    redacted.message = redactText(error.message, words)
    // The frames name only server code, so only the message at the top is redacted,
    // unless the stack doesn't repeat the message as it is.
    const { stack } = error
    redacted.stack =
        stack && error.message && stack.includes(error.message)
            ? stack.replace(error.message, () => redacted.message)
            : stack && redactText(stack, words)
    return redacted
}

function isPlainObject(value: object): value is Record<string, unknown> {
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
}
