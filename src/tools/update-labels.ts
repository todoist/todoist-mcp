import type { Label } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { logBatchFailures, partitionSettled } from '../utils/batch-failures.js'
import { ColorSchema } from '../utils/colors.js'
import { BatchLimits } from '../utils/constants.js'
import {
    FailureSchema,
    LabelSchema as LabelOutputSchema,
    NotesSchema,
} from '../utils/output-schemas.js'
import { executeWithRetry } from '../utils/retry.js'
import { ToolNames } from '../utils/tool-names.js'

const PersonalLabelUpdateSchema = z.object({
    labelType: z.literal('personal').describe("A label of the user's own, changed by its ID."),
    id: z.string().min(1).describe('The ID of the personal label to update.'),
    name: z.string().min(1).max(128).optional().describe("The label's new name."),
    color: ColorSchema,
    order: z
        .number()
        .int()
        .optional()
        .describe("Where the label sits in the user's label list; lower comes first."),
    isFavorite: z
        .boolean()
        .optional()
        .describe(
            'Add the label to favorites (true) or remove it (false). Omit to leave it as is.',
        ),
})

const SharedLabelUpdateSchema = z.object({
    labelType: z
        .literal('shared')
        .describe(
            'Rename a shared label across all tasks. Shared labels are identified by name; only renaming is supported (no color, order, or favorite).',
        ),
    name: z.string().min(1).describe('The current name of the shared label.'),
    newName: z.string().min(1).describe('The new name for the shared label.'),
})

const LabelUpdateSchema = z.discriminatedUnion('labelType', [
    PersonalLabelUpdateSchema,
    SharedLabelUpdateSchema,
])

type PersonalLabelUpdate = z.infer<typeof PersonalLabelUpdateSchema>

const ArgsSchema = {
    labels: z
        .array(LabelUpdateSchema)
        .min(1)
        .max(BatchLimits.ITEMS_PER_OPERATION)
        .describe(
            `The labels to change (up to ${BatchLimits.ITEMS_PER_OPERATION} per call): a personal label by its ID, or a shared label by its current name and newName.`,
        ),
}

const SharedRenameResultSchema = z.object({
    name: z.string().describe('The previous name of the shared label.'),
    newName: z.string().describe('The new name of the shared label.'),
})

const OutputSchema = {
    updatedLabels: z.array(LabelOutputSchema).describe('The updated personal labels.'),
    renamedSharedLabels: z
        .array(SharedRenameResultSchema)
        .describe('The shared labels that were renamed.'),
    totalCount: z
        .number()
        .describe('The total number of successful operations (personal + shared).'),
    failures: z
        .array(FailureSchema)
        .describe(
            'Labels that could not be updated, identified by ID (personal) or name (shared), with the reason for each.',
        ),
    appliedOperations: z
        .object({
            updateCount: z.number().describe('Number of personal labels updated.'),
            renameCount: z.number().describe('Number of shared labels renamed.'),
            skippedCount: z
                .number()
                .describe('Number of operations skipped (no changes or shared label not found).'),
            failureCount: z.number(),
        })
        .describe('Summary of operations performed.'),
    notes: NotesSchema,
}

const updateLabels = {
    name: ToolNames.UPDATE_LABELS,
    description:
        'Change existing labels. Personal labels (identified by ID) can have their name, color, order, and favorite flag changed; each overwrites the current value. Shared labels (identified by name) can only be renamed, which renames them on every task that carries them. Returns the updated personal labels, the renamed shared labels, and the reason for each label that could not be changed.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    async execute(args, client) {
        const { labels } = args

        type Result =
            | { kind: 'updated'; label: Label }
            | { kind: 'renamed'; name: string; newName: string }
            | { kind: 'skipped'; reason: 'no-fields' }
            | { kind: 'skipped'; reason: 'not-found'; name: string }

        // Each label is updated independently, so one rejection neither discards the
        // labels that were updated nor hides them behind one error.
        const settled = await Promise.allSettled(
            labels.map(async (label): Promise<Result> => {
                if (label.labelType === 'personal') {
                    const skipReason = getPersonalSkipReason(label)
                    if (skipReason !== null) return { kind: 'skipped', reason: skipReason }

                    const { id, labelType: _labelType, ...updateArgs } = label
                    const updated = await executeWithRetry(() => client.updateLabel(id, updateArgs))
                    return { kind: 'updated', label: updated }
                }

                const ok = await executeWithRetry(() =>
                    client.renameSharedLabel({ name: label.name, newName: label.newName }),
                )
                if (!ok) return { kind: 'skipped', reason: 'not-found', name: label.name }
                return { kind: 'renamed', name: label.name, newName: label.newName }
            }),
        )

        const { succeeded, failures } = partitionSettled(labels, settled, (label) =>
            label.labelType === 'personal' ? label.id : label.name,
        )
        const results = succeeded.map(({ value }) => value)

        // A shared label is identified by its name, which is the caller's own text.
        logBatchFailures(ToolNames.UPDATE_LABELS, labels.length, failures, { redactItems: true })

        const updatedLabels = results
            .filter((r): r is { kind: 'updated'; label: Label } => r.kind === 'updated')
            .map((r) => LabelOutputSchema.parse(r.label))

        const renamedSharedLabels = results
            .filter(
                (r): r is { kind: 'renamed'; name: string; newName: string } =>
                    r.kind === 'renamed',
            )
            .map(({ name, newName }) => ({ name, newName }))

        const skippedCount = results.filter((r) => r.kind === 'skipped').length
        // Todoist reports a shared label it cannot find as a plain false, not an error, so it
        // is not in `failures`. Name each one, or the rename looks like it went through.
        const notes = results.flatMap((r) =>
            r.kind === 'skipped' && r.reason === 'not-found'
                ? [`"${r.name}" skipped - shared label not found`]
                : [],
        )

        return {
            structuredContent: {
                updatedLabels,
                renamedSharedLabels,
                totalCount: updatedLabels.length + renamedSharedLabels.length,
                failures,
                appliedOperations: {
                    updateCount: updatedLabels.length,
                    renameCount: renamedSharedLabels.length,
                    skippedCount,
                    failureCount: failures.length,
                },
                notes: notes.length > 0 ? notes : undefined,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

function getPersonalSkipReason({
    id: _id,
    labelType: _labelType,
    ...otherUpdateArgs
}: PersonalLabelUpdate): 'no-fields' | null {
    const values = Object.values(otherUpdateArgs)
    if (values.every((v) => v === undefined)) return 'no-fields'
    return null
}

export { updateLabels }
