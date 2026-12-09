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

const { FIND_SECTIONS } = ToolNames

describe(`${FIND_SECTIONS} tool`, () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    describe('listing all sections in a project', () => {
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
            })

            // Verify structured content
            const { structuredContent } = result
            expect(structuredContent.sections).toEqual([
                expect.objectContaining({ id: TEST_IDS.SECTION_1, sectionOrder: 1 }),
                expect.objectContaining({ id: TEST_IDS.SECTION_2, sectionOrder: 2 }),
                expect.objectContaining({ id: 'section-789', sectionOrder: 3 }),
                expect.objectContaining({ id: 'section-999', sectionOrder: 4 }),
            ])
            expect(structuredContent.sections).toHaveLength(4)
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
            })

            // Verify structured content
            const { structuredContent } = result
            expect(structuredContent.sections).toEqual([]) // Empty arrays are now kept as empty arrays
            expect(structuredContent.sections).toHaveLength(0)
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
            expect(result.structuredContent.sections.map((section) => section.id)).toEqual([
                TEST_IDS.SECTION_2,
                'section-999',
            ])
        })

        it('should return no sections when a search matches none', async () => {
            mockTodoistApi.searchSections.mockResolvedValue({ results: [], nextCursor: null })

            const result = await findSections.execute(
                { projectId: TEST_IDS.PROJECT_TEST, searchText: 'nonexistent' },
                mockTodoistApi,
            )

            expect(result.structuredContent.sections).toEqual([])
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
            expect(result.structuredContent.sections.map((section) => section.id)).toEqual([
                TEST_IDS.SECTION_1,
            ])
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
            expect(result.structuredContent.sections.map((section) => section.id)).toEqual([
                TEST_IDS.SECTION_1,
                TEST_IDS.SECTION_2,
            ])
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
            expect(result.structuredContent.sections.map((section) => section.id)).toEqual([
                TEST_IDS.SECTION_1,
                TEST_IDS.SECTION_2,
            ])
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
            })

            // Verify structured content
            const { structuredContent } = result
            expect(structuredContent.sections).toHaveLength(2)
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

        it('returns no sections when a project has none archived', async () => {
            mockTodoistApi.getArchivedSections.mockResolvedValue(archivedPage([]))

            const result = await findSections.execute(
                { projectId: TEST_IDS.PROJECT_TEST, archivedStatus: 'archived' },
                mockTodoistApi,
            )

            expect(result.structuredContent.sections).toEqual([])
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
