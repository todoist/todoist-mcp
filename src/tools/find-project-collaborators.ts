import type { TodoistApi } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { ProjectAccessError } from '../tool-execution-error.js'
import { getProjectOrExplain, type Project } from '../tool-helpers.js'
import { CollaboratorSchema, NotesSchema } from '../utils/output-schemas.js'
import { toComparablePersonName } from '../utils/person-names.js'
import { ToolNames } from '../utils/tool-names.js'
import { type ProjectCollaborator, userResolver } from '../utils/user-resolver.js'

const ArgsSchema = {
    projectId: z
        .string()
        .min(1)
        .optional()
        .describe(
            'The ID of a shared project, as returned when finding projects; only its collaborators are searched. Omit to search every shared project the user can access, plus the user themselves.',
        ),
    searchTerm: z
        .string()
        .optional()
        .describe(
            'Search for a user by name or email (partial and case insensitive match). If omitted, all users are returned.',
        ),
}

const OutputSchema = {
    collaborators: z.array(CollaboratorSchema).describe('The found users.'),
    projectInfo: z
        .object({
            id: z.string().describe('The project ID.'),
            name: z.string().describe('The project name.'),
            isShared: z.boolean().describe('Whether the project is shared.'),
        })
        .optional()
        .describe('Information about the project (only present when projectId was provided).'),
    totalCount: z.number().optional(),
    totalAvailable: z
        .number()
        .optional()
        .describe('The total number of available users before the search filter was applied.'),
    appliedFilters: z.record(z.string(), z.unknown()).optional(),
    notes: NotesSchema,
}

const findProjectCollaborators = {
    name: ToolNames.FIND_PROJECT_COLLABORATORS,
    description:
        "Find people who share Todoist projects with the user (collaborators, teammates) by name or email, to get their user ID, for example to assign them a task. When projectId is omitted, searches the collaborators of every shared project the user can access, plus the user themselves; an empty result means the person shares none of those projects, not that they have no Todoist account. When projectId is provided, searches only that project. Partial, case-insensitive match on name and email. Returns each person's user ID, name and, unless the client hides emails, email; with projectId, also the project's name and whether it is shared.",
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: {
        title: 'Todoist: Find Collaborators by Name or Email',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
    },
    async execute(args, client) {
        const { projectId, searchTerm } = args

        if (!projectId) {
            return executeWorkspaceSearch({ searchTerm, client })
        }

        // First, validate that the project exists and get basic info
        let projectName = projectId
        let project: Project
        try {
            project = await getProjectOrExplain(client, projectId)
            if (!project) {
                throw new Error(`Project with ID "${projectId}" not found or not accessible`)
            }
            projectName = project.name

            if (!project.isShared) {
                return {
                    structuredContent: {
                        collaborators: [],
                        projectInfo: {
                            id: projectId,
                            name: projectName,
                            isShared: false,
                        },
                    },
                }
            }
        } catch (error) {
            if (error instanceof ProjectAccessError) {
                throw error
            }
            throw new Error(
                `Failed to access project "${projectId}": ${error instanceof Error ? error.message : 'Unknown error'}`,
            )
        }

        // Get collaborators for the project
        const allCollaborators = await userResolver.getProjectCollaborators(client, projectId)

        // The lookup returns nothing when it fails, and a shared project always has members.
        if (allCollaborators.length === 0) {
            return {
                structuredContent: {
                    collaborators: [],
                    projectInfo: {
                        id: projectId,
                        name: projectName,
                        isShared: true,
                    },
                    notes: [
                        "The collaborators of this shared project could not be read. Don't conclude that nobody shares it.",
                    ],
                },
            }
        }

        // Filter collaborators if search term provided
        const filteredCollaborators = filterBySearchTerm(allCollaborators, searchTerm)

        return {
            structuredContent: {
                collaborators: filteredCollaborators,
                projectInfo: {
                    id: projectId,
                    name: projectName,
                    isShared: true,
                },
                totalAvailable: allCollaborators.length,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

async function executeWorkspaceSearch({
    searchTerm,
    client,
}: {
    searchTerm: string | undefined
    client: TodoistApi
}) {
    const sharedCollaborators = await userResolver.getAllCollaborators(client)

    // Always include the authenticated user so "find my user ID" / personal
    // accounts (no shared projects) still work. Mirrors resolveUser().
    const allCollaborators = await prependCurrentUser(client, sharedCollaborators)

    // The user is always listed, so an empty list means the lookups failed, not that nobody matched.
    if (allCollaborators.length === 0) {
        return {
            structuredContent: {
                collaborators: [],
                projectInfo: undefined,
                totalAvailable: 0,
                notes: [
                    "No users could be read, not even the current user. Don't conclude that the person shares no projects.",
                ],
            },
        }
    }

    const filteredCollaborators = filterBySearchTerm(allCollaborators, searchTerm)

    return {
        structuredContent: {
            collaborators: filteredCollaborators,
            projectInfo: undefined,
            totalAvailable: allCollaborators.length,
        },
    }
}

async function prependCurrentUser(
    client: TodoistApi,
    collaborators: ProjectCollaborator[],
): Promise<ProjectCollaborator[]> {
    try {
        const currentUser = await client.getUser()
        if (!currentUser) return collaborators
        if (collaborators.some((c) => c.id === currentUser.id)) return collaborators
        return [
            {
                id: currentUser.id,
                name: currentUser.fullName,
                email: currentUser.email,
            },
            ...collaborators,
        ]
    } catch {
        return collaborators
    }
}

function filterBySearchTerm(
    collaborators: ProjectCollaborator[],
    searchTerm: string | undefined,
): ProjectCollaborator[] {
    if (!searchTerm) {
        return collaborators
    }
    const searchLower = searchTerm.toLowerCase().trim()
    const searchName = toComparablePersonName(searchTerm.trim())
    return collaborators.filter(
        (collaborator) =>
            toComparablePersonName(collaborator.name).includes(searchName) ||
            collaborator.email.toLowerCase().includes(searchLower),
    )
}

export { findProjectCollaborators }
