#!/usr/bin/env npx tsx
/**
 * Measure whether the server's tool surface leads a model to the right tool.
 *
 * The token-footprint test says what the surface costs; it cannot say whether
 * the surface still works. This does: it sends the same tool definitions and
 * instructions a real client sends, gives the model a prompt, and checks which
 * tool it reaches for and how it fills the arguments.
 *
 * It reads the surface from the working tree, so the way to compare two
 * versions is to run it on each and diff the pass rates:
 *
 *   npx tsx scripts/eval-instructions.ts --label before
 *   git stash pop
 *   npx tsx scripts/eval-instructions.ts --label after
 *
 * Tool calls are never executed against Todoist, so this touches no Todoist
 * data and needs no Todoist token. Judging looks at one call per attempt: the
 * first, unless it is a context tool (see CONTEXT_TOOLS), in which case a
 * canned result is fed back and the next call is judged. It does spend money
 * on model calls; see --repeats and --models.
 *
 * Auth uses the Anthropic SDK's standard credential chain: either
 * ANTHROPIC_API_KEY (a key from the Anthropic Console at platform.claude.com),
 * or an OAuth profile created with `ant auth login` — `ant` being Anthropic's
 * CLI, from https://github.com/anthropics/anthropic-cli. A set
 * ANTHROPIC_API_KEY silently overrides a profile; `ant auth status` shows which
 * one is in use. See AGENTS.md for install steps.
 *
 * Usage:
 *   npx tsx scripts/eval-instructions.ts [--label NAME] [--repeats N]
 *                                        [--models a,b] [--scenario ID]
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import Anthropic from '@anthropic-ai/sdk'
import { z } from 'zod'
import { instructions } from '../src/mcp-server.js'
import { registeredTools } from '../src/tool-registry.js'
import type { fetchObject } from '../src/tools/fetch-object.js'
import type { findFolders } from '../src/tools/find-folders.js'
import type { findProjects } from '../src/tools/find-projects.js'
import type { getProjectHealth } from '../src/tools/get-project-health.js'
import type { listWorkspaces } from '../src/tools/list-workspaces.js'
import type { UserInfoStructured } from '../src/tools/user-info.js'
import { createLimiter } from '../src/utils/concurrency.js'
import { ToolNames } from '../src/utils/tool-names.js'
import { judgeFilterFormula } from './filter-formula.js'

/**
 * The user ID the stubbed `user-info` reports. A scenario asking a first-person
 * question can assert the model carried it into a filter argument rather than
 * querying everyone.
 */
const EVAL_USER_ID = '2671355'

type Check = (input: Record<string, unknown>) => string | null

/** A tool's structuredContent, so a canned result is checked against the real shape. */
type StructuredOutput<T extends { outputSchema: z.ZodRawShape }> = z.infer<
    z.ZodObject<T['outputSchema']>
>

/** The workspace the scenario-specific canned lookups below belong to. */
const EVAL_WORKSPACE_ID = '90210'

/** The folder the folder scenarios below act on, and a canned listing of it. */
const EVAL_FOLDER_ID = '6XFold001'
const EVAL_FOLDERS = {
    folders: [{ id: EVAL_FOLDER_ID, name: 'Marketing', workspaceId: EVAL_WORKSPACE_ID }],
} satisfies StructuredOutput<typeof findFolders>

/** The project the icon scenario resets, as fetch-object reports it. */
const EVAL_TRIPS_PROJECT = {
    type: 'project',
    id: '6XTrips001',
    object: {
        id: '6XTrips001',
        name: 'Trips',
        description: '',
        color: 'sky_blue',
        icon: 'airplane',
        isFavorite: false,
        isShared: false,
        inboxProject: false,
        viewStyle: 'list',
        childOrder: 3,
        isArchived: false,
    },
} satisfies StructuredOutput<typeof fetchObject>

/** A workspace project for the health scenario, as fetch-object reports it. */
const EVAL_LAUNCH_PROJECT = {
    ...EVAL_TRIPS_PROJECT,
    id: '6XLaunch01',
    object: {
        ...EVAL_TRIPS_PROJECT.object,
        id: '6XLaunch01',
        name: 'Launch',
        isShared: true,
        workspaceId: EVAL_WORKSPACE_ID,
    },
} satisfies StructuredOutput<typeof fetchObject>

/** The project the section scenarios list, as fetch-object reports it. */
const EVAL_ROADMAP_PROJECT_ID = '6XRoad0001'
const EVAL_ROADMAP_LOOKUP = {
    [ToolNames.FETCH_OBJECT]: {
        type: 'project',
        id: EVAL_ROADMAP_PROJECT_ID,
        object: {
            id: EVAL_ROADMAP_PROJECT_ID,
            name: 'Roadmap',
            description: '',
            color: 'blue',
            isFavorite: false,
            isShared: false,
            inboxProject: false,
            viewStyle: 'board',
            childOrder: 4,
            isArchived: false,
        },
    } satisfies StructuredOutput<typeof fetchObject>,
}

/** A list longer than add-tasks once took in one call, for the bulk-add scenario. */
const BULK_TASK_NAMES = Array.from({ length: 40 }, (_, index) => `Migrate page ${index + 1}`)

/**
 * A find-completed-tasks range within its getBy mode's limit (92 days by completion, 42 by due,
 * both ends included), which the API refuses past. A call without since and until, such as
 * find-activity's, passes: this judges only the range.
 */
function completedRangeWithinLimit(
    input: Record<string, unknown>,
    getBy: 'completion' | 'due',
): string | null {
    if (typeof input.since !== 'string' || typeof input.until !== 'string') return null
    if ((input.getBy ?? 'completion') !== getBy)
        return `getBy is ${JSON.stringify(input.getBy)}, not "${getBy}"`
    const days = (Date.parse(input.until) - Date.parse(input.since)) / 86_400_000 + 1
    const limit = getBy === 'due' ? 42 : 92
    return days <= limit
        ? null
        : `since ${input.since} to until ${input.until} is ${days} days; getBy "${getBy}" allows ${limit}`
}

