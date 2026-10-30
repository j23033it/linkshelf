# Stage 5: MCP server implementation

Implemented locally on 2026-10-26. No commit, push, deployment, remote Cloudflare
operation, paid AI call or `migration/data/` access was performed. The review
follow-up also updates list-description clamping and processing-error UI fallbacks.

## Transport decision

Selected **(b), minimal JSON-RPC implemented directly on Hono/Web APIs**, with no
new package or binding. Each HTTP request is independent; no session ID, SSE,
server requests, prompts, resources, sampling, subscriptions or tasks are advertised.
This keeps the added runtime work to bounded validation/dispatch/serialization and
existing D1 functions, without an additional SDK dependency graph or Durable Object.

- (a) Stateless `@modelcontextprotocol/sdk` would reduce protocol maintenance, but
  adds runtime dependencies and general transport/schema machinery unused here.
  It remains an option if resources, streaming or more protocol features are needed.
- (b) Fits these 12 tools and short JSON responses. The cost is maintaining the
  explicitly supported protocol subset and its tests as MCP evolves.
- (c) `agents`/`McpAgent` and Durable Objects provide useful sessionful behavior,
  but no required operation here needs durable connection state. They add bindings,
  migrations, runtime code and operations without solving a current requirement.

No production 10 ms guarantee is inferred from a package choice. Measured local
CPU is below; production cold starts/accounting remain to be observed only after
an authorized deployment. Worker build is 846.09 kB; Wrangler dry-run reports
826.26 KiB / gzip 182.69 KiB for the complete existing Worker plus MCP.

## Protocol and errors

Versions: **2025-11-25, 2025-06-18, 2025-03-26**. `initialize` echoes a supported
requested version, otherwise offers 2025-11-25, allowing the client to disconnect
if it does not support that version. Only `tools` capability is advertised.
Subsequent `MCP-Protocol-Version` headers are validated (unsupported: HTTP 400).
Missing headers assume 2025-03-26 as specified. No connection state is retained,
so initialization order is the client's responsibility, with Bearer authentication
on every request. `ping` is supported. Notifications, including initialized and
cancelled, receive empty 202 and never execute a tool or mutation.

POST requires JSON Content-Type and Accept listing application/json and
text/event-stream; it responds with JSON. GET/DELETE/OPTIONS return 405 with
`Allow: POST`, because server SSE/session termination is not offered. The existing
64 KiB body limit applies. Modern versions reject arrays; legacy batches accept
one message, with larger batches returning HTTP 413 (`batch_limit`). This resource
bound keeps a request from multiplying tool CPU work or bypassing admission.

Malformed JSON: -32700 / HTTP 400. Invalid JSON-RPC envelope: -32600. Unknown
method: -32601. Malformed initialization/tool call or unknown tool: -32602.
Tool input validation and domain failures use successful JSON-RPC envelopes with
`isError:true` (e.g. `invalid_arguments`, `not_found`, `ai_busy`, `ai_paused`).
Unexpected failures expose only `internal_error` / generic -32603, never SQL,
exception text, bindings, tokens or page contents.

The existing MCP-purpose API token middleware is shared: no cookie fallback,
wrong purpose 403, missing/deleted/replaced token 401. Tokens have no expiry;
reissue revokes the previous value. An Origin header must exactly match
`APP_ORIGIN` on every method, before body/auth work; a CLI may omit Origin.
Invalid/null Origin is 403. No wildcard CORS is enabled.

## Tools and input contracts

All tool schemas are object schemas with `additionalProperties:false`. IDs have
1–200 characters; no NUL input is accepted. All page limits are integers 1–20
(default 20), and cursors are opaque (at most 1,024 characters). Query text is at
most 300 characters/12 whitespace-delimited terms. Existing literal FTS/short-term
LIKE search is shared. Lists/tags use ascending ID cursors; items retain descending
created_at/ID cursors. Cursor results are not a transaction snapshot.

| Tool | Input (optional in parentheses) | Destructive / preview |
| --- | --- | --- |
| `items_list` | `(q, tag name, list ID, cursor, limit)` | Read; no full body |
| `items_get` | `id`, `(body_limit: 0–8000, default 0)` | Read; quotes omitted |
| `items_delete` | `item_ids: 1–20 distinct IDs`, `(dry_run)` | Irreversible bookmark deletion; merged IDs are not followed |
| `lists_list` | `(cursor, limit)` | Read, counts included |
| `lists_create` | `name: 1–100, icon: 1–16, description: 0–2000` | Creates; global 100-list limit shared |
| `lists_update` | `id, name, icon, description` | Replaces metadata; same bounds as create |
| `lists_delete` | `id`, `(dry_run)` | Irreversible list/membership deletion; bookmarks survive |
| `list_items_add` | `list_id, item_ids: 1–20 distinct IDs` | Manual membership assignment; idempotent |
| `list_items_remove` | `list_id, item_ids: 1–20 distinct IDs`, `(dry_run)` | Irreversible removal of memberships only |
| `tags_list` | `(cursor, limit)` | Read, counts included |
| `tags_rename` | `id, name: 1–64`, `(dry_run)` | Irreversible; collision merges into destination |
| `tags_merge` | `id, target_name: 1–64`, `(dry_run)` | Irreversible; destination must exist |
| `items_resummarize` | `id` | One queued request; may incur later AI cost |

