import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { ApiLimits } from '../utils/constants.js'
import { TemplateOriginFields } from '../utils/output-schemas.js'
import { pageLimit } from '../utils/schema-helpers.js'
import { ToolNames } from '../utils/tool-names.js'

const TEMPLATE_SOURCES = ['all', 'todoist', 'user', 'workspace'] as const

const ArgsSchema = {
    query: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe('Words to search template names and descriptions for, e.g. "launch".'),
    source: z
        .enum(TEMPLATE_SOURCES)
        .optional()
        .describe(
            'todoist for the Todoist gallery, user for the user\'s personal templates, workspace for templates saved to their workspaces. Defaults to "all".',
        ),
    locale: z
        .string()
        .optional()
        .describe('Language of gallery template content, e.g. "de". Defaults to "en".'),
    limit: pageLimit(ApiLimits.TEMPLATES_MAX)
        .optional()
        .describe(`Defaults to ${ApiLimits.TEMPLATES_DEFAULT}.`),
    cursor: z.string().optional().describe("A previous result's `nextCursor`, for the next page."),
}

const OutputSchema = {
    templates: z
        .array(
            z.object({
                templateId: z.string().describe('Template ID.'),
                name: z.string().describe('Template title.'),
                description: z.string().describe('Template summary.'),
                ...TemplateOriginFields,
            }),
        )
        .describe('Matching project templates.'),
    nextCursor: z.string().optional().describe('Absent on the last page.'),
}

const findTemplates = {
    name: ToolNames.FIND_TEMPLATES,
    description:
        "Search the Todoist gallery's project templates and the user's personal and workspace ones, to find a template's ID.",
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async execute(
        { query, source = 'all', locale, limit = ApiLimits.TEMPLATES_DEFAULT, cursor },
        client,
    ) {
        const { results, nextCursor } = await client.getTemplates({
            query,
            templateSource: source,
            // Setup templates are out of scope: they configure a whole account.
            templateType: 'project',
            locale,
            cursor,
            limit,
        })

        return {
            structuredContent: {
                templates: results.map((template) => ({
                    templateId: template.id,
                    name: template.name,
                    description: template.shortDescription,
                    source: template.templateSource,
                    workspaceId: template.workspaceId ?? undefined,
                })),
                nextCursor: nextCursor ?? undefined,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { findTemplates }
