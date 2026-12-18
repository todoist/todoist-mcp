import {
    DURATION_UNITS,
    PROJECT_VIEW_STYLES,
    type TemplateContent,
    type TemplateContentDate,
} from '@todoist/sdk'
import { z } from 'zod'
import { BatchLimits, TemplateContentLimits } from './constants.js'
import { loggedAsUserText } from './logged-failure.js'
import { convertNumberToPriority, convertPriorityToNumber, PrioritySchema } from './priorities.js'

// fetch-object returns a template's complete dates; a new date can be just `string`. Send dates back as
// received so their type, time and timezone are kept.
const ContentDateSchema = z.object({
    date: z.string().optional().describe('ISO date. Due dates can include a time.'),
    string: z.string().optional().describe('Date text, e.g. "next Friday".'),
    lang: z.string().optional().describe('Language code for parsing the date, e.g. "en".'),
    isRecurring: z.boolean().optional().describe('Whether the date repeats.'),
    timezone: z.string().optional().describe('Time zone for the date, e.g. "Europe/Madrid".'),
})

const ContentCommentFields = {
    content: z.string().describe('Comment text.'),
    postedUid: z.string().optional().describe('Comment author ID.'),
    postedAt: z.string().optional().describe('When the comment was posted.'),
    fileAttachment: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('Attachment metadata. Preserve it when editing.'),
}

/**
 * A template's full content, as fetch-object returns it and update-template takes it back.
 * IDs are references within the content only.
 */
const TemplateContentSchema = loggedAsUserText(
    z.object({
        projects: z
            .array(
                z.object({
                    viewStyle: z.enum(PROJECT_VIEW_STYLES).describe('Initial project layout.'),
                    description: z.string().optional().describe('Description for the new project.'),
                    icon: z.string().optional().describe('Icon for the new project.'),
                }),
            )
            .min(1)
            .max(TemplateContentLimits.PROJECTS)
            .describe('The project the template creates. Always one.'),
        sections: z
            .array(
                z.object({
                    id: z.string().describe('Unique section ID within the template.'),
                    name: z.string().describe('Section heading.'),
                    description: z.string().optional().describe('Notes for this section.'),
                }),
            )
            .max(TemplateContentLimits.ITEMS)
            .describe('Project sections in display order.'),
        tasks: z
            .array(
                z.object({
                    id: z
                        .string()
                        .describe('Task ID within the template, used by subtasks and comments.'),
                    content: z.string().describe('Task title.'),
                    description: z.string().optional().describe('Details below the task title.'),
                    sectionId: z.string().optional().describe('ID of a section in this template.'),
                    parentId: z
                        .string()
                        .optional()
                        .describe('For a subtask, its parent task ID in this template.'),
                    priority: PrioritySchema.optional().describe('p1 is the highest.'),
                    labels: z
                        .array(z.string())
                        .max(BatchLimits.LABELS_PER_TASK)
                        .optional()
                        .describe('Label names to apply.'),
                    due: ContentDateSchema.optional().describe(
                        'When to work on the task. For repeats, set string to e.g. "every Monday at 9am".',
                    ),
                    deadline: ContentDateSchema.optional().describe(
                        'Finish by this date (YYYY-MM-DD). Omit time and recurrence for new deadlines.',
                    ),
                    duration: z
                        .object({
                            amount: z.number().describe('How many minutes or days to set aside.'),
                            unit: z.enum(DURATION_UNITS).describe('Time unit for the amount.'),
                        })
                        .optional()
                        .describe('Time to set aside for the task.'),
                    responsibleUid: z.string().optional().describe('Assignee user ID.'),
                    assignedByUid: z
                        .string()
                        .optional()
                        .describe('ID of the user who assigned the task.'),
                }),
            )
            .max(TemplateContentLimits.ITEMS)
            .describe('In order. New tasks can use any ID that is unique in the content.'),
        comments: z
            .array(
                z.object({
                    taskId: z.string().describe('ID of the task in this template.'),
                    ...ContentCommentFields,
                }),
            )
            .max(TemplateContentLimits.ITEMS)
            .describe('Comments attached to individual tasks.'),
        projectComments: z
            .array(z.object(ContentCommentFields))
            .max(TemplateContentLimits.ITEMS)
            .describe('Comments on the project as a whole.'),
        projectViewOptionsDefaults: z
            .array(z.record(z.string(), z.unknown()))
            .max(TemplateContentLimits.PROJECT_VIEW_OPTIONS)
            .describe('Calendar settings. Send back as received.'),
    }),
)

