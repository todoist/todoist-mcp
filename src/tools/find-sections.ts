import type { Section, TodoistApi } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import {
    compileWildcardQuery,
    fetchAllArchivedSections,
    resolveInboxProjectId,
    searchAllSections,
} from '../tool-helpers.js'
import { SectionSchema as SectionOutputSchema, toSectionSummary } from '../utils/output-schemas.js'
import { summarizeList } from '../utils/response-builders.js'
import { ToolNames } from '../utils/tool-names.js'

const { ADD_SECTIONS } = ToolNames

const SCOPE_NOUNS = {
    active: 'Sections',
    archived: 'Archived sections',
    all: 'Sections (active and archived)',
} as const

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

const FoundSectionSchema = SectionOutputSchema.extend({ isArchived: z.boolean() })

type FoundSection = z.infer<typeof FoundSectionSchema>

const OutputSchema = {
    sections: z.array(FoundSectionSchema).describe('The found sections.'),
    totalCount: z.number().describe('The total number of sections found.'),
    appliedFilters: z.record(z.string(), z.unknown()),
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

        const textContent = generateTextContent({
            sections,
            projectId: args.projectId,
            searchText: args.searchText,
            archivedStatus,
        })

        return {
            textContent,
            structuredContent: {
                sections,
                totalCount: sections.length,
                appliedFilters: args,
            },
        }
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

function generateTextContent({
    sections,
    projectId,
    searchText,
    archivedStatus,
}: {
    sections: FoundSection[]
    projectId: string
    searchText?: string
    archivedStatus: keyof typeof SCOPE_NOUNS
}): string {
    const zeroReasonHints: string[] = []

    if (searchText) {
        zeroReasonHints.push('Try broader search terms')
        zeroReasonHints.push('Check spelling')
        if (archivedStatus === 'active') {
            zeroReasonHints.push("Use archivedStatus: 'all' to include archived sections")
        }
        zeroReasonHints.push('Remove searchText to see all sections')
    } else if (archivedStatus === 'archived') {
        zeroReasonHints.push('No archived sections in this project')
        zeroReasonHints.push("Use archivedStatus: 'all' to also see active sections")
    } else {
        zeroReasonHints.push('Project has no sections yet')
        if (archivedStatus === 'active') {
            zeroReasonHints.push("Use archivedStatus: 'all' to include archived sections")
        }
        zeroReasonHints.push(`Use ${ADD_SECTIONS} to create sections`)
    }

    // Data-driven next steps based on results
    const scope = `${SCOPE_NOUNS[archivedStatus]} in project ${projectId}`
    const subject = searchText ? `${scope} matching "${searchText}"` : scope

    const previewLines =
        sections.length > 0
            ? sections
                  .map((section) => {
                      const archived = section.isArchived ? ' • Archived' : ''
                      return `    ${section.name}${archived} • id=${section.id}`
                  })
                  .join('\n')
            : undefined

    return summarizeList({
        subject,
        count: sections.length,
        previewLines,
        zeroReasonHints,
    })
}

export { findSections }
