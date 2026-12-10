import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { isInboxProjectId, resolveInboxProjectId } from '../tool-helpers.js'
import { logBatchFailures, partitionSettled } from '../utils/batch-failures.js'
import { BatchLimits } from '../utils/constants.js'
import {
    FailureSchema,
    SectionSchema as SectionOutputSchema,
    toSectionSummary,
} from '../utils/output-schemas.js'
import { executeCreateWithRetry, executeWithRetry } from '../utils/retry.js'
import { ToolNames } from '../utils/tool-names.js'

const SectionSchema = z.object({
    name: z.string().min(1).describe("The section's name, shown as a heading over its tasks."),
    projectId: z
        .string()
        .min(1)
        .describe('The ID of the project to add the section to. Use "inbox" for the inbox.'),
    description: z
        .string()
        .optional()
        .describe('The description of the section. Supports Markdown.'),
})

const ArgsSchema = {
    sections: z
        .array(SectionSchema)
        .min(1)
        .max(BatchLimits.ITEMS_PER_OPERATION)
        .describe(`The sections to add (up to ${BatchLimits.ITEMS_PER_OPERATION} per call).`),
}

const OutputSchema = {
    sections: z
        .array(SectionOutputSchema.extend({ projectId: z.string().optional() }))
        .describe('The created sections.'),
    totalCount: z.number().optional(),
    failures: z
        .array(FailureSchema)
        .describe('Sections that could not be created, with the reason for each.'),
    totalRequested: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
}

const addSections = {
    name: ToolNames.ADD_SECTIONS,
    description:
        'Create sections, the headings that group tasks within a project. Returns each created section with its ID, and the reason for each section that could not be created.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    async execute({ sections }, client) {
        const todoistUserPromise = sections.some((section) => isInboxProjectId(section.projectId))
            ? executeWithRetry(() => client.getUser())
            : undefined

        // Each section is created independently: a failure on one (for example, the API
        // rejecting it with a 403 permission error) must not discard the sections that
        // succeeded nor collapse into one opaque batch error that invites a full retry.
        // Each create goes through executeCreateWithRetry, which retries a 503 but not a
        // 502/504, since the item may already exist and the API cannot dedupe a repeat.
        const settled = await Promise.allSettled(
            sections.map(async (section) => {
                const todoistUser = isInboxProjectId(section.projectId)
                    ? await todoistUserPromise
                    : undefined
                const projectId =
                    (await resolveInboxProjectId({
                        projectId: section.projectId,
                        user: todoistUser,
                        client: undefined,
                    })) ?? section.projectId
                return executeCreateWithRetry(() => client.addSection({ ...section, projectId }), {
                    noun: 'section',
                    findWith: ToolNames.FIND_SECTIONS,
                })
            }),
        )

        const { succeeded, failures } = partitionSettled(
            sections,
            settled,
            (section) => section.name,
        )
        const newSections = succeeded.map(({ value }) => value)

        logBatchFailures(ToolNames.ADD_SECTIONS, sections.length, failures, { redactItems: true })

        return {
            structuredContent: {
                sections: newSections.map((section) => ({
                    ...toSectionSummary(section),
                    projectId: section.projectId,
                })),
                failures,
                totalRequested: sections.length,
                successCount: newSections.length,
                failureCount: failures.length,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { addSections }
