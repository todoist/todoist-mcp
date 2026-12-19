import { TodoistApi } from '@todoist/sdk'
import { createMockTask, toApiPayload, toFetchResponse } from '../utils/test-helpers.js'
import { findTasks } from './find-tasks.js'

describe('A filter inside a project, through the real SDK', () => {
    function clientAnswering(projectIds: string[]) {
        const requests: URL[] = []
        const client = new TodoistApi('unused-test-token', {
            baseUrl: 'https://todoist.invalid',
            customFetch: async (url) => {
                const request = new URL(url)
                requests.push(request)
                if (request.pathname === '/api/v1/tasks/filter') {
                    return toFetchResponse({
                        results: projectIds.map((projectId, index) =>
                            toApiPayload(createMockTask({ id: `task-${index}`, projectId })),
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
        expect(result.structuredContent.tasks.map((task) => task.id)).toEqual(['task-0'])
    })

    it('fails when the API answers with tasks from another project', async () => {
        const { client } = clientAnswering(['project-1', 'project-2'])

        await expect(
            findTasks.execute({ filter: 'today', projectId: 'project-1', limit: 10 }, client),
        ).rejects.toThrow('returned tasks outside the requested projectId')
    })
})
