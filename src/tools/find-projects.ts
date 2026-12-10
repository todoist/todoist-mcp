import type { Project, TodoistApi, WorkspaceProjectSummary } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import {
    compileWildcardQuery,
    fetchAllActiveProjects,
    fetchAllArchivedProjects,
    fetchUnjoinedWorkspaceProjects,
    isWorkspaceProject,
    mapProject,
    searchAllProjects,
} from '../tool-helpers.js'
import { ApiLimits } from '../utils/constants.js'
import { NotesSchema, ProjectSchema as ProjectOutputSchema } from '../utils/output-schemas.js'
import { ToolNames } from '../utils/tool-names.js'

const { PROJECT_MANAGEMENT } = ToolNames

const UNJOINED_NOTE = `The tasks, comments and activity of projects in unjoinedProjects can't be read until the user joins. Ask the user before joining one with ${PROJECT_MANAGEMENT} (action: "join").`
const UNJOINED_LOOKUP_FAILED_NOTE =
    "Workspace projects the user hasn't joined could not be searched. Set includeUnjoined to also search workspace projects the user hasn't joined, and see why."

const ArgsSchema = {
    searchText: z
        .string()
        .optional()
        .describe(
            'Search for a project by name (partial and case insensitive match). Supports wildcards (e.g. "work*" for prefix match). Use "\\*" for a literal asterisk.',
        ),
    limit: z
        .number()
        .int()
        .min(1)
        .max(ApiLimits.PROJECTS_MAX)
        .default(ApiLimits.PROJECTS_DEFAULT)
        .describe('How many projects to return in one page. Pass the returned cursor to get more.'),
    cursor: z
        .string()
        .optional()
        .describe(
            'The cursor to get the next page of projects (cursor is obtained from the previous call to this tool, with the same parameters).',
        ),
    archivedStatus: z
        .enum(['active', 'archived', 'all'])
        .optional()
        .describe(
            "Whether to return active projects ('active', used when omitted), archived ones ('archived'), or both ('all'). Each project's isArchived says which it is.",
        ),
    folderId: z
        .string()
        .min(1)
        .optional()
        .describe('Only projects in the workspace folder with this ID.'),
    includeUnjoined: z
        .boolean()
        .optional()
        .describe(
            `Also list workspace projects the user can join but hasn't, in unjoinedProjects (first page only). They can't be read until the user joins them.`,
        ),
}

const UnjoinedProjectSchema = z.object({
    id: z.string(),
    name: z.string(),
    workspaceId: z.string(),
    url: z.string(),
})

const OutputSchema = {
    projects: z.array(ProjectOutputSchema).describe('The found projects.'),
    nextCursor: z.string().optional(),
    totalCount: z.number().optional(),
    hasMore: z.boolean(),
    appliedFilters: z.record(z.string(), z.unknown()).optional(),
    unjoinedTotal: z.number().optional().describe('How many matched, when more than listed.'),
    unjoinedProjects: z
        .array(UnjoinedProjectSchema)
        .optional()
        .describe('Up to limit. With includeUnjoined, or when a search matched no joined project.'),
    unjoinedHasMore: z
        .boolean()
        .optional()
        .describe('More matched than limit; narrow with searchText.'),
    notes: NotesSchema,
}

