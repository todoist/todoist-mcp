import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv'
import { listAdvertisedTools } from '@todoist/mcp-core/testing'
import { beforeAll, describe, expect, it } from 'vitest'
import { getMcpServer } from './mcp-server.js'

/**
 * Clients cache `tools/list` and check each result against the output schema they cached,
 * rejecting a missing required field or a property it doesn't declare. The next major release
 * trims results: it drops `totalCount` and default task fields, and adds `notes`,
 * `descriptionPreview`, `unjoinedTotal` and a created section's `projectId`. This release declares
 * that shape ahead of time, so a client holding these schemas still accepts those results.
 */
const NOTE = 'Some descriptions are too long to list: fetch the task for the full text.'
const PLAIN_TASK = { id: '1', content: 'Plain', priority: 'p4', projectId: 'p' }
const RECURRING_TASK = {
    id: '2',
    content: 'Water the plants',
    description: 'Twice on Sundays.',
    priority: 'p3',
    projectId: 'p',
    recurring: 'every day',
}
const LONG_TASK = {
    id: '3',
    content: 'Fix the login bug',
    priority: 'p1',
    projectId: 'p',
    descriptionPreview: 'Steps to reproduce: open the app…',
}

const NEXT_RELEASE_RESULTS: Array<[string, Record<string, unknown>]> = [
    [
        'find-tasks',
        { tasks: [PLAIN_TASK, RECURRING_TASK, LONG_TASK], hasMore: false, notes: [NOTE] },
    ],
    [
        'find-tasks-by-date',
        {
            tasks: [LONG_TASK],
            hasMore: true,
            nextCursor: 'next',
            appliedFilters: { startDate: 'today', daysCount: 7 },
            notes: [NOTE],
        },
    ],
    [
        'find-completed-tasks',
        {
            tasks: [
                { ...PLAIN_TASK, checked: true },
                { ...LONG_TASK, checked: true },
            ],
            hasMore: false,
            appliedFilters: { since: '2026-12-01', until: '2026-12-10' },
            notes: [NOTE],
        },
    ],
    [
        'fetch-object',
        {
            type: 'task',
            id: '2',
            object: { ...RECURRING_TASK, checked: true },
            notes: ['A caveat about this task.'],
        },
    ],
    [
        'find-projects',
        {
            projects: [],
            hasMore: false,
            unjoinedProjects: [
                { id: 'w1', name: 'Roadmap', workspaceId: 'ws', url: 'https://app.todoist.com' },
            ],
            unjoinedHasMore: true,
            unjoinedTotal: 40,
            notes: ['Check with the user before joining.'],
        },
    ],
    ['find-labels', { labels: [], hasMore: true, nextCursor: 'next' }],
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
    [
        'get-overview',
        {
            type: 'project_overview',
            project: { id: 'p', name: 'Work' },
            sections: [],
            tasks: [{ ...LONG_TASK, children: [] }],
            stats: { totalTasks: 1, totalSections: 0, tasksWithoutSection: 1 },
            notes: [NOTE],
        },
    ],
]

/**
 * The other way round: during a deploy's overlap, or after a rollback, a client that cached these
 * schemas gets results from the release before (23.0.1). Those still carry `totalCount`,
 * `appliedFilters`, a task's `addedAt`, and `false` for `checked` and `recurring`.
 */
const PREVIOUS_TASK = {
    id: '4',
    content: 'Review the budget',
    description: '',
    recurring: false,
    priority: 'p4',
    projectId: 'p',
    labels: [],
    checked: false,
    addedAt: '2026-12-01T10:30:00.000Z',
}

