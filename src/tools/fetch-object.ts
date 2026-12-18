import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { ProjectAccessError } from '../tool-execution-error.js'
import { getProjectOrExplain, mapComment, mapProject, mapTask } from '../tool-helpers.js'
import {
    ChildrenOutputSchema,
    getProjectChildren,
    getTaskChildren,
    resolveChildren,
} from '../utils/children.js'
import { ColorOutputSchema } from '../utils/colors.js'
import {
    CommentSchema,
    NotesSchema,
    ProjectSchema,
    SectionSchema,
    TaskSchema,
    TemplateOriginFields,
    toSectionSummary,
} from '../utils/output-schemas.js'
import { toToolTemplateContent } from '../utils/template-content.js'
import { extractTemplateId, parseTodoistLink, TEMPLATE_ID_FORMS } from '../utils/template-ids.js'
import { ToolNames } from '../utils/tool-names.js'

const ObjectTypes = ['task', 'project', 'comment', 'section', 'template'] as const
type ObjectType = (typeof ObjectTypes)[number]

/**
 * An object's ID, also in the forms models pass on from earlier results: a
 * `<type>:<id>` form, as other tools return, and a Todoist URL.
 */
const TYPED_ID = /^([a-z]+):([\s\S]*)$/
const URL_SCHEME = /^https?:/i
const OBJECT_ID_PATTERN = new RegExp(String.raw`^\s*(?:[a-z]+:)?${TEMPLATE_ID_FORMS}\s*$`)
const OBJECT_ID_ERROR =
    'Pass the ID, a prefixed form ("task:<id>"), or its https://app.todoist.com/app link. Templates also take a gallery slug or an https link on todoist.com.'

const ArgsSchema = {
    type: z.enum(ObjectTypes).describe('The type of object to fetch.'),
    id: z
        .string()
        .regex(OBJECT_ID_PATTERN, OBJECT_ID_ERROR)
        .describe(
            'The ID, a prefixed form ("task:<id>"), or a Todoist URL. Templates also take a gallery slug ("product-launch").',
        ),
    includeChildren: z
        .boolean()
        .optional()
        .describe(
            'Also return the direct children of the object: subtasks for a task, sub-projects for a project. Returns childCount plus a compact list, flagging each child that has children of its own. Use this to check whether a task has subtasks. Ignored for comments, sections and templates.',
        ),
}

const TemplateSchema = z.object({
    id: z.string().describe('Template ID.'),
    name: z.string().describe('Template title.'),
    description: z.string().describe('Template summary.'),
    color: ColorOutputSchema,
    ...TemplateOriginFields,
    sharedWithWorkspaceMembers: z.boolean().optional().describe('Available to workspace members.'),
    canEdit: z.boolean().optional().describe('The user can edit this template.'),
    // Declared loosely to keep the tool surface small; update-template's `content` input
    // documents the full shape, which is what this returns.
    content: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
            "The template's content, in the shape used to replace it. Absent for setup templates.",
        ),
})

const OutputSchema = {
    type: z.enum(ObjectTypes).describe('The type of object fetched.'),
    id: z.string().describe('The ID of the fetched object.'),
    object: z
        .union([TaskSchema, ProjectSchema, CommentSchema, SectionSchema, TemplateSchema])
        .describe('The fetched object data.'),
    ...ChildrenOutputSchema,
    notes: NotesSchema,
}

const SETUP_TEMPLATE_NOTE =
    'A setup template, which creates several projects and labels; its content cannot be read.'

