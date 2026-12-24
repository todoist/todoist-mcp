/**
 * The calls the release-pair check makes, and the fake Todoist API that answers them. Fixtures
 * cover the variants that decide which fields a result carries: a recurring task, a long
 * description, a deadline and duration, a completed task, a workspace project, a next page.
 */
import {
    createMockFilter,
    createMockFolder,
    createMockLabel,
    createMockProject,
    createMockSection,
    createMockTemplate,
    createMockTask,
    createMockUser,
    createMockWorkspace,
    createMockWorkspaceProject,
    TEST_IDS,
    toApiPayload,
} from '../src/utils/test-helpers.js'

const USER_ID = TEST_IDS.USER_ID
const PROJECT_ID = '6cfCcrrCFg2xP94Q'
const TASK_ID = '8485093748'
const SHARED_PROJECT_ID = '6cfCcrrCFg2xP96S'
const WORKSPACE_PROJECT_ID = '6cfCcrrCFg2xP95R'
const WORKSPACE_ID = TEST_IDS.WORKSPACE_1
const TEMPLATE_ID = 'UT_28Ex1'
const RECURRING_TASK_ID = '8485093749'
// The status a call sets and Sync reports back. It must end in the future, or set-user-status
// refuses it, so it is a day from now, to the second, as the API keeps it.
const STATUS_ACTIVE_UNTIL = new Date(Math.ceil(Date.now() / 1000) * 1000 + 86_400_000)
    .toISOString()
    .replace('.000Z', 'Z')
/** A UTC date `offset` days from now, so dates the tools check against today never go stale. */
const day = (offset: number) =>
    new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
// A task the fake refuses to create, so batch failures are checked too.
const REFUSED_CONTENT = 'Refused by the fake API'

/** The API's wire format: snake_case keys at every depth, as the SDKs expect to convert. */
function toWire(payload: object): Record<string, unknown> {
    const convert = (value: unknown): unknown =>
        Array.isArray(value)
            ? value.map(convert)
            : value && typeof value === 'object' && !(value instanceof Date)
              ? Object.fromEntries(
                    Object.entries(value).map(([key, inner]) => [
                        key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
                        convert(inner),
                    ]),
                )
              : value
    return convert(toApiPayload(payload)) as Record<string, unknown>
}

const user = toWire(createMockUser({ id: USER_ID, inboxProjectId: PROJECT_ID }))

const tasks = [
    createMockTask({ id: TASK_ID, content: 'Plain task' }),
    createMockTask({
        id: RECURRING_TASK_ID,
        content: 'Water the plants',
        description: 'Twice on Sundays.',
        priority: 'p3',
        dayOrder: 1,
        due: {
            isRecurring: true,
            string: 'every day',
            date: day(0),
            datetime: null,
            timezone: null,
            lang: 'en',
        },
    }),
    createMockTask({
        id: '8485093750',
        content: 'Fix the login bug',
        description: `Steps to reproduce: ${'open the app, sign in, and watch it fail. '.repeat(50)}`,
        priority: 'p1',
        deadline: { date: day(10), lang: 'en' },
        duration: { amount: 90, unit: 'minute' },
        labels: ['work'],
    }),
].map(toWire)

const completedTasks = [
    createMockTask({
        id: '8485093751',
        content: 'Sent the report',
        checked: true,
        completedAt: new Date('2026-12-08T10:00:00Z'),
    }),
].map(toWire)

const projects = [
    createMockProject({ id: PROJECT_ID, name: 'Inbox', inboxProject: true }),
    createMockWorkspaceProject({
        id: WORKSPACE_PROJECT_ID,
        name: 'Launch',
        workspaceId: WORKSPACE_ID,
    }),
    createMockProject({ id: SHARED_PROJECT_ID, name: 'Family', isShared: true }),
].map(toWire)
const workspaces = [createMockWorkspace()].map(toWire)

const sections = [
    createMockSection({ id: '6Jf8VQXxpwv56VQ7', projectId: PROJECT_ID, name: 'Next' }),
].map(toWire)
const labels = [createMockLabel({ id: '2156154810', name: 'work' })].map(toWire)
const filters = [createMockFilter({ id: '4638878', name: 'Urgent', query: 'p1' })].map(toWire)
const folders = [createMockFolder({ id: 'f1', name: 'Clients' })].map(toWire)

