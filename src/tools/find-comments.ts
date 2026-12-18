import type { Comment } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { ObjectNotFoundError } from '../tool-execution-error.js'
import {
    explainMissingProject,
    fetchUnjoinedWorkspaceProjects,
    mapComment,
    normalizePaginationCursor,
    resolveInboxProjectId,
} from '../tool-helpers.js'
import { ApiLimits } from '../utils/constants.js'
import { CommentSchema as CommentOutputSchema, PageFields } from '../utils/output-schemas.js'
import { extractHttpStatusCode } from '../utils/retry.js'
import { pageLimit } from '../utils/schema-helpers.js'
import { ToolNames } from '../utils/tool-names.js'

const ArgsSchema = {
    taskId: z.string().optional().describe('Find comments for a specific task.'),
    projectId: z
        .string()
        .optional()
        .describe(
            'Find comments for a specific project. Project ID should be an ID string, or the text "inbox", for inbox tasks.',
        ),
    commentId: z.string().optional().describe('Get a specific comment by ID.'),
    cursor: z.string().optional().describe('Pagination cursor for retrieving more results.'),
    limit: pageLimit(ApiLimits.COMMENTS_MAX)
        .optional()
        .describe('Maximum number of comments to return'),
}

const OutputSchema = {
    comments: z.array(CommentOutputSchema).describe('The found comments.'),
    searchType: z
        .string()
        .describe(
            'The type of search performed: "single" (comment ID), "task" (task ID), or "project" (project ID).',
        ),
    searchId: z.string().describe('The ID that was searched for (comment, task, or project ID).'),
    ...PageFields,
}

const findComments = {
    name: ToolNames.FIND_COMMENTS,
    description:
        'Find comments by task, project, or get a specific comment by ID. Exactly one of taskId, projectId, or commentId must be provided.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async execute(args, client) {
        const normalizedCursor = normalizePaginationCursor(args.cursor)

        // Validate that exactly one search parameter is provided
        const given = (
            [
                ['comment', args.commentId?.trim()],
                ['task', args.taskId?.trim()],
                ['project', args.projectId?.trim()],
            ] as const
        ).filter((entry): entry is readonly [Target['kind'], string] => Boolean(entry[1]))
        if (given.length === 0) {
            throw new Error(
                `Provide exactly one of taskId, projectId or commentId: comments cannot be listed across the whole account. For a task or project you know by name, get its ID with ${ToolNames.FIND_TASKS} or ${ToolNames.FIND_PROJECTS} first.`,
            )
        }
        if (given.length > 1) {
            throw new Error(
                'Cannot provide multiple search parameters. Choose one of: taskId, projectId, or commentId.',
            )
        }

        const [argKind, value] = given[0] as readonly [Target['kind'], string]
        let target = targetOf(argKind, value)

        let hasMore = false
        let nextCursor: string | null = null
        let rawComments: Comment[]

        if (target.kind === 'comment') {
            rawComments = [await client.getComment(target.id)]
        } else {
            const list = async (kind: ListKind, id: string) => {
                const page = {
                    cursor: normalizedCursor ?? null,
                    limit: args.limit || ApiLimits.COMMENTS_DEFAULT,
                }
                if (kind === 'task') return client.getComments({ taskId: id, ...page })
                const projectId = (await resolveInboxProjectId({ projectId: id, client })) ?? id
                return client.getComments({ projectId, ...page })
            }
            const first = target.kind
            const id = target.id
            // Current IDs are unique across tasks and projects, and models pass one for
            // the other, so a miss tries the other type. A cursor belongs to the first
            // one, so a later page doesn't.
            const canFallBack = !normalizedCursor && CURRENT_ID.test(id)
            const listChecked = async (kind: ListKind) => {
                const response = await list(kind, id)
                // Listing a project's comments answers 200 with none for any ID, so
                // an empty page is checked against the project itself.
                if (kind === 'project' && canFallBack && response.results.length === 0) {
                    await client.getProject(id)
                }
                return response
            }
            let response: Awaited<ReturnType<typeof list>>
            try {
                response = await listChecked(first)
            } catch (miss) {
                if (extractHttpStatusCode(miss) !== 404 || !canFallBack) throw miss
                const other: ListKind = first === 'task' ? 'project' : 'task'
                try {
                    response = await listChecked(other)
                } catch (error) {
                    if (extractHttpStatusCode(error) !== 404) throw error
                    const missing = await explainMissingProject(id, () =>
                        fetchUnjoinedWorkspaceProjects(client),
                    )
                    if (missing.unjoined) throw missing
                    const hedge = missing.scanFailed
                        ? ` It may be a workspace project they haven't joined: ${ToolNames.FIND_PROJECTS} with includeUnjoined lists those.`
                        : ''
                    throw new ObjectNotFoundError(
                        `No task or project the user can see has the ID ${id}.${hedge}`,
                        miss,
                    )
                }
                target = { kind: other, id }
            }
            rawComments = response.results
            hasMore = response.nextCursor !== null
            nextCursor = response.nextCursor
        }

        const comments = rawComments.map(mapComment)

        return {
            structuredContent: {
                comments,
                searchType: target.kind === 'comment' ? 'single' : target.kind,
                searchId: target.id,
                hasMore,
                nextCursor: nextCursor ?? undefined,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

type ListKind = 'task' | 'project'
type Target = { kind: ListKind | 'comment'; id: string }

/** A current Todoist ID, unique across object types: 16 letters and digits, not all digits. */
const CURRENT_ID = /^(?=\d*[A-Za-z])[A-Za-z0-9]{16}$/

/** What an ID argument names: a `task:`, `project:` or `comment:` prefix says the type. */
function targetOf(kind: Target['kind'], id: string): Target {
    const prefixed = /^(task|project|comment):([^:\s]+)$/.exec(id)
    return prefixed ? { kind: prefixed[1] as Target['kind'], id: prefixed[2] ?? '' } : { kind, id }
}

export { findComments }
