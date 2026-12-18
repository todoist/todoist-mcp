import { TodoistApi } from '@todoist/sdk'
import { describe, expect, it } from 'vitest'
import { formatToolExecutionError } from '../tool-execution-error.js'
import { toFetchResponse } from '../utils/test-helpers.js'
import { getProjectHealth } from './get-project-health.js'

function refusal(status: number, error: string, tag: string, code: number) {
    return {
        ...toFetchResponse({ error, error_tag: tag, error_code: code, http_code: status }),
        ok: false,
        status,
    }
}

describe('get-project-health refusals through the SDK', () => {
    // Mocked lookups mark their own promises handled, so only real requests show
    // whether a refusal nobody reads is left unhandled, which ends a Node process.
    it('should explain health refusing a personal project, leaving no rejection unhandled', async () => {
        const unhandled: unknown[] = []
        const onUnhandled = (reason: unknown) => unhandled.push(reason)
        process.on('unhandledRejection', onUnhandled)
        try {
            const client = new TodoistApi('unused-test-token', {
                customFetch: async (url) =>
                    String(url).includes('health')
                        ? refusal(
                              400,
                              'Project Health is only available for workspace projects',
                              'BAD_REQUEST',
                              42,
                          )
                        : refusal(
                              403,
                              'Project insights are not available on your current plan',
                              'FORBIDDEN',
                              1,
                          ),
            })

            const error = await getProjectHealth
                .execute({ projectId: '6j8PV8h7H2Ww44cH' }, client)
                .catch((caught: unknown) => caught)
            await new Promise((resolve) => setTimeout(resolve, 10))

            expect(formatToolExecutionError(error)).toContain(
                'Project health only covers workspace projects',
            )
            expect(unhandled).toEqual([])
        } finally {
            process.off('unhandledRejection', onUnhandled)
        }
    })
})
