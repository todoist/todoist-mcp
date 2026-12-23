import {
    type ColorKey,
    type Project,
    type Template,
    type TodoistApi,
    WORKSPACE_ROLES,
    type Workspace,
    type WorkspaceProject,
    type WorkspaceRole,
} from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { formatBatchItemError } from '../tool-execution-error.js'
import { getProjectOrExplain, isWorkspaceProject } from '../tool-helpers.js'
import { ColorOutputSchema, colorSchemaWithDefault } from '../utils/colors.js'
import { NotesSchema } from '../utils/output-schemas.js'
import { executeWithRetry, extractHttpStatusCode } from '../utils/retry.js'
import {
    type ToolTemplateContent,
    TemplateContentSchema,
    toSdkTemplateContent,
    toToolTemplateContent,
} from '../utils/template-content.js'
import { ToolNames } from '../utils/tool-names.js'
import { type ResolvedWorkspace, workspaceResolver } from '../utils/workspace-resolver.js'

const ArgsSchema = {
    projectId: z
        .string()
        .min(1)
        .optional()
        .describe(
            'Start from this project, like the app\'s "Save as template". It is copied, not changed.',
        ),
    csvFileContent: z
        .string()
        .min(1)
        .optional()
        .describe(
            'Start from this CSV, e.g. from a project export or a file the user shared. Not with projectId.',
        ),
    preview: z
        .boolean()
        .optional()
        .describe(
            'Defaults to true: return the draft without saving (blank, or from the project or CSV), to show the user and edit it first. Pass false only once the user has seen the draft, or asked to save as is.',
        ),
    content: TemplateContentSchema.optional().describe(
        "The draft to save with preview: false, all of it: a draft with your edits, or one written from scratch. Anything left out isn't saved. With projectId, it replaces the project's content.",
    ),
    name: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe('The name of the template. Required to save.'),
    description: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
            'Required to save. If the user gave none, write a one-sentence summary of the content.',
        ),
    color: colorSchemaWithDefault("Defaults to the project's color, or charcoal."),
    workspace: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
            "Workspace name or ID to save to. Defaults to a team project's workspace, else personal. Assignees are kept only in the project's own workspace.",
        ),
    sharedWithWorkspaceMembers: z
        .boolean()
        .optional()
        .describe(
            "Share with the workspace's members. Defaults to true for a team project in its own workspace, unless restricted.",
        ),
}

const OutputSchema = {
    templateId: z.string().optional().describe('Absent for a draft.'),
    name: z.string().optional().describe('Saved template name. Absent for a draft.'),
    workspaceId: z.string().optional().describe('Absent for personal templates.'),
    workspaceError: z
        .string()
        .optional()
        .describe('Set when the template was created but moving or sharing it failed.'),
    // Declared loosely to keep the tool surface small: it has the shape of the `content` input.
    content: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('The draft. Edit it and send it back as `content` to save it.'),
    notes: NotesSchema,
}

const BLANK_CONTENT: ToolTemplateContent = {
    projects: [{ viewStyle: 'list' }],
    sections: [],
    tasks: [],
    comments: [],
    projectComments: [],
    projectViewOptionsDefaults: [],
}

const ASK_BEFORE_SAVING =
    'Before saving, show the user the draft and ask whether to change anything. Then call add-template again with preview: false, a name and description,'

