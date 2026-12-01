import type { TemplateContent } from '@todoist/sdk'
import { z } from 'zod'
import { addTemplate } from '../tools/add-template.js'
import { updateTemplate } from '../tools/update-template.js'
import { toSdkTemplateContent, toToolTemplateContent } from './template-content.js'

const ATTACHMENT = { fileName: 'brief.pdf', fileUrl: 'https://files.todoist.com/brief.pdf' }
const VIEW_OPTIONS = { viewMode: 'calendar', calendarSettings: { layout: 'month' } }

const SDK_CONTENT: TemplateContent = {
    projects: [{ viewStyle: 'list' }],
    sections: [],
    tasks: [{ id: 't1', content: 'Plan' }],
    comments: [{ taskId: 't1', content: 'See the brief', fileAttachment: ATTACHMENT }],
    projectComments: [{ content: 'Kickoff notes' }],
    projectViewOptionsDefaults: [VIEW_OPTIONS],
}

function openEndedObjects(schema: unknown, path = ''): string[] {
    if (typeof schema !== 'object' || schema === null) {
        return []
    }
    return Object.entries(schema).flatMap(([key, value]) =>
        key === 'additionalProperties' && value !== false
            ? [path]
            : openEndedObjects(value, `${path}/${key}`),
    )
}

describe('template content', () => {
    it('carries attachments and calendar settings as JSON and restores them unchanged', () => {
        const toolContent = toToolTemplateContent(SDK_CONTENT)

        expect(toolContent.comments[0]?.fileAttachment).toBe(JSON.stringify(ATTACHMENT))
        expect(toolContent.projectComments[0]?.fileAttachment).toBeUndefined()
        expect(toolContent.projectViewOptionsDefaults).toEqual([JSON.stringify(VIEW_OPTIONS)])

        const sdkContent = toSdkTemplateContent(toolContent)
        expect(sdkContent.comments[0]?.fileAttachment).toEqual(ATTACHMENT)
        expect(sdkContent.projectComments[0]).toEqual({ content: 'Kickoff notes' })
        expect(sdkContent.projectViewOptionsDefaults).toEqual([VIEW_OPTIONS])
    })

    it.each(['not json', '[1, 2]', 'null'])('refuses %s where an object was sent', (json) => {
        const toolContent = {
            ...toToolTemplateContent(SDK_CONTENT),
            projectViewOptionsDefaults: [json],
        }

        expect(() => toSdkTemplateContent(toolContent)).toThrow(
            'projectViewOptionsDefaults[0] must be the JSON object fetch-object returned, sent back unchanged. Nothing was saved.',
        )
    })

    // Google's Connected Apps refuses to save a version whose tools take open-ended objects.
    it.each([
        ['add-template', addTemplate.parameters],
        ['update-template', updateTemplate.parameters],
    ])('%s takes no open-ended objects', (_name, parameters) => {
        const schema = z.toJSONSchema(z.object(parameters), { io: 'input' })

        expect(openEndedObjects(schema)).toEqual([])
    })
})
