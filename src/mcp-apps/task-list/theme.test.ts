import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// The host tells the widget its theme through `useHostStyles`, which sets `data-theme` on
// <html>. The widget only follows it if every colour comes from a token that has a value
// for both themes.

const widgetDir = join(process.cwd(), 'src/mcp-apps/task-list')
const stylesheets = readdirSync(widgetDir).filter((file) => file.endsWith('.css'))

const DARK_TOKENS_SELECTOR = ":root[data-theme='dark']"
const COLOUR_LITERAL =
    /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\(/i
// Custom properties count as colour properties: `.priority4` sets `--fill` for the checkbox.
const COLOUR_PROPERTY =
    /^(?:--[\w-]+|color|background(?:-color)?|fill|stroke|border(?:-(?:top|right|bottom|left))?(?:-color)?|outline(?:-color)?|box-shadow|text-decoration(?:-color)?|caret-color|accent-color)$/i
// What a colour property may hold besides `var(...)`, so a named colour such as `red` is caught.
const NON_COLOUR_WORD =
    /^(?:none|transparent|inherit|initial|unset|currentcolor|solid|dashed|dotted|-?\d*\.?\d+(?:px|em|rem|%)?)$/i

type Block = { file: string; selector: string; declarations: string[] }

function readBlocks(file: string): Block[] {
    const css = readFileSync(join(widgetDir, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector = '', body = '']) => ({
        file,
        selector: selector.trim().replace(/\s+/g, ' '),
        declarations: body
            .split(';')
            .map((declaration) => declaration.trim().replace(/\s+/g, ' '))
            .filter(Boolean),
    }))
}

const blocks = stylesheets.flatMap(readBlocks)

function isLightTokenBlock(block: Block) {
    return block.file === 'styles.css' && block.selector.split(', ').includes(':root')
}

function isDarkTokenBlock(block: Block) {
    return block.file === 'styles.css' && block.selector === DARK_TOKENS_SELECTOR
}

function splitDeclaration(declaration: string) {
    const separator = declaration.indexOf(':')
    return {
        property: declaration.slice(0, separator).trim(),
        value: declaration.slice(separator + 1).trim(),
    }
}

function hasColourLiteral(declaration: string) {
    if (COLOUR_LITERAL.test(declaration)) {
        return true
    }

    const { property, value } = splitDeclaration(declaration)
    if (!COLOUR_PROPERTY.test(property)) {
        return false
    }

    return value
        .replace(/var\([^)]*\)/g, ' ')
        .split(/[\s,]+/)
        .filter(Boolean)
        .some((word) => !NON_COLOUR_WORD.test(word))
}

function tokens(block: Block | undefined) {
    return new Map(
        (block?.declarations ?? [])
            .map(splitDeclaration)
            .filter(({ property }) => property.startsWith('--'))
            .map(({ property, value }) => [property, value]),
    )
}

function tokenNames(block: Block | undefined) {
    return [...tokens(block).keys()].sort()
}

describe('task-list widget theme', () => {
    it('takes every colour outside the token blocks from a token', () => {
        const literals = blocks
            .filter((block) => !isLightTokenBlock(block) && !isDarkTokenBlock(block))
            .flatMap((block) =>
                block.declarations
                    .filter(hasColourLiteral)
                    .map((declaration) => `${block.file} ${block.selector} { ${declaration} }`),
            )

        expect(literals).toEqual([])
    })

    it('gives every token a dark value', () => {
        const lightTokens = tokenNames(blocks.find(isLightTokenBlock))
        const darkTokens = tokenNames(blocks.find(isDarkTokenBlock))

        expect(lightTokens.length).toBeGreaterThan(0)
        expect(darkTokens).toEqual(lightTokens)
    })

    it.each([
        '--product-library-background-base-primary',
        '--product-library-display-primary-idle-tint',
    ])('gives %s a different value in the dark theme', (token) => {
        const light = tokens(blocks.find(isLightTokenBlock)).get(token)
        const dark = tokens(blocks.find(isDarkTokenBlock)).get(token)

        expect(light).toBeDefined()
        expect(dark).not.toBe(light)
    })

    it('only references tokens that are defined', () => {
        const defined = new Set(tokenNames(blocks.find(isLightTokenBlock)))
        const referenced = blocks.flatMap((block) =>
            block.declarations.flatMap((declaration) =>
                [...declaration.matchAll(/var\((--product-library-[\w-]+)/g)].map(
                    ([, name = '']) => `${block.file} ${name}`,
                ),
            ),
        )

        expect(referenced.filter((entry) => !defined.has(entry.split(' ')[1] ?? ''))).toEqual([])
    })
})
