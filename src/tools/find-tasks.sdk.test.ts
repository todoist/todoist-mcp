import { TodoistApi } from '@todoist/sdk'
import { formatToolExecutionError } from '../tool-execution-error.js'
import { createMockTask, toApiPayload, toFetchResponse } from '../utils/test-helpers.js'
import { findTasks } from './find-tasks.js'

describe('A filter inside a project, through the real SDK', () => {
    function clientAnswering(
        projectIds: string[],
        fields: { sectionId?: string; parentId?: string } = {},
    ) {
        const requests: URL[] = []
        const client = new TodoistApi('unused-test-token', {
            baseUrl: 'https://todoist.invalid',
            customFetch: async (url) => {
                const request = new URL(url)
                requests.push(request)
                if (request.pathname === '/api/v1/tasks/filter') {
                    return toFetchResponse({
                        results: projectIds.map((projectId, index) =>
                            toApiPayload(
                                createMockTask({ id: `task-${index}`, projectId, ...fields }),
                            ),
                        ),
                        next_cursor: null,
                    })
                }
                throw new Error(`Unexpected request: ${url}`)
            },
        })
        return { client, requests }
    }

    it('asks the API for the project and returns its tasks', async () => {
        const { client, requests } = clientAnswering(['project-1'])

        const result = await findTasks.execute(
            { filter: 'today', projectId: 'project-1', limit: 10 },
            client,
        )

        expect(requests).toHaveLength(1)
        expect(requests[0]?.searchParams.get('project_id')).toBe('project-1')
        expect(requests[0]?.searchParams.get('query')).toBe('(today) & !assigned to: others')
        expect(requests[0]?.searchParams.has('section_id')).toBe(false)
        expect(requests[0]?.searchParams.has('parent_id')).toBe(false)
        expect(result.structuredContent.tasks.map((task) => task.id)).toEqual(['task-0'])
    })

    it('asks the API for the section and parent', async () => {
        const { client, requests } = clientAnswering(['project-1'], {
            sectionId: 'section-1',
            parentId: 'parent-1',
        })

        const result = await findTasks.execute(
            { filter: 'p1', sectionId: 'section-1', parentId: 'parent-1', limit: 10 },
            client,
        )

        expect(requests[0]?.searchParams.get('section_id')).toBe('section-1')
        expect(requests[0]?.searchParams.get('parent_id')).toBe('parent-1')
        expect(requests[0]?.searchParams.has('project_id')).toBe(false)
        expect(result.structuredContent.tasks).toHaveLength(1)
    })

    it('fails when the API answers with tasks from another project', async () => {
        const { client } = clientAnswering(['project-1', 'project-2'])

        const error = await findTasks
            .execute({ filter: 'today', projectId: 'project-1', limit: 10 }, client)
            .catch((caught: unknown) => caught)

        // The model gets the whole advice, which keeps the IDs that make the search exact,
        // and the assignees this search set.
        expect(formatToolExecutionError(error)).toContain(
            'Retry without filter, filterIdOrName and cursor, keeping the other arguments, and apply the filter yourself.',
        )
    })
})
