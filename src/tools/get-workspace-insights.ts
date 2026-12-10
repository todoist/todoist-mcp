import { HEALTH_STATUSES } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { ApiLimits } from '../utils/constants.js'
import { ToolNames } from '../utils/tool-names.js'
import { workspaceResolver } from '../utils/workspace-resolver.js'

const ArgsSchema = {
    workspaceIdOrName: z
        .string()
        .min(1)
        .describe(
            'The workspace to report on, by its ID or name. A partial name works when only one workspace matches it.',
        ),
    projectIds: z
        .array(z.string().min(1))
        .min(1)
        .max(ApiLimits.FILTER_VALUES_MAX)
        .optional()
        .describe('Only report on these projects of the workspace. Omit for all of them.'),
}

const ProjectInsightSchema = z.object({
    projectId: z.string().describe('The project ID.'),
    health: z
        .object({
            status: z.enum(HEALTH_STATUSES).describe('The health status of the project.'),
            isStale: z.boolean().describe('Whether the health data is stale.'),
            updateInProgress: z
                .boolean()
                .describe('Whether a health analysis update is in progress.'),
        })
        .optional()
        .describe('Health data for this project. Omitted when the project has none.'),
    progress: z
        .object({
            completedCount: z.number().describe('Number of completed tasks.'),
            activeCount: z.number().describe('Number of active tasks.'),
            progressPercent: z.number().describe('Completion percentage (0-100).'),
        })
        .optional()
        .describe('Progress data for this project. Omitted when the project has none.'),
})

const OutputSchema = {
    workspaceId: z.string().describe('The resolved workspace ID.'),
    workspaceName: z.string().describe('The resolved workspace name.'),
    projectInsights: z
        .array(ProjectInsightSchema)
        .describe('Health and progress insights for each project in the workspace.'),
}

const getWorkspaceInsights = {
    name: ToolNames.GET_WORKSPACE_INSIGHTS,
    description:
        "Get health and progress insights across the projects in a workspace. Returns the workspace's ID and name, and for each project its health status (with whether that data is stale or being refreshed) and progress: completed and active task counts and percent complete. Useful for a cross-project health overview.",
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
    },
    async execute(args, client) {
        const { workspaceIdOrName, projectIds } = args

        const resolved = await workspaceResolver.resolveWorkspace(client, workspaceIdOrName)
        const insights = await client.getWorkspaceInsights(resolved.workspaceId, { projectIds })

        const projectInsights = insights.projectInsights.map((p) => ({
            projectId: p.projectId,
            health: p.health
                ? {
                      status: p.health.status,
                      isStale: p.health.isStale,
                      updateInProgress: p.health.updateInProgress,
                  }
                : undefined,
            progress: p.progress
                ? {
                      completedCount: p.progress.completedCount,
                      activeCount: p.progress.activeCount,
                      progressPercent: p.progress.progressPercent,
                  }
                : undefined,
        }))

        return {
            structuredContent: {
                workspaceId: resolved.workspaceId,
                workspaceName: resolved.workspaceName,
                projectInsights,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { getWorkspaceInsights }
