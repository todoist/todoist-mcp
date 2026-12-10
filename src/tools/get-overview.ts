import { isPersonalProject, isWorkspaceProject, type Section, type TodoistApi } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import {
    getProjectOrExplain,
    mapTask,
    type Project,
    resolveInboxProjectId,
    toListedTasks,
    type ListedTask,
} from '../tool-helpers.js'
import { ApiLimits } from '../utils/constants.js'
import {
    NotesSchema,
    SectionSchema,
    type SectionSummary,
    toSectionSummary,
} from '../utils/output-schemas.js'
import { ToolNames } from '../utils/tool-names.js'

const ArgsSchema = {
    projectId: z
        .string()
        .min(1)
        .optional()
        .describe(
            'Optional project ID. Use "inbox" for the Inbox. If provided, returns that project\'s sections and tasks, each task naming its section by sectionId. If omitted, returns the project and section structure for the whole account with no tasks.',
        ),
}

const ProjectStructureSchema: z.ZodType<{
    id: string
    name: string
    parentId?: string
    folderId?: string
    childOrder: number
    sections: SectionSummary[]
    children: unknown[]
}> = z.lazy(() =>
    z.object({
        id: z.string().describe('The project ID.'),
        name: z.string().describe('The project name.'),
        parentId: z
            .string()
            .optional()
            .describe('The parent project ID (for sub-projects, personal projects only).'),
        folderId: z
            .string()
            .optional()
            .describe('The folder ID this project belongs to (workspace projects only).'),
        childOrder: z.number().describe('The ordering index among siblings.'),
        sections: z.array(SectionSchema),
        children: z.array(ProjectStructureSchema).describe('Nested child projects.'),
    }),
)

const OutputSchema = {
    type: z
        .enum(['account_overview', 'project_overview'])
        .describe('The type of overview returned.'),
    totalProjects: z
        .number()
        .optional()
        .describe('Total number of projects (account overview only).'),
    totalTasks: z.number().optional().describe('Total number of tasks.'),
    totalSections: z
        .number()
        .optional()
        .describe('Total number of sections (project overview only).'),
    tasksWithoutSection: z
        .number()
        .optional()
        .describe('Number of tasks not in any section (project overview only).'),
    projectInfo: z
        .object({
            id: z.string(),
            name: z.string(),
            isShared: z.boolean(),
            isFavorite: z.boolean(),
        })
        .optional()
        .describe('Project information (project overview only).'),
    // Additional fields that exist in structured outputs
    hasNestedProjects: z
        .boolean()
        .optional()
        .describe('Whether account has nested projects (account overview only).'),
    inbox: z
        .object({
            id: z.string().describe('The inbox project ID.'),
            name: z.string().describe('The inbox project name.'),
            sections: z.array(SectionSchema).describe('Sections in the inbox project.'),
        })
        .optional()
        .describe('Inbox information (account overview only).'),
    projects: z
        .array(z.lazy(() => ProjectStructureSchema))
        .optional()
        .describe(
            'List of projects with hierarchy, folders, and ordering (account overview only).',
        ),
    project: z
        .object({
            id: z.string().describe('The project ID.'),
            name: z.string().describe('The project name.'),
        })
        .optional()
        .describe('Project details (project overview only).'),
    sections: z
        .array(SectionSchema)
        .optional()
        .describe('List of sections (project overview only).'),
    tasks: z.array(z.any()).optional().describe('List of tasks (project overview only).'),
    stats: z
        .object({
            totalTasks: z.number(),
            totalSections: z.number(),
            tasksWithoutSection: z.number(),
        })
        .optional()
        .describe('Statistics object (project overview only).'),
    notes: NotesSchema,
}

// Types and helpers from account-overview
type ProjectWithChildren = Project & {
    children: ProjectWithChildren[]
    childOrder: number
}

function buildProjectTree(projects: Project[]): Project[] {
    // Sort projects by childOrder, then build a tree
    const byId: Record<string, ProjectWithChildren> = {}
    for (const p of projects) {
        byId[p.id] = {
            ...p,
            children: [],
            childOrder: p.childOrder ?? 0,
        }
    }
    const roots: ProjectWithChildren[] = []
    for (const p of projects) {
        const current = byId[p.id]
        if (!current) continue
        if (isPersonalProject(p) && p.parentId) {
            const parent = byId[p.parentId]
            if (parent) {
                parent.children.push(current)
            } else {
                roots.push(current)
            }
        } else {
            roots.push(current)
        }
    }
    function sortTree(nodes: ProjectWithChildren[]) {
        nodes.sort((a, b) => a.childOrder - b.childOrder)
        for (const n of nodes) {
            sortTree(n.children)
        }
    }
    sortTree(roots)
    return roots
}

async function getSectionsByProject(
    client: TodoistApi,
    projectIds: string[],
): Promise<Record<string, Section[]>> {
    const result: Record<string, Section[]> = {}
    await Promise.all(
        projectIds.map(async (projectId) => {
            const { results } = await client.getSections({ projectId })
            result[projectId] = results
        }),
    )
    return result
}

// Types and helpers from project-overview
type MappedTask = ReturnType<typeof mapTask>

type ProjectStructure = {
    id: string
    name: string
    parentId?: string
    folderId?: string
    childOrder: number
    sections: SectionSummary[]
    children: ProjectStructure[]
}