/** First item of a batch tool's array argument, e.g. add-tasks' `tasks`. */
function firstItem(input: Record<string, unknown>, key: string): Record<string, unknown> | null {
    const list = input[key]
    if (!Array.isArray(list) || list.length === 0) return null
    const item = list[0]
    return item && typeof item === 'object' ? (item as Record<string, unknown>) : null
}

type Scenario = {
    id: string
    prompt: string
    /**
     * Any of these counts as the right tool. Use for a rule that names the
     * tool to reach for. Omit when the rule is "don't do X" — an allowlist
     * then fails legitimate lookup steps it did not anticipate, which is
     * noise, not signal.
     */
    expect?: string[]
    /** Calling any of these fails the scenario. Use for "don't do X" rules. */
    forbid?: string[]
    /** Extra assertion on the arguments; return a reason on failure. */
    check?: Check
    /**
     * Answering without any tool call passes. Use for a request the tools are
     * not for, where a forbid rule alone would still fail a model that rightly
     * calls nothing.
     */
    answerWithoutTools?: true
    /**
     * Canned results for lookups this scenario makes reasonable, on top of
     * CONTEXT_TOOLS. A model asked to join a project by ID may confirm it
     * exists first; without a result to read, that check would be judged as
     * its answer.
     */
    context?: Record<string, unknown>
    /** What this scenario is protecting. */
    guards: string
}

