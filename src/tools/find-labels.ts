import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { fetchAllSharedLabels, searchAllLabels } from '../tool-helpers.js'
import { ApiLimits } from '../utils/constants.js'
import { LabelSchema as LabelOutputSchema } from '../utils/output-schemas.js'
import { ToolNames } from '../utils/tool-names.js'

const ArgsSchema = {
    searchText: z
        .string()
        .optional()
        .describe(
            'Search for a label by name (partial and case insensitive match). Supports wildcards (e.g. "work*" for prefix match). Use "\\*" for a literal asterisk. If omitted, labels are listed a page at a time.',
        ),
    limit: z
        .number()
        .int()
        .min(1)
        .max(ApiLimits.LABELS_MAX)
        .default(ApiLimits.LABELS_DEFAULT)
        .describe('The maximum number of labels to return.'),
    cursor: z
        .string()
        .optional()
        .describe(
            'The cursor to get the next page of labels (cursor is obtained from the previous call to this tool, with the same parameters). Ignored when searchText is provided.',
        ),
}

const OutputSchema = {
    labels: z.array(LabelOutputSchema).describe('The found personal labels.'),
    nextCursor: z.string().optional(),
    totalCount: z.number().optional().describe('The total number of labels in this page.'),
    hasMore: z.boolean(),
    sharedLabels: z
        .array(z.string())
        .optional()
        .describe(
            'Names of all shared labels visible to you, on the first page only. These have no IDs or metadata — use their names directly when filtering tasks.',
        ),
    appliedFilters: z.record(z.string(), z.unknown()).optional(),
}

const findLabels = {
    name: ToolNames.FIND_LABELS,
    description:
        'List personal labels and shared labels. Personal labels have full metadata (id, name, color, order, isFavorite) and support pagination and name search (partial, case insensitive). Shared labels are labels used on tasks shared with you — they are returned as names only (no IDs or metadata), with the first page. When searching, all matching personal labels are fetched across all pages and returned as a single result set (limit and cursor are ignored). When not searching, personal labels are returned with pagination.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async execute(args, client) {
        // Shared labels are not paged, so a continuation page would only repeat them.
        const firstPage = Boolean(args.searchText) || !args.cursor
        const [personalResult, sharedLabels] = await Promise.all([
            args.searchText
                ? searchAllLabels(client, args.searchText).then((results) => ({
                      results,
                      nextCursor: null,
                  }))
                : client.getLabels({ limit: args.limit, cursor: args.cursor ?? null }),
            firstPage ? fetchAllSharedLabels(client) : undefined,
        ])

        const { results, nextCursor } = personalResult

        return {
            structuredContent: {
                labels: results.map((l) => LabelOutputSchema.parse(l)),
                nextCursor: nextCursor ?? undefined,
                hasMore: Boolean(nextCursor),
                sharedLabels,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { findLabels }
