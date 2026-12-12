import type { Section, TodoistApi } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import {
    compileWildcardQuery,
    fetchAllArchivedSections,
    resolveInboxProjectId,
    searchAllSections,
} from '../tool-helpers.js'
import {
    LegacyFiltersSchema,
    ResultCountSchema,
    SectionSchema as SectionOutputSchema,
    toSectionSummary,
} from '../utils/output-schemas.js'
import { ToolNames } from '../utils/tool-names.js'

const ArgsSchema = {
    projectId: z
        .string()
        .min(1)
        .describe(
            'The ID of the project to search sections in. Project ID should be an ID string, or the text "inbox", for inbox tasks.',
        ),
    searchText: z
        .string()
        .optional()
        .describe(
            'Search for a section by name (partial and case insensitive match). Supports wildcards (e.g. "work*" for prefix match). Use "\\*" for a literal asterisk. If omitted, all sections in the project are returned.',
        ),
    archivedStatus: z
        .enum(['active', 'archived', 'all'])
        .optional()
        .describe("Default 'active'. 'archived' returns only archived sections, 'all' both."),
}

const FoundSectionSchema = SectionOutputSchema.extend({
    isArchived: z.boolean().describe('In the archive.'),
})

type FoundSection = z.infer<typeof FoundSectionSchema>

const OutputSchema = {
    sections: z.array(FoundSectionSchema).describe('The found sections.'),
    totalCount: ResultCountSchema,
    appliedFilters: LegacyFiltersSchema,
}

const findSections = {
    name: ToolNames.FIND_SECTIONS,
    description:
        'Search for sections by name or other criteria in a project. When searching, uses server-side search to avoid fetching all sections. Archived sections are left out unless archivedStatus is set.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async execute(args, client) {
        // Resolve "inbox" to actual inbox project ID if needed
        const resolvedProjectId =
            (await resolveInboxProjectId({ projectId: args.projectId, client })) ?? args.projectId
        const archivedStatus = args.archivedStatus ?? 'active'
        const none = Promise.resolve<Section[]>([])

        const [active, archived] = await Promise.all([
            archivedStatus === 'archived'
                ? none
                : findActiveSections(client, resolvedProjectId, args.searchText),
            archivedStatus === 'active'
                ? none
                : fetchAllArchivedSections(client, resolvedProjectId),
        ])

        // Archived sections have no server-side search, so they are matched here,
        // with the same wildcard rules as the search of active sections.
        const wildcard = args.searchText ? compileWildcardQuery(args.searchText) : null
        const matchingArchived = wildcard
            ? archived.filter((section) => wildcard.test(section.name))
            : archived

        const sections = [...active, ...matchingArchived].map(toFoundSection)

        return { structuredContent: { sections } }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

async function findActiveSections(
    client: TodoistApi,
    projectId: string,
    searchText: string | undefined,
): Promise<Section[]> {
    if (searchText) {
        // When searching, fetch ALL matching sections (server-side search)
        return searchAllSections(client, searchText, projectId)
    }
    // Normal single-page fetch when not searching
    const response = await client.getSections({ projectId })
    return response.results
}

function toFoundSection(section: Section): FoundSection {
    return { ...toSectionSummary(section), isArchived: section.isArchived }
}

export { findSections }
