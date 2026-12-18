import { getProjectUrl, getTaskUrl, type TodoistApi } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { ObjectNotFoundError } from '../tool-execution-error.js'
import {
    explainMissingProject,
    fetchUnjoinedWorkspaceProjects,
    mapProject,
    mapTask,
} from '../tool-helpers.js'
import { extractHttpStatusCode } from '../utils/retry.js'
import { ToolNames } from '../utils/tool-names.js'

const ArgsSchema = {
    id: z
        .string()
        .min(1)
        .describe(
            'The ID of a task or project: "task:{id}", "project:{id}", or a 16-character ID alone.',
        ),
}

type FetchResult = {
    id: string
    title: string
    text: string
    url: string
    metadata?: Record<string, unknown>
}

const OutputSchema = {
    id: z.string().describe('The ID of the fetched document.'),
    title: z.string().describe('The title of the document.'),
    text: z.string().describe('The text content of the document.'),
    url: z.string().describe('The URL of the document.'),
    metadata: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('Additional metadata about the document.'),
}

/**
 * OpenAI MCP fetch tool - retrieves the full contents of a task or project by ID.
 *
 * This tool follows the OpenAI MCP fetch tool specification:
 * @see https://platform.openai.com/docs/mcp#fetch-tool
 */
const fetch = {
    name: ToolNames.FETCH,
    description:
        'Fetch the full contents of a task or project by its ID: "task:{id}", "project:{id}", or a 16-character ID alone. Comments are not included.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async execute(args, client) {
        const id = args.id.trim()

        // A composite ID, or a bare one as the other tools return it.
        const composite = /^(task|project):([^:\s]+)$/.exec(id)
        const objectId = composite?.[2] ?? (BARE_ID.test(id) ? id : undefined)
        if (!objectId) {
            throw new Error(
                'Invalid ID format. Expected "task:{id}" or "project:{id}", or a 16-character ID alone; a numeric ID needs its prefix. Example: "task:8485093748" or "6cfCcrrCFg2xP94Q"',
            )
        }

        // Current IDs are unique across tasks and projects, and the type in a composite ID
        // may be a guess, so a miss tries the other type. Legacy numeric IDs are not unique
        // across types, so one is looked up only as the type given.
        const kinds: ObjectKind[] =
            composite?.[1] === 'project' ? ['project', 'task'] : ['task', 'project']
        const order = BARE_ID.test(objectId) ? kinds : kinds.slice(0, 1)
        let firstMiss: unknown
        for (const kind of order) {
            try {
                return { structuredContent: await fetchDocument(client, kind, objectId) }
            } catch (error) {
                if (extractHttpStatusCode(error) !== 404) throw error
                firstMiss ??= error
            }
        }
        // The project lookup misses a workspace project the user hasn't joined, which
        // they can join. Scanning for one costs requests only once nothing was found.
        let unjoined = ''
        if (order.includes('project')) {
            const missing = await explainMissingProject(objectId, () =>
                fetchUnjoinedWorkspaceProjects(client),
            )
            if (missing.unjoined) throw missing
            if (missing.scanFailed) {
                unjoined = ` It may be a workspace project they haven't joined: ${ToolNames.FIND_PROJECTS} with includeUnjoined lists those.`
            }
        }
        throw new ObjectNotFoundError(
            `No ${order.join(' or ')} the user can see has the ID ${objectId}.${unjoined}`,
            firstMiss,
        )
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

/** A current Todoist ID, unique across object types: 16 letters and digits, not all digits. */
const BARE_ID = /^(?=\d*[A-Za-z])[A-Za-z0-9]{16}$/

type ObjectKind = 'task' | 'project'

/** The document for a task or project, failing as the API does when it isn't there. */
async function fetchDocument(
    client: TodoistApi,
    type: ObjectKind,
    objectId: string,
): Promise<FetchResult> {
    let result: FetchResult

    if (type === 'task') {
        // Fetch task
        const task = await client.getTask(objectId)

        // The API still answers 200 for a soft-deleted task. Returning it as a
        // document would present a tombstone as live content, so treat it as
        // absent — the same as any other object this tool cannot produce.
        if (task.isDeleted) {
            throw new Error(`Task ${objectId} not found: it has been deleted.`)
        }

        const mappedTask = mapTask(task)

        // Build text content
        const textParts = [mappedTask.content]
        if (mappedTask.description) {
            textParts.push(`\n\nDescription: ${mappedTask.description}`)
        }
        if (mappedTask.dueDate) {
            textParts.push(`\nDue: ${mappedTask.dueDate}`)
        }
        if (mappedTask.labels) {
            textParts.push(`\nLabels: ${mappedTask.labels.join(', ')}`)
        }

        result = {
            id: `task:${mappedTask.id}`,
            title: mappedTask.content,
            text: textParts.join(''),
            url: getTaskUrl(mappedTask.id),
            metadata: {
                priority: mappedTask.priority,
                projectId: mappedTask.projectId,
                sectionId: mappedTask.sectionId,
                parentId: mappedTask.parentId,
                recurring: mappedTask.recurring,
                duration: mappedTask.duration,
                responsibleUid: mappedTask.responsibleUid,
                assignedByUid: mappedTask.assignedByUid,
                checked: mappedTask.checked,
                completedAt: mappedTask.completedAt,
            },
        }
    } else {
        // Fetch project
        const project = await client.getProject(objectId)
        const mappedProject = mapProject(project)

        // Build text content
        const textParts = [mappedProject.name]
        if (mappedProject.description) {
            textParts.push(`\n\nDescription: ${mappedProject.description}`)
        }
        if (mappedProject.isShared) {
            textParts.push('\n\nShared project')
        }
        if (mappedProject.isFavorite) {
            textParts.push('\nFavorite: Yes')
        }

        result = {
            id: `project:${mappedProject.id}`,
            title: mappedProject.name,
            text: textParts.join(''),
            url: getProjectUrl(mappedProject.id),
            metadata: {
                color: mappedProject.color,
                isFavorite: mappedProject.isFavorite,
                isShared: mappedProject.isShared,
                parentId: mappedProject.parentId,
                inboxProject: mappedProject.inboxProject,
                viewStyle: mappedProject.viewStyle,
            },
        }
    }

    return result
}

export { fetch }