const comment = {
    id: '2992679862',
    item_id: TASK_ID,
    content: 'Looks good',
    posted_at: '2026-12-09T10:00:00Z',
    posted_uid: USER_ID,
    file_attachment: null,
    uids_to_notify: null,
    is_deleted: false,
    reactions: null,
}

const activityEvents = [
    {
        id: '955333384',
        object_type: 'item',
        object_id: TASK_ID,
        event_type: 'completed',
        event_date: '2026-12-09T10:00:00Z',
        parent_project_id: PROJECT_ID,
        parent_item_id: null,
        initiator_id: USER_ID,
        extra_data: { content: 'Plain task', client: 'web' },
    },
]

const collaborators = [{ id: USER_ID, name: 'Test User', email: 'test@example.com' }]

const reminders = [
    {
        id: '6X7Vf9FRbXQ5Q5Xh',
        item_id: TASK_ID,
        type: 'absolute',
        due: {
            date: `${day(0)}T09:00:00`,
            is_recurring: false,
            string: 'Dec 10 9:00',
            lang: 'en',
            timezone: null,
        },
        notify_uid: USER_ID,
        is_deleted: false,
    },
    {
        id: '6X7Vf9FRbXQ5Q5Xj',
        item_id: TASK_ID,
        type: 'relative',
        minute_offset: 30,
        notify_uid: USER_ID,
        is_deleted: false,
    },
]
const locationReminders = [
    {
        id: '6X7Vf9FRbXQ5Q5Xk',
        item_id: TASK_ID,
        type: 'location',
        name: 'Office',
        loc_lat: '41.1579',
        loc_long: '-8.6291',
        loc_trigger: 'on_enter',
        radius: 100,
        notify_uid: USER_ID,
        is_deleted: false,
    },
]

const ASSIGNED_TASK_ID = '8485093752'
const sharedTask = toWire(
    createMockTask({
        id: ASSIGNED_TASK_ID,
        content: 'Book the venue',
        projectId: SHARED_PROJECT_ID,
    }),
)
const templates = [createMockTemplate({ id: TEMPLATE_ID })].map(toWire)

const streak = { count: 1, start: '2026-12-09', end: '2026-12-09' }
const productivityStats = {
    completed_count: 12,
    days_items: [
        { date: '2026-12-09', total_completed: 12, items: [{ id: PROJECT_ID, completed: 12 }] },
    ],
    week_items: [
        {
            from: '2026-12-03',
            to: '2026-12-09',
            total_completed: 12,
            items: [{ id: PROJECT_ID, completed: 12 }],
        },
    ],
    goals: {
        daily_goal: 5,
        weekly_goal: 25,
        current_daily_streak: streak,
        current_weekly_streak: streak,
        last_daily_streak: streak,
        last_weekly_streak: streak,
        max_daily_streak: streak,
        max_weekly_streak: streak,
        user: USER_ID,
        user_id: USER_ID,
        vacation_mode: 0,
        karma_disabled: 0,
        ignore_days: [],
    },
    karma: 1000,
    karma_trend: 'up',
    karma_last_update: 5,
    karma_graph_data: [{ date: '2026-12-09', karma_avg: 1000 }],
    karma_update_reasons: [],
    project_colors: { [PROJECT_ID]: 'berry_red' },
}
const progress = {
    project_id: WORKSPACE_PROJECT_ID,
    completed_count: 15,
    active_count: 10,
    progress_percent: 60,
}
const health = {
    status: 'ON_TRACK',
    description: 'Project is progressing well.',
    description_summary: 'On track',
    project_id: WORKSPACE_PROJECT_ID,
    updated_at: '2026-12-09T10:00:00Z',
    is_stale: false,
    update_in_progress: false,
}
const activityStats = { day_items: [{ date: '2026-12-09', total_count: 5 }], week_items: null }
const workspaceInsights = {
    project_insights: [
        {
            project_id: WORKSPACE_PROJECT_ID,
            health: { status: 'EXCELLENT', is_stale: false, update_in_progress: false },
            progress,
        },
        { project_id: '6cfCcrrCFg2xP97T', health: null, progress: null },
    ],
}

