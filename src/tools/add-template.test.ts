import type { TodoistApi, Workspace } from '@todoist/sdk'
import { type Mocked, vi } from 'vitest'
import { z } from 'zod'
import { formatToolExecutionError } from '../tool-execution-error.js'
import { executeWithRetry } from '../utils/retry.js'
import {
    createApiError,
    createMockProject,
    createMockTemplate,
    createMockWorkspace,
    createMockWorkspaceProject,
    TEST_IDS,
} from '../utils/test-helpers.js'
import { ToolNames } from '../utils/tool-names.js'
import { workspaceResolver } from '../utils/workspace-resolver.js'
import { addTemplate } from './add-template.js'

const mockTodoistApi = {
    saveProjectAsTemplate: vi.fn(),
    previewProjectAsTemplate: vi.fn(),
    previewTemplateFromCsv: vi.fn(),
    addTemplate: vi.fn(),
    updateTemplate: vi.fn(),
    getTemplate: vi.fn(),
    getProject: vi.fn(),
    getWorkspaces: vi.fn(),
    getWorkspace: vi.fn(),
    getWorkspaceActiveProjects: vi.fn(),
} as unknown as Mocked<TodoistApi>

const { ADD_TEMPLATE } = ToolNames

const EDITED = {
    projects: [{ viewStyle: 'list' as const }],
    sections: [],
    tasks: [{ id: 't1', content: 'Plan', priority: 'p1' as const }],
    comments: [],
    projectComments: [],
    projectViewOptionsDefaults: [],
}

const SAVE = { preview: false, name: 'Launch plan', description: 'A launch' }

const BLANK_SDK_CONTENT = {
    projects: [{ viewStyle: 'list' as const }],
    sections: [],
    tasks: [],
    comments: [],
    projectComments: [],
    projectViewOptionsDefaults: [],
}

/**
 * The user's workspaces, as the list and as each one read by its ID. Only a single
 * workspace carries the user's role, so sharing defaults read it from there.
 */
function mockWorkspaces(getWorkspaces: () => Promise<Workspace[]>) {
    mockTodoistApi.getWorkspaces.mockImplementation(getWorkspaces)
    mockTodoistApi.getWorkspace.mockImplementation(async (id) => {
        const workspace = (await getWorkspaces()).find((w) => w.id === id)
        if (!workspace) {
            throw new Error('Not found')
        }
        return workspace
    })
}

