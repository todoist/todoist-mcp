/**
 * Application-wide constants
 *
 * This module centralizes magic numbers and configuration values
 * to improve maintainability and provide a single source of truth.
 */

// Durations
/** One hour in milliseconds. */
export const ONE_HOUR_MS = 60 * 60 * 1000
/** One year (365 days) in milliseconds. */
export const ONE_YEAR_MS = 365 * 24 * ONE_HOUR_MS

/**
 * Days of activity history a free plan keeps. Sync reports each account's exact limit
 * (`user_plan_limits`), but advice keyed on the premium status that tools already fetch
 * spares a request on every call; the activity log still refuses what a plan doesn't keep.
 */
export const FREE_PLAN_ACTIVITY_DAYS = 7

/**
 * Freshness hint stamped on the catalogue results (`tools/list`, `prompts/list`,
 * the resource lists, `server/discover` and the skills) for clients on protocol
 * revision 2026-07-28 or later.
 *
 * The catalogue only changes when a new version of this server is deployed, so
 * a client can hold it for an hour without re-fetching; `listChanged`
 * notifications still cover the rare mid-session change. The scope is private
 * because the endpoint is authenticated and the tool set can differ per
 * deployment (`features`), so a shared cache must not serve one client's
 * catalogue to another.
 */
export const CATALOGUE_CACHE_HINT = { ttlMs: ONE_HOUR_MS, cacheScope: 'private' } as const

// API Pagination Limits
export const ApiLimits = {
    /** Default limit for task listings */
    TASKS_DEFAULT: 10,
    /** Maximum limit for task search and list operations */
    TASKS_MAX: 100,
    /** Largest page of tasks the API returns, for reading past tasks a tool filters out */
    TASKS_PAGE_MAX: 200,
    /** Default limit for completed tasks */
    COMPLETED_TASKS_DEFAULT: 30,
    /** Maximum limit for completed tasks */
    COMPLETED_TASKS_MAX: 200,
    /** Default limit for project listings */
    PROJECTS_DEFAULT: 30,
    /** Maximum limit for project listings */
    PROJECTS_MAX: 200,
    /** Default limit for template listings */
    TEMPLATES_DEFAULT: 20,
    /** Maximum limit for template listings */
    TEMPLATES_MAX: 50,
    /** Maximum limit for section listings */
    SECTIONS_MAX: 200,
    /** Page size for reading a workspace's folders */
    FOLDERS_MAX: 200,
    /** Batch size for fetching all tasks in a project */
    TASKS_BATCH_SIZE: 50,
    /** Maximum number of direct children returned when children are requested alongside an object */
    CHILDREN_MAX: 25,
    /** Default limit for comment listings */
    COMMENTS_DEFAULT: 10,
    /** Maximum limit for comment search and list operations */
    COMMENTS_MAX: 10,
    /** Maximum number of users a single comment can notify */
    NOTIFY_USERS_MAX: 25,
    /** Default limit for activity log listings */
    ACTIVITY_DEFAULT: 20,
    /** Maximum limit for activity log search and list operations */
    ACTIVITY_MAX: 100,
    /** Default limit for label listings */
    LABELS_DEFAULT: 30,
    /** Maximum limit for label listings */
    LABELS_MAX: 200,
    /** Maximum limit for reminder search operations */
    REMINDERS_MAX: 200,
    /** Maximum values in one list-valued filter parameter, such as labels or project IDs */
    FILTER_VALUES_MAX: 50,
} as const

// Output Limits
export const OutputLimits = {
    /** A list result always carries a task description up to this long whole */
    SHORT_DESCRIPTION_GRAPHEMES: 400,
    /** Longest task description a list result carries; reading the task by ID returns all of it */
    LISTED_DESCRIPTION_GRAPHEMES: 2000,
    /** Most a list result carries whole of descriptions longer than the short ones, together */
    LISTED_DESCRIPTIONS_BUDGET_GRAPHEMES: 8000,
    /** Maximum preview length, including the ellipsis */
    DESCRIPTION_PREVIEW_GRAPHEMES: 200,
} as const

// Log Limits
export const LogLimits = {
    /** Maximum number of failed items named in one log line */
    MAX_FAILURES_LOGGED: 5,
} as const

// Batch Operation Limits
export const BatchLimits = {
    /** Maximum tasks accepted by one task update operation */
    TASKS_PER_OPERATION: 25,
    /**
     * Maximum tasks one add-tasks call creates. They go out as one Sync request,
     * which takes at most 100 commands.
     */
    TASK_CREATES_PER_OPERATION: 100,
    /** Maximum projects, sections, comments, labels or filters created or updated by one call */
    ITEMS_PER_OPERATION: 25,
    /**
     * Maximum existing objects one bulk action takes by ID, such as completing,
     * rescheduling, reordering or assigning. A sync-backed reschedule sends one
     * command per task, which keeps it under the Sync API's 100 commands per
     * request. A reorder is not bounded that way: it can rekey every sibling of
     * the objects it moves, so its command count depends on the sibling list.
     */
    BULK_ACTIONS_PER_OPERATION: 50,
    /** Maximum labels set on one task by one call */
    LABELS_PER_TASK: 50,
} as const

// Template Content Limits
export const TemplateContentLimits = {
    /** A template creates one project; the backend rejects more. */
    PROJECTS: 1,
    /** The API takes at most one set of calendar settings. */
    PROJECT_VIEW_OPTIONS: 1,
    /**
     * Maximum sections, tasks or comments in one template's content. The API sets no
     * limit; this one is far above real templates (the gallery's Weekly Review has 26
     * tasks) and still bounds what one call can write.
     */
    ITEMS: 500,
} as const

// Concurrency Limits
//
// These bound in-flight requests per account **within one process**. Nothing is
// shared between processes, so a deployment running N instances of this server
// allows up to N times these numbers for a single account: requests for one
// account are spread across instances by the load balancer, and a rolling
// release temporarily doubles the instance count. Enforcing a true global
// ceiling would need shared state, which this server deliberately does not have.
// The purpose here is to stop one call, or one caller's parallel calls, from
// fanning out without limit — not to promise the API an absolute number.
export const ConcurrencyLimits = {
    /**
     * In-flight task-move requests per account, per process.
     *
     * Kept at 1 because the API locks the whole task tree for a move, and a tree
     * spans a task's source as well as its destination — two moves of sibling
     * subtasks contend even when they target different projects, and the loser
     * fails. Batching same-destination moves into a single request means
     * serialising costs little in practice. One per process is the smallest
     * contribution a process can make; see the note above for the global picture.
     */
    TASK_MOVES: 1,
    /** In-flight non-move write requests per account, per process. */
    WRITES: 4,
    /**
     * How long a request may wait for a slot before it is abandoned unsent.
     *
     * Matches the SDK's own 30s request timeout, which only starts once a request
     * actually goes out: a task that has already waited that long would be
     * answering a caller who has given up. Comfortably above the worst realistic
     * queue (serialised moves to 100 distinct destinations is roughly 15s).
     */
    QUEUE_WAIT_MS: 30_000,
} as const

// Response Builder Configuration
export const ResponseConfig = {
    /** Maximum characters per line in text responses */
    MAX_LINE_LENGTH: 100,
    /** Indentation for nested items */
    INDENT_SIZE: 2,
} as const
