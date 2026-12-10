import type { MoveProjectToWorkspaceArgs, PersonalProject, WorkspaceProject } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { getProjectOrExplain, isWorkspaceProject, mapProject } from '../tool-helpers.js'
import { ProjectSchema } from '../utils/output-schemas.js'
import {
    assertPersonalProjectCapacity,
    loadPersonalProjectCapacity,
} from '../utils/personal-project-limit.js'
import { ToolNames } from '../utils/tool-names.js'

const ArgsSchema = {
    action: z
        .enum(['move-to-workspace', 'move-to-personal'])
        .describe("Into a workspace, or back to the user's personal projects."),
    projectId: z
        .string()
        .min(1)
        .describe('The ID of the project to move, as returned when finding projects.'),
    workspaceId: z
        .string()
        .min(1)
        .optional()
        .describe(
            'The ID of the workspace to move the project into. Needed for move-to-workspace.',
        ),
    folderId: z
        .string()
        .min(1)
        .optional()
        .describe(
            'The ID of a folder in that workspace to place the project in. Omit to place it at the top level.',
        ),
    visibility: z
        .enum(['restricted', 'team', 'public'])
        .optional()
        .describe(
            'Optional access visibility for the project in the workspace (restricted, team, or public).',
        ),
}

const OutputSchema = {
    project: ProjectSchema.describe('The moved project.'),
    success: z.boolean().describe('Whether the move was successful.'),
}

const projectMove = {
    name: ToolNames.PROJECT_MOVE,
    description:
        "Move a project from the user's personal projects into a workspace, or from a workspace back to personal. Moving to personal removes every other collaborator from the project, and is refused when the user's personal project limit is reached. Returns the moved project.",
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    // Destructive: move-to-personal removes every collaborator from the project.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    async execute(args, client) {
        let project: PersonalProject | WorkspaceProject

        if (args.action === 'move-to-workspace') {
            if (!args.workspaceId) {
                throw new Error('workspaceId is required when action is move-to-workspace')
            }

            const moveArgs: MoveProjectToWorkspaceArgs = {
                projectId: args.projectId,
                workspaceId: args.workspaceId,
            }

            if (args.folderId) {
                moveArgs.folderId = args.folderId
            }

            if (args.visibility) {
                moveArgs.access = { visibility: args.visibility }
            }

            project = await client.moveProjectToWorkspace(moveArgs)
        } else {
            // Moving an active workspace project makes it count towards the personal
            // limit. A project that is already personal (a retried move that went
            // through) has nothing left to check.
            const current = await getProjectOrExplain(client, args.projectId)
            if (isWorkspaceProject(current) && !current.isArchived) {
                assertPersonalProjectCapacity(
                    await loadPersonalProjectCapacity(client, ToolNames.PROJECT_MOVE),
                    'This project was not moved.',
                )
            }
            project = await client.moveProjectToPersonal({ projectId: args.projectId })
        }

        return {
            structuredContent: {
                project: mapProject(project),
                success: true,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { projectMove }
