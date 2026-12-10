import { type ColorKey, createCommand } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { logBatchFailures, partitionSettled } from '../utils/batch-failures.js'
import { ColorOutputSchema, ColorSchema } from '../utils/colors.js'
import { BatchLimits } from '../utils/constants.js'
import { FailureSchema } from '../utils/output-schemas.js'
import { optionalString } from '../utils/schema-helpers.js'
import { settleSyncCommands } from '../utils/sync-commands.js'
import { ToolNames } from '../utils/tool-names.js'
import { FilterOutputSchema } from './find-filters.js'

const FilterSchema = z.object({
    name: z.string().min(1).describe("The filter's name, shown in the user's list of filters."),
    query: z
        .string()
        .min(1)
        .describe(
            'Which tasks the filter shows, in Todoist filter syntax, e.g. "today & p1", "#Work & overdue", "(p1 | p2) & !assigned". ' +
                '| is OR, & is AND, ! is NOT, parentheses group, and a comma shows several queries side by side.',
        ),
    description: optionalString(
        'What the filter is for, in Markdown. The filter has no description when omitted.',
    ),
    color: ColorSchema,
    isFavorite: z
        .boolean()
        .optional()
        .describe(
            "Whether to add the filter to the user's favorites. Not a favorite when omitted.",
        ),
})

const ArgsSchema = {
    filters: z
        .array(FilterSchema)
        .min(1)
        .max(BatchLimits.ITEMS_PER_OPERATION)
        .describe(`The filters to add (up to ${BatchLimits.ITEMS_PER_OPERATION} per call).`),
}

const OutputSchema = {
    filters: z.array(FilterOutputSchema).describe('The created filters.'),
    totalCount: z.number().optional(),
    failures: z
        .array(FailureSchema)
        .describe('Filters that could not be created, with the reason for each.'),
    totalRequested: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
}

const addFilters = {
    name: ToolNames.ADD_FILTERS,
    description:
        'Create personal filters: saved views that list the tasks matching a query. Returns each created filter with its ID, and the reason for each filter that could not be created.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    async execute({ filters }, client) {
        const ts = Date.now()
        const tempIds = filters.map((_, i) => `tempFilterAdd${i}${ts}`)

        const commands = filters.map((filter, i) => {
            return createCommand(
                'filter_add',
                {
                    name: filter.name,
                    query: filter.query,
                    ...(filter.description !== undefined
                        ? { description: filter.description }
                        : {}),
                    ...(filter.color !== undefined ? { color: filter.color as ColorKey } : {}),
                    ...(filter.isFavorite !== undefined ? { isFavorite: filter.isFavorite } : {}),
                },
                tempIds[i],
            )
        })

        // Send commands only — combining resourceTypes + syncToken:'*' with commands
        // causes tempIdMapping to not be returned in the response.
        const { outcomes, tempIdMapping } = await settleSyncCommands(client, commands, {
            created: { noun: 'filter', findWith: ToolNames.FIND_FILTERS },
        })

        // A filter counts as created only once Todoist has given it an ID.
        const created = filters.map((_, i): PromiseSettledResult<string> => {
            const outcome = outcomes[i]
            if (outcome?.status === 'rejected') {
                return outcome
            }
            const tempId = tempIds[i]
            const realId = outcome && tempId !== undefined ? tempIdMapping[tempId] : undefined
            return realId
                ? { status: 'fulfilled', value: realId }
                : {
                      status: 'rejected',
                      reason: new Error('Todoist did not return an ID for the created filter'),
                  }
        })

        const { succeeded, failures } = partitionSettled(filters, created, (filter) => filter.name)

        // Reconstruct created filters from input args + server-assigned IDs
        const createdFilters = succeeded.map(
            ({ item: filter, value: id }): z.infer<typeof FilterOutputSchema> => ({
                id,
                name: filter.name,
                query: filter.query,
                // Omitted rather than null when absent: structured content is sanitised
                // with `removeNullFields`, so a null would be stripped and then fail
                // validation against the declared output schema.
                ...(filter.description ? { description: filter.description } : {}),
                color:
                    filter.color !== undefined ? ColorOutputSchema.parse(filter.color) : undefined,
                isFavorite: filter.isFavorite ?? false,
                itemOrder: 0,
            }),
        )

        logBatchFailures(ToolNames.ADD_FILTERS, filters.length, failures, { redactItems: true })

        return {
            structuredContent: {
                filters: createdFilters,
                failures,
                totalRequested: filters.length,
                successCount: createdFilters.length,
                failureCount: failures.length,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { addFilters }