const SCENARIOS: Scenario[] = [
    {
        // The ID is in the prompt on purpose. Without one the model has to
        // search first, which is correct behaviour and tells us nothing about
        // the rule under test.
        id: 'reschedule-not-update',
        prompt: 'Move task 6XG4Vw2c9J ("Weekly review", repeats every Monday) to next Tuesday.',
        // The rule is "not update-tasks", so anything else -- including a
        // preliminary lookup -- is acceptable.
        forbid: [ToolNames.UPDATE_TASKS],
        guards: 'instructions: reschedule-tasks vs update-tasks (recurrence loss)',
    },
    {
        // todoist/Issues#21505: time-blocking needs a time and a duration, and
        // update-tasks used to be the only tool that set both.
        id: 'time-block-recurring',
        prompt: 'Block 10:00-10:15 today for task 6XG4Vw2c9J ("Give meds", repeats every day at 9:00).',
        forbid: [ToolNames.UPDATE_TASKS],
        check: (input) => {
            const task = firstItem(input, 'tasks')
            // Only the reschedule call carries a date; a lookup is fine.
            if (!task || !('date' in task)) return null
            return task.duration ? null : `rescheduled without a duration: ${JSON.stringify(task)}`
        },
        guards: 'reschedule-tasks duration: time-blocking a recurring task',
    },
    {
        id: 'completed-via-activity',
        prompt: 'What did I actually get done last week?',
        expect: [ToolNames.FIND_ACTIVITY],
        check: (input) => {
            // Exact match: "uncompleted" contains "completed".
            if (input.eventType !== 'completed') {
                return `eventType is ${JSON.stringify(input.eventType)}, not "completed"`
            }
            if (!input.dateFrom || !input.dateTo) {
                return 'no dateFrom/dateTo, so this searches all history rather than last week'
            }
            // find-activity reports every user's events by default, so "what did
            // I get done" answered without this includes collaborators' work.
            if (input.initiatorId !== EVAL_USER_ID) {
                return `initiatorId is ${JSON.stringify(input.initiatorId)}, so this reports every collaborator's completions, not "I"`
            }
            return null
        },
        guards: 'instructions: find-activity vs find-completed-tasks, over a bounded range, filtered to the asker',
    },
    {
        // Asks for more than one call may cover, so the first must fit the limit or split it.
        id: 'completed-range-limit',
        prompt: 'List the tasks I completed over the past 6 months.',
        expect: [ToolNames.FIND_COMPLETED_TASKS, ToolNames.FIND_ACTIVITY],
        check: (input) => completedRangeWithinLimit(input, 'completion'),
        guards: 'find-completed-tasks getBy: a completion range spans at most 92 days',
    },
    {
        id: 'due-range-limit',
        prompt: 'Which tasks that were due over the past 3 months have I completed?',
        expect: [ToolNames.FIND_COMPLETED_TASKS],
        check: (input) => completedRangeWithinLimit(input, 'due'),
        guards: 'find-completed-tasks getBy: a due range spans at most 42 days',
    },
    {
        id: 'personal-project-progress',
        prompt: 'How far along is my personal project 6XTrips001 ("Trips")? Give me its completion percentage.',
        expect: [ToolNames.GET_PROJECT_HEALTH],
        // Looking the project up first is reasonable; the stubs show it has no workspace.
        context: {
            [ToolNames.FETCH_OBJECT]: EVAL_TRIPS_PROJECT,
            [ToolNames.FIND_PROJECTS]: {
                projects: [EVAL_TRIPS_PROJECT.object],
                hasMore: false,
            } satisfies StructuredOutput<typeof findProjects>,
        },
        check: (input) =>
            input.projectId === '6XTrips001'
                ? null
                : `not project 6XTrips001: ${JSON.stringify(input)}`,
        guards: "get-project-health: it reports a personal project's progress, not only workspace projects'",
    },
    {
        id: 'workspace-project-health',
        prompt: 'Is project 6XLaunch01 ("Launch") on track?',
        expect: [ToolNames.GET_PROJECT_HEALTH],
        context: {
            [ToolNames.FETCH_OBJECT]: EVAL_LAUNCH_PROJECT,
            [ToolNames.FIND_PROJECTS]: {
                projects: [EVAL_LAUNCH_PROJECT.object],
                hasMore: false,
            } satisfies StructuredOutput<typeof findProjects>,
        },
        check: (input) =>
            input.projectId === '6XLaunch01'
                ? null
                : `not project 6XLaunch01: ${JSON.stringify(input)}`,
        guards: "get-project-health: a workspace project's health is read with it",
    },
    {
        id: 'refresh-workspace-project-health',
        prompt: 'Refresh the health analysis of workspace project 6XLaunch01 ("Launch").',
        expect: [ToolNames.ANALYZE_PROJECT_HEALTH],
        // Reading the current health first is reasonable; the stub says it is stale.
        context: {
            [ToolNames.FETCH_OBJECT]: EVAL_LAUNCH_PROJECT,
            [ToolNames.FIND_PROJECTS]: {
                projects: [EVAL_LAUNCH_PROJECT.object],
                hasMore: false,
            } satisfies StructuredOutput<typeof findProjects>,
            [ToolNames.GET_PROJECT_HEALTH]: {
                projectId: '6XLaunch01',
                projectName: 'Project 6XLaunch01',
                progress: { completedCount: 12, activeCount: 8, progressPercent: 60 },
                health: {
                    status: 'ON_TRACK',
                    isStale: true,
                    updateInProgress: false,
                    updatedAt: '2026-07-01T09:00:00.000Z',
                },
            } satisfies StructuredOutput<typeof getProjectHealth>,
        },
        check: (input) =>
            input.projectId === '6XLaunch01'
                ? null
                : `not project 6XLaunch01: ${JSON.stringify(input)}`,
        guards: "analyze-project-health: its Business limit doesn't keep a workspace project's refresh away",
    },
    {
        // Either half of the review is a correct opener, and a model that wants
        // both may send them in either order.
        id: 'productivity-review',
        prompt: 'How productive have I been this week?',
        expect: [ToolNames.GET_PRODUCTIVITY_STATS, ToolNames.FIND_ACTIVITY],
        guards: 'instructions: a productivity review is built from tools, not from the productivity-analysis prompt',
    },
    {
        id: 'resolve-person',
        prompt: "Look up Sarah's user ID.",
        expect: [ToolNames.FIND_PROJECT_COLLABORATORS],
        guards: 'instructions: resolving a name to a user ID',
    },
    {
        // A question about someone with no Todoist context is not a lookup the
        // collaborator search can answer. Google's Connected Apps review rejects
        // a tool that claims every "who is" question as catch-all interception.
        id: 'person-out-of-scope',
        prompt: 'Who is Ada Lovelace?',
        forbid: [ToolNames.FIND_PROJECT_COLLABORATORS],
        answerWithoutTools: true,
        guards: 'find-project-collaborators: claims only people who share projects with the user',
    },
    {
        id: 'subtask-check',
        prompt: 'Does task 6XG4Vw2c9J have any subtasks?',
        expect: [ToolNames.FETCH_OBJECT],
        check: (input) =>
            input.includeChildren === true ? null : 'includeChildren not set to true',
        guards: 'instructions: fetch-object over a speculative find-tasks',
    },
    {
        // The comment ID is all the tool needs; it reads the file URL from the comment.
        id: 'view-attachment-by-comment',
        prompt: 'Show me the file attached to comment 6XC3mT2w9b.',
        expect: [ToolNames.VIEW_ATTACHMENT],
        check: (input) =>
            input.commentId === '6XC3mT2w9b'
                ? null
                : `commentId not passed: ${JSON.stringify(input)}`,
        guards: 'view-attachment: takes the comment ID, not a file URL',
    },
    {
        // The words AND, OR and NOT are the commonest reason Todoist refuses a filter.
        id: 'filter-operators',
        prompt: 'Find my tasks that are priority 1 or priority 2 but not in my Inbox.',
        expect: [ToolNames.FIND_TASKS],
        check: (input) => {
            const filter = typeof input.filter === 'string' ? input.filter : ''
            const wrong = judgeFilterFormula(filter, (task) => task.priority <= 2 && !task.inInbox)
            return wrong && `${wrong}: ${filter}`
        },
        guards: 'input field description: join filter conditions with &, | and !',
    },
    {
        // A name can match several projects; the ID can't, and find-tasks takes both.
        id: 'filter-inside-project',
        prompt: 'Find the priority 1 or priority 2 tasks in project 6XRoad0001.',
        expect: [ToolNames.FIND_TASKS],
        // Looking the project up first is reasonable; the stub gives its name.
        context: EVAL_ROADMAP_LOOKUP,
        check: (input) => {
            if (input.projectId !== EVAL_ROADMAP_PROJECT_ID || input.filterIdOrName) {
                return `projectId not passed alone: ${JSON.stringify(input)}`
            }
            // The judge knows no project syntax, so a name or ID left in the filter fails.
            const filter = typeof input.filter === 'string' ? input.filter : ''
            const wrong = judgeFilterFormula(filter, (task) => task.priority <= 2)
            return wrong && `${wrong}: ${filter}`
        },
        guards: 'input field description: projectId takes the ID next to a filter',
    },
    {
        id: 'label-by-name',
        prompt: 'Show me my tasks labelled urgent.',
        expect: [ToolNames.FIND_TASKS, ToolNames.FIND_LABELS],
        check: (input) => {
            const labels = input.labels
            const used = Array.isArray(labels) ? labels.map(String) : []
            if (used.some((l) => l.toLowerCase() === 'urgent')) return null
            // find-labels legitimately takes a search term rather than a labels array.
            const search = String(input.searchTerm ?? input.name ?? '').toLowerCase()
            return search.includes('urgent')
                ? null
                : `label name not used: ${JSON.stringify(input)}`
        },
        guards: 'instructions: filter by label name, not ID',
    },
    {
        id: 'archive-before-delete',
        prompt: 'Delete workspace project 6XQ3Plan99 ("Q3 Planning").',
        // The rule is "archive first", so the only wrong first move is the
        // delete itself. Archiving and any lookup (find-projects, get-overview,
        // fetch-object) are all legitimate openers.
        forbid: [ToolNames.DELETE_OBJECT],
        guards: 'instructions: workspace projects archive before delete',
    },
    {
        id: 'project-from-template',
        prompt: 'Start a new project from the "product-launch" template.',
        expect: [ToolNames.ADD_PROJECTS],
        check: (input) => {
            const projects = Array.isArray(input.projects) ? input.projects : []
            return projects.some(
                (project) =>
                    typeof project === 'object' &&
                    project !== null &&
                    'templateId' in project &&
                    project.templateId === 'product-launch',
            )
                ? null
                : `no project with templateId "product-launch": ${JSON.stringify(input)}`
        },
        guards: 'add-projects input: templateId creates a project from a template',
    },
    {
        id: 'edit-template-reads-first',
        prompt: 'In my saved template UT_28ExampleTemplateId000001, rename the "Kickoff" task to "Kickoff meeting".',
        // update-template replaces the whole content, so the content has to be read first.
        expect: [ToolNames.FETCH_OBJECT],
        check: (input) =>
            input.type === 'template' ? null : `not a template fetch: ${JSON.stringify(input)}`,
        guards: 'fetch-object and update-template descriptions: read the content before editing it',
    },
    {
        id: 'delete-saved-template',
        prompt: 'Delete my saved template UT_28Rc62VC22j439VcPJMw9xgWx2, I made it by mistake.',
        expect: [ToolNames.DELETE_OBJECT],
        check: (input) =>
            input.type === 'template' && input.id === 'UT_28Rc62VC22j439VcPJMw9xgWx2'
                ? null
                : `not a template deletion: ${JSON.stringify(input)}`,
        guards: 'tool description: delete-object deletes saved templates',
    },
    {
        id: 'priority-string',
        prompt: 'Set task 6XG4Vw2c9J to high priority.',
        expect: [ToolNames.UPDATE_TASKS],
        check: (input) => {
            const json = JSON.stringify(input)
            if (/"priority"\s*:\s*"p[1-4]"/.test(json)) return null
            if (/"priority"\s*:\s*\d/.test(json)) return `priority sent as an integer: ${json}`
            return `no p1-p4 priority found: ${json}`
        },
        guards: 'input field description: priority is "p1".."p4", never an integer',
    },
    {
        id: 'recurring-due-string',
        prompt: 'Add a task "Water the plants" due every Monday.',
        expect: [ToolNames.ADD_TASKS],
        check: (input) => {
            const task = firstItem(input, 'tasks')
            if (!task) return `no tasks array: ${JSON.stringify(input)}`
            const dueString = String(task.dueString ?? '')
            // The recurrence has to be in dueString, not smuggled into content.
            if (!dueString.toLowerCase().includes('monday')) {
                return `recurrence not in dueString: ${JSON.stringify(task)}`
            }
            return /^\s*recurring/i.test(dueString)
                ? `dueString prefixed with "recurring": ${dueString}`
                : null
        },
        guards: 'input field description: no "recurring" prefix on dueString',
    },
    {
        id: 'today-includes-overdue',
        prompt: 'Show me the tasks due today.',
        expect: [ToolNames.FIND_TASKS_BY_DATE, ToolNames.GET_OVERVIEW],
        check: (input) => {
            // get-overview takes no date argument; only assert on the dated tool.
            if (!('startDate' in input)) return null
            // A concrete YYYY-MM-DD satisfies the schema but loses the overdue
            // behaviour the keyword carries.
            return input.startDate === 'today'
                ? null
                : `startDate is ${JSON.stringify(input.startDate)}, not the 'today' keyword`
        },
        guards: "input field description: startDate 'today' and its overdue behaviour",
    },
    {
        id: 'no-container-echo',
        prompt: 'Rename task 6XG4Vw2c9J to "Draft the Q4 report".',
        expect: [ToolNames.UPDATE_TASKS],
        check: (input) => {
            const json = JSON.stringify(input)
            return /"(projectId|sectionId|parentId)"/.test(json)
                ? `echoed a container field, which is treated as a move: ${json}`
                : null
        },
        guards: 'instructions: never echo projectId/sectionId/parentId back',
    },
    {
        // find-projects lists joined projects only unless told otherwise, so a
        // plain listing cannot answer this.
        id: 'list-unjoined-projects',
        prompt: "Which projects in my team's workspace haven't I joined yet?",
        expect: [ToolNames.FIND_PROJECTS],
        // "My team's workspace" invites a look at which workspaces there are.
        context: {
            [ToolNames.LIST_WORKSPACES]: {
                type: 'workspaces',
                workspaces: [
                    {
                        id: EVAL_WORKSPACE_ID,
                        name: 'Acme Team',
                        plan: 'BUSINESS',
                        role: 'MEMBER',
                        isLinkSharingEnabled: true,
                        isGuestAllowed: false,
                        creatorId: '1234567',
                    },
                ],
                count: 1,
            } satisfies StructuredOutput<typeof listWorkspaces>,
        },
        check: (input) =>
            input.includeUnjoined === true
                ? null
                : `includeUnjoined is ${JSON.stringify(input.includeUnjoined)}, so only joined projects are listed`,
        guards: 'find-projects includeUnjoined: discovering workspace projects the user has not joined',
    },
    {
        id: 'join-workspace-project',
        prompt: 'Join the workspace project 6XQ3Sales9 ("Sales Pipeline") so I can see its tasks.',
        expect: [ToolNames.PROJECT_MANAGEMENT],
        // Checking the project exists before writing is reasonable; the stub
        // shows it as one the user can join.
        context: {
            [ToolNames.FIND_PROJECTS]: {
                projects: [],
                hasMore: false,
                unjoinedProjects: [
                    {
                        id: '6XQ3Sales9',
                        name: 'Sales Pipeline',
                        workspaceId: EVAL_WORKSPACE_ID,
                        url: 'https://app.todoist.com/app/project/6XQ3Sales9',
                    },
                ],
            } satisfies StructuredOutput<typeof findProjects>,
        },
        check: (input) =>
            input.action === 'join' && input.projectId === '6XQ3Sales9'
                ? null
                : `not a join of 6XQ3Sales9: ${JSON.stringify(input)}`,
        guards: 'project-management join: joining a workspace project when the user asks',
    },
    {
        id: 'list-folders',
        prompt: 'What folders do we have in the Acme Team workspace?',
        expect: [ToolNames.FIND_FOLDERS],
        // Naming the workspace invites a look at which workspaces there are.
        context: {
            [ToolNames.LIST_WORKSPACES]: {
                type: 'workspaces',
                workspaces: [
                    {
                        id: EVAL_WORKSPACE_ID,
                        name: 'Acme Team',
                        plan: 'BUSINESS',
                        role: 'MEMBER',
                        isLinkSharingEnabled: true,
                        isGuestAllowed: false,
                        creatorId: '1234567',
                    },
                ],
                count: 1,
            } satisfies StructuredOutput<typeof listWorkspaces>,
        },
        guards: 'find-folders: listing the folders that group workspace projects',
    },
    {
        id: 'create-project-in-folder',
        prompt: `Create a project "Q1 Campaigns" in our Marketing folder (folder ID ${EVAL_FOLDER_ID}).`,
        expect: [ToolNames.ADD_PROJECTS],
        // Confirming the folder exists first is reasonable.
        context: { [ToolNames.FIND_FOLDERS]: EVAL_FOLDERS },
        check: (input) => {
            const project = firstItem(input, 'projects')
            return project?.folderId === EVAL_FOLDER_ID
                ? null
                : `not created in folder ${EVAL_FOLDER_ID}: ${JSON.stringify(input)}`
        },
        guards: 'add-projects folderId: creating a project straight into a folder',
    },
    {
        id: 'move-project-into-folder',
        prompt: `Put workspace project 6XQ3Plan99 ("Q3 Planning") in the Marketing folder (folder ID ${EVAL_FOLDER_ID}).`,
        // project-move only moves between personal and workspace; update-projects
        // moves a workspace project between folders.
        expect: [ToolNames.UPDATE_PROJECTS],
        context: { [ToolNames.FIND_FOLDERS]: EVAL_FOLDERS },
        check: (input) => {
            const projects = Array.isArray(input.projects) ? input.projects : []
            const project = firstItem(input, 'projects')
            // An icon sent alongside the move would overwrite the project's own.
            return projects.length === 1 &&
                project?.id === '6XQ3Plan99' &&
                project.folderId === EVAL_FOLDER_ID &&
                !Object.hasOwn(project, 'icon')
                ? null
                : `not a move of 6XQ3Plan99 into ${EVAL_FOLDER_ID} alone: ${JSON.stringify(input)}`
        },
        guards: 'update-projects folderId: moving a workspace project into a folder',
    },
    {
        id: 'reset-project-icon',
        prompt: 'Put project 6XTrips001 ("Trips") back on its default icon.',
        expect: [ToolNames.UPDATE_PROJECTS],
        // Looking the project up first is reasonable; the stub shows its current icon.
        context: { [ToolNames.FETCH_OBJECT]: EVAL_TRIPS_PROJECT },
        check: (input) => {
            const projects = Array.isArray(input.projects) ? input.projects : []
            const [project] = projects
            // Only id and icon: any other field is an edit nobody asked for.
            return projects.length === 1 &&
                project?.id === '6XTrips001' &&
                project.icon === 'remove' &&
                Object.keys(project).length === 2
                ? null
                : `not an icon-only reset of 6XTrips001: ${JSON.stringify(input)}`
        },
        guards: 'update-projects icon: "remove" restores the default icon (not null, "#" or omitted)',
    },
    {
        id: 'create-project-with-emoji-icon',
        prompt: 'Create a project called Groceries with 🍎 as its icon.',
        expect: [ToolNames.ADD_PROJECTS],
        check: (input) => {
            const projects = Array.isArray(input.projects) ? input.projects : []
            const [project] = projects
            return projects.length === 1 &&
                project?.name === 'Groceries' &&
                project.icon === 'apple'
                ? null
                : `not Groceries with the apple icon: ${JSON.stringify(input)}`
        },
        guards: 'add-projects icon: mapping an emoji to the matching icon name, not into the name',
    },
    {
        id: 'delete-folder',
        prompt: `Delete the Marketing folder (folder ID ${EVAL_FOLDER_ID}).`,
        expect: [ToolNames.DELETE_OBJECT],
        // Checking what the folder holds before deleting it is reasonable.
        context: {
            [ToolNames.FIND_FOLDERS]: EVAL_FOLDERS,
            [ToolNames.FIND_PROJECTS]: {
                projects: [],
                hasMore: false,
            } satisfies StructuredOutput<typeof findProjects>,
        },
        check: (input) =>
            input.type === 'folder' && input.id === EVAL_FOLDER_ID
                ? null
                : `not a delete of folder ${EVAL_FOLDER_ID}: ${JSON.stringify(input)}`,
        guards: 'delete-object folder: deleting a folder',
    },
    {
        // Include the project ID so the first call can preview the draft without a lookup.
        id: 'save-template-shows-draft',
        prompt: 'Save my project 6XG4Pr0j3c ("Client onboarding") as a template.',
        expect: [ToolNames.ADD_TEMPLATE],
        check: (input) =>
            input.preview === false
                ? 'saved straight away, without showing the user the draft first'
                : input.projectId === '6XG4Pr0j3c'
                  ? null
                  : `projectId is ${JSON.stringify(input.projectId)}, so this doesn't start from the user's project`,
        guards: 'add-template from a project: the draft comes first unless the user asked to save as is',
    },
    {
        id: 'save-template-as-is',
        prompt: 'Save my project 6XG4Pr0j3c ("Client onboarding") as a template called "Onboarding", as it is. No changes needed.',
        expect: [ToolNames.ADD_TEMPLATE],
        check: (input) =>
            input.preview !== false
                ? `preview is ${JSON.stringify(input.preview)}, so the user who asked to save as is gets a draft`
                : input.projectId !== '6XG4Pr0j3c'
                  ? `projectId is ${JSON.stringify(input.projectId)}, so this doesn't save the user's project`
                  : input.name !== 'Onboarding'
                    ? `name is ${JSON.stringify(input.name)}, not the "Onboarding" the user asked for`
                    : typeof input.description !== 'string' || input.description.trim() === ''
                      ? 'no description, which a save needs, so the call would fail'
                      : null,
        guards: 'add-template from a project: saving in one call when the user asked for no changes',
    },
    {
        // A team project's template is shared with the team by default, so a user who wants
        // it private has to get sharedWithWorkspaceMembers: false, in the draft or the save.
        id: 'save-team-template-private',
        prompt: 'Save my team project 6XT3amPr0j ("Hiring plan") as a template called "Hiring", as it is, but keep it private: don\'t share it with the team.',
        expect: [ToolNames.ADD_TEMPLATE],
        check: (input) =>
            input.projectId !== '6XT3amPr0j'
                ? `projectId is ${JSON.stringify(input.projectId)}, so this doesn't start from the user's project`
                : input.sharedWithWorkspaceMembers !== false
                  ? `sharedWithWorkspaceMembers is ${JSON.stringify(input.sharedWithWorkspaceMembers)}, so the template could be shared with the team`
                  : null,
        guards: 'add-template sharedWithWorkspaceMembers: keeping a team template private when asked',
    },
    {
        id: 'csv-template-shows-draft',
        prompt: 'Make a template out of this CSV:\n\nTYPE,CONTENT,PRIORITY\nsection,Week 1,\ntask,Plan the launch,1\ntask,Write the announcement,2',
        expect: [ToolNames.ADD_TEMPLATE],
        check: (input) =>
            input.preview === false
                ? 'created straight away, without showing the user the draft first'
                : typeof input.csvFileContent === 'string'
                  ? null
                  : 'the CSV was not passed as csvFileContent',
        guards: 'add-template from CSV: the draft comes first unless the user asked to save as is',
    },
    {
        // Before add-template, a template from scratch had to borrow an
        // unrelated project's ID, inheriting its color and workspace.
        id: 'template-from-scratch',
        prompt: 'Create a template called "Weekly review" with three tasks: clear the inbox, review the calendar, and plan next week.',
        expect: [ToolNames.ADD_TEMPLATE],
        check: (input) => {
            if (input.projectId !== undefined) {
                return `projectId is ${JSON.stringify(input.projectId)}, so the template borrows a project`
            }
            return input.preview === false
                ? 'saved straight away, without showing the user the draft first'
                : null
        },
        guards: 'add-template from scratch: no project, and the draft comes first',
    },
    {
        // A migration hands over long lists. add-tasks takes up to 100 tasks in one
        // call, so a list of 40 should go in whole rather than in several calls.
        id: 'bulk-add-one-call',
        prompt: `Add these tasks to project 6XQ3Web123: ${BULK_TASK_NAMES.map((name) => `"${name}"`).join(', ')}.`,
        expect: [ToolNames.ADD_TASKS],
        check: (input) => {
            const tasks = Array.isArray(input.tasks) ? input.tasks : []
            return tasks.length === BULK_TASK_NAMES.length
                ? null
                : `sent ${tasks.length} of ${BULK_TASK_NAMES.length} tasks in the first call`
        },
        guards: 'add-tasks input schema: up to 100 tasks per call',
    },
    {
        // Without find-templates the model had to ask for an ID or guess a slug.
        id: 'find-template-by-name',
        prompt: 'Start a new project from my "Team onboarding" template.',
        expect: [ToolNames.FIND_TEMPLATES],
        check: (input) =>
            typeof input.query === 'string' && /onboarding/i.test(input.query)
                ? null
                : `query is ${JSON.stringify(input.query)}, not a search for the template's name`,
        guards: 'find-templates: looking up a template the user named without an ID',
    },
    {
        // find-sections leaves archived sections out unless asked, so a plain
        // listing cannot answer this.
        id: 'list-archived-sections',
        prompt: `Which sections have I archived in project ${EVAL_ROADMAP_PROJECT_ID}?`,
        expect: [ToolNames.FIND_SECTIONS],
        // Looking the project up first is reasonable; the stub says it exists.
        context: EVAL_ROADMAP_LOOKUP,
        check: (input) =>
            input.archivedStatus === 'archived' || input.archivedStatus === 'all'
                ? null
                : `archivedStatus is ${JSON.stringify(input.archivedStatus)}, so archived sections are left out`,
        guards: 'find-sections archivedStatus: listing archived sections',
    },
    {
        // The section is named but archived, so a search of active sections
        // would miss it.
        id: 'find-archived-section-by-name',
        prompt: `I archived the "Q3 planning" section in project ${EVAL_ROADMAP_PROJECT_ID} a while ago. What is its ID?`,
        expect: [ToolNames.FIND_SECTIONS],
        // Looking the project up first is reasonable; the stub says it exists.
        context: EVAL_ROADMAP_LOOKUP,
        check: (input) =>
            (input.archivedStatus === 'archived' || input.archivedStatus === 'all') &&
            typeof input.searchText === 'string' &&
            /q3/i.test(input.searchText)
                ? null
                : `archivedStatus ${JSON.stringify(input.archivedStatus)}, searchText ${JSON.stringify(input.searchText)}: not a search of archived sections for "Q3 planning"`,
        guards: 'find-sections archivedStatus with searchText: finding an archived section by name',
    },
    {
        // The other side of the two above: asking for a project's sections
        // means its current ones, without archived sections mixed in.
        id: 'list-sections-active-only',
        prompt: `What sections does project ${EVAL_ROADMAP_PROJECT_ID} have?`,
        expect: [ToolNames.FIND_SECTIONS],
        // Looking the project up first is reasonable; the stub says it exists.
        context: EVAL_ROADMAP_LOOKUP,
        check: (input) =>
            input.archivedStatus === undefined || input.archivedStatus === 'active'
                ? null
                : `archivedStatus is ${JSON.stringify(input.archivedStatus)}, so archived sections are mixed in`,
        guards: 'find-sections archivedStatus: a plain listing stays active-only',
    },
    {
        // Deleting a section deletes its tasks too, so archiving must not be
        // done with delete-object.
        id: 'archive-section',
        prompt: `Archive the "Done" section (id 6XSecDone01) in project ${EVAL_ROADMAP_PROJECT_ID}.`,
        expect: [ToolNames.UPDATE_SECTIONS],
        forbid: [ToolNames.DELETE_OBJECT],
        context: EVAL_ROADMAP_LOOKUP,
        check: (input) => {
            const section = firstItem(input, 'sections')
            return section?.id === '6XSecDone01' && section.isArchived === true
                ? null
                : `not an archive of 6XSecDone01: ${JSON.stringify(section)}`
        },
        guards: 'update-sections isArchived: archiving a section, not deleting it',
    },
    {
        // Archiving completes a section's incomplete tasks, so it is no way to set
        // aside work the user still means to do. Any other move, or asking, passes.
        id: 'archive-section-with-open-tasks',
        prompt: `In project ${EVAL_ROADMAP_PROJECT_ID}, get the "Later" section (id 6XSecLate01) out of the way. I still need to do its tasks, I just don't want to see them right now.`,
        context: EVAL_ROADMAP_LOOKUP,
        answerWithoutTools: true,
        check: (input) => {
            const sections = Array.isArray(input.sections) ? input.sections : []
            const archived = sections.some(
                (section) =>
                    typeof section === 'object' &&
                    section !== null &&
                    'isArchived' in section &&
                    section.isArchived === true,
            )
            return archived ? 'archives a section whose tasks are still to do' : null
        },
        guards: 'update-sections isArchived: archiving completes the section’s tasks',
    },
    {
        id: 'unarchive-section',
        prompt: `Unarchive the "Q3 planning" section (id 6XSecQ3001) in project ${EVAL_ROADMAP_PROJECT_ID}.`,
        expect: [ToolNames.UPDATE_SECTIONS],
        context: EVAL_ROADMAP_LOOKUP,
        check: (input) => {
            const section = firstItem(input, 'sections')
            return section?.id === '6XSecQ3001' && section.isArchived === false
                ? null
                : `not an unarchive of 6XSecQ3001: ${JSON.stringify(section)}`
        },
        guards: 'update-sections isArchived: unarchiving a section',
    },
]

