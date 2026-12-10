import type { Section, TodoistApi } from '@todoist/sdk'
import { type Mocked, vi } from 'vitest'
import {
    createApiError,
    createMockSection,
    createMockUser,
    TEST_IDS,
} from '../utils/test-helpers.js'
import { ToolNames } from '../utils/tool-names.js'
import { addSections } from './add-sections.js'

// Mock the Todoist API
const mockTodoistApi = {
    addSection: vi.fn(),
    getUser: vi.fn(),
} as unknown as Mocked<TodoistApi>

const { ADD_SECTIONS } = ToolNames

describe(`${ADD_SECTIONS} tool`, () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mockTodoistApi.getUser.mockResolvedValue(createMockUser())
    })

    describe('creating a single section', () => {
        it('should create a section and return mapped result', async () => {
            const mockApiResponse = createMockSection({
                id: TEST_IDS.SECTION_1,
                projectId: TEST_IDS.PROJECT_TEST,
                name: 'test-abc123def456-section',
            })

            mockTodoistApi.addSection.mockResolvedValue(mockApiResponse)

            const result = await addSections.execute(
                {
                    sections: [
                        { name: 'test-abc123def456-section', projectId: TEST_IDS.PROJECT_TEST },
                    ],
                },
                mockTodoistApi,
            )

            // Verify API was called correctly
            expect(mockTodoistApi.addSection).toHaveBeenCalledWith({
                name: 'test-abc123def456-section',
                projectId: TEST_IDS.PROJECT_TEST,
            })

            // Verify structured content
            const structuredContent = result.structuredContent
            expect(structuredContent).toEqual(
                expect.objectContaining({
                    sections: [
                        expect.objectContaining({
                            id: TEST_IDS.SECTION_1,
                            name: 'test-abc123def456-section',
                        }),
                    ],
                }),
            )
        })

        it('should forward description to the API and map it back', async () => {
            const mockApiResponse = {
                ...createMockSection({
                    id: TEST_IDS.SECTION_1,
                    projectId: TEST_IDS.PROJECT_TEST,
                    name: 'QA',
                }),
                description: 'Bugs to verify',
            } as Section
            mockTodoistApi.addSection.mockResolvedValue(mockApiResponse)

            const result = await addSections.execute(
                {
                    sections: [
                        {
                            name: 'QA',
                            projectId: TEST_IDS.PROJECT_TEST,
                            description: 'Bugs to verify',
                        },
                    ],
                },
                mockTodoistApi,
            )

            expect(mockTodoistApi.addSection).toHaveBeenCalledWith(
                expect.objectContaining({ name: 'QA', description: 'Bugs to verify' }),
            )
            expect(result.structuredContent.sections[0]).toEqual(
                expect.objectContaining({ description: 'Bugs to verify' }),
            )
        })

        it('should handle different section properties from API', async () => {
            const mockApiResponse = createMockSection({
                id: TEST_IDS.SECTION_2,
                projectId: 'project-789',
                sectionOrder: 2,
                name: 'My Section Name',
            })

            mockTodoistApi.addSection.mockResolvedValue(mockApiResponse)

            const result = await addSections.execute(
                { sections: [{ name: 'My Section Name', projectId: 'project-789' }] },
                mockTodoistApi,
            )

            expect(mockTodoistApi.addSection).toHaveBeenCalledWith({
                name: 'My Section Name',
                projectId: 'project-789',
            })

            expect(result.structuredContent.sections).toEqual([
                expect.objectContaining({
                    id: TEST_IDS.SECTION_2,
                    name: 'My Section Name',
                    sectionOrder: 2,
                }),
            ])
        })
    })

    describe('creating multiple sections', () => {
        it('should create multiple sections and return mapped results', async () => {
            const mockSections = [
                createMockSection({
                    id: 'section-1',
                    projectId: TEST_IDS.PROJECT_TEST,
                    name: 'First Section',
                }),
                createMockSection({
                    id: 'section-2',
                    projectId: TEST_IDS.PROJECT_TEST,
                    name: 'Second Section',
                }),
                createMockSection({
                    id: 'section-3',
                    projectId: 'different-project',
                    name: 'Third Section',
                }),
            ]

            const [section1, section2, section3] = mockSections as [Section, Section, Section]
            mockTodoistApi.addSection
                .mockResolvedValueOnce(section1)
                .mockResolvedValueOnce(section2)
                .mockResolvedValueOnce(section3)

            const result = await addSections.execute(
                {
                    sections: [
                        { name: 'First Section', projectId: TEST_IDS.PROJECT_TEST },
                        { name: 'Second Section', projectId: TEST_IDS.PROJECT_TEST },
                        { name: 'Third Section', projectId: 'different-project' },
                    ],
                },
                mockTodoistApi,
            )

            // Verify API was called correctly for each section
            expect(mockTodoistApi.addSection).toHaveBeenCalledTimes(3)
            expect(mockTodoistApi.addSection).toHaveBeenNthCalledWith(1, {
                name: 'First Section',
                projectId: TEST_IDS.PROJECT_TEST,
            })
            expect(mockTodoistApi.addSection).toHaveBeenNthCalledWith(2, {
                name: 'Second Section',
                projectId: TEST_IDS.PROJECT_TEST,
            })
            expect(mockTodoistApi.addSection).toHaveBeenNthCalledWith(3, {
                name: 'Third Section',
                projectId: 'different-project',
            })

            // Verify structured content
            const structuredContent = result.structuredContent
            expect(structuredContent).toEqual(
                expect.objectContaining({
                    sections: expect.arrayContaining([
                        expect.objectContaining({ id: 'section-1', name: 'First Section' }),
                        expect.objectContaining({ id: 'section-2', name: 'Second Section' }),
                        expect.objectContaining({ id: 'section-3', name: 'Third Section' }),
                    ]),
                }),
            )
        })

        it('should handle sections for the same project', async () => {
            const mockSections = [
                createMockSection({
                    id: 'section-1',
                    projectId: TEST_IDS.PROJECT_TEST,
                    name: 'To Do',
                }),
                createMockSection({
                    id: 'section-2',
                    projectId: TEST_IDS.PROJECT_TEST,
                    name: 'In Progress',
                }),
            ]

            const [section1, section2] = mockSections as [Section, Section]
            mockTodoistApi.addSection
                .mockResolvedValueOnce(section1)
                .mockResolvedValueOnce(section2)

            const result = await addSections.execute(
                {
                    sections: [
                        { name: 'To Do', projectId: TEST_IDS.PROJECT_TEST },
                        { name: 'In Progress', projectId: TEST_IDS.PROJECT_TEST },
                    ],
                },
                mockTodoistApi,
            )

            expect(result.structuredContent.sections.map((section) => section.id)).toEqual([
                'section-1',
                'section-2',
            ])
            expect(result.structuredContent.successCount).toBe(2)
        })
    })

    describe('error handling', () => {
        it('names the project of each created section, so a same-named failure can be told apart', async () => {
            mockTodoistApi.addSection
                .mockResolvedValueOnce(
                    createMockSection({
                        id: TEST_IDS.SECTION_1,
                        name: 'Backlog',
                        projectId: TEST_IDS.PROJECT_WORK,
                    }),
                )
                .mockRejectedValueOnce(createApiError({ status: 403, error: 'Forbidden' }))

            const result = await addSections.execute(
                {
                    sections: [
                        { name: 'Backlog', projectId: TEST_IDS.PROJECT_WORK },
                        { name: 'Backlog', projectId: TEST_IDS.PROJECT_TEST },
                    ],
                },
                mockTodoistApi,
            )

            expect(result.structuredContent.sections).toEqual([
                expect.objectContaining({
                    id: TEST_IDS.SECTION_1,
                    projectId: TEST_IDS.PROJECT_WORK,
                }),
            ])
            expect(result.structuredContent.failures).toEqual([
                expect.objectContaining({ item: 'Backlog' }),
            ])
        })

        it('reports API errors as structured failures', async () => {
            mockTodoistApi.addSection.mockRejectedValue(
                createApiError({ status: 400, error: 'Section name is required' }),
            )

            const result = await addSections.execute(
                { sections: [{ name: '', projectId: TEST_IDS.PROJECT_TEST }] },
                mockTodoistApi,
            )

            expect(result.structuredContent.failures).toEqual([
                { item: '', error: 'Section name is required (HTTP 400)' },
            ])
        })

        it('does not retry a section that failed with a 502, and says it may have been created', async () => {
            mockTodoistApi.addSection.mockRejectedValueOnce(
                createApiError({ status: 502, error: 'Bad Gateway' }),
            )

            const result = await addSections.execute(
                { sections: [{ name: 'Backlog', projectId: TEST_IDS.PROJECT_TEST }] },
                mockTodoistApi,
            )

            expect(mockTodoistApi.addSection).toHaveBeenCalledOnce()
            expect(result.structuredContent.failures).toEqual([
                {
                    item: 'Backlog',
                    error: 'Bad Gateway (HTTP 502). The section may have been saved anyway. Check with find-sections before adding it again.',
                },
            ])
        })

        it('should keep successful sections when one in the batch fails', async () => {
            const mockSection = createMockSection({
                id: 'section-1',
                projectId: TEST_IDS.PROJECT_TEST,
                name: 'First Section',
            })

            mockTodoistApi.addSection
                .mockResolvedValueOnce(mockSection)
                .mockRejectedValueOnce(new Error('API Error: Invalid project ID'))

            const result = await addSections.execute(
                {
                    sections: [
                        { name: 'First Section', projectId: TEST_IDS.PROJECT_TEST },
                        { name: 'Second Section', projectId: 'invalid-project' },
                    ],
                },
                mockTodoistApi,
            )

            // The successful section is preserved instead of being discarded by the failure.
            const { structuredContent } = result
            expect(structuredContent.sections).toHaveLength(1)
            expect(structuredContent.successCount).toBe(1)
            expect(structuredContent.totalRequested).toBe(2)

            // The failure is reported per-item with the offending section identified by name.
            expect(structuredContent.failureCount).toBe(1)
            expect(structuredContent.failures).toHaveLength(1)
            expect(structuredContent.failures[0]?.item).toBe('Second Section')
            expect(structuredContent.failures[0]?.error).toContain('API Error: Invalid project ID')
        })

        it('returns structured failures when every section in the batch fails', async () => {
            mockTodoistApi.addSection
                .mockRejectedValueOnce(new Error('API Error: Invalid project ID'))
                .mockRejectedValueOnce(new Error('API Error: Invalid project ID'))

            const result = await addSections.execute(
                {
                    sections: [
                        { name: 'First Section', projectId: 'invalid-1' },
                        { name: 'Second Section', projectId: 'invalid-2' },
                    ],
                },
                mockTodoistApi,
            )

            expect(result.structuredContent.sections).toEqual([])
            expect(result.structuredContent.successCount).toBe(0)
            expect(result.structuredContent.failureCount).toBe(2)
            expect(result.structuredContent.failures.map((failure) => failure.item)).toEqual([
                'First Section',
                'Second Section',
            ])
        })

        it('keeps non-inbox successes when inbox resolution fails', async () => {
            mockTodoistApi.getUser.mockRejectedValue(new Error('API Error: Cannot resolve inbox'))
            mockTodoistApi.addSection.mockResolvedValue(
                createMockSection({
                    id: 'regular-section',
                    name: 'Regular section',
                    projectId: TEST_IDS.PROJECT_TEST,
                }),
            )

            const result = await addSections.execute(
                {
                    sections: [
                        { name: 'Inbox section', projectId: 'inbox' },
                        { name: 'Regular section', projectId: TEST_IDS.PROJECT_TEST },
                    ],
                },
                mockTodoistApi,
            )

            expect(result.structuredContent.sections).toHaveLength(1)
            expect(result.structuredContent.sections[0]?.id).toBe('regular-section')
            expect(result.structuredContent.failures).toEqual([
                expect.objectContaining({
                    item: 'Inbox section',
                    error: 'API Error: Cannot resolve inbox',
                }),
            ])
        })
    })
})
