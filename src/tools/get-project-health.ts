import { HEALTH_STATUSES } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { explainProjectInsightsRefusal } from '../tool-execution-error.js'
import { ToolNames } from '../utils/tool-names.js'

const ArgsSchema = {
    projectId: z.string().min(1).describe('The ID of the project to check health for.'),
}

const OutputSchema = {
    projectId: z.string().describe('The project ID.'),
    projectName: z.string().describe('The project name.'),
    progress: z
        .object({
            completedCount: z.number().describe('Number of completed tasks.'),
            activeCount: z.number().describe('Number of active (incomplete) tasks.'),
            progressPercent: z.number().describe('Completion percentage (0-100).'),
        })
        .describe('Project completion progress.'),
    health: z
        .object({
            status: z.enum(HEALTH_STATUSES).describe('The overall health status of the project.'),
            description: z
                .string()
                .optional()
                .describe('Detailed description of the health assessment.'),
            descriptionSummary: z
                .string()
                .optional()
                .describe('Brief summary of the health assessment.'),
            isStale: z
                .boolean()
                .describe('Whether the health data is stale and may need refreshing.'),
            updateInProgress: z
                .boolean()
                .describe('Whether a health analysis update is currently in progress.'),
            updatedAt: z
                .string()
                .optional()
                .describe('When the health assessment was last updated.'),
        })
        .describe('Project health assessment.'),
}

const getProjectHealth = {
    name: ToolNames.GET_PROJECT_HEALTH,
    description:
        'Get a comprehensive health assessment for a project including completion progress, health status (EXCELLENT, ON_TRACK, AT_RISK, CRITICAL), and a written assessment. It does not list the tasks themselves. Only for workspace projects (ones with a workspaceId) on a Business plan.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
    },
    async execute(args, client) {
        const { projectId } = args

        const [health, progress] = await Promise.allSettled([
            client.getProjectHealth(projectId),
            client.getProjectProgress(projectId),
        ])
        // Health has the narrower gate, workspace projects only, so its refusal
        // is the one that explains both.
        if (health.status === 'rejected') {
            throw explainProjectInsightsRefusal(health.reason, 'health')
        }
        if (progress.status === 'rejected') {
            throw explainProjectInsightsRefusal(progress.reason, 'project')
        }
        const projectName = `Project ${projectId}`

        return {
            structuredContent: {
                projectId,
                projectName,
                progress: {
                    completedCount: progress.value.completedCount,
                    activeCount: progress.value.activeCount,
                    progressPercent: progress.value.progressPercent,
                },
                health: {
                    status: health.value.status,
                    description: health.value.description ?? undefined,
                    descriptionSummary: health.value.descriptionSummary ?? undefined,
                    isStale: health.value.isStale,
                    updateInProgress: health.value.updateInProgress,
                    updatedAt: health.value.updatedAt?.toISOString(),
                },
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { getProjectHealth }
