import type { Folder, GetFoldersArgs, GetFoldersResponse, TodoistApi } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { fetchAllPages } from '../tool-helpers.js'
import { ApiLimits } from '../utils/constants.js'
import {
    FolderSchema,
    type FolderSummary,
    NotesSchema,
    ResultCountSchema,
    toFolderSummary,
} from '../utils/output-schemas.js'
import { executeWithRetry } from '../utils/retry.js'
import { ToolNames } from '../utils/tool-names.js'
import { workspaceResolver } from '../utils/workspace-resolver.js'

const ArgsSchema = {
    workspace: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
            'The workspace to list folders for, by name or ID. Omit to list the folders of every workspace.',
        ),
}

const OutputSchema = {
    folders: z.array(FolderSchema).describe('In sidebar order within each workspace.'),
    totalCount: ResultCountSchema,
    notes: NotesSchema,
}

const NO_WORKSPACE_NOTE =
    'The user is not in any workspace. Folders exist only in workspaces; personal projects nest under a parent project instead.'

const findFolders = {
    name: ToolNames.FIND_FOLDERS,
    description: `List the folders that group a workspace's projects. Only workspace projects go in folders; personal projects nest under a parent project instead.`,
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async execute({ workspace }, client) {
        const workspaces = workspace
            ? [await workspaceResolver.resolveWorkspace(client, workspace)]
            : await workspaceResolver.listWorkspaces(client)

        const listings = await Promise.all(
            workspaces.map((resolved) => fetchWorkspaceFolders(client, resolved.workspaceId)),
        )

        return {
            structuredContent: {
                folders: listings.flat(),
                notes: workspaces.length === 0 ? [NO_WORKSPACE_NOTE] : undefined,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

/**
 * Reads every folder in a workspace, in the order the sidebar shows them. The
 * API lists folders by ID; `defaultOrder` follows the workspace's shared order.
 */
async function fetchWorkspaceFolders(
    client: TodoistApi,
    workspaceId: string,
): Promise<FolderSummary[]> {
    const folders = await fetchAllPages<GetFoldersArgs, GetFoldersResponse, Folder>({
        apiMethod: (args) => executeWithRetry(() => client.getFolders(args)),
        args: { workspaceId },
        limit: ApiLimits.FOLDERS_MAX,
    })
    return folders.sort((a, b) => a.defaultOrder - b.defaultOrder).map(toFolderSummary)
}

export { findFolders }
