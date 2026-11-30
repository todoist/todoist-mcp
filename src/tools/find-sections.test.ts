import type { Section, TodoistApi } from '@todoist/sdk'
import { type Mocked, vi } from 'vitest'
import { createMockSection, createMockUser, TEST_ERRORS, TEST_IDS } from '../utils/test-helpers.js'
import { ToolNames } from '../utils/tool-names.js'
import { findSections } from './find-sections.js'

// Mock the Todoist API
const mockTodoistApi = {
    getSections: vi.fn(),
    searchSections: vi.fn(),
    getArchivedSections: vi.fn(),
    getUser: vi.fn(),
} as unknown as Mocked<TodoistApi>

const { FIND_SECTIONS, ADD_SECTIONS } = ToolNames

describe(`${FIND_SECTIONS} tool`, () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    describe('listing all sections in a project', () => {
        it('lists the sections on every page, not only the first', async () => {
            mockTodoistApi.getSections
                .mockResolvedValueOnce({
                    results: [createMockSection({ id: 'page-1-section', name: 'To Do' })],
                    nextCursor: 'page-2',
                })
                .mockResolvedValueOnce({
                    results: [createMockSection({ id: 'page-2-section', name: 'Done' })],
                    nextCursor: null,
                })

            const result = await findSections.execute(
                { projectId: TEST_IDS.PROJECT_TEST },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getSections).toHaveBeenNthCalledWith(2, {
                projectId: TEST_IDS.PROJECT_TEST,
                cursor: 'page-2',
                limit: 200,
            })
            expect(result.structuredContent.sections.map((section) => section.id)).toEqual([
                'page-1-section',
                'page-2-section',
            ])
            expect(result.structuredContent.totalCount).toBe(2)
        })

        it('should list all sections when no search parameter is provided', async () => {
            const mockSections: Section[] = [
                createMockSection({
                    id: TEST_IDS.SECTION_1,
                    projectId: TEST_IDS.PROJECT_TEST,
                    name: 'To Do',
                }),
                createMockSection({
                    id: TEST_IDS.SECTION_2,
                    projectId: TEST_IDS.PROJECT_TEST,
                    sectionOrder: 2,
                    name: 'In Progress',
                }),
                createMockSection({
                    id: 'section-789',
                    projectId: TEST_IDS.PROJECT_TEST,
                    sectionOrder: 3,
                    name: 'Done',
                }),
                createMockSection({
                    id: 'section-999',
                    projectId: TEST_IDS.PROJECT_TEST,
                    sectionOrder: 4,
                    name: 'Backlog Items',
                }),
            ]

            mockTodoistApi.getSections.mockResolvedValue({
                results: mockSections,
                nextCursor: null,
            })

            const result = await findSections.execute(
                { projectId: TEST_IDS.PROJECT_TEST },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getSections).toHaveBeenCalledWith({
                projectId: TEST_IDS.PROJECT_TEST,
                cursor: null,
                limit: 200,
            })

            const { textContent } = result
            expect(textContent).toMatchSnapshot()
            expect(textContent).toContain('Sections in project')
            expect(textContent).toContain('To Do • id=')
            expect(textContent).toContain('In Progress • id=')
            expect(textContent).toContain('Done • id=')
            expect(textContent).toContain('Backlog Items • id=')

            // Verify structured content
            const { structuredContent } = result
            expect(structuredContent.sections).toEqual([
                expect.objectContaining({ id: TEST_IDS.SECTION_1, sectionOrder: 1 }),
                expect.objectContaining({ id: TEST_IDS.SECTION_2, sectionOrder: 2 }),
                expect.objectContaining({ id: 'section-789', sectionOrder: 3 }),
                expect.objectContaining({ id: 'section-999', sectionOrder: 4 }),
            ])
            expect(structuredContent.totalCount).toBe(4)
            expect(structuredContent.appliedFilters).toEqual({
                projectId: TEST_IDS.PROJECT_TEST,
                searchText: undefined,
            })
        })

        it('should handle project with no sections', async () => {
            mockTodoistApi.getSections.mockResolvedValue({
                results: [],
                nextCursor: null,
            })

            const result = await findSections.execute(
                { projectId: 'empty-project-id' },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getSections).toHaveBeenCalledWith({
                projectId: 'empty-project-id',
                cursor: null,
                limit: 200,
            })

            const { textContent } = result
            expect(textContent).toMatchSnapshot()
            expect(textContent).toContain('Project has no sections yet')
            expect(textContent).toContain(`Use ${ADD_SECTIONS} to create sections`)

            // Verify structured content
            const { structuredContent } = result
            expect(structuredContent.sections).toEqual([]) // Empty arrays are now kept as empty arrays
            expect(structuredContent.totalCount).toBe(0)
        })
    })

    describe('searching sections by name', () => {
        it('should filter sections by search term (case insensitive)', async () => {
            const mockSections: Section[] = [
                createMockSection({
                    id: TEST_IDS.SECTION_2,
                    projectId: TEST_IDS.PROJECT_TEST,
                    sectionOrder: 2,
                    name: 'In Progress',
                }),
                createMockSection({
                    id: 'section-999',
                    projectId: TEST_IDS.PROJECT_TEST,
                    sectionOrder: 4,
                    name: 'Progress Review',
                }),
            ]

            mockTodoistApi.searchSections.mockResolvedValue({
                results: mockSections,
                nextCursor: null,
            })

            const result = await findSections.execute(
                { projectId: TEST_IDS.PROJECT_TEST, searchText: 'progress' },
                mockTodoistApi,
            )

            expect(mockTodoistApi.searchSections).toHaveBeenCalledWith({
                query: '*progress*',
                projectId: TEST_IDS.PROJECT_TEST,
                cursor: null,
                limit: 200, // SECTIONS_MAX
            })

            // Should return both "In Progress" and "Progress Review" (case insensitive partial match)
            const { textContent } = result
            expect(textContent).toMatchSnapshot()
            expect(textContent).toContain('matching "progress"')
            expect(textContent).toContain('In Progress • id=')
            expect(textContent).toContain('Progress Review • id=')
        })

        it('should handle search with no matches', async () => {
            mockTodoistApi.searchSections.mockResolvedValue({ results: [], nextCursor: null })

            const result = await findSections.execute(
                { projectId: TEST_IDS.PROJECT_TEST, searchText: 'nonexistent' },
                mockTodoistApi,
            )

            const { textContent } = result
            expect(textContent).toMatchSnapshot()
            expect(textContent).toContain('Try broader search terms')
            expect(textContent).toContain('Check spelling')
            expect(textContent).toContain('Remove searchText to see all sections')
        })

        it('should handle case sensitive search correctly', async () => {
            const mockSections: Section[] = [
                createMockSection({
                    id: TEST_IDS.SECTION_1,
                    projectId: TEST_IDS.PROJECT_TEST,
                    name: 'Important Tasks',
                }),
            ]

            mockTodoistApi.searchSections.mockResolvedValue({
                results: mockSections,
                nextCursor: null,
            })

            const result = await findSections.execute(
                { projectId: TEST_IDS.PROJECT_TEST, searchText: 'IMPORTANT' },
                mockTodoistApi,
            )

            // Should match despite different case
            const { textContent } = result
            expect(textContent).toMatchSnapshot()
            expect(textContent).toContain('matching "IMPORTANT"')
            expect(textContent).toContain('Important Tasks • id=')
        })

        it('should handle partial matches correctly', async () => {
            const mockSections: Section[] = [
                createMockSection({
                    id: TEST_IDS.SECTION_1,
                    projectId: TEST_IDS.PROJECT_TEST,
                    name: 'Development Tasks',
                }),
                createMockSection({
                    id: TEST_IDS.SECTION_2,
                    projectId: TEST_IDS.PROJECT_TEST,
                    sectionOrder: 2,
                    name: 'Testing Tasks',
                }),
            ]

            mockTodoistApi.searchSections.mockResolvedValue({
                results: mockSections,
                nextCursor: null,
            })

            const result = await findSections.execute(
                { projectId: TEST_IDS.PROJECT_TEST, searchText: 'task' },
                mockTodoistApi,
            )

            // Should match both sections with "task" in the name
            const { textContent } = result
            expect(textContent).toMatchSnapshot()
            expect(textContent).toContain('matching "task"')
            expect(textContent).toContain('Development Tasks • id=')
            expect(textContent).toContain('Testing Tasks • id=')
        })

        it('should handle exact matches', async () => {
            const mockSections: Section[] = [
                createMockSection({
                    id: TEST_IDS.SECTION_1,
                    projectId: TEST_IDS.PROJECT_TEST,
                    name: 'Done',
                }),
                createMockSection({
                    id: TEST_IDS.SECTION_2,
                    projectId: TEST_IDS.PROJECT_TEST,
                    sectionOrder: 2,
                    name: 'Done Soon',
                }),
            ]

            mockTodoistApi.searchSections.mockResolvedValue({
                results: mockSections,
                nextCursor: null,
            })

            const result = await findSections.execute(
                { projectId: TEST_IDS.PROJECT_TEST, searchText: 'done' },
                mockTodoistApi,
            )

            // Should match both sections containing "done"
            const { textContent } = result
            expect(textContent).toMatchSnapshot()
            expect(textContent).toContain('matching "done"')
            expect(textContent).toContain('Done • id=')
            expect(textContent).toContain('Done Soon • id=')
        })
    })

    describe('inbox project ID resolution', () => {
        it('should resolve "inbox" to actual inbox project ID', async () => {
            const mockUser = createMockUser({
                inboxProjectId: TEST_IDS.PROJECT_INBOX,
            })
            const mockSections: Section[] = [
                createMockSection({
                    id: TEST_IDS.SECTION_1,
                    projectId: TEST_IDS.PROJECT_INBOX,
                    name: 'Inbox Section 1',
                }),
                createMockSection({
                    id: TEST_IDS.SECTION_2,
                    projectId: TEST_IDS.PROJECT_INBOX,
                    name: 'Inbox Section 2',
                    sectionOrder: 2,
                }),
            ]

            // Mock getUser to return our mock user with inbox ID
            mockTodoistApi.getUser.mockResolvedValue(mockUser)

            // Mock the API response
            mockTodoistApi.getSections.mockResolvedValue({
                results: mockSections,
                nextCursor: null,
            })

            const result = await findSections.execute({ projectId: 'inbox' }, mockTodoistApi)

            // Verify getUser was called to resolve inbox
            expect(mockTodoistApi.getUser).toHaveBeenCalledTimes(1)

            // Verify getSections was called with resolved inbox project ID
            expect(mockTodoistApi.getSections).toHaveBeenCalledWith({
                projectId: TEST_IDS.PROJECT_INBOX,
                cursor: null,
                limit: 200,
            })

            // Verify result contains the sections
            const { textContent } = result
            expect(textContent).toContain('Sections in project')
            expect(textContent).toContain('Inbox Section 1')
            expect(textContent).toContain('Inbox Section 2')

            // Verify structured content
            const { structuredContent } = result
            expect(structuredContent.totalCount).toBe(2)
            expect(structuredContent.sections).toEqual([
                {
                    id: TEST_IDS.SECTION_1,
                    name: 'Inbox Section 1',
                    sectionOrder: 1,
                    description: undefined,
                    isArchived: false,
                },
                {
                    id: TEST_IDS.SECTION_2,
                    name: 'Inbox Section 2',
                    sectionOrder: 2,
                    description: undefined,
                    isArchived: false,
                },
            ])
        })
    })

    describe('archived sections', () => {
        const archivedQ2 = createMockSection({
            id: 'archived-q2',
            projectId: TEST_IDS.PROJECT_TEST,
            name: 'Q2 planning',
            isArchived: true,
            archivedAt: new Date('2026-08-01T12:00:00Z'),
        })
        const archivedQ3 = createMockSection({
            id: 'archived-q3',
            projectId: TEST_IDS.PROJECT_TEST,
            name: 'Q3 planning',
            sectionOrder: 2,
            isArchived: true,
            archivedAt: new Date('2026-11-02T12:00:00Z'),
        })
        const activeDoing = createMockSection({
            id: TEST_IDS.SECTION_1,
            projectId: TEST_IDS.PROJECT_TEST,
            name: 'Doing',
        })

        function archivedPage(sections: Section[], nextCursor: string | null = null) {
            return { results: sections, nextCursor, total: sections.length, completedInfo: [] }
        }

        it("lists every page of a project's archived sections when archivedStatus is 'archived'", async () => {
            mockTodoistApi.getArchivedSections
                .mockResolvedValueOnce(archivedPage([archivedQ3], 'page-2'))
                .mockResolvedValueOnce(archivedPage([archivedQ2]))

            const result = await findSections.execute(
                { projectId: TEST_IDS.PROJECT_TEST, archivedStatus: 'archived' },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getArchivedSections).toHaveBeenNthCalledWith(1, {
                projectId: TEST_IDS.PROJECT_TEST,
                cursor: null,
                limit: 200,
            })
            expect(mockTodoistApi.getArchivedSections).toHaveBeenNthCalledWith(2, {
                projectId: TEST_IDS.PROJECT_TEST,
                cursor: 'page-2',
                limit: 200,
            })
            expect(mockTodoistApi.getSections).not.toHaveBeenCalled()
            expect(result.structuredContent.sections).toEqual([
                {
                    id: 'archived-q3',
                    name: 'Q3 planning',
                    sectionOrder: 2,
                    description: undefined,
                    isArchived: true,
                },
                {
                    id: 'archived-q2',
                    name: 'Q2 planning',
                    sectionOrder: 1,
                    description: undefined,
                    isArchived: true,
                },
            ])
            expect(result.textContent).toContain(
                `Archived sections in project ${TEST_IDS.PROJECT_TEST}`,
            )
            expect(result.textContent).toContain('Q3 planning • Archived • id=archived-q3')
        })

        it('matches archived sections against searchText by name, with wildcards', async () => {
            mockTodoistApi.getArchivedSections.mockResolvedValue(
                archivedPage([archivedQ2, archivedQ3]),
            )

            const substring = await findSections.execute(
                { projectId: TEST_IDS.PROJECT_TEST, archivedStatus: 'archived', searchText: 'q3' },
                mockTodoistApi,
            )
            const wildcard = await findSections.execute(
                {
                    projectId: TEST_IDS.PROJECT_TEST,
                    archivedStatus: 'archived',
                    searchText: '*2 plan*',
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.searchSections).not.toHaveBeenCalled()
            expect(substring.structuredContent.sections.map((s) => s.id)).toEqual(['archived-q3'])
            expect(wildcard.structuredContent.sections.map((s) => s.id)).toEqual(['archived-q2'])
        })

        it("returns active and archived sections, each marked, when archivedStatus is 'all'", async () => {
            mockTodoistApi.searchSections.mockResolvedValue({
                results: [activeDoing],
                nextCursor: null,
            })
            mockTodoistApi.getArchivedSections.mockResolvedValue(
                archivedPage([archivedQ2, archivedQ3]),
            )

            const result = await findSections.execute(
                { projectId: TEST_IDS.PROJECT_TEST, archivedStatus: 'all', searchText: 'in' },
                mockTodoistApi,
            )

            expect(mockTodoistApi.searchSections).toHaveBeenCalledWith(
                expect.objectContaining({ projectId: TEST_IDS.PROJECT_TEST }),
            )
            expect(
                result.structuredContent.sections.map(({ id, isArchived }) => ({ id, isArchived })),
            ).toEqual([
                { id: TEST_IDS.SECTION_1, isArchived: false },
                { id: 'archived-q2', isArchived: true },
                { id: 'archived-q3', isArchived: true },
            ])
            expect(result.textContent).toContain('Doing • id=')
            expect(result.textContent).toContain('Q2 planning • Archived • id=archived-q2')
        })

        it('leaves archived sections out by default', async () => {
            mockTodoistApi.getSections.mockResolvedValue({
                results: [activeDoing],
                nextCursor: null,
            })

            const result = await findSections.execute(
                { projectId: TEST_IDS.PROJECT_TEST },
                mockTodoistApi,
            )

            expect(mockTodoistApi.getArchivedSections).not.toHaveBeenCalled()
            expect(result.structuredContent.sections).toEqual([
                expect.objectContaining({ id: TEST_IDS.SECTION_1, isArchived: false }),
            ])
        })

        it('says when a project has no archived sections', async () => {
            mockTodoistApi.getArchivedSections.mockResolvedValue(archivedPage([]))

            const result = await findSections.execute(
                { projectId: TEST_IDS.PROJECT_TEST, archivedStatus: 'archived' },
                mockTodoistApi,
            )

            expect(result.structuredContent.sections).toEqual([])
            expect(result.textContent).toContain('No archived sections in this project')
            expect(result.textContent).toContain(
                "Use archivedStatus: 'all' to also see active sections",
            )
        })

        it('suggests archived sections when a search of active ones finds nothing', async () => {
            mockTodoistApi.searchSections.mockResolvedValue({ results: [], nextCursor: null })

            const result = await findSections.execute(
                { projectId: TEST_IDS.PROJECT_TEST, searchText: 'Q3' },
                mockTodoistApi,
            )

            expect(result.textContent).toContain(
                "Use archivedStatus: 'all' to include archived sections",
            )
        })
    })

    describe('error handling', () => {
        it.each([
            { error: 'API Error: Project not found', projectId: 'non-existent-project' },
            { error: TEST_ERRORS.API_UNAUTHORIZED, projectId: 'restricted-project' },
            { error: 'API Error: Invalid project ID format', projectId: 'invalid-id-format' },
        ])('should propagate $error', async ({ error, projectId }) => {
            mockTodoistApi.getSections.mockRejectedValue(new Error(error))
            await expect(findSections.execute({ projectId }, mockTodoistApi)).rejects.toThrow(error)
        })
    })
})
