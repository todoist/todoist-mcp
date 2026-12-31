# CODEBASE.md — Repo Map

> **Purpose:** a ~2000-token orientation file so Claude (and humans) can navigate
> this repo without exploring. Describes _what is where_; `AGENTS.md` describes
> _how to change things_. Update when structure shifts, not when tools are added.

## What this project is

`@todoist/mcp` is an **MCP (Model Context Protocol) server** that exposes
Todoist as tools for LLMs. It wraps `@todoist/sdk` and publishes two
binaries:

- `todoist-mcp` → `dist/main.js` — stdio MCP server (primary)
- `todoist-mcp-http` → `dist/main-http.js` — Express HTTP wrapper

TypeScript · ESM-only · Node >=24 · npm >=11 · `zod` v4 for schemas · MCP SDK ≥1.25.

## Top-level layout

```
/
├─ src/                   # All source. See tree below.
├─ scripts/               # run-tool.ts (direct tool invocation), eval-instructions.ts (does a model still pick the right tool — see AGENTS.md), validate-schemas.ts, release-pair.ts (this checkout against the published release), test-executable.cjs, bump-plugin-version.mjs (release manifest versions)
├─ .claude-plugin/        # Compatibility root plugin + official marketplace pointing to plugins/todoist/
├─ .mcp.json              # MCP server declaration consumed by the Claude Code plugin (HTTP transport → ai.todoist.net/mcp)
├─ gemini-extension.json  # Gemini CLI extension using the same hosted MCP server
├─ server.json            # Hosted server listing for the MCP Registry
├─ plugins/todoist/       # Self-contained directory plugin: hosted MCP config, listing, license and icon; no local dependencies
├─ dist/                  # Build output (Vite). Never edit.
├─ AGENTS.md              # Prescriptive rules for people and agents: definition of done, schema design, new-tool checklist
├─ CLAUDE.md              # Imports AGENTS.md for Claude Code; nothing else
├─ .agents/scripts/          # Agent tooling (verify, git hook guard, push check) and its tests. Not published, like scripts/
├─ .pi/extensions/        # Push check for Pi (agent-guard.ts), tested from .agents/scripts/
├─ docs/agents.md         # How the agent tooling fits together, for the owner
├─ CODEBASE.md            # This file — descriptive map
├─ package.json           # See Scripts section
└─ .github/workflows/     # ci.yml, release.yml (semantic-release), publish-mcp-registry.yml, check-semantic-pull-request.yml
```

## `src/` tree

```
src/
├─ main.ts                    # stdio entry: dotenv → serveStdio(() => getMcpServer()) — serves both the 2026-07-28 envelope era and the older initialize handshake from one factory
├─ main-http.ts               # Express entry: thin bootstrap — reads env, builds the app, listen()
├─ http-app.ts                # createHttpApp(): returns { app, close } — the Express app + middleware chain (Host/Origin guard scoped to /mcp) in front of createMcpHandler()/toNodeHandler(), and the handler's close() for graceful shutdown. Pure/side-effect-free so it's testable
├─ index.ts                   # Public package exports — a curated subset of tools + helpers + types. NOT the full registry.
├─ mcp-server.ts              # getMcpServer() factory. Iterates `registeredTools`, attaches the skills, registers the productivity-analysis prompt, contains the giant `instructions` string shown to the LLM
├─ tool-registry.ts           # **Authoritative tool registry** — the ordered list of every registered tool. mcp-server, index.ts, run-tool.ts, validate-schemas.ts and the token-footprint test all derive from it
├─ mcp-helpers.ts             # registerTool(): Todoist's wiring of the @todoist/mcp-core registrar (client, retry, usage tracking, strip_emails, error formatting). FEATURE_NAMES
├─ usage-tracking.ts          # Shared Todoist request headers + SDK customFetch wrapper for MCP usage attribution
├─ todoist-tool.ts            # TodoistTool<Params, Output>: @todoist/mcp-core's McpTool with the Todoist API client as its context, + AnyTodoistTool for mixed-shape collections
├─ tool-helpers.ts            # Shared transforms: mapTask, fetchAllPages, toWildcardQuery, compileWildcardQuery + matchesWildcardQuery (client-side name match), resolveInboxProjectId, isInboxProjectId, isPersonalProject, isWorkspaceProject, fetchUnjoinedWorkspaceProjects (workspace projects the user can see but has not joined), getProjectOrExplain (use instead of `client.getProject` for a model-supplied ID: a 404 says whether it is an unjoined workspace project), createProjectLookup (the same for a batch, one workspace scan). Re-exports filter-helpers.
├─ filter-helpers.ts          # appendToQuery, buildResponsibleUserQueryFilter, resolveResponsibleUser
├─ tool-execution-error.ts    # formatToolExecutionError (actionable API-error formatting, incl. known error_tag hints like MAX_ITEMS_LIMIT_REACHED) + formatBatchItemError (single-line per-item failure summaries — use in batch tools instead of error.message)
├─ prompts/                   # MCP prompts (productivity-analysis)
├─ skills/                    # Skills served over MCP (`io.modelcontextprotocol/skills`): one module per skill holding its SKILL.md as a string; skills.ts lists them in `registeredSkills` and serves them through `@todoist/mcp-core/skills`
├─ middleware/                # require-trusted-host (Host/Origin allowlist, DNS-rebinding protection), require-valid-todoist-token (HTTP auth)
├─ mcp-apps/                  # React UI widgets (task list). Built separately. Ignore unless task mentions widgets.
├─ tools/                     # 40+ tool definitions. One file = one tool. Each <tool>.test.ts sits alongside its tool; snapshots in tools/__snapshots__/. See catalog.
└─ utils/                     # Reusable helpers. See catalog.
```