describe(`${ADD_TEMPLATE} tool`, () => {
    beforeEach(() => {
        vi.clearAllMocks()
        workspaceResolver.clearCache()
        mockTodoistApi.saveProjectAsTemplate.mockResolvedValue(createMockTemplate())
        mockTodoistApi.addTemplate.mockResolvedValue(createMockTemplate())
        // Read back after a failed update: by default, as if the update never applied.
        mockTodoistApi.getTemplate.mockResolvedValue(createMockTemplate())
        mockTodoistApi.getProject.mockResolvedValue(
            createMockProject({ id: 'project-1', color: 'berry_red' }),
        )
        mockWorkspaces(async () => [createMockWorkspace()])
    })

    describe('draft', () => {
        it('returns a blank draft without a project, a CSV or any request', async () => {
            const result = await addTemplate.execute({}, mockTodoistApi)

            expect(mockTodoistApi.previewProjectAsTemplate).not.toHaveBeenCalled()
            expect(mockTodoistApi.previewTemplateFromCsv).not.toHaveBeenCalled()
            expect(result.structuredContent).toEqual({
                content: {
                    projects: [{ viewStyle: 'list' }],
                    sections: [],
                    tasks: [],
                    comments: [],
                    projectComments: [],
                    projectViewOptionsDefaults: [],
                },
                notes: [
                    'Blank template draft, not saved.',
                    'Add sections and tasks to its `content`. Before saving, show the user the draft and ask whether to change anything. Then call add-template again with preview: false, a name and description, and the `content`.',
                ],
            })
        })

        it("returns a project's draft without saving anything", async () => {
            mockTodoistApi.previewProjectAsTemplate.mockResolvedValue({
                templateType: 'project',
                workspaceId: null,
                content: {
                    projects: [{ viewStyle: 'board', description: null, icon: null }],
                    sections: [{ id: 's1', name: 'Week 1', description: null }],
                    tasks: [
                        { id: 't1', content: 'Plan', sectionId: 's1', priority: 4 },
                        { id: 't2', content: 'Details', parentId: 't1', priority: 1 },
                    ],
                    comments: [],
                    projectComments: [],
                    projectViewOptionsDefaults: [],
                },
            })

            const result = await addTemplate.execute(
                { projectId: 'project-1', name: 'Launch plan', description: 'A launch' },
                mockTodoistApi,
            )

            expect(mockTodoistApi.previewProjectAsTemplate).toHaveBeenCalledWith('project-1')
            expect(mockTodoistApi.saveProjectAsTemplate).not.toHaveBeenCalled()
            expect(result.structuredContent).toEqual({
                content: {
                    projects: [{ viewStyle: 'board' }],
                    sections: [{ id: 's1', name: 'Week 1' }],
                    tasks: [
                        { id: 't1', content: 'Plan', sectionId: 's1', priority: 'p1' },
                        { id: 't2', content: 'Details', parentId: 't1', priority: 'p4' },
                    ],
                    comments: [],
                    projectComments: [],
                    projectViewOptionsDefaults: [],
                },
                notes: [
                    'Draft of project (id=project-1) as a template, not saved.',
                    'Before saving, show the user the draft and ask whether to change anything. Then call add-template again with preview: false, a name and description, and the edited `content` if it changed.',
                ],
            })
        })

        it.each([
            [
                'a team project',
                {},
                'MEMBER' as const,
                'Saving puts it in the "Test Workspace" workspace\'s templates, shared with everyone in that workspace. Tell the user before saving; pass sharedWithWorkspaceMembers: false to keep it private.',
            ],
            [
                'a restricted team project',
                { isInviteOnly: true },
                'MEMBER' as const,
                'Saving puts it in the "Test Workspace" workspace\'s templates, not shared with its members: the project is restricted to the people invited to it.',
            ],
        ])(
            "says in the draft of %s where it will be saved and whether it's shared",
            async (_, projectOverrides, role, note) => {
                mockTodoistApi.previewProjectAsTemplate.mockResolvedValue({
                    templateType: 'project',
                    workspaceId: TEST_IDS.WORKSPACE_1,
                    content: BLANK_SDK_CONTENT,
                })
                mockTodoistApi.getProject.mockResolvedValue(
                    createMockWorkspaceProject(projectOverrides),
                )
                mockWorkspaces(async () => [createMockWorkspace({ role })])

                const result = await addTemplate.execute(
                    { projectId: TEST_IDS.PROJECT_WORKSPACE },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.saveProjectAsTemplate).not.toHaveBeenCalled()
                expect(result.structuredContent.notes).toContain(note)
            },
        )

        it.each([
            ['a draft', {}],
            ['an edited draft', { content: EDITED }],
            ['a save', SAVE],
        ])("refuses %s of a team project when the user's role can't be read", async (_, args) => {
            mockTodoistApi.previewProjectAsTemplate.mockResolvedValue({
                templateType: 'project',
                workspaceId: TEST_IDS.WORKSPACE_1,
                content: BLANK_SDK_CONTENT,
            })
            mockTodoistApi.getProject.mockResolvedValue(createMockWorkspaceProject())
            mockWorkspaces(() => Promise.reject(new Error('Service unavailable')))

            await expect(
                addTemplate.execute(
                    { projectId: TEST_IDS.PROJECT_WORKSPACE, ...args },
                    mockTodoistApi,
                ),
            ).rejects.toThrow(
                "The user's role in this project's workspace could not be read, and a guest can't save its projects as templates. Nothing was saved. Retry shortly.",
            )
            expect(mockTodoistApi.saveProjectAsTemplate).not.toHaveBeenCalled()
        })

        it("says in an edited team project draft where it will be saved and whether it's shared", async () => {
            mockTodoistApi.getProject.mockResolvedValue(createMockWorkspaceProject())
            mockWorkspaces(async () => [createMockWorkspace({ role: 'MEMBER' })])

            const result = await addTemplate.execute(
                { projectId: TEST_IDS.PROJECT_WORKSPACE, content: EDITED },
                mockTodoistApi,
            )

            expect(mockTodoistApi.previewProjectAsTemplate).not.toHaveBeenCalled()
            expect(result.structuredContent).toEqual({
                content: EDITED,
                notes: [
                    `Edited draft of project (id=${TEST_IDS.PROJECT_WORKSPACE}) as a template, not saved.`,
                    'Before saving, show the user the draft and ask whether to change anything. Then call add-template again with preview: false, a name and description, this `projectId` and this `content`.',
                    'Saving puts it in the "Test Workspace" workspace\'s templates, shared with everyone in that workspace. Tell the user before saving; pass sharedWithWorkspaceMembers: false to keep it private.',
                ],
            })
        })

        it.each([
            [
                'to another workspace',
                { workspace: 'Other Workspace' },
                'Saving puts it in the "Other Workspace" workspace\'s templates, not shared with its members.',
            ],
            [
                'to another workspace and shares it',
                { workspace: 'Other Workspace', sharedWithWorkspaceMembers: true },
                'Saving puts it in the "Other Workspace" workspace\'s templates, shared with everyone in that workspace.',
            ],
            [
                'with sharing turned off',
                { sharedWithWorkspaceMembers: false },
                'Saving puts it in the "Test Workspace" workspace\'s templates, not shared with its members.',
            ],
        ])("says in a team project's draft what saving it %s will do", async (_, args, note) => {
            mockTodoistApi.previewProjectAsTemplate.mockResolvedValue({
                templateType: 'project',
                workspaceId: TEST_IDS.WORKSPACE_1,
                content: BLANK_SDK_CONTENT,
            })
            mockTodoistApi.getProject.mockResolvedValue(createMockWorkspaceProject())
            mockWorkspaces(async () => [
                createMockWorkspace(),
                createMockWorkspace({ id: 'other-workspace', name: 'Other Workspace' }),
            ])

            const result = await addTemplate.execute(
                { projectId: TEST_IDS.PROJECT_WORKSPACE, ...args },
                mockTodoistApi,
            )

            expect(result.structuredContent.notes).toEqual([
                `Draft of project (id=${TEST_IDS.PROJECT_WORKSPACE}) as a template, not saved.`,
                'Before saving, show the user the draft and ask whether to change anything. Then call add-template again with preview: false, a name and description, and the edited `content` if it changed.',
                note,
            ])
        })

        // Dates and comments go back as they came, so a recurring due keeps its time and timezone.
        it('saves a project draft with its dates and comments as they came', async () => {
            const due = {
                date: '2026-11-23T09:00:00',
                string: 'every monday at 9am',
                lang: 'en',
                isRecurring: true,
                timezone: 'Europe/Rome',
            }
            mockTodoistApi.previewProjectAsTemplate.mockResolvedValue({
                templateType: 'project',
                workspaceId: null,
                content: {
                    projects: [{ viewStyle: 'list' }],
                    sections: [],
                    tasks: [{ id: 't1', content: 'Review', priority: 1, due }],
                    comments: [{ taskId: 't1', content: 'Keep it short' }],
                    projectComments: [],
                    projectViewOptionsDefaults: [],
                },
            })

            const draft = await addTemplate.execute({ projectId: 'project-1' }, mockTodoistApi)
            if (!('content' in draft.structuredContent)) throw new Error('Expected a draft')
            const { content } = draft.structuredContent
            await addTemplate.execute(
                { projectId: 'project-1', ...SAVE, color: 'blue', content },
                mockTodoistApi,
            )

            expect(content.tasks[0]).toEqual(expect.objectContaining({ due }))
            expect(mockTodoistApi.saveProjectAsTemplate).toHaveBeenCalledWith(
                expect.objectContaining({
                    content: expect.objectContaining({
                        tasks: [expect.objectContaining({ id: 't1', due })],
                        comments: [
                            expect.objectContaining({ taskId: 't1', content: 'Keep it short' }),
                        ],
                    }),
                }),
            )
        })

        it("returns a CSV's draft without creating a template", async () => {
            mockTodoistApi.previewTemplateFromCsv.mockResolvedValue({
                templateType: 'project',
                workspaceId: null,
                uploadedFileName: 'staged.csv',
                content: {
                    projects: [{ viewStyle: 'list', description: null, icon: null }],
                    sections: [],
                    tasks: [{ id: 't1', content: 'Plan', priority: 1 }],
                    comments: [],
                    projectComments: [],
                    projectViewOptionsDefaults: [],
                },
            })

            const result = await addTemplate.execute(
                { csvFileContent: 'TYPE,CONTENT\ntask,Plan' },
                mockTodoistApi,
            )

            const file = mockTodoistApi.previewTemplateFromCsv.mock.calls[0]?.[0].file
            expect(file).toBeInstanceOf(Blob)
            expect(await (file as Blob).text()).toBe('TYPE,CONTENT\ntask,Plan')
            expect(mockTodoistApi.addTemplate).not.toHaveBeenCalled()
            expect(result.structuredContent.notes).toEqual([
                'Draft of the CSV as a template, not saved.',
                'Before saving, show the user the draft and ask whether to change anything. Then call add-template again with preview: false, a name and description, and either the CSV or the edited `content`.',
            ])
        })

        it('returns given content as a draft without saving it', async () => {
            const result = await addTemplate.execute({ content: EDITED }, mockTodoistApi)

            expect(mockTodoistApi.addTemplate).not.toHaveBeenCalled()
            expect(mockTodoistApi.saveProjectAsTemplate).not.toHaveBeenCalled()
            expect(result.structuredContent).toEqual({
                content: EDITED,
                notes: [
                    'Template draft, not saved.',
                    'Before saving, show the user the draft and ask whether to change anything. Then call add-template again with preview: false, a name and description, and this `content`.',
                ],
            })
        })
    })

    describe('saving from a project', () => {
        it("saves a personal template in the project's color", async () => {
            const result = await addTemplate.execute(
                { projectId: 'project-1', ...SAVE },
                mockTodoistApi,
            )

            expect(mockTodoistApi.saveProjectAsTemplate).toHaveBeenCalledWith({
                projectId: 'project-1',
                name: 'Launch plan',
                description: 'A launch',
                color: 'berry_red',
                forWorkspace: undefined,
                content: undefined,
            })
            expect(mockTodoistApi.updateTemplate).not.toHaveBeenCalled()
            expect(result.structuredContent).toEqual({
                templateId: 'UT_28Ex1',
                name: 'Launch plan',
            })
        })

        it("uses the given color over the project's", async () => {
            await addTemplate.execute(
                { projectId: 'project-1', ...SAVE, color: 'blue' },
                mockTodoistApi,
            )

            expect(mockTodoistApi.saveProjectAsTemplate).toHaveBeenCalledWith(
                expect.objectContaining({ color: 'blue' }),
            )
        })

        it('falls back to charcoal when the project color is not one it recognizes', async () => {
            mockTodoistApi.getProject.mockResolvedValue(
                createMockProject({ id: 'project-1', color: 'not-a-color' }),
            )

            await addTemplate.execute({ projectId: 'project-1', ...SAVE }, mockTodoistApi)

            expect(mockTodoistApi.saveProjectAsTemplate).toHaveBeenCalledWith(
                expect.objectContaining({ color: 'charcoal' }),
            )
        })

        it('saves an edited draft instead of the project as it is', async () => {
            await addTemplate.execute(
                { projectId: 'project-1', ...SAVE, color: 'blue', content: EDITED },
                mockTodoistApi,
            )

            expect(mockTodoistApi.saveProjectAsTemplate).toHaveBeenCalledWith(
                expect.objectContaining({
                    projectId: 'project-1',
                    content: expect.objectContaining({
                        projects: [{ viewStyle: 'list' }],
                        tasks: [{ id: 't1', content: 'Plan', priority: 4 }],
                    }),
                }),
            )
        })

        it('names only the share as failed when the move went through', async () => {
            mockTodoistApi.getProject.mockResolvedValue(createMockProject())
            mockTodoistApi.updateTemplate.mockRejectedValue(new Error('Connection reset'))
            mockTodoistApi.getTemplate.mockResolvedValue(
                createMockTemplate({ workspaceId: TEST_IDS.WORKSPACE_1 }),
            )

            const result = await addTemplate.execute(
                {
                    projectId: 'project-1',
                    ...SAVE,
                    workspace: 'Test Workspace',
                    sharedWithWorkspaceMembers: true,
                },
                mockTodoistApi,
            )

            expect(result.structuredContent).toMatchObject({
                workspaceId: TEST_IDS.WORKSPACE_1,
                workspaceError: 'Connection reset',
                notes: [
                    "It is in the workspace's templates, not yet shared with members.",
                    'Sharing it with members failed: Connection reset. Retry with update-template.',
                ],
            })
        })

        it("names only the move as unknown when a move alone can't be confirmed", async () => {
            mockTodoistApi.getProject.mockResolvedValue(createMockProject())
            mockTodoistApi.updateTemplate.mockRejectedValue(new Error('Connection reset'))
            mockTodoistApi.getTemplate.mockRejectedValue(new Error('Connection reset'))

            const result = await addTemplate.execute(
                { projectId: 'project-1', ...SAVE, workspace: 'Test Workspace' },
                mockTodoistApi,
            )

            expect(result.structuredContent).toEqual({
                templateId: 'UT_28Ex1',
                name: 'Launch plan',
                workspaceError: 'Connection reset',
                notes: [
                    'It was saved, but moving it into the workspace failed and the template could not be read back, so whether it is in the workspace is unknown: Connection reset. Check it with fetch-object before retrying with update-template.',
                ],
            })
        })

        it('saves a personal project as a personal template, then moves it into the workspace', async () => {
            mockTodoistApi.getProject.mockResolvedValue(createMockProject({ id: 'project-1' }))
            mockTodoistApi.updateTemplate.mockResolvedValue(
                createMockTemplate({ workspaceId: TEST_IDS.WORKSPACE_1 }),
            )

            const result = await addTemplate.execute(
                { projectId: 'project-1', ...SAVE, workspace: 'Test Workspace' },
                mockTodoistApi,
            )

            expect(mockTodoistApi.saveProjectAsTemplate).toHaveBeenCalledWith(
                expect.objectContaining({ forWorkspace: undefined }),
            )
            expect(mockTodoistApi.updateTemplate).toHaveBeenCalledWith('UT_28Ex1', {
                workspaceId: TEST_IDS.WORKSPACE_1,
                sharedWithWorkspaceMembers: undefined,
            })
            expect(result.structuredContent).toEqual(
                expect.objectContaining({ workspaceId: TEST_IDS.WORKSPACE_1 }),
            )
        })

        it("shares a template saved into the project's own workspace, without moving it", async () => {
            mockTodoistApi.getProject.mockResolvedValue(createMockWorkspaceProject())
            mockTodoistApi.saveProjectAsTemplate.mockResolvedValue(
                createMockTemplate({ workspaceId: TEST_IDS.WORKSPACE_1 }),
            )
            mockTodoistApi.updateTemplate.mockResolvedValue(
                createMockTemplate({
                    workspaceId: TEST_IDS.WORKSPACE_1,
                    sharedWithWorkspaceMembers: true,
                }),
            )

            await addTemplate.execute(
                {
                    projectId: TEST_IDS.PROJECT_WORKSPACE,
                    ...SAVE,
                    workspace: 'Test Workspace',
                    sharedWithWorkspaceMembers: true,
                },
                mockTodoistApi,
            )

            // Naming the project's own workspace still saves straight into it, keeping assignees.
            expect(mockTodoistApi.saveProjectAsTemplate).toHaveBeenCalledWith(
                expect.objectContaining({ forWorkspace: true }),
            )
            expect(mockTodoistApi.updateTemplate).toHaveBeenCalledWith('UT_28Ex1', {
                workspaceId: undefined,
                sharedWithWorkspaceMembers: true,
            })
        })

        it("reads the user's role from the project's workspace, since the workspaces list leaves it out", async () => {
            mockTodoistApi.getProject.mockResolvedValue(createMockWorkspaceProject())
            mockTodoistApi.getWorkspaces.mockResolvedValue([
                createMockWorkspace({ role: undefined }),
            ])
            mockTodoistApi.getWorkspace.mockResolvedValue(createMockWorkspace({ role: 'ADMIN' }))
            mockTodoistApi.saveProjectAsTemplate.mockResolvedValue(
                createMockTemplate({ workspaceId: TEST_IDS.WORKSPACE_1 }),
            )
            mockTodoistApi.updateTemplate.mockResolvedValue(
                createMockTemplate({
                    workspaceId: TEST_IDS.WORKSPACE_1,
                    sharedWithWorkspaceMembers: true,
                }),
            )

            await addTemplate.execute(
                { projectId: TEST_IDS.PROJECT_WORKSPACE, ...SAVE },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getWorkspace).toHaveBeenCalledWith(TEST_IDS.WORKSPACE_1)
            expect(mockTodoistApi.updateTemplate).toHaveBeenCalledWith('UT_28Ex1', {
                workspaceId: undefined,
                sharedWithWorkspaceMembers: true,
            })
        })

        it('saves a project from another workspace as personal, then moves it', async () => {
            mockTodoistApi.getProject.mockResolvedValue(
                createMockWorkspaceProject({ workspaceId: 'other-workspace' }),
            )
            mockWorkspaces(async () => [
                createMockWorkspace(),
                createMockWorkspace({ id: 'other-workspace', name: 'Other Workspace' }),
            ])
            mockTodoistApi.updateTemplate.mockResolvedValue(
                createMockTemplate({ workspaceId: TEST_IDS.WORKSPACE_1 }),
            )

            await addTemplate.execute(
                { projectId: TEST_IDS.PROJECT_WORKSPACE, ...SAVE, workspace: 'Test Workspace' },
                mockTodoistApi,
            )

            expect(mockTodoistApi.saveProjectAsTemplate).toHaveBeenCalledWith(
                expect.objectContaining({ forWorkspace: undefined }),
            )
            expect(mockTodoistApi.updateTemplate).toHaveBeenCalledWith('UT_28Ex1', {
                workspaceId: TEST_IDS.WORKSPACE_1,
                sharedWithWorkspaceMembers: undefined,
            })
        })

        it('saves a team project into its own workspace by default, keeping assignees, and shares it', async () => {
            mockTodoistApi.getProject.mockResolvedValue(createMockWorkspaceProject())
            mockTodoistApi.saveProjectAsTemplate.mockResolvedValue(
                createMockTemplate({ workspaceId: TEST_IDS.WORKSPACE_1 }),
            )
            mockTodoistApi.updateTemplate.mockResolvedValue(
                createMockTemplate({
                    workspaceId: TEST_IDS.WORKSPACE_1,
                    sharedWithWorkspaceMembers: true,
                }),
            )

            const result = await addTemplate.execute(
                { projectId: TEST_IDS.PROJECT_WORKSPACE, ...SAVE },
                mockTodoistApi,
            )

            expect(mockTodoistApi.saveProjectAsTemplate).toHaveBeenCalledWith(
                expect.objectContaining({ forWorkspace: true }),
            )
            expect(mockTodoistApi.updateTemplate).toHaveBeenCalledWith('UT_28Ex1', {
                workspaceId: undefined,
                sharedWithWorkspaceMembers: true,
            })
            expect(result.structuredContent).toEqual({
                templateId: 'UT_28Ex1',
                name: 'Launch plan',
                workspaceId: TEST_IDS.WORKSPACE_1,
                notes: ["It is in the workspace's templates, shared with members."],
            })
        })

        it.each([
            [
                'an invite-only project',
                { isInviteOnly: true },
                'MEMBER' as const,
                'the project is restricted to the people invited to it',
            ],
            [
                'a restricted project',
                { access: { visibility: 'restricted' as const } },
                'MEMBER' as const,
                'the project is restricted to the people invited to it',
            ],
        ])(
            'saves into the workspace without sharing it for %s',
            async (_, projectOverrides, role, reason) => {
                mockTodoistApi.getProject.mockResolvedValue(
                    createMockWorkspaceProject(projectOverrides),
                )
                mockWorkspaces(async () => [createMockWorkspace({ role })])
                mockTodoistApi.saveProjectAsTemplate.mockResolvedValue(
                    createMockTemplate({ workspaceId: TEST_IDS.WORKSPACE_1 }),
                )

                const result = await addTemplate.execute(
                    { projectId: TEST_IDS.PROJECT_WORKSPACE, ...SAVE },
                    mockTodoistApi,
                )

                expect(mockTodoistApi.saveProjectAsTemplate).toHaveBeenCalledWith(
                    expect.objectContaining({ forWorkspace: true }),
                )
                expect(mockTodoistApi.updateTemplate).not.toHaveBeenCalled()
                expect(result.structuredContent.notes).toEqual([
                    "It is in the workspace's templates, not yet shared with members.",
                    `Not shared by default: ${reason}.`,
                ])
            },
        )

        it.each([
            ['its role is not given', async () => [createMockWorkspace({ role: undefined })]],
            ["its workspace is not among the user's", async () => []],
            ['the workspace lookup fails', () => Promise.reject(new Error('Service unavailable'))],
        ])('saves nothing from a team project when %s', async (_, getWorkspaces) => {
            mockTodoistApi.getProject.mockResolvedValue(createMockWorkspaceProject())
            mockWorkspaces(getWorkspaces)

            await expect(
                addTemplate.execute(
                    { projectId: TEST_IDS.PROJECT_WORKSPACE, ...SAVE },
                    mockTodoistApi,
                ),
            ).rejects.toThrow("The user's role in this project's workspace could not be read")
            expect(mockTodoistApi.saveProjectAsTemplate).not.toHaveBeenCalled()
        })

        it('reports the sharing it has when the share fails after applying', async () => {
            mockTodoistApi.getProject.mockResolvedValue(createMockWorkspaceProject())
            mockTodoistApi.saveProjectAsTemplate.mockResolvedValue(
                createMockTemplate({ workspaceId: TEST_IDS.WORKSPACE_1 }),
            )
            mockTodoistApi.updateTemplate.mockRejectedValue(new Error('Connection reset'))
            const sharedTemplate = createMockTemplate({
                workspaceId: TEST_IDS.WORKSPACE_1,
                sharedWithWorkspaceMembers: true,
            })
            mockTodoistApi.getTemplate.mockResolvedValue(sharedTemplate)

            const result = await addTemplate.execute(
                { projectId: TEST_IDS.PROJECT_WORKSPACE, ...SAVE },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getTemplate).toHaveBeenCalledWith('UT_28Ex1')
            expect(result.structuredContent).toEqual({
                templateId: 'UT_28Ex1',
                name: 'Launch plan',
                workspaceId: TEST_IDS.WORKSPACE_1,
                notes: ["It is in the workspace's templates, shared with members."],
            })
        })

        it('says unsharing failed, without a private-state reason, when a restricted template stays shared', async () => {
            mockTodoistApi.getProject.mockResolvedValue(
                createMockWorkspaceProject({ isInviteOnly: true }),
            )
            const sharedTemplate = createMockTemplate({
                workspaceId: TEST_IDS.WORKSPACE_1,
                sharedWithWorkspaceMembers: true,
            })
            mockTodoistApi.saveProjectAsTemplate.mockResolvedValue(sharedTemplate)
            mockTodoistApi.updateTemplate.mockRejectedValue(new Error('Forbidden'))
            mockTodoistApi.getTemplate.mockResolvedValue(sharedTemplate)

            const result = await addTemplate.execute(
                { projectId: TEST_IDS.PROJECT_WORKSPACE, ...SAVE },
                mockTodoistApi,
            )

            expect(result.structuredContent.notes).toEqual([
                "It is in the workspace's templates, shared with members.",
                'Unsharing it failed: Forbidden. Retry with update-template.',
            ])
        })

        it("says the sharing is unknown when the template can't be read back", async () => {
            mockTodoistApi.getProject.mockResolvedValue(createMockWorkspaceProject())
            mockTodoistApi.saveProjectAsTemplate.mockResolvedValue(
                createMockTemplate({ workspaceId: TEST_IDS.WORKSPACE_1 }),
            )
            mockTodoistApi.updateTemplate.mockRejectedValue(new Error('Connection reset'))
            mockTodoistApi.getTemplate.mockRejectedValue(new Error('Connection reset'))

            const result = await addTemplate.execute(
                { projectId: TEST_IDS.PROJECT_WORKSPACE, ...SAVE },
                mockTodoistApi,
            )

            expect(result.structuredContent).toEqual({
                templateId: 'UT_28Ex1',
                name: 'Launch plan',
                workspaceId: TEST_IDS.WORKSPACE_1,
                workspaceError: 'Connection reset',
                notes: [
                    'It was saved, but sharing it with members failed and the template could not be read back, so whether it is shared with members is unknown: Connection reset. Check it with fetch-object before retrying with update-template.',
                ],
            })
        })

        it('unshares a template the API shared when the default is not to share it', async () => {
            mockTodoistApi.getProject.mockResolvedValue(
                createMockWorkspaceProject({ isInviteOnly: true }),
            )
            mockTodoistApi.saveProjectAsTemplate.mockResolvedValue(
                createMockTemplate({
                    workspaceId: TEST_IDS.WORKSPACE_1,
                    sharedWithWorkspaceMembers: true,
                }),
            )
            mockTodoistApi.updateTemplate.mockResolvedValue(
                createMockTemplate({ workspaceId: TEST_IDS.WORKSPACE_1 }),
            )

            await addTemplate.execute(
                { projectId: TEST_IDS.PROJECT_WORKSPACE, ...SAVE },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTemplate).toHaveBeenCalledWith('UT_28Ex1', {
                workspaceId: undefined,
                sharedWithWorkspaceMembers: false,
            })
        })

        it.each([
            ['a draft', {}],
            ['an edited draft', { content: EDITED }],
            ['a save', SAVE],
            ['a save to another workspace', { ...SAVE, workspace: 'Other Workspace' }],
            ['a shared save', { ...SAVE, sharedWithWorkspaceMembers: true }],
        ])('refuses %s of a project in a workspace the user is a guest of', async (_, args) => {
            mockTodoistApi.previewProjectAsTemplate.mockResolvedValue({
                templateType: 'project',
                workspaceId: TEST_IDS.WORKSPACE_1,
                content: BLANK_SDK_CONTENT,
            })
            mockTodoistApi.getProject.mockResolvedValue(createMockWorkspaceProject())
            mockWorkspaces(async () => [
                createMockWorkspace({ role: 'GUEST' }),
                createMockWorkspace({ id: 'other-workspace', name: 'Other Workspace' }),
            ])

            await expect(
                addTemplate.execute(
                    { projectId: TEST_IDS.PROJECT_WORKSPACE, ...args },
                    mockTodoistApi,
                ),
            ).rejects.toThrow(
                "The user is a guest of this project's workspace, and a guest can't save its projects as templates, as in the Todoist app. Nothing was saved.",
            )
            expect(mockTodoistApi.saveProjectAsTemplate).not.toHaveBeenCalled()
            expect(mockTodoistApi.addTemplate).not.toHaveBeenCalled()
        })

        it('keeps a team project template unshared when told not to share it', async () => {
            mockTodoistApi.getProject.mockResolvedValue(createMockWorkspaceProject())
            mockTodoistApi.saveProjectAsTemplate.mockResolvedValue(
                createMockTemplate({ workspaceId: TEST_IDS.WORKSPACE_1 }),
            )

            const result = await addTemplate.execute(
                {
                    projectId: TEST_IDS.PROJECT_WORKSPACE,
                    ...SAVE,
                    sharedWithWorkspaceMembers: false,
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.saveProjectAsTemplate).toHaveBeenCalledWith(
                expect.objectContaining({ forWorkspace: true }),
            )
            expect(mockTodoistApi.updateTemplate).not.toHaveBeenCalled()
            expect(result.structuredContent.notes).toEqual([
                "It is in the workspace's templates, not yet shared with members.",
            ])
        })

        it('explains a project it cannot find, without saving', async () => {
            mockTodoistApi.getProject.mockRejectedValue(
                createApiError({ status: 404, error: 'Not found' }),
            )
            mockWorkspaces(async () => [])

            await expect(
                addTemplate.execute({ projectId: 'missing', ...SAVE }, mockTodoistApi),
            ).rejects.toThrow("Project missing was not found. It isn't one of the user's projects")
            expect(mockTodoistApi.saveProjectAsTemplate).not.toHaveBeenCalled()
        })

        it('saves nothing when the project cannot be read for its color', async () => {
            mockTodoistApi.getProject.mockRejectedValue(new Error('Project not found'))

            await expect(
                addTemplate.execute({ projectId: 'missing', ...SAVE }, mockTodoistApi),
            ).rejects.toThrow('Project not found')
            expect(mockTodoistApi.saveProjectAsTemplate).not.toHaveBeenCalled()
        })

        // The registrar retries a whole call after a 503, which is safe: nothing was saved.
        it('saves again when the whole call is retried after a 503', async () => {
            vi.useFakeTimers()
            try {
                mockTodoistApi.saveProjectAsTemplate
                    .mockRejectedValueOnce(
                        createApiError({ status: 503, error: 'Service Unavailable' }),
                    )
                    .mockResolvedValueOnce(createMockTemplate())

                const promise = executeWithRetry(() =>
                    addTemplate.execute(
                        { projectId: 'project-1', ...SAVE, color: 'blue' },
                        mockTodoistApi,
                    ),
                )
                await vi.runAllTimersAsync()
                await promise

                expect(mockTodoistApi.saveProjectAsTemplate).toHaveBeenCalledTimes(2)
            } finally {
                vi.useRealTimers()
            }
        })

        // The registrar runs every tool call inside executeWithRetry, which retries a
        // 502/504. Re-running add-template after a save that went through would create
        // a second template.
        it.each([502, 504])(
            'saves once after a %i even when the whole call is retried, as the registrar does',
            async (status) => {
                vi.useFakeTimers()
                try {
                    mockTodoistApi.saveProjectAsTemplate.mockRejectedValue(
                        createApiError({ status, error: 'Gateway error' }),
                    )
                    vi.spyOn(console, 'error').mockImplementation(() => {})

                    const promise = executeWithRetry(() =>
                        addTemplate.execute(
                            { projectId: 'project-1', ...SAVE, color: 'blue' },
                            mockTodoistApi,
                        ),
                    )
                    const caught = promise.catch((error: unknown) => error)
                    await vi.runAllTimersAsync()
                    const error = await caught

                    expect(mockTodoistApi.saveProjectAsTemplate).toHaveBeenCalledTimes(1)
                    // What the model reads, after the registrar formats the error.
                    const formatted = formatToolExecutionError(error)
                    expect(formatted).toContain('The template may have been saved')
                    expect(formatted).toContain('Do not retry')
                    expect(formatted).not.toContain('Retry shortly')
                } finally {
                    vi.useRealTimers()
                }
            },
        )
    })

    describe('saving without a project', () => {
        it('saves content written from scratch as a personal template, in charcoal', async () => {
            const result = await addTemplate.execute({ ...SAVE, content: EDITED }, mockTodoistApi)

            // Personal: no workspace and nothing to note
            expect(result.structuredContent).toEqual({
                templateId: 'UT_28Ex1',
                name: 'Launch plan',
            })

            const [args] = mockTodoistApi.addTemplate.mock.calls[0] ?? []
            expect(args).not.toHaveProperty('file')
            expect(args).toEqual(
                expect.objectContaining({
                    name: 'Launch plan',
                    description: 'A launch',
                    color: 'charcoal',
                    content: expect.objectContaining({
                        tasks: [{ id: 't1', content: 'Plan', priority: 4 }],
                    }),
                }),
            )
            expect(mockTodoistApi.saveProjectAsTemplate).not.toHaveBeenCalled()
        })

        it('uploads the CSV as a file', async () => {
            const result = await addTemplate.execute(
                { ...SAVE, csvFileContent: 'TYPE,CONTENT\ntask,Plan', color: 'blue' },
                mockTodoistApi,
            )

            expect(result.structuredContent).toEqual({
                templateId: 'UT_28Ex1',
                name: 'Launch plan',
            })

            const [args] = mockTodoistApi.addTemplate.mock.calls[0] ?? []
            expect(args?.fileName).toBe('template.csv')
            const file = args?.file
            expect(file).toBeInstanceOf(Blob)
            expect(await (file as Blob).text()).toBe('TYPE,CONTENT\ntask,Plan')
            expect(args?.color).toBe('blue')
        })

        it('moves the new template into a workspace and shares it, as the app does', async () => {
            mockTodoistApi.updateTemplate.mockResolvedValue(
                createMockTemplate({
                    workspaceId: TEST_IDS.WORKSPACE_1,
                    sharedWithWorkspaceMembers: true,
                }),
            )

            const result = await addTemplate.execute(
                {
                    ...SAVE,
                    content: EDITED,
                    workspace: 'Test Workspace',
                    sharedWithWorkspaceMembers: true,
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.updateTemplate).toHaveBeenCalledWith('UT_28Ex1', {
                workspaceId: TEST_IDS.WORKSPACE_1,
                sharedWithWorkspaceMembers: true,
            })
            expect(result.structuredContent).toEqual({
                templateId: 'UT_28Ex1',
                name: 'Launch plan',
                workspaceId: TEST_IDS.WORKSPACE_1,
                notes: ["It is in the workspace's templates, shared with members."],
            })
        })

        it("keeps the API's status and tag when moving the new template fails", async () => {
            mockTodoistApi.updateTemplate.mockRejectedValue(
                createApiError({ status: 403, error: 'Not allowed', tag: 'FORBIDDEN' }),
            )

            const result = await addTemplate.execute(
                { ...SAVE, content: EDITED, workspace: 'Test Workspace' },
                mockTodoistApi,
            )

            expect(result.structuredContent).toMatchObject({
                workspaceError: expect.stringMatching(/Not allowed.*403.*FORBIDDEN/),
            })
        })

        it('reports a template it created but could not move, instead of failing', async () => {
            mockTodoistApi.updateTemplate.mockRejectedValue(new Error('Forbidden'))

            const result = await addTemplate.execute(
                { ...SAVE, content: EDITED, workspace: 'Test Workspace' },
                mockTodoistApi,
            )

            expect(result.structuredContent).toEqual({
                templateId: 'UT_28Ex1',
                name: 'Launch plan',
                workspaceError: 'Forbidden',
                notes: [
                    'Moving it into the workspace failed: Forbidden. Retry with update-template.',
                ],
            })
        })
    })

    describe('input rules', () => {
        it.each([
            ['nothing', {}, 'Nothing to save'],
            ['a project and a CSV', { projectId: 'p', csvFileContent: 'TYPE' }, 'not both'],
            ['a CSV and content', { csvFileContent: 'TYPE', content: EDITED }, 'not both'],
            [
                'sharing without a workspace',
                { content: EDITED, sharedWithWorkspaceMembers: true },
                'Sharing needs `workspace`',
            ],
        ])('saves nothing when given %s', async (_, source, message) => {
            await expect(
                addTemplate.execute({ ...SAVE, ...source }, mockTodoistApi),
            ).rejects.toThrow(message)
            expect(mockTodoistApi.saveProjectAsTemplate).not.toHaveBeenCalled()
            expect(mockTodoistApi.addTemplate).not.toHaveBeenCalled()
        })

        it.each([
            ['no project', { ...EDITED, projects: [] }],
            ['two projects', { ...EDITED, projects: [...EDITED.projects, ...EDITED.projects] }],
            [
                'a numeric priority',
                { ...EDITED, tasks: [{ id: 't1', content: 'Plan', priority: 4 }] },
            ],
        ])('rejects content with %s before any request', (_, content) => {
            const schema = z.object(addTemplate.parameters)

            expect(schema.safeParse({ ...SAVE, content }).success).toBe(false)
            expect(schema.safeParse({ ...SAVE, content: EDITED }).success).toBe(true)
        })

        it('needs a name and a description to save', async () => {
            await expect(
                addTemplate.execute({ preview: false, projectId: 'project-1' }, mockTodoistApi),
            ).rejects.toThrow('A name and a description are required')
        })
    })
})
