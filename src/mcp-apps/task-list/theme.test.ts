import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// The host tells the widget its theme through `useHostStyles`, which sets `data-theme` on
// <html>. The widget only follows it if every colour comes from a token that has a value
// for both themes.

const widgetDir = join(process.cwd(), 'src/mcp-apps/task-list')
const stylesheets = readdirSync(widgetDir).filter((file) => file.endsWith('.css'))

const DARK_TOKENS_SELECTOR = ":root[data-theme='dark']"
const COLOUR_LITERAL = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(|\b(?:white|black)\b/i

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

function tokenNames(block: Block | undefined) {
    return (block?.declarations ?? [])
        .map((declaration) => declaration.split(':')[0]?.trim() ?? '')
        .filter((name) => name.startsWith('--'))
        .sort()
}

describe('task-list widget theme', () => {
    it('takes every colour outside the token blocks from a token', () => {
        const literals = blocks
            .filter((block) => !isLightTokenBlock(block) && !isDarkTokenBlock(block))
            .flatMap((block) =>
                block.declarations
                    .filter((declaration) => COLOUR_LITERAL.test(declaration))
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
