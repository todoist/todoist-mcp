import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { ColorOutputSchema } from '../utils/colors.js'
import { readFilterDescription } from '../utils/filter-description.js'
import { ResultCountSchema } from '../utils/output-schemas.js'
import { ToolNames } from '../utils/tool-names.js'

const ArgsSchema = {
    search: z
        .string()
        .optional()
        .describe(
            'Search for a filter by name (partial and case insensitive match). If omitted, all filters are returned.',
        ),
}

const FilterOutputSchema = z.object({
    id: z.string().describe('The unique ID of the filter.'),
    name: z.string().describe('The name of the filter.'),
    query: z.string().describe('The filter query string (e.g. "today & p1", "#Work & overdue").'),
    description: z
        .string()
        .optional()
        .describe(
            'A markdown description explaining what the filter is for. Omitted when the filter has none.',
        ),
    color: ColorOutputSchema,
    isFavorite: z.boolean().describe('Whether the filter is marked as favorite.'),
    itemOrder: z.number().describe('The display order of the filter.'),
})

const OutputSchema = {
    filters: z.array(FilterOutputSchema).describe('The found filters.'),
    totalCount: ResultCountSchema,
}

const findFilters = {
    name: ToolNames.FIND_FILTERS,
    description:
        'List all personal filters or search for filters by name. Filters are saved custom views that use query syntax to organize tasks (e.g. "today & p1", "#Work & overdue").',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async execute(args, client) {
        const response = await client.sync({ resourceTypes: ['filters'], syncToken: '*' })
        let filters = (response.filters ?? []).filter((f) => !f.isDeleted)

        if (args.search) {
            const searchLower = args.search.toLowerCase()
            filters = filters.filter((f) => f.name.toLowerCase().includes(searchLower))
        }

        filters.sort((a, b) => a.itemOrder - b.itemOrder)

        const mappedFilters = filters.map((f) => ({
            id: f.id,
            name: f.name,
            query: f.query,
            description: readFilterDescription(f),
            color: ColorOutputSchema.parse(f.color),
            isFavorite: f.isFavorite,
            itemOrder: f.itemOrder,
        }))

        return {
            structuredContent: {
                filters: mappedFilters,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { FilterOutputSchema, findFilters }