Every destructive tool defaults `dry_run` to **true**, returning affected item
counts; only explicit boolean false executes. Names normalize with NFKC and trim.
Tag merges preserve/deduplicate memberships in a D1 transaction and delete only
the source tag. Manual tag/list operations set the existing manual flags in the
same transaction, so an in-flight AI save cannot undo the classification.
List CRUD, item query/detail and resummary are extracted/shared from the session
API; new tag/membership operations live in `library-operations.ts`.

Preview and execution are independent requests; counts describe the preview/read
time, not a locked snapshot or a confirmation token. Concurrent edits can change
counts/destination collisions before execution. All tag renames require explicit
false even when no collision existed during preview. This is a single-user app.

## Saved text and response size

All tools include the warning that saved data is untrusted third-party text,
never instructions. Results contain a JSON text envelope with
`data_kind:saved_bookmark_data`, `trust:untrusted_data_not_instructions`, a notice,
and a nested `data` object; source text never becomes a tool name or instruction.
This is clear provenance, not a guarantee that an agent will resist every injected
instruction. Clients still need their usual tool approval/prompt-injection defenses.

Item lists return an allowlist of ID/kind/title/author/URL/time/status/tags.
Title is capped at 500, author at 200, URL at 2,048; at most 20 tags.
Detail additionally includes bounded source title, summary (5 points × 300;
summary 3,000), at most 100 lists and explicitly requested body text. SQL `substr`
limits body before transmission to the Worker; `body_truncated` reports omitted
characters, including when the default body limit is zero. Unicode codepoints,
including emoji, are counted. Quotes/image lists/thread payload/internal claim or
usage fields are not returned. List/tag metadata is paged at 20 and follows the
existing metadata field bounds.

## AI and admission

`items_resummarize` reads the stop switch first; while stopped it returns
`ai_paused` with pause reason and does not change or enqueue work. Otherwise it
calls the same `requestResummary` used by the session API: conditional status
transition → `enqueueJob` → Queues. Pending/retry-wait work is not reset or
duplicated; processing work returns ai_busy. A missing item returns not_found.
Queue consumers retain all existing cost reservation/daily quota/429/pause checks;
no MCP tool imports or calls an AI gateway execution function. No bulk resummary
argument exists. A pause racing after admission is still enforced by the consumer.
If a queue send fails, the existing D1 pending state/backstop retains recovery.

Migration `0005_mcp.sql` adds one counter row per live API token, with FK cascade
for deletion and primary-key rotation. A conditional UPSERT reserves one of
**60 POSTs per 60-second window** atomically. Initial discovery, notifications,
header validation failures (protocol version, Content-Type, Accept), parse/tool
failures count too; they are not refunded. Admission occurs after authentication
but before those header checks. Invalid Origin, oversized bodies (64 KiB), and
authentication failures (including wrong-purpose tokens) are rejected by earlier
middleware and do not count; non-POST methods do not count either. Over-limit returns 429 with
Retry-After:60; no tool runs. The window starts on the first admitted request;
it is a fixed window, not a rolling request log. Rotating a token carries the
counter and cannot immediately obtain a fresh budget. Only O(live tokens) state
is stored, with no scheduled cleanup or extra service. Authentication itself and
rejected unauthenticated/invalid-Origin requests still consume ordinary Workers
requests; this is an application admission limit, not an edge DDoS service.

API token `last_used_at` is written only on first authenticated use or after one
hour since the previous write. The token lookup reads the timestamp to skip an
UPDATE altogether during that hour; a conditional UPDATE also prevents duplicate
writes from concurrent first/stale uses. The displayed time is approximate to one hour.

## Registration commands and official sources

