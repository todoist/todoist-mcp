import { TodoistApi } from '@todoist/sdk'
import { createMockUser, toApiPayload, toFetchResponse } from '../utils/test-helpers.js'
import { findActivity } from './find-activity.js'

describe('Activity priorities through the real SDK', () => {
    // The SDK camel-cases every key it reads, so `last_priority` arrives as `lastPriority`.
    it('gives priority and lastPriority as p1 to p4, as other tools do', async () => {
        const client = new TodoistApi('unused-test-token', {
            baseUrl: 'https://todoist.invalid',
            customFetch: async (url) => {
                const path = new URL(url).pathname
                // The SDK reads activity logs from API v1.12, which sends each event's ID as a string.
                if (path === '/api/v1.12/activities') {
                    return toFetchResponse({
                        results: [
                            {
                                // Past Number.MAX_SAFE_INTEGER, so rounding would change it.
                                id: '2173188152608242321713624147913927480',
                                object_type: 'item',
                                object_id: 'task-1',
                                event_type: 'updated',
                                event_date: '2026-12-10T06:00:00.000000Z',
                                parent_project_id: 'project-1',
                                parent_item_id: null,
                                initiator_id: null,
                                extra_data: { content: 'Ship it', priority: 4, last_priority: 1 },
                            },
                        ],
                        next_cursor: null,
                    })
                }
                if (path === '/api/v1/user') return toFetchResponse(toApiPayload(createMockUser()))
                throw new Error(`Unexpected request: ${url}`)
            },
        })

        const result = await findActivity.execute({ limit: 20 }, client)

        expect(result.structuredContent.events[0]?.id).toBe('2173188152608242321713624147913927480')
        expect(result.structuredContent.events[0]?.extraData).toEqual({
            content: 'Ship it',
            priority: 'p1',
            lastPriority: 'p4',
        })
    })
})
