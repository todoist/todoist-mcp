import type { Comment } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { ObjectNotFoundError } from '../tool-execution-error.js'
import { mapComment, normalizePaginationCursor, resolveInboxProjectId } from '../tool-helpers.js'
import { ApiLimits } from '../utils/constants.js'
import { CommentSchema as CommentOutputSchema, PageFields } from '../utils/output-schemas.js'
import { extractHttpStatusCode } from '../utils/retry.js'
import { pageLimit } from '../utils/schema-helpers.js'
import { parseTodoistLink } from '../utils/template-ids.js'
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
        const searchParams = [args.taskId, args.projectId, args.commentId].filter(Boolean)
        if (searchParams.length === 0) {
            throw new Error(
                `Provide exactly one of taskId, projectId or commentId: comments cannot be listed across the whole account. For a task or project you know by name, get its ID with ${ToolNames.FIND_TASKS} or ${ToolNames.FIND_PROJECTS} first.`,
            )
        }
        if (searchParams.length > 1) {
            throw new Error(
                'Cannot provide multiple search parameters. Choose one of: taskId, projectId, or commentId.',
            )
        }

        const [argKind, value] = args.commentId
            ? (['comment', args.commentId] as const)
            : args.taskId
              ? (['task', args.taskId] as const)
              : (['project', args.projectId ?? ''] as const)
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
            let response: Awaited<ReturnType<typeof list>>
            try {
                response = await list(first, target.id)
            } catch (miss) {
                // Current IDs are unique across tasks and projects, and models pass one
                // for the other, so a miss tries the other type. A cursor belongs to
                // the first one, so a later page doesn't.
                if (
                    extractHttpStatusCode(miss) !== 404 ||
                    normalizedCursor ||
                    !CURRENT_ID.test(target.id)
                ) {
                    throw miss
                }
                const other: ListKind = first === 'task' ? 'project' : 'task'
                try {
                    response = await list(other, target.id)
                } catch (error) {
                    if (extractHttpStatusCode(error) !== 404) throw error
                    throw new ObjectNotFoundError(
                        `No ${first} or ${other} the user can see has the ID ${target.id}. It may have been deleted.`,
                        miss,
                    )
                }
                target = { kind: other, id: target.id }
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

/**
 * What an ID argument names. A `task:`, `project:` or `comment:` prefix, or a Todoist
 * link, says the type; otherwise it is the argument's own.
 */
function targetOf(kind: Target['kind'], value: string): Target {
    const trimmed = value.trim()
    if (/^https?:/i.test(trimmed)) {
        const link = parseTodoistLink(trimmed)
        if (link?.commentId) return { kind: 'comment', id: link.commentId }
        if (link?.type === 'task' || link?.type === 'project') {
            return { kind: link.type, id: link.id }
        }
        throw new Error(
            "Could not read a task, project or comment ID from that link. Pass the ID, or the item's https://app.todoist.com/app link.",
        )
    }
    const prefixed = /^(task|project|comment):([^:\s]+)$/.exec(trimmed)
    return prefixed
        ? { kind: prefixed[1] as Target['kind'], id: prefixed[2] ?? '' }
        : { kind, id: trimmed }
}

export { findComments }