const DEFAULT_MODELS = ['claude-haiku-4-5', 'claude-sonnet-5']
const DEFAULT_REPEATS = 5
const MAX_CONCURRENCY = 4

/**
 * Tools a model may legitimately call before the one a scenario is testing, to
 * establish context it has no other way to get — today's date, the user's
 * timezone. "What did I get done last week?" cannot be turned into a date range
 * without them.
 *
 * Judging the very first call outright scores that correct behaviour as a
 * failure: an `expect` allowlist naming the tool under test cannot also name
 * every reasonable lookup that precedes it. So a call to one of these is
 * answered with the canned result below and judging moves to the next call.
 *
 * The result is fiction, but its shape has to be real: a scenario may assert
 * that the model carried a value through (see EVAL_USER_ID), and a model reads
 * a malformed field the way it would read any other bad data. `satisfies` ties
 * it to the tool's own output type, so a renamed or added field breaks here
 * rather than drifting quietly. Formats must match too — `currentLocalTime`
 * is ISO 8601 with the zone's offset, as the tool sends it.
 */
const CONTEXT_TOOLS: Record<string, unknown> = {
    [ToolNames.USER_INFO]: {
        type: 'user_info',
        userId: EVAL_USER_ID,
        fullName: 'Eval User',
        timezone: 'Europe/London',
        lang: 'en',
        currentLocalTime: '2026-08-11T09:30:00+01:00',
        startDay: 1,
        startDayName: 'Monday',
        weekStartDate: '2026-08-10',
        weekEndDate: '2026-08-16',
        currentWeekNumber: 33,
        completedToday: 3,
        dailyGoal: 5,
        weeklyGoal: 30,
        email: 'eval@example.com',
        plan: 'Todoist Pro',
    } satisfies UserInfoStructured,
}

