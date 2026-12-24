import { type Folder, LOCATION_TRIGGERS, REMINDER_TYPES, type Section } from '@todoist/sdk'
import { z } from 'zod'
import { ColorOutputSchema } from './colors.js'
import { PrioritySchema } from './priorities.js'

/**
 * Schema for a mapped task object returned by tools
 */
const TaskSchema = z.object({
    id: z.string().describe('Task ID.'),
    content: z.string().describe('Task title.'),
    description: z.string().optional().describe('Full task notes.'),
    dueDate: z.string().optional().describe('ISO 8601.'),
    recurring: z
        .union([z.literal(false), z.string()])
        .optional()
        .describe('False or absent when not recurring, otherwise the recurrence string.'),
    deadlineDate: z.string().optional().describe('ISO 8601.'),
    priority: PrioritySchema.describe('p1 is highest, p4 lowest.'),
    projectId: z.string().describe('Containing project ID.'),
    sectionId: z.string().optional().describe('Containing section ID.'),
    parentId: z.string().optional().describe('Parent task ID.'),
    // Declared, but no tool returns it. Clients reject a result with a field missing from their
    // copy of this schema, which can be an hour old, so the published release has to have it first.
    dayOrder: z.number().optional().describe('Manual Today order, ascending; absent if unset.'),
    labels: z.array(z.string()).optional().describe('Label names.'),
    duration: z.string().optional().describe('e.g. "2h30m", or "3d" for a day-based duration.'),
    responsibleUid: z.string().optional().describe('Assignee ID.'),
    isUncompletable: z.boolean().optional().describe('An organizational header, not a real task.'),
    assignedByUid: z.string().optional().describe('ID of the user who assigned it.'),
    isDeleted: z.boolean().optional().describe('True when deleted; absent otherwise.'),
    checked: z.boolean().optional().describe('Whether the task is completed; absent means not.'),
    completedAt: z.string().optional().describe('ISO 8601.'),
    addedAt: z.string().optional().describe('ISO 8601.'),
})

/** A task in a list result, where a long description is replaced by a preview. */
const ListedTaskSchema = TaskSchema.extend({
    descriptionPreview: z
        .string()
        .optional()
        .describe('In place of a long description: its start, link URLs removed.'),
})

/**
 * Schema for a mapped project object returned by tools
 */
const ProjectSchema = z.object({
    id: z.string().describe('Project ID.'),
    name: z.string().describe('Project title.'),
    description: z.string().describe('Empty string when none.'),
    color: ColorOutputSchema,
    icon: z.string().optional().describe('Project icon.'),
    isFavorite: z.boolean().describe('In Favorites.'),
    isShared: z.boolean().describe('Shared with others.'),
    parentId: z.string().optional().describe('Parent project ID.'),
    inboxProject: z.boolean().describe('True for the Inbox.'),
    viewStyle: z.string().describe('list, board, calendar or table.'),
    workspaceId: z.string().optional().describe('Undefined for personal projects.'),
    folderId: z.string().optional().describe('Workspace projects only.'),
    childOrder: z.number().describe('Ordering index among siblings.'),
    isArchived: z.boolean().describe('In the archive.'),
})

/**
 * Schema for a section object returned by tools
 */
const SectionSchema = z.object({
    id: z.string().describe('Section ID.'),
    name: z.string().describe('Section heading.'),
    sectionOrder: z.number().describe('Ordering index within the project.'),
    description: z.string().optional().describe('Supports Markdown.'),
})

type SectionSummary = z.infer<typeof SectionSchema>

/**
 * Strip an SDK Section down to the fields declared in SectionSchema. Keeps tool
 * responses aligned with the schema. The output schema uses an optional string
 * (Gemini-compatible), so the read's `string | null` description maps `null` to
 * `undefined`.
 */
function toSectionSummary({ id, name, sectionOrder, description }: Section): SectionSummary {
    return { id, name, sectionOrder, description: description ?? undefined }
}

/**
 * Schema for a workspace folder returned by tools
 */
const FolderSchema = z.object({
    id: z.string().describe('Folder ID.'),
    name: z.string().describe('Folder name.'),
    workspaceId: z.string().describe('Owning workspace ID.'),
})

type FolderSummary = z.infer<typeof FolderSchema>

/** Strip an SDK Folder down to the fields declared in FolderSchema. */
function toFolderSummary({ id, name, workspaceId }: Folder): FolderSummary {
    return { id, name, workspaceId }
}

/**
 * Schema for a file attachment in a comment
 */
const AttachmentSchema = z.object({
    resourceType: z.string().describe('file, url, image, etc.'),
    fileName: z.string().optional().describe('Original filename.'),
    fileSize: z.number().optional().describe('Bytes.'),
    fileType: z.string().optional().describe('MIME type.'),
    fileUrl: z.string().optional().describe('Attachment URL.'),
    fileDuration: z.number().optional().describe('Milliseconds, for audio/video.'),
    uploadState: z.enum(['pending', 'completed']).optional().describe('Upload progress.'),
    url: z.string().optional().describe('For link/url resource types.'),
    title: z.string().optional().describe('For link/url resource types.'),
    image: z.string().optional().describe('For image resource types.'),
    imageWidth: z.number().optional().describe('Pixels.'),
    imageHeight: z.number().optional().describe('Pixels.'),
})

/**
 * Schema for a comment object returned by tools
 */