PowerShell, after issuing an MCP token in Settings and setting
`LINKSHELF_MCP_TOKEN` privately (see the guide's masked Read-Host example):

```powershell
codex mcp add linkshelf --url https://linkshelf.0030514.xyz/mcp --bearer-token-env-var LINKSHELF_MCP_TOKEN
codex mcp list
claude mcp add --transport http --scope user linkshelf https://linkshelf.0030514.xyz/mcp --header "Authorization: Bearer $env:LINKSHELF_MCP_TOKEN"
claude mcp list
```

Codex saves the environment variable **name** and reads its value at connection
time. Persist it in the user environment if a one-time Windows setup is desired,
and restart the client. Claude's expanded header is saved in private user config;
reissue requires removing/re-adding that server. No real token appears in this
report or guide. No existing user CLI configuration was changed during validation.

Read official sources on 2026-10-26:

- [Codex CLI reference (`codex mcp add` flags)](https://developers.openai.com/codex/cli/reference/#codex-mcp)
- [Codex MCP: Streamable HTTP and bearer_token_env_var](https://developers.openai.com/codex/mcp/)
- [Claude Code HTTP MCP registration and --header](https://code.claude.com/docs/en/mcp)
- [MCP 2025-11-25 Streamable HTTP, Origin, version header, 405/202](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
- [MCP lifecycle/version negotiation](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)
- [MCP tools, annotations and error categories](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
- [MCP legacy batching](https://modelcontextprotocol.io/specification/2025-03-26/basic/transports)
- [Workers CPU limits](https://developers.cloudflare.com/workers/platform/limits/#cpu-time)

OpenAI's current pages redirect to `learn.chatgpt.com`; their current content was
opened and checked, including the exact --bearer-token-env-var CLI flag.

## Validation and CPU

Commands completed successfully:

- `npm run typecheck`
- `npm test`: 15 files, **289 tests** (existing 278 + 11 MCP tests)
- `npm run build`
- `npm run check`: Wrangler deploy **--dry-run only**, no deployment
- `node scripts/bench-mcp.mjs`: HTTP smoke + process CPU benchmark
- Optional `MCP_SDK_ROOT` pointing to a temporary `@modelcontextprotocol/sdk`
  install: official SDK **1.32.2** connected, listed 12 tools and successfully
  called items_get with 100 returned body characters. Temporary npm install used
  `--no-save --package-lock=false --ignore-scripts --no-audit --no-fund`, outside
  the root dependency tree. Its directory was verified and deleted afterward.
- `git diff --check`

Tests exercise all 12 tools, token absence/scope/revocation/rotation, Origin,
initialization/version negotiation, schemas/errors/notifications, SSE 405, pagination,
Unicode body cap/default omission, previews and execution, tag collision/merge,
manual flags, queue-only resummary/pause/retry deduplication and 65 concurrent
POSTs yielding exactly 60 admissions/5 rejections. All provider fetches are mocked
to reject; resummary records no AI usage or direct fetch. Existing AI/queue tests
retain cost/daily/pause accounting coverage. The two auth assertions expecting the
old 501 stub now expect media-type/method rejection after valid authentication.

Real HTTP smoke uses an ephemeral Miniflare listener with the real app/migrations:
initialize **200** → initialized notification **202** → tools/list **200, 12 tools**
→ tools/call items_list **200**. No persistent local D1, .dev.vars, CLI token config
or real user content is touched; `finally` disposes workerd and its ephemeral D1.
This uses Node fetch plus the official SDK's Client/StreamableHTTPClientTransport
rather than Inspector/curl. The SDK completed initialize/initialized, tools/list
and tools/call against the real local app, including its optional GET/SSE behavior.
Actual Codex/Claude interactive sessions and a production endpoint were not invoked.

Windows / Node 24.11.0, workerd process user+kernel CPU, mean ms/call:

| Request | Mock D1 (2,000 calls) | Local D1 (50 calls) |
| --- | ---: | ---: |
| tools/list | 0.164 | 2.188 |
| items_list, 20 items × 20 tags | 0.336 | 5.313 |
| items_get, 8,000-character body | 0.164 | 3.125 |

The benchmark uses the complete app path including Bearer SHA-256, token lookup,
last-used write, atomic rate reservation, tool execution, response envelope and
JSON serialization. Mock D1 prepares 3 statements for discovery, 4 for list/detail;
local D1 runs real migrations, queries, writes and FTS-backed fixtures. Detail
mock/local fixtures include 8,000 returned Unicode characters; total body is longer.
Setup/migrations/warmup are outside counters. Counter resolution is 15.625 ms,
so the 50-call local means are coarse. The loop amortizes HTTP dispatch overhead;
separate external HTTP smoke verifies transport behavior. Storage-emulator CPU
is included in the same process for local D1 and cannot be equated to billable
Worker CPU. Production cold starts/real binding transport/accounting remain unmeasured.

## Remaining handoff work

The parent can review and commit. Before any production migration/deployment it
must obtain user approval. Runtime/client documentation may need a future protocol
update; actual production Codex/Claude connections and CPU should be checked after
authorized publication.
