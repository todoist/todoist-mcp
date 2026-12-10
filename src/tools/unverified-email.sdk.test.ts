import { type CustomFetchResponse, TodoistApi } from '@todoist/sdk'
import { z } from 'zod'
import { formatToolExecutionError } from '../tool-execution-error.js'
import { findProjects } from './find-projects.js'
import { findTasksByDate } from './find-tasks-by-date.js'
import { findTasks } from './find-tasks.js'
import { getOverview } from './get-overview.js'
import { search } from './search.js'

// What the API answers every request from an account whose email address is unverified.
function unverifiedEmailResponse(): CustomFetchResponse {
    const response = Response.json(
        {
            error: 'Email address has not been verified.',
            error_code: 415,
            error_tag: 'AUTH_EMAIL_NOT_VERIFIED',
            http_code: 403,
        },
        { status: 403, statusText: 'Forbidden' },
    )
    return {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        headers: Object.fromEntries(response.headers),
        text: () => response.text(),
        json: () => response.json(),
    }
}

describe('An unverified email through the real SDK', () => {
    const client = new TodoistApi('unused-test-token', {
        baseUrl: 'https://todoist.invalid',
        customFetch: async () => unverifiedEmailResponse(),
    })

    // The tools that meet this refusal most often.
    it.each([
        { tool: findTasksByDate, args: { startDate: 'today' } },
        { tool: findTasks, args: { searchText: 'report' } },
        { tool: search, args: { query: 'report' } },
        { tool: findProjects, args: {} },
        { tool: getOverview, args: {} },
    ])('asks $tool.name callers to have the user verify their email', async ({ tool, args }) => {
        const parsedArgs = z.object(tool.parameters).parse(args)
        const error = await (
            tool.execute as (args: unknown, client: TodoistApi) => Promise<unknown>
        )(parsedArgs, client).catch((thrown: unknown) => thrown)

        const output = formatToolExecutionError(error)
        expect(output).toContain('The Todoist account has not verified its email address')
        expect(output).toContain('Ask the user to verify the email address')
        expect(output).not.toContain('use a token or account with the required access')
    })
})