const CommentSchema = z.object({
    id: z.string().describe('Comment ID.'),
    taskId: z.string().optional().describe('For task comments.'),
    projectId: z.string().optional().describe('For project comments.'),
    content: z.string().describe('Comment text.'),
    postedAt: z.string().describe('ISO 8601.'),
    postedUid: z.string().optional().describe('Author ID.'),
    notifiedUserIds: z
        .array(z.string())
        .optional()
        .describe('Users notified about this comment. Absent when nobody was notified.'),
    fileAttachment: AttachmentSchema.optional().describe('Attached file or link.'),
})

/**
 * Schema for an activity event object returned by tools
 */
const ActivityEventSchema = z.object({
    id: z.string().optional().describe('Event ID.'),
    objectType: z.string().describe('task, project, etc.'),
    objectId: z.string().describe('Affected object ID.'),
    eventType: z.string().describe('added, updated, deleted, completed, etc.'),
    eventDate: z.string().describe('ISO 8601.'),
    parentProjectId: z.string().optional().describe('Containing project ID.'),
    parentItemId: z.string().optional().describe('Containing task ID.'),
    initiatorId: z.string().optional().describe('User who initiated the event.'),
    extraData: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('Varies by event. Task priorities are p1 (highest) to p4 (lowest).'),
})

/**
 * Schema for a user/collaborator object returned by tools
 */
const CollaboratorSchema = z.object({
    id: z.string().describe('Todoist user ID.'),
    name: z.string().describe('Display name.'),
    email: z.string().optional().describe('Absent when the client hides emails.'),
})

/**
 * Schema for a label object returned by tools
 */
const LabelSchema = z.object({
    id: z.string().describe('Label ID.'),
    name: z.string().describe('Name used on tasks.'),
    color: ColorOutputSchema,
    order: z.number().optional().catch(undefined).describe('Display order.'),
    isFavorite: z.boolean().describe('In Favorites.'),
})

/**
 * Schema for a reminder due date
 */
const ReminderDueSchema = z.object({
    isRecurring: z.boolean().describe('Whether it repeats.'),
    string: z.string().describe('Human-readable due string.'),
    date: z.string().describe('ISO 8601.'),
    datetime: z.string().optional().describe('ISO 8601.'),
    timezone: z.string().optional().describe('Time zone for the reminder.'),
})

/**
 * Schema for a mapped reminder object returned by tools
 */
const ReminderSchema = z.object({
    id: z.string().describe('Reminder ID.'),
    taskId: z.string().describe('Task to remind about.'),
    type: z.enum(REMINDER_TYPES).describe('What triggers the reminder.'),
    notifyUid: z.string().optional().describe('User ID the reminder notifies.'),
    minuteOffset: z.number().optional().describe('Minutes before due. Relative reminders only.'),
    due: ReminderDueSchema.optional().describe('Absolute, and sometimes relative, reminders.'),
    name: z.string().optional().describe('Location name. Location reminders only.'),
    locLat: z.string().optional().describe('Location reminders only.'),
    locLong: z.string().optional().describe('Location reminders only.'),
    locTrigger: z.enum(LOCATION_TRIGGERS).optional().describe('Location reminders only.'),
    radius: z.number().optional().describe('Geofence radius in metres. Location reminders only.'),
    isUrgent: z.boolean().optional().describe('Relative and absolute reminders only.'),
})

/**
 * Schema for batch operation failure
 */
const FailureSchema = z.object({
    item: z.string().describe('Usually the ID of the item that failed.'),
    error: z.string().describe('Reason for failure.'),
    code: z.string().optional().describe('Error code.'),
    retryAfterSeconds: z
        .number()
        .nonnegative()
        .optional()
        .describe('Seconds to wait before retrying.'),
})

// Keep accepting the list length sent by older servers.
const ResultCountSchema = z.number().optional().describe('Legacy count of primary results.')
const AppliedFiltersSchema = z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Filters used for this search.')
const LegacyFiltersSchema = AppliedFiltersSchema.describe('Search filters in older responses.')

const PageFields = {
    nextCursor: z.string().optional().describe('Cursor for the next page.'),
    totalCount: ResultCountSchema,
    hasMore: z.boolean().describe('Another page is available.'),
}

const CreationCounts = {
    totalRequested: z.number().describe('Items submitted.'),
    successCount: z.number().describe('Items created.'),
    failureCount: z.number().describe('Items that failed.'),
}

const UpdateCountsSchema = z
    .object({
        updateCount: z.number().describe('Items updated.'),
        failureCount: z.number().describe('Items that failed.'),
    })
    .describe('Update results by outcome.')

/**
 * Warnings and caveats a model must act on, such as a gap in what a result covers or a write that
 * did not land as asked. Leave it out when there is nothing to say.
 */
const NotesSchema = z.array(z.string()).optional().describe('Warnings and caveats to act on.')

/** Where a template comes from, for the tools that return templates. */
const TemplateOriginFields = {
    source: z
        .enum(['todoist', 'user'])
        .describe('todoist for gallery templates, user for saved ones.'),
    workspaceId: z.string().optional().describe('Absent for personal and gallery templates.'),
}

export {
    ActivityEventSchema,
    AppliedFiltersSchema,
    CollaboratorSchema,
    CommentSchema,
    CreationCounts,
    FailureSchema,
    FolderSchema,
    type FolderSummary,
    LabelSchema,
    LegacyFiltersSchema,
    ListedTaskSchema,
    NotesSchema,
    PageFields,
    ProjectSchema,
    ReminderSchema,
    ResultCountSchema,
    SectionSchema,
    type SectionSummary,
    TaskSchema,
    toFolderSummary,
    TemplateOriginFields,
    toSectionSummary,
    UpdateCountsSchema,
}
