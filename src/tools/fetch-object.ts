import type {
    Comment,
    PersonalProject,
    Section,
    Task,
    TodoistApi,
    WorkspaceProject,
} from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import {
    ErrorWithContext,
    getRateLimitDetails,
    ObjectNotFoundError,
    ProjectAccessError,
} from '../tool-execution-error.js'
import {
    explainMissingProject,
    fetchUnjoinedWorkspaceProjects,
    getProjectOrExplain,
    mapComment,
    mapProject,
    mapTask,
} from '../tool-helpers.js'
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
import { extractHttpStatusCode } from '../utils/retry.js'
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
/** A current object ID, which the server can look up without a type. */
const BARE_ID = /^[A-Za-z0-9]{16}$/
const OBJECT_ID_PATTERN = new RegExp(String.raw`^\s*(?:[a-z]+:)?${TEMPLATE_ID_FORMS}\s*$`)
const OBJECT_ID_ERROR =
    'Pass the ID, a prefixed form ("task:<id>"), or its https://app.todoist.com/app link. Templates also take a gallery slug or an https link on todoist.com.'

const ArgsSchema = {
    type: z
        .enum(ObjectTypes)
        .optional()
        .describe(
            'The type of object to fetch. Optional for a 16-character ID, a prefixed ID or a link: the server finds what it names.',
        ),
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
        const { includeChildren } = args
        const named = objectOf(args.type, args.id)
        const { id } = named
        const read = async (type: ObjectType, found?: Found) => {
            try {
                return await readObject(client, type, id, includeChildren, found)
            } catch (error) {
                throw failure(type, id, error)
            }
        }

        if (!named.type) {
            const found = await findById(client, id)
            return read(found.type, found)
        }
        const { type } = named
        // A bare ID with a type the model chose may name another kind of object.
        const bareTyped = args.type !== undefined && BARE_ID.test(args.id.trim())
        const guess = bareTyped && type !== 'template'
        const corrected = async (found: Found) => {
            const { structuredContent } = await read(found.type, found)
            if (found.type === type) return { structuredContent }
            const note = `The ID names a ${found.type}, not a ${type}.`
            return {
                structuredContent: {
                    ...structuredContent,
                    notes: [...(structuredContent.notes ?? []), note],
                },
            }
        }
        // Looked up raw, the typed type first, so a miss tries the other types
        // before scanning for a workspace project to join.
        if (guess && type !== 'task') {
            let found: Found
            try {
                found = await LOOKUPS[type](client, id)
            } catch (error) {
                if (extractHttpStatusCode(error) !== 404) throw failure(type, id, error)
                found = await findById(client, id, otherTypes(type), error)
            }
            return corrected(found)
        }
        try {
            return await readObject(client, type, id, includeChildren)
        } catch (error) {
            const missed = extractHttpStatusCode(error) === 404
            if (guess && missed)
                return corrected(await findById(client, id, otherTypes(type), error))
            // Other types aren't tried for a template, so a guessed one is left to the caller.
            if (bareTyped && missed) {
                throw new ErrorWithContext(
                    error,
                    `If the type was a guess, call ${ToolNames.FETCH_OBJECT} again without type.`,
                )
            }
            throw failure(type, id, error)
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

function failure(type: ObjectType, id: string, error: unknown): Error {
    // A rate limit is shown as the API gave it, so its status and delay stay readable.
    if (error instanceof ProjectAccessError || getRateLimitDetails(error)) return error as Error
    return new Error(
        `Failed to fetch ${type} with id ${id}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
    )
}

/**
 * Reads the object of a known type, reusing `found` when a lookup already has it.
 */
async function readObject(
    client: TodoistApi,
    type: ObjectType,
    id: string,
    includeChildren: boolean | undefined,
    found?: Found,
) {
    switch (type) {
        case 'task': {
            // Subtasks are looked up by parent id alone, so both requests
            // can go out at once rather than one after the other.
            const [task, children] = await Promise.all([
                found?.type === 'task' ? found.object : client.getTask(id),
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
            const project =
                found?.type === 'project' ? found.object : await getProjectOrExplain(client, id)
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
            const comment = found?.type === 'comment' ? found.object : await client.getComment(id)
            return {
                structuredContent: {
                    type,
                    id,
                    object: mapComment(comment),
                },
            }
        }
        case 'section': {
            const section = found?.type === 'section' ? found.object : await client.getSection(id)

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
}

/**
 * The object `reference` names: its ID, and its type when `type` is given or the
 * reference says it. A URL says what it names, so a prefix in front of one is
 * ignored. A template URL is read later, by `extractTemplateId`.
 */
function objectOf(
    type: ObjectType | undefined,
    reference: string,
): { type: ObjectType | undefined; id: string } {
    let id = reference.trim()
    const typed = URL_SCHEME.test(id) ? null : TYPED_ID.exec(id)
    if (typed) {
        const [, named = '', rest = ''] = typed
        id = rest.trim()
        if (!URL_SCHEME.test(id)) type = typeNamed(type, named)
    }
    const noun = type ?? 'object'
    if (id === '') throw new Error(`The ID is empty. Pass the ${noun}'s ID.`)
    if (!URL_SCHEME.test(id)) {
        if (type || BARE_ID.test(id)) return { type, id }
        throw new Error(
            `Pass type to say what "${id}" names: task, project, comment or section for an ID, or template for a template.`,
        )
    }
    const unreadable = new Error(
        `Could not read ${type ? `a ${type}` : 'an object'} ID from that URL. Pass the ${noun}'s ID or its https://app.todoist.com/app link.`,
    )
    if (!/^https?:\/\//i.test(id)) throw unreadable

    const link = parseTodoistLink(id)
    // A comment link is its task's or project's URL with the comment in the fragment.
    if (link?.commentId) return { type: typeNamed(type, 'comment'), id: link.commentId }
    if (type === 'template' && !link) return { type, id }
    if (!link) throw unreadable
    return { type: typeNamed(type, link.type), id: link.id }
}

/** The type a reference names, which must be the one asked for, if any. */
function typeNamed(type: ObjectType | undefined, named: string): ObjectType {
    const known = (ObjectTypes as readonly string[]).includes(named)
    if (known && (type === undefined || named === type)) return named as ObjectType
    throw new Error(
        known
            ? `The ID names a ${named}, not a ${type}. Call ${ToolNames.FETCH_OBJECT} again with type "${named}".`
            : `The ID names a ${named}, which ${ToolNames.FETCH_OBJECT} cannot fetch.`,
    )
}

type Found =
    | { type: 'task'; object: Task }
    | { type: 'project'; object: PersonalProject | WorkspaceProject }
    | { type: 'section'; object: Section }
    | { type: 'comment'; object: Comment }

type LookupType = Found['type']

const LOOKUPS: Record<LookupType, (client: TodoistApi, id: string) => Promise<Found>> = {
    task: async (client, id) => ({ type: 'task', object: await client.getTask(id) }),
    // The raw lookup: a miss here is expected, so it needs no explaining.
    project: async (client, id) => ({ type: 'project', object: await client.getProject(id) }),
    section: async (client, id) => ({ type: 'section', object: await client.getSection(id) }),
    comment: async (client, id) => ({ type: 'comment', object: await client.getComment(id) }),
}

/** The order an untyped ID is looked up in: the most fetched type first. */
const LOOKUP_ORDER: readonly LookupType[] = ['task', 'project', 'section', 'comment']

function otherTypes(type: LookupType): LookupType[] {
    return LOOKUP_ORDER.filter((other) => other !== type)
}

/**
 * The object a bare ID names. The backend draws every task, project, section
 * and comment ID from the same space of creation second plus a random number,
 * so at most one type has it. The types in `order` are tried one at a time, so
 * the first costs one request. Anything but a 404 stops the search. `miss` is a
 * lookup that already missed, kept as the not-found error's cause.
 */
async function findById(
    client: TodoistApi,
    id: string,
    order: readonly LookupType[] = LOOKUP_ORDER,
    miss?: unknown,
): Promise<Found> {
    let firstMiss = miss
    for (const type of order) {
        try {
            return await LOOKUPS[type](client, id)
        } catch (error) {
            if (extractHttpStatusCode(error) !== 404) throw error
            firstMiss ??= error
        }
    }
    // The project lookup misses a workspace project the user hasn't joined, which
    // they can join. Scanning for one costs requests only once nothing was found.
    const missing = await explainMissingProject(id, () => fetchUnjoinedWorkspaceProjects(client))
    if (missing.unjoined) throw missing
    const unjoined = missing.scanFailed
        ? ` It may be a workspace project they haven't joined: ${ToolNames.FIND_PROJECTS} with includeUnjoined lists those.`
        : ''
    throw new ObjectNotFoundError(
        `No task, project, section or comment the user can see has the ID ${id}.${unjoined} For a template, pass type "template".`,
        firstMiss,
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
