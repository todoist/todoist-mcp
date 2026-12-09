import type { TodoistApi } from '@todoist/sdk'
import { type Mocked, vi } from 'vitest'
import { TEST_IDS } from '../utils/test-helpers.js'
import { ToolNames } from '../utils/tool-names.js'
import { exportProject } from './export-project.js'

const mockTodoistApi = {
    exportProjectAsCsv: vi.fn(),
    exportTemplateAsUrl: vi.fn(),
} as unknown as Mocked<TodoistApi>

const { EXPORT_PROJECT } = ToolNames

const CSV_HEADER = 'TYPE,CONTENT,DESCRIPTION,PRIORITY'

describe(`${EXPORT_PROJECT} tool`, () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    describe('exporting as a file', () => {
        it('should return the CSV content and row count', async () => {
            const csv = `${CSV_HEADER}\ntask,Buy milk,,4`
            mockTodoistApi.exportProjectAsCsv.mockResolvedValue(csv)

            const result = await exportProject.execute(
                { projectId: TEST_IDS.PROJECT_TEST, format: 'file' },
                mockTodoistApi,
            )

            expect(mockTodoistApi.exportProjectAsCsv).toHaveBeenCalledWith({
                projectId: TEST_IDS.PROJECT_TEST,
                useRelativeDates: undefined,
            })
            expect(result.structuredContent).toEqual({
                format: 'file',
                content: csv,
                lineCount: 2,
            })
        })

        it('should default to the file format when none is given', async () => {
            mockTodoistApi.exportProjectAsCsv.mockResolvedValue(`${CSV_HEADER}\ntask,Buy milk,,4`)

            // scripts/run-tool.ts calls execute() without applying schema defaults.
            const result = await exportProject.execute(
                { projectId: TEST_IDS.PROJECT_TEST } as Parameters<typeof exportProject.execute>[0],
                mockTodoistApi,
            )

            expect(mockTodoistApi.exportProjectAsCsv).toHaveBeenCalled()
            expect(result.structuredContent?.format).toBe('file')
        })

        it('should ignore blank lines when counting rows', async () => {
            mockTodoistApi.exportProjectAsCsv.mockResolvedValue(
                `${CSV_HEADER}\n\ntask,Buy milk,,4\n\n`,
            )

            const result = await exportProject.execute(
                { projectId: TEST_IDS.PROJECT_TEST, format: 'file' },
                mockTodoistApi,
            )

            expect(result.structuredContent?.lineCount).toBe(2)
        })
    })

    describe('exporting as a URL', () => {
        it('should return the shareable link without fetching the file', async () => {
            mockTodoistApi.exportTemplateAsUrl.mockResolvedValue({
                fileName: 'My Project.csv',
                fileUrl: 'https://todoist.com/templates/export/abc123.csv',
            })

            const result = await exportProject.execute(
                { projectId: TEST_IDS.PROJECT_TEST, format: 'url', useRelativeDates: true },
                mockTodoistApi,
            )

            expect(mockTodoistApi.exportTemplateAsUrl).toHaveBeenCalledWith({
                projectId: TEST_IDS.PROJECT_TEST,
                useRelativeDates: true,
            })
            expect(mockTodoistApi.exportProjectAsCsv).not.toHaveBeenCalled()
            expect(result.structuredContent).toEqual({
                format: 'url',
                fileName: 'My Project.csv',
                fileUrl: 'https://todoist.com/templates/export/abc123.csv',
                notes: ['Anyone holding the link can open it, and it cannot be revoked.'],
            })
        })
    })

    it('should propagate export errors', async () => {
        mockTodoistApi.exportProjectAsCsv.mockRejectedValue(
            new Error('API Error: Project not found'),
        )

        await expect(
            exportProject.execute({ projectId: 'non-existent', format: 'file' }, mockTodoistApi),
        ).rejects.toThrow('API Error: Project not found')
    })
})