## Architecture flow

1. `main.ts` reads `TODOIST_API_KEY` (and optional `TODOIST_BASE_URL`) from env.
2. Calls `getMcpServer()` in `mcp-server.ts`, which:
    - instantiates a shared tracked `TodoistApi` client via `usage-tracking.ts`,
    - iterates `registeredTools` from `tool-registry.ts` and calls
      `registerTool({ tool, server, client, features })` from `mcp-helpers.ts`,
    - attaches the skills (`registerSkills` in `src/skills/skills.ts`),
    - registers the `productivity-analysis` prompt,
    - returns the configured `McpServer`.
3. `registerTool()` hands the tool to `@todoist/mcp-core`'s `createToolRegistrar`,
   which wires MCP's `server.registerTool()` with the cached Zod params/output,
   shapes results (`getToolOutput`: JSON block first, nulls stripped) and turns a
   throw into an error result. Todoist's part is the hooks: `execute()` runs
   inside retry logic (`src/utils/retry.ts`) and usage tracking, `strip_emails`
   rewrites the result, and errors go through `formatToolExecutionError`.
4. Each tool's `execute(args, client)` calls the Todoist SDK and returns
   `{ structuredContent?, contentItems? }`. Warnings and caveats the model must
   act on go in a `notes` array (`NotesSchema`). Only `view-attachment` returns
   `textContent`, beside the file itself. The registrar sends every structured
   result as one JSON text block too, which is what OpenAI's search and fetch
   contract reads.

## Tool contract (`src/todoist-tool.ts`)

`TodoistTool` is `McpTool<Params, Output, TodoistApi>` from `@todoist/mcp-core`, which the other Doist MCP servers share. Its shape:

```ts
type TodoistTool<
    Params extends z.ZodRawShape,
    Output extends z.ZodRawShape = Record<string, never>,
> = {
    name: string
    description: string
    parameters: Params // Zod raw shape (NOT z.object)
    outputSchema?: Output // Zod raw shape; omit for tools that return only content blocks (e.g. view-attachment)
    annotations: {
        // required hints
        readOnlyHint: boolean
        destructiveHint: boolean
        idempotentHint: boolean
    }
    _meta?: Record<string, unknown>
    execute: (
        args: z.infer<z.ZodObject<Params>>,
        client: TodoistApi,
    ) => Promise<{
        textContent?: string
        structuredContent?: z.infer<z.ZodObject<Output>>
        contentItems?: ContentBlock[]
    }>
}
```

**Canonical examples:**

- `src/tools/add-tasks.ts` — batch create through one Sync request (checks each item first, reads the created tasks back), array input w/ `.max(100)`, success/failure aggregation
- `src/tools/find-tasks.ts` — filter + pagination + cursor pattern
- `src/tools/update-tasks.ts` — partial updates, `"remove"` clearing pattern

## Tools catalog (grouped)

Tool files are flat in `src/tools/` (kebab-case). Don't enumerate — grep. Current domains:

- **Tasks** — add/update/complete/uncomplete/reschedule/find/find-by-date/find-completed/manage-assignments
- **Projects** — add/update/find/project-management/project-move + health/activity-stats/insights
- **Folders** (group workspace projects) — add/update/find; deleted through delete-object
- **Sections** — add/update/find
- **Comments** — add/update/find (attachments supported; see `view-attachment`)
- **Labels** — add/find
- **Filters** (saved Todoist filters) — add/update/find
- **Reminders** — add/update/find
- **Workspace/collab** — list-workspaces, find-project-collaborators, user-info, get-workspace-insights
- **Productivity/activity** — get-overview, get-productivity-stats, find-activity
- **Generic** — delete-object, fetch, fetch-object, search, reorder-objects, view-attachment

New tool? Full checklist in `AGENTS.md`. Short version: copy `add-tasks.ts`; add the name to `src/utils/tool-names.ts`; add the tool to `src/tool-registry.ts` (everything else derives from it) and to `src/index.ts` (public exports); add an annotation entry to `src/tools/tool-annotations.test.ts`; write `<tool-name>.test.ts` alongside it. `src/tool-registry.test.ts` fails the build if those views disagree.

## `src/utils/` catalog — don't reimplement

- `constants.ts` — `ApiLimits` (batch sizes, max string lengths), `BatchLimits`, `ConcurrencyLimits`, `LogLimits`
- `tool-names.ts` — `ToolNames` enum of every registered tool name
- `output-schemas.ts` — Reusable Zod schemas: TaskSchema, ProjectSchema, SectionSchema, CommentSchema, etc.
- `schema-helpers.ts` — Zod builders used across tools, including `pageLimit(max)` for every read tool's `limit`: a larger number is cut to `max` instead of rejected
- `children.ts` — `ChildrenOutputSchema` plus `getTaskChildren`/`getProjectChildren` for returning an object's direct subtasks or sub-projects
- `priorities.ts` — `"p1"`–`"p4"` ↔ SDK integer conversion (**strings only in tool I/O**)
- `duration-parser.ts` — `"2h30m"` / `"3d"` ↔ `{ amount, unit }` (minutes or days, no 24h cap), plus `formatDuration` and the shared `DURATION_INPUT_DESCRIPTION`
- `task-duration-result.ts` — compares requested and stored durations for task updates and reschedules; loads the account entitlement only for a confirmed mismatch and explains unsaved durations without hiding other edits
- `date.ts` — date parsing/formatting (ISO, Todoist strings)
- `filter-resolver.ts` — resolve saved filter by id/name to raw filter string
- `labels.ts` — label name normalization, and `matchesLabels`/`findLabelName`, which compare names the way the filter query does (ignoring case and accents)
- `filtered-pages.ts` — `collectFilteredPage`: one page of `limit` matches for a short list the API cannot filter (a project's tasks), read from the start on every call, with a cursor naming the next match so that completing returned items between calls neither skips matches nor ends the list
- `colors.ts` — Todoist color name ↔ key
- `person-names.ts` — `toComparablePersonName`, a person's name with case and Latin accents dropped, for matching a name someone typed. Narrower than the label comparison in `labels.ts`, which drops every mark
- `template-content.ts` — `TemplateContentSchema`, the template content tools take and return (`p1`–`p4` priorities, complete dates), with `toSdkTemplateContent`/`toToolTemplateContent` to convert it
- `reminder-schemas.ts` — reminder-specific shapes
- `assignment-validator.ts` — validate collaborator assignments
- `user-resolver.ts` / `workspace-resolver.ts` — resolve user/workspace refs
- `personal-project-limit.ts` — `loadPersonalProjectCapacity`/`assertPersonalProjectCapacity`: check the plan's personal project limit before any write that adds an active personal project (create, unarchive, move to personal). The API accepts a couple of projects past the limit as an offline-sync buffer, so it won't refuse these itself
- `batch-failures.ts` — `partitionSettled`, which splits a batch's settled results into the items that worked and a failure for each that didn't, and `logBatchFailures`, the one log line a batch tool writes for those failures
- `logged-failure.ts` — `loggedFailure`, what a failed call logs: arguments the tool's schema shows aren't user text, and the error's structure without its message. Wrap a schema whose values the caller writes, beyond strings (such as template content), in `loggedAsUserText` so it's redacted whole
- Batch failures may carry `code: 'RATE_LIMITED'` and `retryAfterSeconds` from a confirmed HTTP 429's body. Partial task moves keep `PARTIAL_MOVE_APPLIED` instead. These fields do not mean the whole operation is safe to replay. The SDK currently discards response headers, so header-only retry instructions are not exposed here.
- `retry.ts` — `executeWithRetry()` used inside `registerTool`; exponential backoff with full jitter. `executeCreateWithRetry()` for creates: retries only a 503, and reports a failure that may have saved the item anyway as an `UnconfirmedCreateError`, which tells the model to check before adding it again
- `template-ids.ts` — `extractTemplateId`: a template ID from a bare ID, a gallery slug or a Todoist template URL; rejects non-Todoist hosts
- `user-status.ts` — `UserStatusOutputSchema`, `fetchUserStatus` and `buildUserStatusResult`, shared by `get-user-status` and `set-user-status`
- `sync-commands.ts` — `settleSyncCommands`: sends Sync commands in one request and reports whether each was applied, for batch tools backed by the Sync API
- `order-keys.ts` — `computeOrderKeys`: the fractional-indexing order keys that place entities at given positions among their siblings, re-keying only what moved. Todoist orders projects, sections and folders by these keys; the integer `*_reorder` Sync commands are deprecated
- `concurrency.ts` — `getMoveLimiter`/`getWriteLimiter` bound how many write requests a batch tool has in flight. Limiters are per account (registered by `createTodoistClient`), because the HTTP transport builds a client per request. Task moves get their own single-slot lane: the API locks a task's whole tree for a move, so overlapping moves contend
- `move-planner.ts` — `planMove`/`isMoveRedundant`/`destinationKey`: decides whether a requested container change is a real move, and groups tasks bound for the same destination so they can share one request
- `validate-todoist-token.ts` — token validation (`'valid' | 'invalid' | 'forbidden'`) for the HTTP middleware and for hosts: `@todoist/mcp-core/host`'s `validateBearerToken` against `/api/v1/user`, sent through the SDK's proxy-aware transport
- `test-helpers.ts` — `createMockTask`, `createMockProject`, `createMockSection`, `createMockTemplate`, `TEST_IDS`, `TODAY`. A test of a tool that asks before acting takes `createMockToolRequest` from `@todoist/mcp-core/testing`, which records each question the tool asks (`questions`) and each lookup it fell back from (`lookupFailures`).

## Todoist SDK + auth

- Client: `new TodoistApi(apiKey, baseUrl?)` — created once per server in `mcp-server.ts`, passed into every `execute()`.
- Auth: `TODOIST_API_KEY` env var, validated at startup. Both stdio and HTTP use this; the HTTP server passes it through `requireValidTodoistToken({ type: 'static', apiKey })` middleware (`src/middleware/require-valid-todoist-token.ts`). It answers an invalid token with 401, a token lacking a scope with 403 `insufficient_scope`, and a token check the Todoist API rate-limits with 429 and `Retry-After` (60 seconds, since the API sends none); any other failed check fails open. The middleware _also_ supports a per-request bearer-token mode, but `main-http.ts` does not wire that up today.
- HTTP request guard: `requireTrustedHost` (`src/middleware/require-trusted-host.ts`) is scoped to the `/mcp` routes, running ahead of `express.json()` and `requireValidTodoistToken`, validating the `Host` and `Origin` headers against a trusted-hostname allowlist (loopback defaults + `ALLOWED_HOSTS` + a concrete non-loopback `HOST`). This is DNS-rebinding protection: it blocks malicious websites from reaching the loopback server with the operator's token. `/health` is intentionally unguarded so deployment probes (which use the target's private IP in the Host header) stay reachable. The allowlist is built by `buildAllowedHosts(HOST, ALLOWED_HOSTS)` in the same module; shared host helpers live in `src/utils/host.ts`. The app is assembled by `createHttpApp()` in `src/http-app.ts` (a pure module, no side effects, so the middleware chain is testable); `src/main-http.ts` is a thin bootstrap that reads env and calls `listen()`.
- Optional `TODOIST_BASE_URL` for staging/dev APIs.
- Errors: wrap SDK throws in `ToolExecutionError` (classify user vs system) — `registerTool` handles this automatically.