const PREVIOUS_RELEASE_RESULTS: Array<[string, Record<string, unknown>]> = [
    [
        'find-tasks',
        {
            tasks: [PREVIOUS_TASK],
            totalCount: 1,
            hasMore: false,
            appliedFilters: { projectId: 'p', limit: 10 },
        },
    ],
    [
        'find-completed-tasks',
        {
            tasks: [{ ...PREVIOUS_TASK, checked: true, completedAt: '2026-12-02T09:00:00.000Z' }],
            totalCount: 1,
            hasMore: false,
            appliedFilters: { since: '2026-12-01', until: '2026-12-10' },
        },
    ],
    ['fetch-object', { type: 'task', id: '4', object: PREVIOUS_TASK }],
    [
        'add-tasks',
        {
            tasks: [PREVIOUS_TASK],
            totalCount: 1,
            failures: [],
            totalRequested: 1,
            successCount: 1,
            failureCount: 0,
        },
    ],
    [
        'find-projects',
        { projects: [], totalCount: 0, hasMore: false, appliedFilters: { searchText: 'Roadmap' } },
    ],
    [
        'add-sections',
        {
            sections: [{ id: 's', name: 'Next', sectionOrder: 1 }],
            totalCount: 1,
            failures: [],
            totalRequested: 1,
            successCount: 1,
            failureCount: 0,
        },
    ],
]

/** A value 23.0.1 sent for each of the fields below. */
const PREVIOUS_RELEASE_VALUES: Record<string, unknown> = {
    totalCount: 20,
    appliedFilters: { searchText: 'budget', limit: 20, cursor: null },
}

/** Every top-level field 23.0.1 sent that this release leaves out: each stays declared, optional. */
const PREVIOUS_RELEASE_FIELDS: Record<string, string[]> = {
    'add-comments': ['totalCount'],
    'add-filters': ['totalCount'],
    'add-labels': ['totalCount'],
    'add-projects': ['totalCount'],
    'add-reminders': ['totalCount'],
    'add-sections': ['totalCount'],
    'add-tasks': ['totalCount'],
    'find-activity': ['totalCount', 'appliedFilters'],
    'find-comments': ['totalCount'],
    'find-completed-tasks': ['totalCount'],
    'find-filters': ['totalCount'],
    'find-folders': ['totalCount'],
    'find-labels': ['totalCount', 'appliedFilters'],
    'find-project-collaborators': ['totalCount', 'appliedFilters'],
    'find-projects': ['totalCount', 'appliedFilters'],
    'find-reminders': ['totalCount'],
    'find-sections': ['totalCount', 'appliedFilters'],
    'find-tasks': ['totalCount', 'appliedFilters'],
    'find-tasks-by-date': ['totalCount'],
    'reschedule-tasks': ['totalCount'],
    search: ['totalCount'],
    'update-comments': ['totalCount'],
    'update-filters': ['totalCount'],
    'update-projects': ['totalCount'],
    'update-reminders': ['totalCount'],
    'update-sections': ['totalCount'],
    'update-tasks': ['totalCount'],
}

describe('output schemas', () => {
    let tools: Awaited<ReturnType<typeof listAdvertisedTools>>

    beforeAll(async () => {
        tools = await listAdvertisedTools(getMcpServer({ token: 'test-token' }))
    })

    it.each(NEXT_RELEASE_RESULTS)('should accept the next release’s %s result', (name, result) => {
        const schema = tools.find((tool) => tool.name === name)?.outputSchema

        expect(schema).toBeDefined()
        const check = new AjvJsonSchemaValidator().getValidator(schema ?? {})(result)
        expect(check).toEqual(expect.objectContaining({ valid: true, errorMessage: undefined }))
    })

    it.each(PREVIOUS_RELEASE_RESULTS)(
        'should accept the previous release’s %s result',
        (name, result) => {
            const schema = tools.find((tool) => tool.name === name)?.outputSchema

            expect(schema).toBeDefined()
            const check = new AjvJsonSchemaValidator().getValidator(schema ?? {})(result)
            expect(check).toEqual(expect.objectContaining({ valid: true, errorMessage: undefined }))
        },
    )

    it.each(Object.entries(PREVIOUS_RELEASE_FIELDS))(
        'should still declare %s’s previous-release fields as optional',
        (name, fields) => {
            const schema = tools.find((tool) => tool.name === name)?.outputSchema as
                | { properties?: Record<string, unknown>; required?: string[] }
                | undefined

            for (const field of fields) {
                expect(schema?.required ?? []).not.toContain(field)
                const check = new AjvJsonSchemaValidator().getValidator(
                    schema?.properties?.[field] ?? false,
                )(PREVIOUS_RELEASE_VALUES[field])
                expect(check).toEqual(expect.objectContaining({ valid: true }))
            }
        },
    )
})
