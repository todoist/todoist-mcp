import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { ToolNames } from '../utils/tool-names.js'

const ArgsSchema = {
    projectId: z
        .string()
        .min(1)
        .describe('The ID of the project, as returned when finding projects.'),
    weeks: z
        .number()
        .int()
        .min(1)
        .max(12)
        .optional()
        .describe('How many weeks back to count. 2 when omitted.'),
    includeWeeklyCounts: z
        .boolean()
        .optional()
        .describe('Include weekly rollup counts alongside daily counts.'),
}

const OutputSchema = {
    projectId: z.string().describe('The project ID.'),
    dayItems: z
        .array(
            z.object({
                date: z.string().describe('Date in ISO format.'),
                totalCount: z.number().describe('Number of tasks completed on this day.'),
            }),
        )
        .describe('Daily task completion counts.'),
    weekItems: z
        .array(
            z.object({
                fromDate: z.string().describe('Start date of the week.'),
                toDate: z.string().describe('End date of the week.'),
                totalCount: z.number().describe('Number of tasks completed in this week.'),
            }),
        )
        .optional()
        .describe('Weekly completion rollups. Only included when includeWeeklyCounts is true.'),
}

const getProjectActivityStats = {
    name: ToolNames.GET_PROJECT_ACTIVITY_STATS,
    description:
        'Get how many tasks were completed in a project each day, and optionally each week, over the last few weeks. Useful for identifying completion trends and patterns.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
    },
    async execute(args, client) {
        const { projectId, weeks, includeWeeklyCounts } = args

        const stats = await client.getProjectActivityStats(projectId, {
            weeks,
            includeWeeklyCounts,
        })

        return {
            structuredContent: {
                projectId,
                dayItems: stats.dayItems,
                weekItems: stats.weekItems ?? undefined,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { getProjectActivityStats }