## Testing

- **Runner:** `vitest` with globals. `npm test` / `npm run test:watch` / `npm run test:coverage` run the package's tests (`vite.config.ts`), which `prepublishOnly` runs before every publish. The agent tooling's tests run apart, with `npm run test:agents` (`vitest.agents.config.ts`); see `docs/agents.md`.
- **Location:** co-located at `src/tools/<tool>.test.ts`; utility tests alongside (`src/utils/retry.test.ts`, etc.).
- **Mocks:** `vi.fn()` against `TodoistApi` methods. Use factories from `src/utils/test-helpers.ts` — do NOT hand-build mock entities.
- **Coverage:** 1,500+ tests. All must pass; `npm run verify` runs them with every other CI check except the release pair.

## Build & release

- **Build:** Vite. `npm run build` = `build:lib` (lib bundle → `dist/`) + `build:apps` (React widgets → `dist/mcp-apps/`).
- **Dev:** `npm run dev` (stdio + inspector, auto-rebuild) or `npm run dev:http`.
- **Verify:** `npm run verify` — every check CI runs except the release pair, with one shared build, in about ten seconds (`.agents/scripts/verify.ts`). Records a pass in `.tmp/agents/`, which the push check reads.
- **Type-check:** `npm run type-check` (`tsc --noEmit` for `src/`, then `.agents/scripts/tsconfig.json` for the agent tooling).
- **Format/lint:** `npm run format:check` / `npm run format:fix` — uses **oxlint + oxfmt**, not eslint/prettier.
- **Behaviour eval:** `npm run eval` — sends the real tool surface to a model and checks which tool it picks (`scripts/eval-instructions.ts`). Not part of `npm test`: it calls paid models and reports a pass rate rather than pass/fail. Run it either side of a change to tool descriptions or `instructions`; see AGENTS.md.
- **Release pair:** `npm run test:release-pair` (CI's `release-pair` job) — installs the published `@todoist/mcp` with the MCP SDK and Zod from its release's lockfile, runs it and this checkout as MCP servers against one fake Todoist API (`scripts/release-pair-cases.ts`), and checks each release's results against the other's output schemas, as a client holding a cached tool list does during a rollout or rollback. `BASELINE_VERSION` picks another published release.
- **Schema lint:** `npm run lint:schemas` — validates every tool's Zod schema via `scripts/validate-schemas.ts`. Runs automatically on staged `src/tools/*.ts` files in the `pre-commit` hook.
- **Release:** `semantic-release` on merge to `main` (GitHub Actions). Commits must follow Conventional Commits — enforced by `check-semantic-pull-request.yml`. `scripts/bump-plugin-version.mjs` sets both Claude plugin manifests and `gemini-extension.json` to the package version in the release commit. The [MCP Registry workflow](.github/workflows/publish-mcp-registry.yml) then publishes the listing from the release tag through mcp-core's shared workflow, which sets the listing's version from the tag. See [the registry guide](docs/mcp-registry.md) for retries and the signing key.
- **Git hooks:** lefthook, configured in `lefthook.yml` and installed by `prepare`. `pre-commit` refuses commits on `main`, then lints and formats staged files and runs the type check; `commit-msg` repeats the branch rule for empty commits; `pre-push` refuses pushes to `main`, then runs `npm test`, the package's tests only; the agent tooling tests run in CI, and in `npm run verify` when something they read changed. See `docs/agents.md`.

## Run a tool without MCP

```bash
npx tsx scripts/run-tool.ts <tool-name> '<json-args>'
npx tsx scripts/run-tool.ts --list
```

Needs `TODOIST_API_KEY` in `.env`.

## Conventions (quick)

- Filenames: **kebab-case** (`find-completed-tasks.ts`)
- No barrel files — import directly from the file
- Priority: **`"p1"`–`"p4"` strings only**, never integers
- Clearing optional fields: special strings `"remove"` / `"unassign"`, never `null` (Gemini compatibility — see `AGENTS.md`)
- Tool parameters: Zod **raw shape** (`{ foo: z.string() }`), not `z.object({...})`
- Every new tool: add the name to `src/utils/tool-names.ts` and the tool to `src/tool-registry.ts` (everything else derives from it) and `src/index.ts`; add an annotation entry to `src/tools/tool-annotations.test.ts`; write a `<tool>.test.ts` — full checklist in `AGENTS.md`, and `src/tool-registry.test.ts` fails the build if those views disagree

## Start here if new

1. `src/mcp-server.ts` — see every tool wired up
2. `src/todoist-tool.ts` — the tool contract
3. `src/mcp-helpers.ts` — `registerTool()` behavior
4. `src/tools/add-tasks.ts` — canonical write tool
5. `src/tools/find-tasks.ts` — canonical read tool
6. `src/tool-helpers.ts` + `src/utils/` — what's already built
7. `AGENTS.md` — rules you must follow
