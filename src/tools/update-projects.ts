import {
    PROJECT_ICONS,
    PROJECT_VIEW_STYLES,
    type PersonalProject,
    type WorkspaceProject,
} from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { mapProject } from '../tool-helpers.js'
import { logBatchFailures, partitionSettled } from '../utils/batch-failures.js'
import { ColorSchema } from '../utils/colors.js'
import { BatchLimits } from '../utils/constants.js'
import { FailureSchema, ProjectSchema as ProjectOutputSchema } from '../utils/output-schemas.js'
import { executeWithRetry } from '../utils/retry.js'
import { ToolNames } from '../utils/tool-names.js'

const ProjectUpdateSchema = z.object({
    id: z
        .string()
        .min(1)
        .describe('The ID of the project to update, as returned when finding or adding projects.'),
    name: z.string().min(1).optional().describe("The project's new name."),
    isFavorite: z
        .boolean()
        .optional()
        .describe(
            'Add the project to favorites (true) or remove it (false). Omit to leave it as is.',
        ),
    viewStyle: z
        .enum(PROJECT_VIEW_STYLES)
        .optional()
        .describe("How Todoist displays the project's tasks."),
    description: z
        .preprocess(
            // An empty string clears it. `null` is still accepted from callers
            // that send it and normalised to "": the param schema stays a plain
            // string, since Gemini forbids nullable schemas.
            (value) => (value === null ? '' : value),
            z
                .string()
                .describe(
                    'The description of the project (Markdown). Pass an empty string to clear it.',
                ),
        )
        .optional(),
    color: ColorSchema,
    icon: z
        .enum([...PROJECT_ICONS, 'remove'])
        .optional()
        .describe('The project icon, or "remove" to restore the default # icon.'),
    folderId: z
        .string()
        .min(1)
        .optional()
        .describe(
            'The ID of a folder to move a workspace project into, or "remove" for the top level of its workspace.',
        ),
})

type ProjectUpdate = z.infer<typeof ProjectUpdateSchema>

const ArgsSchema = {
    projects: z
        .array(ProjectUpdateSchema)
        .min(1)
        .max(BatchLimits.ITEMS_PER_OPERATION)
        .describe(`The projects to update (up to ${BatchLimits.ITEMS_PER_OPERATION} per call).`),
}

const OutputSchema = {
    projects: z.array(ProjectOutputSchema).describe('The updated projects.'),
    totalCount: z.number().optional(),
    updatedProjectIds: z.array(z.string()).describe('The IDs of the updated projects.'),
    failures: z
        .array(FailureSchema)
        .describe('Projects that could not be updated, with the reason for each.'),
    appliedOperations: z
        .object({
            updateCount: z.number().describe('The number of projects actually updated.'),
            skippedCount: z.number().describe('The number of projects skipped (no changes).'),
            failureCount: z.number(),
        })
        .describe('Summary of operations performed.'),
}

const updateProjects = {
    name: ToolNames.UPDATE_PROJECTS,
    description:
        "Change existing projects' name, description, color, icon, view, favorite status or folder. Send only the fields that change; each overwrites the current value. Returns the updated projects, skips a project sent with no changes, and gives the reason for each project that could not be updated.",
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    async execute(args, client) {
        const { projects } = args

        type Outcome =
            | { kind: 'updated'; project: PersonalProject | WorkspaceProject }
            | { kind: 'skipped' }

        // Each project is updated independently: a failure on one (for example, the API
        // rejecting it with a 403 permission error) must not discard the projects that
        // succeeded nor collapse into one opaque batch error that invites a full retry.
        // Per-item calls go through executeWithRetry so transient 5xx failures still get
        // the same backoff the registerTools() wrapper applies to single-call tools.
        const settled = await Promise.allSettled(
            projects.map(async (project): Promise<Outcome> => {
                if (hasNoChanges(project)) return { kind: 'skipped' }

                // The endpoint reads null differently per field. A null `description`
                // keeps it unchanged (NULL_KEEPS_UNCHANGED), so "" is its clear value
                // and is forwarded as-is. A null `folder_id` clears it (NULL_CLEARS),
                // moving the project to the top level of its workspace, so a
                // `folderId` of "remove" is sent as null. A null `icon` restores the
                // default icon, so "remove" is sent as null too.
                const { id, folderId, icon, ...rest } = project
                const updateArgs = {
                    ...rest,
                    ...(folderId !== undefined
                        ? { folderId: folderId === 'remove' ? null : folderId }
                        : {}),
                    ...(icon !== undefined ? { icon: icon === 'remove' ? null : icon } : {}),
                }
                const updated = await executeWithRetry(() => client.updateProject(id, updateArgs))
                return { kind: 'updated', project: updated }
            }),
        )

        const { succeeded, failures } = partitionSettled(projects, settled, (project) => project.id)
        const updatedProjects: ReturnType<typeof mapProject>[] = []
        let skippedCount = 0

        for (const { value } of succeeded) {
            if (value.kind === 'updated') {
                updatedProjects.push(mapProject(value.project))
            } else {
                skippedCount++
            }
        }

        logBatchFailures(ToolNames.UPDATE_PROJECTS, projects.length, failures)

        return {
            structuredContent: {
                projects: updatedProjects,
                updatedProjectIds: updatedProjects.map((project) => project.id),
                failures,
                appliedOperations: {
                    updateCount: updatedProjects.length,
                    skippedCount,
                    failureCount: failures.length,
                },
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

/** True when the update names no field, or only fields left undefined. */
function hasNoChanges({ id: _id, ...otherUpdateArgs }: ProjectUpdate): boolean {
    return Object.values(otherUpdateArgs).every((value) => value === undefined)
}

export { updateProjects }