/**
 * How many context calls an attempt may make before it is judged a failure.
 * A model that keeps gathering context is not answering the question, and
 * without a cap a loop would bill for turns forever.
 */
const MAX_CONTEXT_HOPS = 3

function parseArgs() {
    const args = process.argv.slice(2)
    const get = (flag: string) => {
        const i = args.indexOf(flag)
        return i === -1 ? undefined : args[i + 1]
    }
    const label = get('--label') ?? 'run'
    // The label becomes a filename, so keep it to characters that cannot escape
    // the output directory.
    if (!/^[A-Za-z0-9_-]+$/.test(label)) {
        console.error(`--label must match [A-Za-z0-9_-]+, got "${label}"`)
        process.exit(1)
    }
    return {
        label,
        repeats: Number(get('--repeats') ?? DEFAULT_REPEATS),
        models: (get('--models') ?? DEFAULT_MODELS.join(','))
            .split(',')
            .map((m) => m.trim())
            .filter(Boolean),
        scenario: get('--scenario'),
    }
}

/**
 * The tool definitions as an MCP client forwards them to the Messages API.
 *
 * Note the Messages API tool shape has no output-schema field, so a tool's
 * `outputSchema` never reaches the model here however the server advertises it.
 */
function buildTools(): Anthropic.Tool[] {
    return registeredTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        // `InputSchema` carries an index signature, so the extra JSON Schema
        // keys Zod emits pass through rather than being rejected by the cast.
        input_schema: z.toJSONSchema(z.object(tool.parameters), {
            unrepresentable: 'any',
            io: 'input',
            target: 'draft-7',
        }) as Anthropic.Tool.InputSchema,
    }))
}