// The user as Sync sends it, which carries more than the REST user, the status included.
const syncUser = {
    // Sync leaves out the avatars a user hasn't set, where REST sends null.
    ...Object.fromEntries(Object.entries(user).filter(([, value]) => value !== null)),
    full_name: 'Test User',
    activated_user: true,
    auto_reminder: 30,
    business_account_id: null,
    daily_goal: 5,
    date_format: 0,
    days_off: [6, 7],
    feature_identifier: '713437_0123',
    features: {
        karma_disabled: false,
        restriction: 3,
        karma_vacation: false,
        dateist_lang: null,
        beta: 0,
        has_push_reminders: true,
        dateist_inline_disabled: false,
    },
    has_magic_number: false,
    has_password: true,
    image_id: null,
    inbox_project_id: PROJECT_ID,
    is_celebrations_enabled: true,
    is_premium: false,
    joinable_workspace: null,
    joined_at: '2024-01-01T00:00:00Z',
    getting_started_guide_projects: null,
    karma: 1000,
    karma_trend: 'up',
    lang: 'en',
    next_week: 1,
    premium_status: 'not_premium',
    premium_until: null,
    share_limit: 5,
    sort_order: 0,
    start_day: 1,
    start_page: 'today',
    theme_id: '0',
    time_format: 0,
    tz_info: { timezone: 'UTC', hours: 0, minutes: 0, is_dst: 0, gmt_string: '+00:00' },
    unique_prefix: 1,
    verification_status: 'verified',
    websocket_url: 'wss://example.com/ws',
    weekend_start_day: 6,
    weekly_goal: 25,
    status: {
        message: 'Heads down',
        emoji: '🎧',
        active_until: STATUS_ACTIVE_UNTIL,
        effects: {},
    },
}

const templateContent = {
    template_type: 'project',
    workspace_id: null,
    projects: [{ view_style: 'board', description: null, icon: null }],
    sections: [{ id: 's1', name: 'Week 1', description: null }],
    items: [
        { id: 't1', content: 'Plan', section_id: 's1', priority: 4 },
        { id: 't2', content: 'Details', parent_id: 't1', priority: 1 },
    ],
    notes: [],
    project_notes: [],
    project_view_options_defaults: [],
}

// Only a first page names a next one, so a tool that follows cursors stops.
const page = <T>(results: T[], nextCursor: string | null = null) => ({
    results,
    next_cursor: nextCursor,
})

