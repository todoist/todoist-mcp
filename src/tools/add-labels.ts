import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { logBatchFailures, partitionSettled } from '../utils/batch-failures.js'
import { ColorSchema } from '../utils/colors.js'
import { BatchLimits } from '../utils/constants.js'
import { FailureSchema, LabelSchema as LabelOutputSchema } from '../utils/output-schemas.js'
import { executeCreateWithRetry } from '../utils/retry.js'
import { ToolNames } from '../utils/tool-names.js'

const LabelSchema = z.object({
    name: z
        .string()
        .min(1)
        .max(128)
        .describe("The label's name, used to tag tasks and to filter them."),
    color: ColorSchema,
    order: z
        .number()
        .int()
        .optional()
        .describe("Where the label sits in the user's label list; lower comes first."),
    isFavorite: z
        .boolean()
        .optional()
        .describe("Whether to add the label to the user's favorites. Not a favorite when omitted."),
})

const ArgsSchema = {
    labels: z
        .array(LabelSchema)
        .min(1)
        .max(BatchLimits.ITEMS_PER_OPERATION)
        .describe(`The labels to add (up to ${BatchLimits.ITEMS_PER_OPERATION} per call).`),
}

const OutputSchema = {
    labels: z.array(LabelOutputSchema).describe('The created labels.'),
    totalCount: z.number().optional(),
    failures: z
        .array(FailureSchema)
        .describe('Labels that could not be created, with the reason for each.'),
    totalRequested: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
}

const addLabels = {
    name: ToolNames.ADD_LABELS,
    description:
        'Create personal labels, tags the user can put on any of their tasks to group and filter them across projects. Returns each created label with its ID, name, color, order and favorite status, and the reason for each label that could not be created.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    async execute({ labels }, client) {
        // Each label is created independently, so one rejection (e.g. a duplicate name)
        // neither discards the labels that were created nor hides them behind one error.
        // A create retries only a 503: after a 502/504 the label may already exist.
        const settled = await Promise.allSettled(
            labels.map((label) =>
                executeCreateWithRetry(() => client.addLabel(label), {
                    noun: 'label',
                    findWith: ToolNames.FIND_LABELS,
                }),
            ),
        )

        const { succeeded, failures } = partitionSettled(labels, settled, (label) => label.name)
        const newLabels = succeeded.map(({ value }) => value)

        logBatchFailures(ToolNames.ADD_LABELS, labels.length, failures, { redactItems: true })

        return {
            structuredContent: {
                labels: newLabels.map((l) => LabelOutputSchema.parse(l)),
                failures,
                totalRequested: labels.length,
                successCount: newLabels.length,
                failureCount: failures.length,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { addLabels }