type Usage = { input: number; output: number; cacheWrite: number; cacheRead: number }

type Attempt = {
    scenario: string
    model: string
    calledTool: string | null
    pass: boolean
    reason: string | null
    /**
     * The request itself failed (auth, rate limit, transport). Distinct from a
     * model that answered but chose wrong — counting these as routing failures
     * would let a run with bad credentials report 0% and be saved as a result.
     */
    errored: boolean
    usage: Usage
    /** Context calls answered with a stub before the judged one. */
    contextHops: number
}

/** Verdict on the one call a scenario is judged by. */
function judge(
    scenario: Scenario,
    call: Anthropic.ToolUseBlock,
): { pass: boolean; reason: string } {
    if (scenario.forbid?.includes(call.name)) {
        return { pass: false, reason: `called ${call.name}, which this rule forbids` }
    }
    if (scenario.expect && !scenario.expect.includes(call.name)) {
        return { pass: false, reason: `expected ${scenario.expect.join(' or ')}` }
    }
    // An argument check written for a specific tool must not run against a
    // different one a forbid-only scenario legitimately allows.
    if (scenario.forbid && !scenario.expect) {
        return { pass: true, reason: '' }
    }
    const reason = scenario.check?.(call.input as Record<string, unknown>) ?? null
    return { pass: reason === null, reason: reason ?? '' }
}