const fetchObject = {
    name: ToolNames.FETCH_OBJECT,
    description:
        "Fetch a single task, project, comment, section, or template by its ID, with its full details. Set includeChildren to also get its direct subtasks or sub-projects. A template comes with its full content (layout, sections, tasks, comments), in the shape used to replace a saved template's content.",
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
    },
    async execute(args, client) {
        const { type, includeChildren } = args
        const id = objectIdOf(type, args.id)

        try {
            switch (type) {
                case 'task': {
                    // Subtasks are looked up by parent id alone, so both requests
                    // can go out at once rather than one after the other.
                    const [task, children] = await Promise.all([
                        client.getTask(id),
                        includeChildren
                            ? resolveChildren(() => getTaskChildren(client, id))
                            : Promise.resolve({}),
                    ])
                    return {
                        structuredContent: {
                            type,
                            id,
                            object: {
                                ...mapTask(task),
                                addedAt: task.addedAt?.toISOString(),
                            },
                            ...children,
                        },
                    }
                }
                case 'project': {
                    const project = await getProjectOrExplain(client, id)
                    const children = includeChildren
                        ? await resolveChildren(() => getProjectChildren(client, project))
                        : {}
                    return {
                        structuredContent: {
                            type,
                            id,
                            object: mapProject(project),
                            ...children,
                        },
                    }
                }
                case 'comment': {
                    const comment = await client.getComment(id)
                    return {
                        structuredContent: {
                            type,
                            id,
                            object: mapComment(comment),
                        },
                    }
                }
                case 'section': {
                    const section = await client.getSection(id)

                    if (!section) {
                        throw new Error(`Section ${id} not found.`)
                    }

                    return {
                        structuredContent: {
                            type,
                            id,
                            object: toSectionSummary(section),
                        },
                    }
                }
                case 'template': {
                    const templateId = extractTemplateId(id)
                    const [template, contentRead] = await Promise.all([
                        client.getTemplate(templateId),
                        settle(() => client.getTemplateContent(templateId)),
                    ])
                    // A setup template creates several projects and labels, which template
                    // content can't describe, so the SDK refuses to read it. Its details
                    // are still worth returning.
                    const isSetup = template.templateType === 'setup'
                    if (!isSetup && contentRead.status === 'rejected') {
                        throw contentRead.reason
                    }
                    const toolContent =
                        !isSetup && contentRead.status === 'fulfilled'
                            ? toToolTemplateContent(contentRead.value.content)
                            : undefined
                    return {
                        structuredContent: {
                            type,
                            id: template.id,
                            object: {
                                id: template.id,
                                name: template.name,
                                description: template.longDescription,
                                color: ColorOutputSchema.parse(template.templateColor),
                                source: template.templateSource,
                                workspaceId: template.workspaceId ?? undefined,
                                sharedWithWorkspaceMembers: template.sharedWithWorkspaceMembers,
                                canEdit: template.canEdit,
                                content: toolContent,
                            },
                            notes: isSetup ? [SETUP_TEMPLATE_NOTE] : undefined,
                        },
                    }
                }
            }
        } catch (error) {
            if (error instanceof ProjectAccessError) {
                throw error
            }
            throw new Error(
                `Failed to fetch ${type} with id ${id}: ${error instanceof Error ? error.message : String(error)}`,
            )
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

/**
 * The ID `reference` names for an object of `type`. A URL says what it names,
 * so a prefix in front of one is ignored. A template URL is read later, by
 * `extractTemplateId`.
 */
function objectIdOf(type: ObjectType, reference: string): string {
    let id = reference.trim()
    const typed = URL_SCHEME.test(id) ? null : TYPED_ID.exec(id)
    if (typed) {
        const [, named = '', rest = ''] = typed
        id = rest.trim()
        if (!URL_SCHEME.test(id)) ensureNames(type, named)
    }
    if (id === '') throw new Error(`The ID is empty. Pass the ${type}'s ID.`)
    if (!URL_SCHEME.test(id)) return id
    const unreadable = new Error(
        `Could not read a ${type} ID from that URL. Pass the ${type}'s ID or its https://app.todoist.com/app link.`,
    )
    if (!/^https?:\/\//i.test(id)) throw unreadable

    const link = parseTodoistLink(id)
    // A comment link is its task's or project's URL with the comment in the fragment.
    if (link?.commentId) {
        ensureNames(type, 'comment')
        return link.commentId
    }
    if (type === 'template') {
        if (!link) return id
        ensureNames(type, link.type)
        return link.id
    }
    if (!link) throw unreadable
    ensureNames(type, link.type)
    return link.id
}

function ensureNames(type: ObjectType, named: string): void {
    if (named === type) return
    throw new Error(
        (ObjectTypes as readonly string[]).includes(named)
            ? `The ID names a ${named}, not a ${type}. Call ${ToolNames.FETCH_OBJECT} again with type "${named}".`
            : `The ID names a ${named}, which ${ToolNames.FETCH_OBJECT} cannot fetch.`,
    )
}

async function settle<T>(run: () => Promise<T>): Promise<PromiseSettledResult<T>> {
    try {
        return { status: 'fulfilled', value: await run() }
    } catch (reason) {
        return { status: 'rejected', reason }
    }
}

export { fetchObject }