/** Answers a request, or returns undefined when the fake has no route for it. */
export function apiRoutes({
    method,
    url,
    body,
}: {
    method: string
    url: URL
    body: string
}): unknown {
    const path = url.pathname.replace(/^\/api\/v1(\.\d+)?\//, '')
    const json = (): Record<string, unknown> => (body ? JSON.parse(body) : {})
    const route = `${method} ${path}`

    if (route === 'GET user') return user
    const firstPage = (results: unknown[]) =>
        page(results, url.searchParams.has('cursor') ? null : 'next-page')
    const ids = url.searchParams.get('ids')
    // Only a fixture's ID, or one the fake's Sync handed out, names an object, so a path such as
    // tasks/quick reaches no route.
    const known = (list: readonly object[], id = path.split('/')[1]) =>
        list.find((item) => (item as { id?: unknown }).id === id)
    const taskAt = (id = path.split('/')[1]) =>
        known([...tasks, sharedTask], id) ??
        (id && /^new-\d+$/.test(id) ? { ...tasks[0], id } : undefined)
    const withBody = (found: object | undefined) => found && { ...found, ...json() }
    const findTask = (id: string) => {
        const task = taskAt(id)
        if (!task) throw new Error(`no task ${id}`)
        return task
    }
    if (route === 'GET tasks' && ids) return page(ids.split(',').map(findTask))
    if (route === 'GET tasks' || route === 'GET tasks/filter') return firstPage(tasks)
    if (/^GET tasks\/completed\/by_(completion|due)_date$/.test(route))
        return { items: completedTasks, next_cursor: null }
    if (route === 'GET tasks/completed/stats') return productivityStats
    if (route === `GET tasks/${ASSIGNED_TASK_ID}`) return sharedTask
    if (/^DELETE tasks\/\w+$/.test(route) && taskAt()) return null
    if (/^GET tasks\/[\w-]+$/.test(route)) return taskAt()
    if (route === 'POST tasks') return { ...tasks[0], ...json() }
    if (/^POST tasks\/[\w-]+$/.test(route)) return withBody(taskAt())
    if (route === 'GET projects' || route === 'GET projects/archived') return page(projects)
    if (/^GET projects\/\w+\/collaborators$/.test(route)) return page(collaborators)
    if (route === 'GET projects/search') return page(projects)
    if (route === 'POST projects/move_to_workspace' || route === 'POST projects/move_to_personal') {
        return { project: { ...projects[1], id: SHARED_PROJECT_ID } }
    }
    if (/^POST projects\/\w+\/(archive|unarchive)$/.test(route))
        return { ...projects[2], is_archived: path.endsWith('/archive') }
    if (/^GET projects\/\w+\/insights\/progress$/.test(route)) return progress
    if (/^GET projects\/\w+\/insights\/health$/.test(route)) return health
    if (/^POST projects\/\w+\/insights\/health\/analyze$/.test(route)) return health
    if (/^GET projects\/\w+\/insights\/activity_stats$/.test(route)) return activityStats
    if (/^GET workspaces\/[\w-]+\/insights$/.test(route)) return workspaceInsights
    if (/^GET projects\/\w+$/.test(route)) return known(projects)
    if (route === 'POST projects') return { ...projects[2], id: '6cfCcrrCFg2xP98U', ...json() }
    if (/^POST projects\/\w+$/.test(route)) return withBody(known(projects))
    if (route === 'GET sections') return page(sections)
    if (route === 'POST sections') return { ...sections[0], ...json() }
    if (/^POST sections\/\w+$/.test(route)) return withBody(known(sections))
    if (route === 'GET labels') return firstPage(labels)
    if (route === 'GET labels/shared') return page(['work'])
    if (route === 'POST labels') return { ...labels[0], ...json() }
    if (/^POST labels\/\w+$/.test(route)) return withBody(known(labels))
    if (route === 'GET comments') return page([comment])
    if (/^GET comments\/\w+$/.test(route)) return known([comment])
    if (route === 'POST comments') return { ...comment, ...json() }
    if (/^POST comments\/\w+$/.test(route)) return withBody(known([comment]))
    if (route === 'GET activities') return page(activityEvents)
    if (route === 'GET folders') return page(folders)
    if (route === 'POST folders') return { ...folders[0], ...json() }
    if (/^POST folders\/\w+$/.test(route)) return withBody(known(folders))
    if (route === 'GET templates') return page(templates)
    if (route === 'GET templates/preview' || /^GET templates\/\w+\/preview$/.test(route))
        return templateContent
    if (/^PUT templates\/user\/\w+$/.test(route)) return { ...templates[0], ...json() }
    if (/^POST projects\/\w+\/import$/.test(route))
        return {
            status: 'ok',
            projects: [],
            sections: [],
            tasks: [toWire(createMockTask({ id: '8485093753', content: 'Pack the bags' }))],
            comments: [],
        }
    if (route === 'GET templates/url')
        return { file_name: 'Inbox.csv', file_url: 'https://example.com/Inbox.csv' }
    if (route === 'GET workspaces') return workspaces
    if (route === 'GET reminders') return page(reminders)
    if (route === 'GET location_reminders') return page(locationReminders)
    // A reminder's due comes back parsed, so the request's partial due is not echoed.
    if (route === 'POST reminders') return reminders[0]
    if (/^POST reminders\/\w+$/.test(route)) return known(reminders)
    if (route === 'POST sync') return syncAnswer(json())
    return undefined
}

const SYNC_COMMANDS = new Set([
    'filter_add',
    'filter_update',
    'item_add',
    'item_close',
    'item_uncomplete',
    'item_update',
    'section_update',
    'user_update',
])

function syncAnswer(request: Record<string, unknown>) {
    const commands = (request.commands ?? []) as Array<{
        type: string
        uuid: string
        temp_id?: string
        args?: { content?: string }
    }>
    const refused = (command: { args?: { content?: string } }) =>
        command.args?.content === REFUSED_CONTENT
    const resources: Record<string, unknown> = {
        filters,
        sections,
        user_plan_limits: { current: { max_projects: 300 }, next: null },
        user: syncUser,
        view_options: [{ view_type: 'UPCOMING', sorted_by: 'MANUAL', sort_order: 'ASC' }],
    }
    const asked = [request.resource_types ?? []]
        .flat()
        .flatMap((r) => (typeof r === 'string' && r.startsWith('[') ? JSON.parse(r) : [r]))
    // A command or resource the fake does not model would otherwise come back "ok" or empty.
    const unmodeled = [
        ...commands.map((command) => command.type).filter((type) => !SYNC_COMMANDS.has(type)),
        ...asked.filter((name) => !Object.hasOwn(resources, name)),
    ]
    if (unmodeled.length)
        throw new Error(`Sync with ${unmodeled.join(', ')}, which the fake does not model`)
    return {
        ...Object.fromEntries(asked.map((name) => [name, resources[name]])),
        sync_token: 'release-pair',
        full_sync: true,
        sync_status: Object.fromEntries(
            commands.map((command) => [
                command.uuid,
                refused(command)
                    ? {
                          error: 'Invalid argument value',
                          error_code: 20,
                          error_tag: 'INVALID_ARGUMENT_VALUE',
                          http_code: 400,
                          error_extra: {},
                      }
                    : 'ok',
            ]),
        ),
        temp_id_mapping: Object.fromEntries(
            commands
                .filter((command) => command.temp_id && !refused(command))
                .map((command, index) => [command.temp_id, `new-${index}`]),
        ),
    }
}

export type ReleasePairCase = {
    tool: string
    args: Record<string, unknown>
    /** Paths in the result that must be non-empty, so the case checks real data. */
    populated?: string | string[]
    /** What else the result must hold, as a reason when it does not. */
    check?: (result: Record<string, unknown>) => string | undefined
}

export const CASES: ReleasePairCase[] = [
    { tool: 'find-tasks', args: { projectId: PROJECT_ID }, populated: 'tasks' },
    { tool: 'find-tasks', args: { searchText: 'login' }, populated: 'tasks' },
    { tool: 'find-tasks-by-date', args: { startDate: 'today', daysCount: 7 }, populated: 'tasks' },
    {
        tool: 'find-completed-tasks',
        args: { since: day(-9), until: day(0) },
        populated: 'tasks',
    },
    { tool: 'find-projects', args: {}, populated: 'projects' },
    { tool: 'find-sections', args: { projectId: PROJECT_ID }, populated: 'sections' },
    { tool: 'find-labels', args: {}, populated: 'labels' },
    { tool: 'find-labels', args: { cursor: 'next-page' }, populated: 'labels' },
    { tool: 'find-filters', args: {}, populated: 'filters' },
    { tool: 'find-folders', args: {}, populated: 'folders' },
    { tool: 'find-comments', args: { taskId: TASK_ID }, populated: 'comments' },
    {
        tool: 'find-activity',
        args: { objectType: 'task', eventType: 'completed' },
        populated: 'events',
    },
    { tool: 'find-reminders', args: { taskId: TASK_ID }, populated: 'reminders' },
    {
        tool: 'find-project-collaborators',
        args: { projectId: SHARED_PROJECT_ID },
        populated: 'collaborators',
    },
    { tool: 'fetch-object', args: { type: 'task', id: TASK_ID } },
    {
        tool: 'add-tasks',
        args: { tasks: [{ content: 'Buy milk', projectId: PROJECT_ID }] },
        populated: 'tasks',
    },
    {
        tool: 'add-tasks',
        args: { tasks: [{ content: 'Buy bread' }, { content: REFUSED_CONTENT }] },
        populated: ['tasks', 'failures'],
        check: ({ tasks = [], failures = [] }) =>
            (tasks as unknown[]).length === 1 &&
            (failures as Array<{ item?: string }>).map((failure) => failure.item).join() ===
                REFUSED_CONTENT
                ? undefined
                : 'expected the bread task and one failure for the refused one',
    },
    {
        tool: 'update-tasks',
        args: { tasks: [{ id: TASK_ID, content: 'Buy oat milk' }] },
        populated: 'tasks',
    },
    {
        tool: 'reschedule-tasks',
        args: { tasks: [{ id: RECURRING_TASK_ID, date: day(10) }] },
        populated: 'tasks',
    },
    { tool: 'add-projects', args: { projects: [{ name: 'Garden' }] }, populated: 'projects' },
    {
        tool: 'update-projects',
        args: { projects: [{ id: PROJECT_ID, name: 'Garden plans' }] },
        populated: 'projects',
    },
    {
        tool: 'add-sections',
        args: { sections: [{ name: 'Later', projectId: PROJECT_ID }] },
        populated: 'sections',
    },
    {
        tool: 'update-sections',
        args: { sections: [{ id: '6Jf8VQXxpwv56VQ7', name: 'Soon' }] },
        populated: 'sections',
    },
    { tool: 'add-labels', args: { labels: [{ name: 'home' }] }, populated: 'labels' },
    {
        tool: 'add-comments',
        args: { comments: [{ taskId: TASK_ID, content: 'Done', notifyUsers: ['none'] }] },
        populated: 'comments',
    },
    {
        tool: 'update-comments',
        args: { comments: [{ id: '2992679862', content: 'Done!' }] },
        populated: 'comments',
    },
    {
        tool: 'add-filters',
        args: { filters: [{ name: 'Today', query: 'today' }] },
        populated: 'filters',
    },
    {
        tool: 'update-filters',
        args: { filters: [{ id: '4638878', name: 'Very urgent' }] },
        populated: 'filters',
    },
    {
        tool: 'add-reminders',
        args: {
            reminders: [{ taskId: TASK_ID, type: 'absolute', due: { date: `${day(1)}T09:00:00` } }],
        },
        populated: 'reminders',
    },
    { tool: 'complete-tasks', args: { ids: [TASK_ID] }, populated: 'completed' },
    { tool: 'uncomplete-tasks', args: { ids: [TASK_ID] }, populated: 'uncompleted' },
    { tool: 'project-management', args: { action: 'archive', projectId: SHARED_PROJECT_ID } },
    {
        tool: 'project-move',
        args: {
            action: 'move-to-workspace',
            projectId: SHARED_PROJECT_ID,
            workspaceId: WORKSPACE_ID,
        },
    },
    {
        tool: 'add-folders',
        args: { folders: [{ name: 'Partners', workspace: WORKSPACE_ID }] },
        populated: 'folders',
    },
    {
        tool: 'update-folders',
        args: { folders: [{ id: 'f1', name: 'Key clients' }] },
        populated: 'folders',
    },
    {
        tool: 'update-labels',
        args: { labels: [{ labelType: 'personal', id: '2156154810', name: 'office' }] },
        populated: 'updatedLabels',
    },
    { tool: 'get-productivity-stats', args: {} },
    { tool: 'get-project-health', args: { projectId: WORKSPACE_PROJECT_ID } },
    { tool: 'get-project-activity-stats', args: { projectId: WORKSPACE_PROJECT_ID } },
    { tool: 'analyze-project-health', args: { projectId: WORKSPACE_PROJECT_ID } },
    {
        tool: 'get-workspace-insights',
        args: { workspaceIdOrName: WORKSPACE_ID },
        populated: 'projectInsights',
    },
    { tool: 'get-overview', args: {}, populated: 'projects' },
    { tool: 'get-overview', args: { projectId: PROJECT_ID }, populated: ['tasks', 'sections'] },
    { tool: 'delete-object', args: { type: 'task', id: TASK_ID } },
    {
        tool: 'reorder-objects',
        args: { type: 'section', items: [{ id: '6Jf8VQXxpwv56VQ7', order: 1 }] },
        populated: 'affectedIds',
    },
    { tool: 'user-info', args: {} },
    { tool: 'get-user-status', args: {} },
    {
        tool: 'set-user-status',
        args: { message: 'Heads down', emoji: '🎧', activeUntil: STATUS_ACTIVE_UNTIL },
    },
    {
        tool: 'manage-assignments',
        args: { operation: 'assign', taskIds: [ASSIGNED_TASK_ID], responsibleUser: USER_ID },
        populated: 'results',
        check: ({ failed, successful }) =>
            failed === 0 && successful === 1
                ? undefined
                : `${failed} failed, ${successful} assigned`,
    },
    { tool: 'export-project', args: { projectId: PROJECT_ID, format: 'url' } },
    {
        tool: 'import-into-project',
        args: { projectId: PROJECT_ID, csvFileContent: 'TYPE,CONTENT\ntask,Pack the bags\n' },
        populated: 'tasks',
    },
    { tool: 'add-template', args: { projectId: PROJECT_ID } },
    { tool: 'find-templates', args: {}, populated: 'templates' },
    { tool: 'update-template', args: { templateId: TEMPLATE_ID, name: 'Weekly review' } },
    { tool: 'list-workspaces', args: {}, populated: 'workspaces' },
    { tool: 'search', args: { query: 'milk' }, populated: 'results' },
    { tool: 'fetch', args: { id: `task:${TASK_ID}` } },
    {
        tool: 'update-reminders',
        args: {
            reminders: [
                { id: '6X7Vf9FRbXQ5Q5Xh', type: 'absolute', due: { date: `${day(1)}T10:00:00` } },
            ],
        },
        populated: 'reminders',
    },
]

/** Tools the check cannot call, and why. Every other registered tool must have a case. */
export const NOT_CALLED: Record<string, string> = {
    'view-attachment':
        "the SDK downloads the file only from Todoist's attachment hosts, which the fake cannot stand in for",
}