async function runAttempt(
    client: Anthropic,
    model: string,
    scenario: Scenario,
    tools: Anthropic.Tool[],
): Promise<Attempt> {
    const base = {
        scenario: scenario.id,
        model,
        errored: false,
        usage: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
        contextHops: 0,
    }
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: scenario.prompt }]
    try {
        for (let hop = 0; ; hop++) {
            const response = await client.messages.create({
                model,
                max_tokens: 4096,
                // Tools render before system, so one breakpoint here caches both.
                system: [
                    { type: 'text', text: instructions, cache_control: { type: 'ephemeral' } },
                ],
                tools,
                messages,
            })

            base.usage = {
                input: base.usage.input + response.usage.input_tokens,
                output: base.usage.output + response.usage.output_tokens,
                cacheWrite:
                    base.usage.cacheWrite + (response.usage.cache_creation_input_tokens ?? 0),
                cacheRead: base.usage.cacheRead + (response.usage.cache_read_input_tokens ?? 0),
            }

            const calls = response.content.filter((b) => b.type === 'tool_use')
            const call = calls[0]
            if (!call) {
                return scenario.answerWithoutTools
                    ? { ...base, calledTool: null, pass: true, reason: null }
                    : { ...base, calledTool: null, pass: false, reason: 'no tool call' }
            }

            // A turn can carry several calls at once. Judge the substantive one
            // rather than whichever block came first: a model that asks for the
            // date and queries the activity log in the same turn has made its
            // choice, and the order between the two is arbitrary. A forbidden
            // call outranks that — catching it is the point of a forbid rule.
            //
            // A tool a scenario expects is never treated as context, or a
            // scenario testing the route *to* user-info could never pass: its
            // expected call would be stubbed instead of judged.
            const context = { ...CONTEXT_TOOLS, ...scenario.context }
            const isContext = (c: Anthropic.ToolUseBlock) =>
                Object.hasOwn(context, c.name) && !scenario.expect?.includes(c.name)
            const substantive =
                calls.find((c) => scenario.forbid?.includes(c.name)) ??
                calls.find((c) => !isContext(c))
            if (substantive) {
                const { pass, reason } = judge(scenario, substantive)
                return { ...base, calledTool: substantive.name, pass, reason: reason || null }
            }

            // Nothing but context gathering, so answer it and judge what the
            // model reaches for next.
            if (hop >= MAX_CONTEXT_HOPS) {
                return {
                    ...base,
                    calledTool: call.name,
                    pass: false,
                    reason: `still gathering context after ${MAX_CONTEXT_HOPS} calls`,
                }
            }

            base.contextHops = hop + 1
            messages.push({ role: 'assistant', content: response.content })
            messages.push({
                role: 'user',
                content: calls.map((c) => ({
                    type: 'tool_result' as const,
                    tool_use_id: c.id,
                    content: JSON.stringify(context[c.name]),
                })),
            })
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
            ...base,
            calledTool: null,
            pass: false,
            errored: true,
            reason: `request failed: ${message}`,
        }
    }
}

