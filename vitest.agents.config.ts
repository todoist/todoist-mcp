import { defineConfig } from 'vitest/config'

// The agent tooling's own tests, kept apart from the package's: `npm test` runs what ships, and
// runs before every publish. These run in CI on every pull request, and in `npm run verify` when
// something they read changed. See docs/agents.md.
export default defineConfig({
    test: {
        environment: 'node',
        include: ['.agents/scripts/**/*.test.ts'],
    },
})
