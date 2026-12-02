# Delete confirmation diagnostic window

Related to https://github.com/todoist/Issues/issues/21787.

This is a logging experiment, not a deletion or client-compatibility fix. Observe for **3 days
starting when the instrumented package is verified deployed on the hosted endpoint**, not when
it is published to npm. Confirm `diagnostics.serverVersion` in the emitted events first.

## Question and placement

Which client/protocol/capability cohort refuses a delete, supplies unusable acceptance, or gets
an ask without a usable follow-up? Existing confirmation outcomes collapse refusals, cancellations
and malformed acceptance into `declined`; they say nothing about unanswered asks. Protocol tests
can demonstrate those mappings but cannot recover what the affected clients actually sent.

`src/mcp-helpers.ts` uses the supported mcp-core registrar hooks:

- **`MCP tool confirmation settled`**: extends the existing info-level JSON line with
  `diagnostics` for `delete-object`'s fixed `delete` question only. The existing `level`, `message`,
  `server`, `tool` and `outcome` fields are preserved. Core still deduplicates settlements across
  retries and independently publishes the unchanged host diagnostics-channel event. No second
  settlement or metric is emitted.
- **`MCP tool confirmation requested`**: one additional info-level JSON line after retries return
  an `inputRequired` result containing that delete question. This distinct placement records asks
  that never settle. It means the tool produced an ask, **not** that the client displayed it or
  that a timeout occurred. The result is returned unchanged, even if logging fails.
- **`MCP confirmation lookup failed`**: retains its warn-level message and fields (`server`,
  `tool`, `subject`, `error`). Aggregate reasons are retained, with Todoist's quoted-text redaction;
  arguments, question text and diagnostic payloads are not added to lookup failures.

There are no timers, inferred timeout events, observers, cross-request identifiers or retained
requests. A private `AsyncLocalStorage` scope holds only the synchronous normalized projection
for one invocation, including its retries. It prevents simultaneous clients from mixing in the
settlement hook, which has no request context. Unexpected projection failures omit `diagnostics`
rather than affecting the tool call.

## Safe projection

Fields under `diagnostics`:

- `serverVersion`: `TODOIST_MCP_VERSION`, the package/deployment cohort.
- `protocolEra`: `modern` (2026-07-28 or later) or `legacy`, from the request envelope, with
  negotiated-connection fallback.
- `clientFamily`: `claude_code`, `claude`, `other`, `missing`. Only anchored Claude/Claude Code
  name patterns are recognized; raw names never leave the projection. This is client-declared
  identity, not proof of which app or UI ran.
- `clientVersion`: only recognized families' numeric dotted versions (2–4 components, at most
  32 characters); otherwise `unknown`. Rejected values are not truncated.
- `identitySource`: `envelope`, `connection`, `absent`; envelope identity takes precedence.
  Stateless legacy requests can have no identity even after an earlier initialize.
- `capability`: `no_declaration`, `no_elicitation`, `url_only`, `form_implicit`, `form_explicit`.
  Mirrors core's envelope-first, connection-fallback `canAskWithForm`: empty elicitation implies
  form, and explicit form wins over URL.
- `answerShape`: only the fixed `delete` key is inspected; see below.

Answer categories are `explicit_decline`, `explicit_cancel`, `accepted_true`, `accepted_false`,
`accepted_missing_content` (absent/null content), `accepted_missing_confirm`,
`accepted_invalid_confirm` (a present non-boolean), `invalid_response` (other action/response
structure, including non-object accepted content), `missing_answer`, and `dropped_answer` (the
SDK lists the fixed key in `droppedInputResponseKeys`). Other response keys are ignored. Content
is never serialized, even when malformed or oversized.

No tokens, user/entity IDs, arguments, titles, questions, raw metadata, user agents or response
payloads are added. Versions are log fields, **not metric tags**. Existing host logging controls
and JSON-line stderr serialization stay in place; no collector, sampling rule or event cap is
added. Settlement volume is unchanged. The only extra line is per emitted delete ask, not per
read or every tool call; malformed replay loops can increase asks. Remove the temporary
requested event after diagnosis.

## Collection

Use the existing Datadog log path and text searches (the host can wrap this JSON string in its
outer `message`):

```text
service:todoist-ai-integrations env:production "MCP tool confirmation settled" "delete-object"
service:todoist-ai-integrations env:production "MCP tool confirmation requested" "delete-object"
```

Narrow by fixed strings such as `"accepted_missing_confirm"`, `"explicit_decline"` or
`"dropped_answer"`. Break down decoded events by server version, family/version, era, capability,
outcome and answer shape. Do not assume new fields are indexed. Before release, validate both
old text searches and extraction against representative hosted output. If the parser does not
extract the inner event, export only these filtered records through the existing interface and
decode the outer JSON stderr line's message:

```bash
jq '.message | fromjson'
```

No ingestion pipeline change is needed. Continue using the unchanged host counters:

```text
sum:mcp.tool_call.count{mcp_server:todoist,tool:delete-object} by {protocol_era,outcome}.as_count()
sum:mcp.tool_confirmation.count{mcp_server:todoist,tool:delete-object} by {outcome}.as_count()
```

The host's confirmation-metrics subscriber and monitoring queries still receive the same
channel schema, counts and tags. A normal tool result with `success: false` still counts as a
successful protocol exchange in the general tool-call counter, so consult confirmation logs.

## Interpretation and next action

- **`explicit_decline`, `explicit_cancel` or `accepted_false` while the reporter saw no UI:**
  give the client maintainer the declared version, capability and classification; investigate
  presentation/permissions. Do not infer a genuine user action from the client reply or bypass
  real refusals.
- **`accepted_missing_content`, `accepted_missing_confirm`, `accepted_invalid_confirm` or
  `invalid_response` with `declined`:** reproduce the response class in a focused compatibility
  test; obtain a client trace if its exact shape is needed. Choose a narrowly compatible form or
  clear non-writing error, never treat malformed acceptance as consent.
- **Modern asks with no corresponding cohort settlements, or repeated `dropped_answer` asks:**
  investigate input-required fulfilment/replay. The wrapped `{method, result}` probe demonstrates
  one possible dropped answer, not proof of the affected client's payload.
- **`unavailable`, especially legacy + `no_declaration`:** this branch proceeds to deletion. Check
  timestamp, deployed version, routing and returned result rather than changing confirmation.
- **`confirmed` followed by API errors:** use existing redacted tool errors and upstream
  diagnostics; confirmation was not the blocker.

These events provide cohort comparison, not pairing of individual modern requests across HTTP
exchanges. A missing settlement alone is **not proof of a server timeout**: modern asks can finish
their HTTP exchange immediately. Ask support for one timestamped retry and exact client/extension
versions during the window, then inspect existing `MCP HTTP request closed/aborted/error` events
around that timestamp where applicable. Do not retry deletion without confirmation after a
wait, or remap every decline to unavailable.

After the three-day window, if the affected cohort never appears, record the coverage gap and
hand over for a client-side trace; unrelated clients' successful confirmations do not establish
a compatibility fix. Publication, hosted deployment and this observation window must be verified
separately; this change does not schedule reinvestigation.