const findProjects = {
    name: ToolNames.FIND_PROJECTS,
    description:
        "List or search by name the projects the user has joined. By default only active projects are returned; use archivedStatus ('archived' or 'all') to include archived projects. When searching, when archivedStatus is 'all', or when listing archived projects in a folder, all matching projects are returned (pagination is ignored). Otherwise projects are returned with pagination. Workspace projects the user hasn't joined are left out unless includeUnjoined is set, or a search matches no joined project. Returns each project's ID, name, settings, placement and status flags, plus nextCursor when there are more.",
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async execute(args, client) {
        const { searchText } = args
        const archivedStatus = args.archivedStatus ?? 'active'
        let results: Project[]
        let nextCursor: string | null = null

        if (returnsAllMatches(args)) {
            const empty = Promise.resolve<Project[]>([])
            const [active, archived] = await Promise.all([
                archivedStatus === 'archived'
                    ? empty
                    : searchText
                      ? searchAllProjects(client, searchText)
                      : fetchAllActiveProjects(client, args.folderId),
                archivedStatus === 'active' ? empty : fetchAllArchivedProjects(client),
            ])

            // Archived projects have no server-side search; filter client-side with
            // a single compiled pattern rather than recompiling per project.
            const wildcard = searchText ? compileWildcardQuery(searchText) : null
            const filteredArchived = wildcard
                ? archived.filter((project) => wildcard.test(project.name))
                : archived

            // A search and the archived listing take no folder filter, so the folder
            // is applied here; the active listing was already filtered by the API.
            const { folderId } = args
            const combined = [...active, ...filteredArchived]
            results = folderId
                ? combined.filter(
                      (project) => isWorkspaceProject(project) && project.folderId === folderId,
                  )
                : combined
        } else {
            // Paginated single-source path
            const response =
                archivedStatus === 'archived'
                    ? await client.getArchivedProjects({
                          limit: args.limit,
                          cursor: args.cursor ?? null,
                      })
                    : await client.getProjects({
                          limit: args.limit,
                          cursor: args.cursor ?? null,
                          ...(args.folderId ? { folderId: args.folderId } : {}),
                      })
            results = response.results
            nextCursor = response.nextCursor
        }

        const projects = results.map(mapProject)
        const lookup = await findUnjoinedProjects(client, args, projects.length)
        const unjoined = lookup === 'failed' ? undefined : lookup
        const notes: string[] = []
        if (lookup === 'failed') notes.push(UNJOINED_LOOKUP_FAILED_NOTE)
        if (unjoined?.total) notes.push(UNJOINED_NOTE)

        return {
            structuredContent: {
                projects,
                nextCursor: nextCursor ?? undefined,
                hasMore: Boolean(nextCursor),
                unjoinedProjects: unjoined?.listed.map(toUnjoinedProject),
                unjoinedHasMore: unjoined ? unjoined.total > unjoined.listed.length : undefined,
                // No cursor reaches the rest, so the count is the only way to report it.
                unjoinedTotal:
                    unjoined && unjoined.total > unjoined.listed.length
                        ? unjoined.total
                        : undefined,
                notes: notes.length > 0 ? notes : undefined,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

type FindProjectsArgs = z.infer<z.ZodObject<typeof ArgsSchema>>

/**
 * Searches and `archivedStatus: 'all'` return every match at once, ignoring
 * `limit` and `cursor`: they can't cursor-paginate across two sources, or while
 * filtering archived projects client-side. Archived projects in a folder are
 * filtered client-side too, as the archived listing takes no folder filter.
 */
function returnsAllMatches({ searchText, archivedStatus, folderId }: FindProjectsArgs): boolean {
    return (
        Boolean(searchText) ||
        archivedStatus === 'all' ||
        (Boolean(folderId) && archivedStatus === 'archived')
    )
}

/** The unjoined workspace projects to show, capped at `limit`, out of `total` matches. */
type UnjoinedMatches = { listed: WorkspaceProjectSummary[]; total: number }

/**
 * Unjoined workspace projects are listed alongside the first page only, and
 * never for archived projects, which can't be joined from here.
 */
function canListUnjoined(args: FindProjectsArgs): boolean {
    if (args.archivedStatus === 'archived') {
        return false
    }
    return returnsAllMatches(args) || !args.cursor
}

/**
 * Lists unjoined workspace projects when asked to, or when a search found
 * nothing among the user's own projects, since the project they are after may
 * be one they haven't joined. `'failed'` when that fallback lookup failed.
 */
async function findUnjoinedProjects(
    client: TodoistApi,
    args: FindProjectsArgs,
    joinedMatches: number,
): Promise<UnjoinedMatches | 'failed' | undefined> {
    const { includeUnjoined, searchText, limit } = args
    const emptySearch = Boolean(searchText) && joinedMatches === 0
    if (!canListUnjoined(args) || !(includeUnjoined || emptySearch)) {
        return undefined
    }

    let unjoined: WorkspaceProjectSummary[]
    try {
        unjoined = await fetchUnjoinedWorkspaceProjects(client)
    } catch (error) {
        // Asked for explicitly, a failure must not pass for "there are none".
        // As a fallback for an empty search, the search result still stands.
        if (includeUnjoined) throw error
        return 'failed'
    }

    const wildcard = searchText ? compileWildcardQuery(searchText) : null
    const { folderId } = args
    const matches = unjoined.filter(
        (project) =>
            (!wildcard || wildcard.test(project.name)) &&
            (!folderId || project.folderId === folderId),
    )
    return { listed: matches.slice(0, limit), total: matches.length }
}

function toUnjoinedProject({ id, name, workspaceId, url }: WorkspaceProjectSummary) {
    return { id, name, workspaceId, url }
}

export { findProjects }
