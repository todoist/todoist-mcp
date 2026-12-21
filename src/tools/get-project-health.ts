import { HEALTH_STATUSES } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import {
    explainProjectInsightsRefusal,
    isPersonalProjectHealthRefusal,
} from '../tool-execution-error.js'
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
        .optional()
        .describe('Project health assessment. Missing for a personal project.'),
    healthUnavailable: z.string().optional().describe('Why health is missing, when it is.'),
}

const getProjectHealth = {
    name: ToolNames.GET_PROJECT_HEALTH,
    description:
        "Get a project's completion progress and health (a status and a written assessment). A workspace project (one with a workspaceId) needs a Business plan with insights turned on for both; a personal project gets progress only, which needs Pro. It does not list the tasks themselves.",
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
    },
    async execute(args, client) {
        const { projectId } = args

        const healthRequest = client.getProjectHealth(projectId)
        const progressRequest = client.getProjectProgress(projectId)
        // Health has the narrower gate, so its refusal explains both and doesn't wait
        // for progress, which then goes unread and must not count as unhandled. A
        // personal project is the exception: it has no health, but has progress on Pro.
        progressRequest.catch(() => {})
        const health = await healthRequest.catch((error: unknown) => {
            if (isPersonalProjectHealthRefusal(error)) return undefined
            throw explainProjectInsightsRefusal(error, 'health')
        })
        const progress = await progressRequest.catch((error: unknown) => {
            throw explainProjectInsightsRefusal(error, health ? 'project' : 'personal')
        })
        const projectName = `Project ${projectId}`

        return {
            structuredContent: {
                projectId,
                projectName,
                progress: {
                    completedCount: progress.completedCount,
                    activeCount: progress.activeCount,
                    progressPercent: progress.progressPercent,
                },
                ...(health
                    ? {
                          health: {
                              status: health.status,
                              description: health.description ?? undefined,
                              descriptionSummary: health.descriptionSummary ?? undefined,
                              isStale: health.isStale,
                              updateInProgress: health.updateInProgress,
                              updatedAt: health.updatedAt?.toISOString(),
                          },
                      }
                    : {
                          healthUnavailable:
                              'Project health covers only workspace projects on a Business plan, and this is a personal project.',
                      }),
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { getProjectHealth }