type AccountOverviewStructured = Record<string, unknown> & {
    type: 'account_overview'
    inbox?: {
        id: string
        name: string
        sections: SectionSummary[]
    }
    projects: ProjectStructure[]
    totalProjects: number
    totalSections: number
    hasNestedProjects: boolean
}

type ProjectOverviewStructured = Record<string, unknown> & {
    type: 'project_overview'
    project: {
        id: string
        name: string
    }
    sections: SectionSummary[]
    tasks: Array<ListedTask & { children: never[] }>
    stats: {
        totalTasks: number
        totalSections: number
        tasksWithoutSection: number
    }
    notes?: string[]
}

function buildProjectStructure(
    project: ProjectWithChildren,
    sectionsByProject: Record<string, Section[]>,
): ProjectStructure {
    return {
        id: project.id,
        name: project.name,
        parentId: isPersonalProject(project) ? (project.parentId ?? undefined) : undefined,
        folderId: isWorkspaceProject(project) ? (project.folderId ?? undefined) : undefined,
        childOrder: project.childOrder,
        sections: (sectionsByProject[project.id] || []).map(toSectionSummary),
        children: project.children.map((child: ProjectWithChildren) =>
            buildProjectStructure(child, sectionsByProject),
        ),
    }
}

async function getAllTasksForProject(client: TodoistApi, projectId: string): Promise<MappedTask[]> {
    let allTasks: MappedTask[] = []
    let cursor: string | undefined
    do {
        const { results, nextCursor } = await client.getTasks({
            projectId,
            limit: ApiLimits.TASKS_BATCH_SIZE,
            cursor: cursor ?? undefined,
        })
        allTasks = allTasks.concat(results.map(mapTask))
        cursor = nextCursor ?? undefined
    } while (cursor)
    return allTasks
}

async function getProjectSections(client: TodoistApi, projectId: string): Promise<Section[]> {
    const { results } = await client.getSections({ projectId })
    return results
}

async function generateAccountOverview(
    client: TodoistApi,
): Promise<{ structuredContent: AccountOverviewStructured }> {
    const { results: projects } = await client.getProjects({})
    const inbox = projects.find((p) => isPersonalProject(p) && p.inboxProject === true)
    const nonInbox = projects.filter((p) => !isPersonalProject(p) || p.inboxProject !== true)
    const tree = buildProjectTree(nonInbox)
    const allProjectIds = projects.map((p) => p.id)
    const sectionsByProject = await getSectionsByProject(client, allProjectIds)
    const hasNested = (tree as ProjectWithChildren[]).some((p) => p.children.length > 0)

    const structuredContent = {
        type: 'account_overview' as const,
        inbox: inbox
            ? {
                  id: inbox.id,
                  name: inbox.name,
                  sections: (sectionsByProject[inbox.id] || []).map(toSectionSummary),
              }
            : undefined,
        projects: tree.map((project) =>
            buildProjectStructure(project as ProjectWithChildren, sectionsByProject),
        ),
        totalProjects: projects.length,
        totalSections: allProjectIds.reduce(
            (total, id) => total + (sectionsByProject[id]?.length || 0),
            0,
        ),
        hasNestedProjects: hasNested,
    }

    return { structuredContent }
}

async function generateProjectOverview(
    client: TodoistApi,
    projectId: string,
): Promise<{ structuredContent: ProjectOverviewStructured }> {
    const projectRequest = getProjectOrExplain(client, projectId)
    // The sections and tasks requests also 404 for a project the user can't
    // read, and sooner than the explanation is ready. Let that explanation win.
    const afterProject = <T>(request: Promise<T>) =>
        request.catch(async (error: unknown) => {
            await projectRequest
            throw error
        })
    const [project, sections, allTasks] = await Promise.all([
        projectRequest,
        afterProject(getProjectSections(client, projectId)),
        afterProject(getAllTasksForProject(client, projectId)),
    ])

    // Group tasks by sectionId
    const tasksBySection: Record<string, MappedTask[]> = {}
    for (const section of sections) {
        tasksBySection[section.id] = []
    }
    const tasksWithoutSection: MappedTask[] = []
    for (const task of allTasks) {
        const sectionTasks = task.sectionId
            ? (tasksBySection[task.sectionId] ?? tasksWithoutSection)
            : tasksWithoutSection
        sectionTasks.push(task)
    }

    const listed = toListedTasks(allTasks)
    const structuredContent = {
        type: 'project_overview' as const,
        project: {
            id: project.id,
            name: project.name,
        },
        sections: sections.map(toSectionSummary),
        tasks: listed.tasks.map((task) => ({
            ...task,
            children: [], // Tasks already include hierarchical info via parentId
        })),
        stats: {
            totalTasks: allTasks.length,
            totalSections: sections.length,
            tasksWithoutSection: tasksWithoutSection.length,
        },
        notes: listed.notes,
    }

    return { structuredContent }
}

const getOverview = {
    name: ToolNames.GET_OVERVIEW,
    description:
        'Get an overview. Called without a projectId, returns the account\'s project and section structure only — no tasks — for navigation. Pass a projectId (or "inbox" for the Inbox) to get that project\'s sections and tasks, each task naming its section by sectionId.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async execute(args, client) {
        const projectId = await resolveInboxProjectId({ projectId: args.projectId, client })
        const result = projectId
            ? await generateProjectOverview(client, projectId)
            : await generateAccountOverview(client)

        return {
            structuredContent: result.structuredContent,
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { type AccountOverviewStructured, getOverview, type ProjectOverviewStructured }