type ToolTemplateContent = z.infer<typeof TemplateContentSchema>

/** Turns the SDK's template content into the tools' shape: "p1"–"p4" priorities, no nulls. */
function toToolTemplateContent(content: TemplateContent): ToolTemplateContent {
    return {
        projects: content.projects.map((project) => ({
            viewStyle: project.viewStyle,
            description: project.description ?? undefined,
            icon: project.icon ?? undefined,
        })),
        sections: content.sections.map((section) => ({
            id: section.id,
            name: section.name,
            description: section.description ?? undefined,
        })),
        tasks: content.tasks.map((task) => ({
            id: task.id,
            content: task.content,
            description: task.description ?? undefined,
            sectionId: task.sectionId ?? undefined,
            parentId: task.parentId ?? undefined,
            priority:
                task.priority === undefined ? undefined : convertNumberToPriority(task.priority),
            labels: task.labels,
            due: toToolDate(task.due),
            deadline: toToolDate(task.deadline),
            duration: task.duration ?? undefined,
            responsibleUid: task.responsibleUid ?? undefined,
            assignedByUid: task.assignedByUid ?? undefined,
        })),
        comments: content.comments.map(({ taskId, ...comment }) => ({
            taskId,
            ...toToolComment(comment),
        })),
        projectComments: content.projectComments.map(toToolComment),
        projectViewOptionsDefaults: content.projectViewOptionsDefaults,
    }
}

function toToolDate(date: TemplateContentDate | null | undefined) {
    if (!date) {
        return undefined
    }
    return {
        date: date.date,
        string: date.string,
        lang: date.lang ?? undefined,
        isRecurring: date.isRecurring,
        timezone: date.timezone ?? undefined,
    }
}

function toToolComment(comment: TemplateContent['projectComments'][number]) {
    return {
        content: comment.content,
        postedUid: comment.postedUid ?? undefined,
        postedAt: comment.postedAt ?? undefined,
        fileAttachment: comment.fileAttachment ?? undefined,
    }
}

/** Turns the tools' template content back into the SDK's shape. */
function toSdkTemplateContent(content: ToolTemplateContent): TemplateContent {
    return {
        ...content,
        tasks: content.tasks.map(({ priority, ...task }) => ({
            ...task,
            ...(priority ? { priority: convertPriorityToNumber(priority) } : {}),
        })),
    }
}

/** The counts a template edit can change, in the order replies list them. */
function countContent(content: TemplateContent): Array<[label: string, count: number]> {
    return [
        ['sections', content.sections.length],
        ['tasks', content.tasks.length],
        ['assigned tasks', content.tasks.filter((task) => task.responsibleUid).length],
        ['comments', content.comments.length + content.projectComments.length],
    ]
}

/**
 * One line comparing two contents, e.g. "layout list → board, sections 0 → 1, tasks 1 → 2,
 * assigned tasks 0 → 0, comments 0 → 0".
 */
function describeContentChange(before: TemplateContent, after: TemplateContent): string {
    const layout = (content: TemplateContent) => content.projects[0]?.viewStyle ?? 'none'
    const afterCounts = countContent(after)
    return [
        `layout ${layout(before)} → ${layout(after)}`,
        ...countContent(before).map(
            ([label, count], index) => `${label} ${count} → ${afterCounts[index]?.[1]}`,
        ),
    ].join(', ')
}

/**
 * What the backend didn't keep of the content sent, e.g. "assigned tasks sent 2, saved 1",
 * or undefined when it kept everything. It drops assignees who are not workspace members,
 * which an addition in the same edit would hide in {@link describeContentChange}.
 */
function describeDroppedContent(sent: TemplateContent, saved: TemplateContent): string | undefined {
    const savedCounts = countContent(saved)
    const dropped = countContent(sent).flatMap(([label, count], index) => {
        const kept = savedCounts[index]?.[1] ?? 0
        return kept < count ? [`${label} sent ${count}, saved ${kept}`] : []
    })
    return dropped.length > 0 ? dropped.join('; ') : undefined
}

export {
    describeContentChange,
    describeDroppedContent,
    TemplateContentSchema,
    toSdkTemplateContent,
    toToolTemplateContent,
    type ToolTemplateContent,
}
