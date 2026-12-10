import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv'
import { listAdvertisedTools } from '@todoist/mcp-core/testing'
import { describe, expect, it } from 'vitest'
import { getMcpServer } from './mcp-server.js'

/**
 * Clients cache `tools/list` for up to an hour and check each result against the output schema
 * they cached, rejecting a missing required field or a property it doesn't declare. The next
 * major release trims results: it drops `totalCount` and default task fields, and adds `notes`,
 * `descriptionPreview`, `unjoinedTotal` and a created section's `projectId`. This release declares
 * that shape ahead of time, so a client that cached these schemas still accepts those results.
 */
const NEXT_RELEASE_RESULTS: Array<[string, Record<string, unknown>]> = [
    [
        'find-tasks',
        {
            tasks: [
                { id: '1', content: 'Plain', priority: 'p4', projectId: 'p' },
                {
                    id: '2',
                    content: 'Long',
                    priority: 'p1',
                    projectId: 'p',
                    descriptionPreview: 'A…',
                },
            ],
            hasMore: false,
            notes: ['Some descriptions are too long to list.'],
        },
    ],
    [
        'fetch-object',
        {
            type: 'task',
            id: '1',
            object: { id: '1', content: 'Done', priority: 'p4', projectId: 'p', checked: true },
        },
    ],
    [
        'find-projects',
        {
            projects: [],
            hasMore: false,
            unjoinedProjects: [],
            unjoinedTotal: 40,
            notes: ['Check with the user before joining.'],
        },
    ],
    ['find-labels', { labels: [], hasMore: false, nextCursor: 'next' }],
    [
        'add-sections',
        {
            sections: [{ id: 's', name: 'Next', sectionOrder: 1, projectId: 'p' }],
            failures: [],
            totalRequested: 1,
            successCount: 1,
            failureCount: 0,
        },
    ],
    ['get-overview', { type: 'account_overview', notes: ['A caveat.'] }],
]

describe('output schemas', () => {
    it.each(NEXT_RELEASE_RESULTS)(
        'should accept the next release’s %s result',
        async (name, result) => {
            const tools = await listAdvertisedTools(getMcpServer({ token: 'test-token' }))
            const schema = tools.find((tool) => tool.name === name)?.outputSchema

            expect(schema).toBeDefined()
            const check = new AjvJsonSchemaValidator().getValidator(schema ?? {})(result)
            expect(check.errorMessage).toBeUndefined()
        },
    )
})
