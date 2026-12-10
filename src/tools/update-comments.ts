import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { mapComment } from '../tool-helpers.js'
import { logBatchFailures, partitionSettled } from '../utils/batch-failures.js'
import { BatchLimits } from '../utils/constants.js'
import { CommentSchema as CommentOutputSchema, FailureSchema } from '../utils/output-schemas.js'
import { executeWithRetry } from '../utils/retry.js'
import { ToolNames } from '../utils/tool-names.js'

const CommentUpdateSchema = z.object({
    id: z
        .string()
        .min(1)
        .describe('The ID of the comment, as returned when finding or adding comments.'),
    content: z
        .string()
        .min(1)
        .describe("The comment's new text, which replaces the old. Supports Markdown."),
})

const ArgsSchema = {
    comments: z
        .array(CommentUpdateSchema)
        .min(1)
        .max(BatchLimits.ITEMS_PER_OPERATION)
        .describe(`The comments to update (up to ${BatchLimits.ITEMS_PER_OPERATION} per call).`),
}

const OutputSchema = {
    comments: z.array(CommentOutputSchema).describe('The updated comments.'),
    totalCount: z.number().optional(),
    updatedCommentIds: z.array(z.string()).describe('The IDs of the updated comments.'),
    failures: z
        .array(FailureSchema)
        .describe('Comments that could not be updated, with the reason for each.'),
    appliedOperations: z
        .object({
            updateCount: z.number().describe('The number of comments updated.'),
            failureCount: z.number(),
        })
        .describe('Summary of operations performed.'),
}

const updateComments = {
    name: ToolNames.UPDATE_COMMENTS,
    description:
        'Replace the text of existing comments. The old text is not kept, and an edit notifies nobody. Returns the updated comments and the reason for each comment that could not be updated.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    async execute(args, client) {
        const { comments } = args

        // Each comment is updated independently, so one rejection neither discards the
        // comments that were updated nor hides them behind one error.
        const settled = await Promise.allSettled(
            comments.map((comment) =>
                executeWithRetry(() =>
                    client.updateComment(comment.id, { content: comment.content }),
                ),
            ),
        )

        const { succeeded, failures } = partitionSettled(comments, settled, (comment) => comment.id)
        const mappedComments = succeeded.map(({ value }) => mapComment(value))

        logBatchFailures(ToolNames.UPDATE_COMMENTS, comments.length, failures)

        return {
            structuredContent: {
                comments: mappedComments,
                updatedCommentIds: mappedComments.map((comment) => comment.id),
                failures,
                appliedOperations: {
                    updateCount: mappedComments.length,
                    failureCount: failures.length,
                },
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { updateComments }