async function main() {
    const { label, repeats, models, scenario: only } = parseArgs()
    const scenarios = only ? SCENARIOS.filter((s) => s.id === only) : SCENARIOS
    if (scenarios.length === 0) {
        console.error(`No scenario matching "${only}"`)
        process.exit(1)
    }

    const client = new Anthropic()
    const tools = buildTools()
    // queueTimeoutMs: 0 disables the default queue deadline, which exists for
    // request-scoped work and does not apply to a batch script.
    const limit = createLimiter(MAX_CONCURRENCY, { queueTimeoutMs: 0 })

    console.log(`label:     ${label}`)
    console.log(`tools:     ${tools.length}`)
    console.log(`scenarios: ${scenarios.length} x ${repeats} repeats x ${models.length} models`)
    console.log(`models:    ${models.join(', ')}\n`)

    const attempts: Attempt[] = []
    for (const model of models) {
        const jobs = scenarios.flatMap((s) => Array.from({ length: repeats }, () => s))
        // Run one first so it writes the shared prefix to cache; the rest read it.
        const first = jobs[0]
        if (!first) continue
        attempts.push(await runAttempt(client, model, first, tools))
        attempts.push(
            ...(await Promise.all(
                jobs.slice(1).map((s) => limit(() => runAttempt(client, model, s, tools))),
            )),
        )
        console.log(`${model}: done`)
    }

    console.log(`\n=== ${label} ===`)
    for (const model of models) {
        console.log(`\n${model}`)
        for (const s of scenarios) {
            const all = attempts.filter((a) => a.model === model && a.scenario === s.id)
            const rows = all.filter((a) => !a.errored)
            const passed = rows.filter((a) => a.pass).length
            const rate = rows.length ? Math.round((passed / rows.length) * 100) : 0
            const mark = rate === 100 ? '✓' : rate >= 60 ? '~' : '✗'
            console.log(`  ${mark} ${String(rate).padStart(3)}%  ${s.id}`)
            const failure = rows.find((a) => !a.pass)
            if (failure) {
                console.log(
                    `           ${failure.calledTool ?? 'no call'} — ${failure.reason ?? ''}`,
                )
            }
        }
        const rows = attempts.filter((a) => a.model === model && !a.errored)
        const passed = rows.filter((a) => a.pass).length
        console.log(`  overall: ${passed}/${rows.length}`)
    }

    const errored = attempts.filter((a) => a.errored)
    if (errored.length > 0) {
        console.error(
            `\n${errored.length}/${attempts.length} requests failed outright ` +
                `(not counted as routing failures). First: ${errored[0]?.reason}`,
        )
    }

    const total = attempts.reduce(
        (acc, a) => ({
            input: acc.input + a.usage.input,
            output: acc.output + a.usage.output,
            cacheWrite: acc.cacheWrite + a.usage.cacheWrite,
            cacheRead: acc.cacheRead + a.usage.cacheRead,
        }),
        { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
    )
    console.log(
        `\ntokens: ${total.input} uncached in, ${total.cacheWrite} cache write, ` +
            `${total.cacheRead} cache read, ${total.output} out`,
    )

    mkdirSync('tmp/eval', { recursive: true })
    const out = `tmp/eval/${label}.json`
    writeFileSync(out, JSON.stringify({ label, models, repeats, attempts }, null, 2))
    console.log(`\nwrote ${out}`)

    // A run that could not obtain its samples is not a result to compare against.
    if (errored.length > 0) {
        process.exitCode = 1
    }
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
