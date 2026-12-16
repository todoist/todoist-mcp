#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { format } from 'oxfmt'
import config from '../.oxfmtrc.json' with { type: 'json' }

const [version, manifestPath] = process.argv.slice(2)

if (!version) {
    console.error('Usage: bump-plugin-version.mjs <version> [manifestPath]')
    process.exit(1)
}

const paths = manifestPath
    ? [manifestPath]
    : [
          '.claude-plugin/plugin.json',
          'plugins/todoist/.claude-plugin/plugin.json',
          'gemini-extension.json',
          'server.json',
      ]

for (const path of paths) {
    const manifest = JSON.parse(readFileSync(path, 'utf8'))
    manifest.version = version
    const json = JSON.stringify(manifest, null, config.tabWidth)
    const { code, errors } = await format('manifest.json', json, config)
    if (errors.length) {
        throw new Error(`Failed to format ${path}: ${errors[0].message}`)
    }
    writeFileSync(path, code)
    console.log(`Updated ${path} to ${version}`)
}
