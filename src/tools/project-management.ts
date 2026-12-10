import type { Project, TodoistApi } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { getProjectOrExplain, isPersonalProject, mapProject } from '../tool-helpers.js'
import { ProjectSchema } from '../utils/output-schemas.js'
import {
    assertPersonalProjectCapacity,
    loadPersonalProjectCapacity,
} from '../utils/personal-project-limit.js'
import { ToolNames } from '../utils/tool-names.js'

const ArgsSchema = {
    action: z
        .enum(['archive', 'unarchive', 'join'])
        .describe(
            'archive hides the project and its tasks until unarchived; join adds the user to a workspace project.',
        ),
    projectId: z
        .string()
        .min(1)
        .describe(
            'The ID of the project, as returned when finding projects (including unjoined workspace projects).',
        ),
}

const OutputSchema = {
    project: ProjectSchema.describe('The updated project.'),
    success: z.boolean().describe('Whether the action was successful.'),
}

const projectManagement = {
    name: ToolNames.PROJECT_MANAGEMENT,
    description:
        "Archive or unarchive a project by its ID, or join a workspace project the user hasn't joined when they ask to. Unarchiving a personal project counts it against the plan's project limit again, and is refused when the limit is reached. A workspace project must be archived before it can be deleted. Returns the project as it is afterwards.",
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: {
        title: 'Todoist: Archive, Unarchive or Join Project',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
    },
    async execute(args, client) {
        const project = await performAction(args, client)

        return {
            structuredContent: {
                project: mapProject(project),
                success: true,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

async function performAction(
    { action, projectId }: z.infer<z.ZodObject<typeof ArgsSchema>>,
    client: TodoistApi,
): Promise<Project> {
    switch (action) {
        case 'archive':
            return client.archiveProject(projectId)
        case 'unarchive': {
            // Unarchiving a personal project makes it count towards the plan limit again.
            const archived = await getProjectOrExplain(client, projectId)
            if (isPersonalProject(archived) && archived.isArchived) {
                assertPersonalProjectCapacity(
                    await loadPersonalProjectCapacity(client, ToolNames.PROJECT_MANAGEMENT),
                    'This project was not unarchived.',
                )
            }
            return client.unarchiveProject(projectId)
        }
        case 'join': {
            const { project } = await client.joinProject(projectId)
            return project
        }
    }
}

export { projectManagement }