const addTemplate = {
    name: ToolNames.ADD_TEMPLATE,
    description:
        'Create a reusable template in the user\'s Todoist: from a project, like the app\'s "Save as template"; from CSV content; or from scratch, starting from a blank draft. By default it only returns the draft. Show it to the user and ask whether to change anything, even when they described the whole template, unless they asked to save as is. Then save with preview: false, and `content` if it was edited. Each save creates a new template.',
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    // Open world: sharing a workspace template makes it visible to the workspace's members.
    annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
    },
    async execute(args, client) {
        const { projectId, csvFileContent, preview, content } = args

        if (projectId && csvFileContent) {
            throw new Error('Start from a project or from a CSV, not both. Nothing was saved.')
        }

        // The SDK treats strings as filesystem paths, not file content.
        const file = csvFileContent ? new Blob([csvFileContent], { type: 'text/csv' }) : undefined

        if (preview !== false) {
            return getDraft({ ...args, client, file })
        }

        if (file && content) {
            throw new Error(
                'Send either `csvFileContent` or the edited `content`, not both: the content replaces the CSV. Nothing was saved.',
            )
        }
        if (!projectId && !file && !content) {
            throw new Error(
                'Nothing to save: pass `content`, or start from a `projectId` or `csvFileContent`.',
            )
        }
        if (!args.name || !args.description) {
            throw new Error(
                'A name and a description are required to save the template. Leave out `preview` to see the draft first.',
            )
        }

        return save(client, { ...args, name: args.name, description: args.description, file })
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

async function getDraft({
    client,
    projectId,
    file,
    content,
    workspace,
    sharedWithWorkspaceMembers,
}: {
    client: TodoistApi
    projectId?: string
    file?: Blob
    content?: ToolTemplateContent
    workspace?: string
    sharedWithWorkspaceMembers?: boolean
}) {
    // Checked even when the draft was edited: saving it still follows the project's rules.
    if (projectId) {
        const [draft, projectAndWorkspace, requested] = await Promise.all([
            content ??
                client
                    .previewProjectAsTemplate(projectId)
                    .then((preview) => toToolTemplateContent(preview.content)),
            // The role read waits only for the project, not for the preview.
            getProjectOrExplain(client, projectId).then(async (project) => ({
                project,
                projectWorkspace: await readProjectWorkspace(client, project),
            })),
            workspace ? workspaceResolver.resolveWorkspace(client, workspace) : undefined,
        ])
        const { project, projectWorkspace } = projectAndWorkspace
        refuseGuest(projectWorkspace)
        const notes = content
            ? [
                  `Edited draft of project (id=${projectId}) as a template, not saved.`,
                  `${ASK_BEFORE_SAVING} this \`projectId\` and this \`content\`.`,
              ]
            : [
                  `Draft of project (id=${projectId}) as a template, not saved.`,
                  `${ASK_BEFORE_SAVING} and the edited \`content\` if it changed.`,
              ]
        const saveNote = describeWorkspaceSave(
            project,
            projectWorkspace,
            requested,
            sharedWithWorkspaceMembers,
        )
        if (saveNote) {
            notes.push(saveNote)
        }
        return {
            structuredContent: {
                content: draft,
                notes,
            },
        }
    }

    if (content) {
        return {
            structuredContent: {
                content,
                notes: ['Template draft, not saved.', `${ASK_BEFORE_SAVING} and this \`content\`.`],
            },
        }
    }

    if (file) {
        const draft = toToolTemplateContent(
            (await client.previewTemplateFromCsv({ file, fileName: 'template.csv' })).content,
        )
        return {
            structuredContent: {
                content: draft,
                notes: [
                    'Draft of the CSV as a template, not saved.',
                    `${ASK_BEFORE_SAVING} and either the CSV or the edited \`content\`.`,
                ],
            },
        }
    }

    return {
        structuredContent: {
            content: BLANK_CONTENT,
            notes: [
                'Blank template draft, not saved.',
                `Add sections and tasks to its \`content\`. ${ASK_BEFORE_SAVING} and the \`content\`.`,
            ],
        },
    }
}

async function save(
    client: TodoistApi,
    {
        projectId,
        file,
        content,
        name,
        description,
        color,
        workspace,
        sharedWithWorkspaceMembers,
    }: {
        projectId?: string
        file?: Blob
        content?: ToolTemplateContent
        name: string
        description: string
        color?: ColorKey
        workspace?: string
        sharedWithWorkspaceMembers?: boolean
    },
) {
    const [requestedWorkspaceId, project] = await Promise.all([
        workspace
            ? workspaceResolver
                  .resolveWorkspace(client, workspace)
                  .then((resolved) => resolved.workspaceId)
            : undefined,
        // Read for its color, and for the workspace and sharing a team project defaults to.
        projectId ? getProjectOrExplain(client, projectId) : undefined,
    ])
    const { workspaceId, ownTeamProject } = getTargetWorkspace(project, requestedWorkspaceId)

    if (sharedWithWorkspaceMembers && !workspaceId) {
        throw new Error(
            'Sharing needs `workspace`: only a workspace template can be shared with its members. Nothing was saved.',
        )
    }

    const projectWorkspace = project ? await readProjectWorkspace(client, project) : undefined
    refuseGuest(projectWorkspace)
    const shareDefault =
        sharedWithWorkspaceMembers === undefined && ownTeamProject
            ? getTeamShareDefault(ownTeamProject)
            : undefined

    const sdkContent = content ? toSdkTemplateContent(content) : undefined

    let template: Template
    if (projectId) {
        template = await saveOnce(() =>
            client.saveProjectAsTemplate({
                projectId,
                name,
                description,
                color: color ?? ColorOutputSchema.parse(project?.color) ?? 'charcoal',
                // Saving straight into the project's own workspace keeps its assignees.
                forWorkspace: ownTeamProject ? true : undefined,
                content: sdkContent,
            }),
        )
    } else {
        const source = sdkContent
            ? { content: sdkContent }
            : file
              ? { file, fileName: 'template.csv' }
              : undefined
        if (!source) {
            // execute() already rejects a call with nothing to save; this narrows the type.
            throw new Error(
                'Nothing to save: pass `content`, or start from a `projectId` or `csvFileContent`.',
            )
        }
        template = await saveOnce(() =>
            client.addTemplate({ ...source, name, description, color: color ?? 'charcoal' }),
        )
    }

    const shareWanted = sharedWithWorkspaceMembers ?? shareDefault?.shared

    // As in the app, a new template's workspace and sharing are set after it is created.
    const move = workspaceId !== undefined && template.workspaceId !== workspaceId
    // Also unshares, in case the API shared it on its own and the user or a default says not to.
    const share =
        workspaceId !== undefined &&
        shareWanted !== undefined &&
        shareWanted !== Boolean(template.sharedWithWorkspaceMembers)
    let workspaceError: string | undefined
    // Set when an update failed and the template couldn't be read back to see what it did.
    let unknown = false
    let moveFailed = false
    let shareFailed = false
    if (move || share) {
        try {
            // Its errors are caught below, so the registrar never retries it: retry here.
            template = await executeWithRetry(() =>
                client.updateTemplate(template.id, {
                    workspaceId: move ? workspaceId : undefined,
                    sharedWithWorkspaceMembers: share ? shareWanted : undefined,
                }),
            )
        } catch (error) {
            // The update may have gone through, in part or whole, with its response lost.
            const reread = await client.getTemplate(template.id).catch(() => undefined)
            unknown = reread === undefined
            template = reread ?? template
            moveFailed = move && (unknown || template.workspaceId !== workspaceId)
            shareFailed =
                share && (unknown || Boolean(template.sharedWithWorkspaceMembers) !== shareWanted)
            if (moveFailed || shareFailed) {
                workspaceError = formatBatchItemError(error)
            }
        }
    }

    const failed = joinWithAnd([
        moveFailed ? 'moving it into the workspace' : undefined,
        shareFailed ? (shareWanted ? 'sharing it with members' : 'unsharing it') : undefined,
    ])
    // Left out when a move may or may not have happened.
    const savedWorkspaceId = unknown && move ? undefined : (template.workspaceId ?? undefined)
    const notes: string[] = []
    if (unknown) {
        const state = [
            move ? 'in the workspace' : undefined,
            share ? 'shared with members' : undefined,
        ]
            .filter(Boolean)
            .join(' or ')
        notes.push(
            `It was saved, but ${failed} failed and the template could not be read back, so whether it is ${state} is unknown: ${workspaceError}. Check it with fetch-object before retrying with update-template.`,
        )
    } else {
        if (savedWorkspaceId) {
            notes.push(
                template.sharedWithWorkspaceMembers
                    ? "It is in the workspace's templates, shared with members."
                    : "It is in the workspace's templates, not yet shared with members.",
            )
        }
        if (
            savedWorkspaceId &&
            shareDefault &&
            !shareDefault.shared &&
            !template.sharedWithWorkspaceMembers
        ) {
            notes.push(`Not shared by default: ${shareDefault.reason}.`)
        }
        if (workspaceError) {
            notes.push(
                `${failed[0]?.toUpperCase()}${failed.slice(1)} failed: ${workspaceError}. Retry with update-template.`,
            )
        }
    }

    return {
        structuredContent: {
            templateId: template.id,
            name: template.name,
            workspaceId: savedWorkspaceId,
            workspaceError,
            notes: notes.length > 0 ? notes : undefined,
        },
    }
}

/** Joins the given actions with "and", skipping the undefined ones. */
function joinWithAnd(actions: (string | undefined)[]): string {
    return actions.filter(Boolean).join(' and ')
}

/** Where a project's template is saved: the workspace named, else a team project's own. */
function getTargetWorkspace(project: Project | undefined, requestedWorkspaceId?: string) {
    const teamProject = project && isWorkspaceProject(project) ? project : undefined
    const workspaceId = requestedWorkspaceId ?? teamProject?.workspaceId
    return {
        workspaceId,
        // Set when it is saved into the team project's own workspace.
        ownTeamProject:
            teamProject && workspaceId === teamProject.workspaceId ? teamProject : undefined,
    }
}

/** A team project's workspace, with the user's role in it. */
type ProjectWorkspace = { name: string; role: WorkspaceRole }

/**
 * The workspace of a team project, or undefined for a personal one. If it can't be read,
 * or names no known role, nothing is drafted or saved: without the user's role, a guest
 * can't be told apart from a member. It is read before saving, so a failed read never
 * loses a saved template.
 */
async function readProjectWorkspace(
    client: TodoistApi,
    project: Project,
): Promise<ProjectWorkspace | undefined> {
    if (!isWorkspaceProject(project)) {
        return undefined
    }
    let workspace: Workspace
    try {
        workspace = await client.getWorkspace(project.workspaceId)
    } catch (error) {
        console.error(`${ToolNames.ADD_TEMPLATE}: the project's workspace could not be read`, {
            error: formatBatchItemError(error),
        })
        throw new Error(ROLE_UNKNOWN_ERROR)
    }
    const role = WORKSPACE_ROLES.find((r) => r === workspace.role)
    if (!role) {
        throw new Error(ROLE_UNKNOWN_ERROR)
    }
    return { name: workspace.name, role }
}

const ROLE_UNKNOWN_ERROR =
    "The user's role in this project's workspace could not be read, and a guest can't save its projects as templates. Nothing was saved. Retry shortly."

/** As in the app, where a guest has no "Save as template", a guest can't save the project. */
function refuseGuest(workspace: ProjectWorkspace | undefined) {
    if (workspace?.role === 'GUEST') {
        throw new Error(
            "The user is a guest of this project's workspace, and a guest can't save its projects as templates, as in the Todoist app. Nothing was saved.",
        )
    }
}

/** Whether a team project's template is shared by default, and if not, why. */
type TeamShareDefault = { shared: true } | { shared: false; reason: string }

/**
 * Whether a template saved from a team project into its own workspace is shared with the
 * workspace's members by default, as in the app. A restricted project stays unshared, so
 * its tasks and comments aren't shown to members who weren't invited. A guest is refused
 * before this is asked.
 */
function getTeamShareDefault(project: WorkspaceProject): TeamShareDefault {
    if (project.isInviteOnly === true || project.access?.visibility === 'restricted') {
        return { shared: false, reason: 'the project is restricted to the people invited to it' }
    }
    return { shared: true }
}

/** What saving a project's template with these arguments does with its workspace and sharing. */
function describeWorkspaceSave(
    project: Project,
    projectWorkspace: ProjectWorkspace | undefined,
    requested: ResolvedWorkspace | undefined,
    sharedWithWorkspaceMembers: boolean | undefined,
): string | undefined {
    const { ownTeamProject } = getTargetWorkspace(project, requested?.workspaceId)
    const shareDefault = ownTeamProject ? getTeamShareDefault(ownTeamProject) : undefined
    const workspaceName = ownTeamProject ? projectWorkspace?.name : requested?.workspaceName
    if (!workspaceName) {
        return undefined
    }
    const where = `Saving puts it in the "${workspaceName}" workspace's templates`
    if (sharedWithWorkspaceMembers !== undefined || !shareDefault) {
        return sharedWithWorkspaceMembers
            ? `${where}, shared with everyone in that workspace.`
            : `${where}, not shared with its members.`
    }
    return shareDefault.shared
        ? `${where}, shared with everyone in that workspace. Tell the user before saving; pass sharedWithWorkspaceMembers: false to keep it private.`
        : `${where}, not shared with its members: ${shareDefault.reason}.`
}

/**
 * Saves a template once. The registrar re-runs a whole tool call after a 502, 503 or
 * 504. A 503 means nothing was saved, so that retry is safe. After a 502 or 504 the
 * template may already exist and the API can't dedupe a repeat, so the error is
 * replaced by one the registrar won't retry. It has no `cause`, so the error formatter
 * passes its message on as it is, instead of the API's message and "Retry shortly".
 */
async function saveOnce(save: () => Promise<Template>): Promise<Template> {
    try {
        return await save()
    } catch (error) {
        const statusCode = extractHttpStatusCode(error)
        if (statusCode === 502 || statusCode === 504) {
            console.error(`${ToolNames.ADD_TEMPLATE}: the save may have gone through`, {
                error: formatBatchItemError(error),
            })
            throw new Error(
                'The template may have been saved: the server failed after receiving it. Do not retry. Ask the user to check their templates before saving again.',
            )
        }
        throw error
    }
}

export { addTemplate }
