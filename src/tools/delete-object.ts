import type { QuestionContext } from '@todoist/mcp-core'
import { isWorkspaceProject, type TodoistApi } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { getProjectOrExplain } from '../tool-helpers.js'
import { filterResolver } from '../utils/filter-resolver.js'
import { NotesSchema } from '../utils/output-schemas.js'
import { ToolNames } from '../utils/tool-names.js'

const entityTypes = [
    'project',
    'section',
    'task',
    'comment',
    'label',
    'filter',
    'folder',
    'reminder',
    'location_reminder',
    'template',
] as const

const ArgsSchema = {
    type: z
        .enum(entityTypes)
        .describe(
            'What kind of object the ID belongs to. A reminder at a place is a location_reminder; a saved template is a template.',
        ),
    id: z
        .string()
        .min(1)
        .describe('The ID of the object, as returned when finding, fetching or adding it.'),
}

const OutputSchema = {
    deletedEntity: z
        .object({
            type: z.enum(entityTypes).describe('The type of deleted entity.'),
            id: z.string().describe('The ID of the deleted entity.'),
        })
        .describe('Information about the deleted entity.'),
    success: z.boolean().describe('Whether the deletion was successful.'),
    notes: NotesSchema,
}

type EntityType = (typeof entityTypes)[number]

const CANNOT_UNDO = "This can't be undone."
const QUOTE_LIMIT = 80

/** A task title or comment short enough to quote in a question. */
function quote(text: string): string {
    return text.length > QUOTE_LIMIT ? `${text.slice(0, QUOTE_LIMIT - 1)}…` : text
}

/**
 * What the question calls the item, from a lookup made only to ask. Undefined when the lookup
 * finds nothing to name it by.
 */
async function nameDeletion(
    client: TodoistApi,
    type: Exclude<EntityType, 'project'>,
    id: string,
): Promise<string | undefined> {
    switch (type) {
        case 'section':
            return `the section "${(await client.getSection(id)).name}"`
        case 'task':
            return `the task "${quote((await client.getTask(id)).content)}"`
        case 'comment':
            return `the comment "${quote((await client.getComment(id)).content)}"`
        case 'label':
            return `the label "${(await client.getLabel(id)).name}"`
        case 'filter': {
            const filter = await filterResolver.findById(client, id)
            return filter ? `the filter "${filter.name}"` : undefined
        }
        case 'folder':
            return `the folder "${(await client.getFolder(id)).name}"`
        case 'reminder': {
            const task = await client.getTask((await client.getReminder(id)).itemId)
            return `the reminder on the task "${quote(task.content)}"`
        }
        case 'location_reminder': {
            const task = await client.getTask((await client.getLocationReminder(id)).itemId)
            return `the location reminder on the task "${quote(task.content)}"`
        }
        case 'template':
            return `the template "${(await client.getTemplate(id)).name}"`
    }
}

/**
 * The question put to the user before a delete, naming what would go. The name only makes the
 * question clearer, so a lookup that fails is reported and the question names the item by its ID
 * instead of stopping a delete the user may well confirm.
 */
async function describeDeletion(
    client: TodoistApi,
    type: Exclude<EntityType, 'project'>,
    id: string,
    { lookUp }: QuestionContext,
): Promise<string> {
    const named = await lookUp(type, () => nameDeletion(client, type, id))
    const subject = named ?? `the ${type.replace('_', ' ')} (id=${id})`
    const outcome =
        type === 'folder'
            ? 'Its projects are kept and moved to the top level of the workspace.'
            : CANNOT_UNDO
    return `Delete ${subject}? ${outcome}`
}

async function deleteEntity(client: TodoistApi, type: EntityType, id: string): Promise<void> {
    switch (type) {
        case 'project':
            await client.deleteProject(id)
            return
        case 'section':
            await client.deleteSection(id)
            return
        case 'task':
            await client.deleteTask(id)
            return
        case 'comment':
            await client.deleteComment(id)
            return
        case 'label':
            await client.deleteLabel(id)
            return
        case 'filter':
            await client.deleteFilter(id)
            return
        case 'folder':
            await client.deleteFolder(id)
            return
        case 'reminder':
            await client.deleteReminder(id)
            return
        case 'location_reminder':
            await client.deleteLocationReminder(id)
            return
        case 'template':
            await client.deleteTemplate(id)
            return
    }
}

const deleteObject = {
    name: ToolNames.DELETE_OBJECT,
    description:
        'Delete a project, section, task, comment, label, filter, folder, reminder, location_reminder, or saved template by its ID. Gallery templates cannot be deleted. Projects can be deleted whether active or archived; note a workspace project must be archived before it can be deleted, while personal projects can be deleted regardless. Deleting a folder keeps its projects, moving them to the top level of the workspace.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    async execute(args, client, request?) {
        let message: string | ((context: QuestionContext) => Promise<string>)
        if (args.type === 'project') {
            // Checked before asking: there is no point confirming a delete the API will refuse.
            const project = await getProjectOrExplain(client, args.id)
            if (isWorkspaceProject(project) && !project.isArchived) {
                throw new Error(
                    `Workspace project "${project.name}" must be archived before it can be deleted. Archive the project first, then delete it.`,
                )
            }
            message = `Delete the project "${project.name}" and everything in it? ${CANNOT_UNDO}`
        } else {
            const type = args.type
            message = (context) => describeDeletion(client, type, args.id, context)
        }

        const confirmation = (await request?.confirm({ key: 'delete', message })) ?? {
            status: 'unavailable',
        }
        if (confirmation.status === 'asking') return confirmation.result
        if (confirmation.status === 'declined') {
            return {
                structuredContent: {
                    deletedEntity: { type: args.type, id: args.id },
                    success: false,
                    notes: [
                        `Not deleted: the user declined to delete the ${args.type} (id=${args.id}). Don't try again unless they ask.`,
                    ],
                },
            }
        }

        await deleteEntity(client, args.type, args.id)

        return {
            structuredContent: {
                deletedEntity: { type: args.type, id: args.id },
                success: true,
                notes:
                    args.type === 'folder'
                        ? ['Its projects were kept and moved to the top level of the workspace.']
                        : undefined,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { deleteObject }
