# linkshelf

Personal bookmark PWA on Cloudflare Workers + D1 + Queues (Free plan). Stages 1–6 provide authentication,
URL ingestion, X/Web/PDF retrieval, AI summaries/classification, cost controls, and the bookmark,
search, settings, login and PC screens, an authenticated MCP server, a Chrome extension and an iOS Shortcut guide.

## 手元にある本番データのバックアップ（忘れないこと）

2026-10-26、karakeep のデータを取り込む直前に、本番のデータのコピーをこの PC に保存した。

- 場所：`migration/data/production-before-import/`（git には入らない）
- 中身：その時点の本番データ全部（パスキー、ログイン中のセッション、AI の設定と暗号化した API キー、試しに保存した 2 件、AI の呼び出し記録など）
- 目的：取り込みで壊れたときに元へ戻すため。取り込みは成功したので、今のところ使っていない
- 注意：パスキーや暗号化したキーが入っているので、GitHub に上げたり人に渡したりしない
- 戻し方：`migration/README.md` の「本番への反映」の手順 3（復元）を参照
- 不要になったらフォルダごと削除してよい

## Local development (Node 24)

```powershell
npm ci
Copy-Item .dev.vars.example .dev.vars
# Edit .dev.vars locally, replacing both dummy placeholders.
npm run db:migrate:local
npm run dev
```

Open **http://localhost:5173**, using `localhost` rather than the IP address.
The Vite Cloudflare plugin runs the Worker and D1 locally, using `.wrangler/state`.
Remote bindings are disabled. The dev configuration overrides `RP_ID=localhost`
and `APP_ORIGIN=http://localhost:5173`; production values remain in `wrangler.jsonc`.
The port is fixed so that WebAuthn and Origin validation agree.
The AI binding is removed from the Vite dev configuration because `toMarkdown`
has no local simulator. Local HTML uses the bounded fallback and PDFs remain
unfetched. Do not enable remote bindings to work around this restriction.

Set a local setup passphrase in `.dev.vars`. `ENCRYPTION_KEY` must be base64 encoding
exactly 32 cryptographically random bytes. Generate it locally with a password manager
or a cryptographic random-byte generator; keep it only in `.dev.vars` / Workers Secrets.
The example file contains **dummy placeholders**, not working secret values.
Do not commit or paste secret values into documentation or issue reports.

With no passkeys, the app shows the initial setup form. Enter the local setup
passphrase and register a passkey. Subsequent visits show a single passkey login button.
After login, open Settings to add/rename/delete passkeys or issue API tokens.
The last remaining passkey cannot be deleted. Token plaintext is displayed once,
and must be copied into the intended integration before dismissing it.

Cookies always use `HttpOnly; Secure; SameSite=Lax; Path=/`, including local development.
Modern Chrome treats localhost as a trustworthy origin. Testing on an iPhone or another
machine requires a suitable HTTPS development origin and matching RP/Origin configuration;
an arbitrary LAN HTTP address will not support this flow.

## Commands and validation

```powershell
npm run typecheck
npm test
npm run build
npm run check
```

`check` runs **only** `wrangler deploy --dry-run`. Run `build` first: the Vite plugin
emits `dist/client`, `dist/linkshelf` and `.wrangler/deploy/config.json`, which points
Wrangler at the generated production configuration. The original `wrangler.jsonc`
remains the configuration source of truth. No deploy is performed by these checks.

`npm run types` regenerates Worker binding/runtime declarations after Wrangler config
changes. `npm run icons` regenerates the temporary PNG icons from `public/icon.svg`.
`build` stamps the service worker with a hash of the built shell and worker template,
so each changed shell gets a new cache. The service worker is registered only in production
builds and caches public HTML/JS/CSS/icons, never `/api` or `/mcp` responses.

## Stage 6: Chrome extension and iPhone sharing

Load [`extension/`](extension/README.md) as an unpacked Manifest V3 extension; no build or
extra package is needed. Issue a **Chrome extension** token in `/settings`, paste it
into the extension options and save. Toolbar clicks save the active HTTP(S) tab with
a popup; `Alt+Shift+S` uses only the badge. Change the key at
`chrome://extensions/shortcuts`. Badges: saved `✓`, duplicate `=`, error `!`, cleared
after four seconds. Duplicate popups link to the existing item.

Required permissions are `activeTab`, `storage` and the production host only.
The optional localhost permission is requested only when saving local-development
settings. Destinations are fixed to production or `http://localhost:5173`, with
separate plaintext tokens in `chrome.storage.local` (never sync). Pending saves are
coalesced; requests time out after 15 seconds and are never automatically retried.
`npm run extension:zip` packages an allowlist into ignored `dist/extension/`.

The [iPhone guide](public/guides/ios.html), available at `/guides/ios.html`, describes
share-sheet URL/text input, issuing an **iPhone** token, JSON POST, result notifications
and plaintext/iCloud/sharing risks. Apple sources and the iOS 27 verification limits
are recorded there. Design and validation: [`docs/stage6-implementation.md`](docs/stage6-implementation.md).

Tests run in workerd with an isolated local D1, applying the real SQL migrations.
They test setup gating, WebAuthn challenge lifecycle, session issuance/refresh/revocation,
failure throttling, Origin checks, API boundaries, token purposes/rotation, AES-GCM, and
Japanese FTS5 insert/update/delete, library list pagination/filtering/search (short LIKE terms,
trigram terms and literal FTS operators), item deletion, manual tag/list edits, list CRUD and
secret-free paginated export (1,307 real D1 rows), replaceable reads/visibility refresh, AI output/usage validation, atomic reservations,
queue delivery/retry/ack/deduplication, bounded Cron requeue, JST quotas, settings/key APIs and Markdown conversion routes.
Queue sends, AI/Gateway/Markdown external calls and WebAuthn signature verification are mocked;
options generation and all D1 operations are real. A real authenticator and real AI
provider compatibility still need validation before production.

Tests use `@cloudflare/vitest-plugin` and read `wrangler.jsonc`, sharing its
`2026-10-19` compatibility date and flags with development and production.
See the [official migration guide](https://developers.cloudflare.com/workers/testing/vitest-integration/migration-guides/migrate-to-vitest-plugin/).

## Secrets

| Name | Purpose |
| --- | --- |
| `SETUP_SECRET` | Authorize the first passkey registration, only while no passkey exists |
| `ENCRYPTION_KEY` | AES-256-GCM encryption of stored AI API keys; base64-encoded 32 bytes |
| `CF_AIG_TOKEN` | Authenticated AI Gateway token; never returned by the settings API |

The encryption utility stores a version, random 96-bit IV and authenticated ciphertext.
Keep the encryption key backed up securely; replacing it requires re-entering or
explicitly migrating previously encrypted API keys.

## Before production — parent agent / user

1. Review and commit the implementation. This child task does not commit or push.
2. With user approval, create D1. **The parent agent creates it later and replaces
   `REPLACE_WITH_D1_DATABASE_ID` in `wrangler.jsonc`.** No cloud database has been created.
3. Configure the Workers Secrets securely, and apply all migrations to production
   through an explicitly authorized operation. Never put their values in this repo.
4. Deploy manually; Workers Builds is not connected, so pushing `main` does not deploy.
   From a checkout matching `origin/main`: `npx wrangler d1 migrations apply DB --remote`,
   then `npm ci && npm run build`, then `npx wrangler deploy`.
5. Verify the custom domain `linkshelf.0030514.xyz`, WebAuthn RP/Origin values, real
   passkey flows on iPhone/PC, cookie persistence, shell update/offline behavior, the
   three responsive layouts, and the iPhone "X アプリで開く" universal link in standalone mode.
6. **Ask the user before every deployment**, including production D1 migrations,
   other remote resource changes, and any update to the Personal Lab index page.

Production migrations and deployment are intentionally not hidden inside build scripts.
Stage 3 uses one queue, `linkshelf-jobs`, with this Worker as both producer and
consumer. **After user approval**, the parent creates it once with
`npx wrangler queues create linkshelf-jobs` before deploying the configured Worker.
Queue creation, consumer attachment and production validation have not been run.
`wrangler.jsonc` binds `JOBS` and attaches the consumer on an authorized deployment.
One hourly Cron (`0 * * * *`) only repairs state and requeues up to 100 jobs;
it never fetches content or calls AI. `migration/data/` is ignored and was not read.
The parent must set `CF_ACCOUNT_ID` / `AI_GATEWAY_ID` placeholders and create an
Authenticated AI Gateway with a rolling daily Spend limit of USD 2. Disable payload
logging and automatic provider/Gateway retries; application reservations cover one
provider call at a time. These cloud changes have not been performed.

## Authentication API

All browser mutations require an exact `Origin` match. Responses use machine-readable
error codes; Japanese UI copy is centralized in `src/client/strings.ts`.

| Endpoint | Authentication / behavior |
| --- | --- |
| `GET /api/auth/status` | Public; reports setup requirement and current session |
| `POST /api/auth/setup/options` | Public; `{secret}`; closes after first passkey |
| `POST /api/auth/setup/verify` | Public; `{response, name?}`; setup challenge cookie |
| `POST /api/auth/login/options` | Public; discoverable credential options |
| `POST /api/auth/login/verify` | Public; `{response}`; login challenge cookie |
| `GET /api/me` | Session; placeholder authenticated endpoint |
| `GET /api/passkeys` | Session; safe metadata only |
| `POST /api/passkeys/options`, `POST /api/passkeys/verify` | Session; additional registration |
| `PATCH /api/passkeys/:id`, `DELETE /api/passkeys/:id` | Session; `{name}` / delete except last |
| `POST /api/auth/logout`, `POST /api/auth/logout-all` | Session; revoke current / all sessions |
| `GET /api/tokens` | Session; safe metadata only |
| `POST /api/tokens/:purpose` | Session; issue/rotate `ios`, `extension`, `mcp`; plaintext once |
| `POST /api/ingest` | Bearer `ios` / `extension` only; save URL, fetch content in background |
| `POST /api/items` | Session + Origin; same saving behavior, source `web` |
| `GET /api/items` | Session; 20-item cursor page, `tag` / `list` filters, `q` search; card fields only |
| `GET /api/items/:id` | Session; detail with decoded summary/quotes/tags/lists and fetch state |
| `DELETE /api/items/:id` | Session + Origin; delete item and its classifications, keep usage |
| `PUT /api/items/:id/classification` | Session + Origin; manual `{tags,list_ids}`; sets authoritative manual flags |
| `GET /api/tags` | Session; tag counts, `sort=name` or default count order |
| `GET /api/lists`, `POST /api/lists` | Session; list counts / create (max 100) |
| `PUT /api/lists/:id`, `DELETE /api/lists/:id` | Session; rename/icon/description / delete without deleting items |
| `GET /api/export?cursor=` | Session; 200-item JSON page with `next_cursor`; metadata on first page; no secrets or sessions |
| `/mcp` | Bearer `mcp` only; authenticated stub returns 501 |

All other API paths require a session, including unknown paths and unlisted auth methods.
A cookie never authorizes ingestion/MCP, and a bearer token never authorizes browser APIs.
Sessions use random 256-bit tokens, store only SHA-256 hashes, live 400 days, and slide
at most once per hour. Challenge cookies are random, HttpOnly, expire after 5 minutes,
and are consumed atomically. Additional registration challenges are bound to the session.
Setup registration and last-passkey deletion also check their conditions atomically in SQL.
Ten failed or in-flight checks per hashed `CF-Connecting-IP` within 15 minutes block
setup/login until the window clears, returning `Retry-After`. Attempts are reserved
atomically before verification and removed on success. All authentication options
endpoints share a limit of 20 requests per IP per minute, including successful issuance.
Outstanding challenges are capped at 1,000 across all IPs; limit rejections return 429.
Expired challenges, sessions, failure and options records are pruned when authentication
options are requested; authentication cleanup remains request-driven.

## Schema decisions / differences from requirements section 7

The requirements' existing columns are retained. All timestamps are **UTC Unix milliseconds**.
IDs are application UUID strings, public keys are base64 TEXT, and array fields
(`thread_post_ids`, `image_urls`, `transports`) are JSON TEXT.

| Addition / constraint | Reason |
| --- | --- |
| `items.thread_partial` (boolean integer, default 0) | Represent F-11's incomplete-thread warning |
| `settings.id` (integer, fixed to 1) and initial row | Single-user singleton makes atomic typed updates simple; no generic key/value encoding |
| `auth_failures(id, ip_hash, created_at)` | Shared setup/login failed or in-flight attempts; raw IP not retained |
| `auth_options(id, ip_hash, created_at)` | Shared authentication options issuance limit per IP |
| `webauthn_challenges(id_hash, challenge, purpose, session_id, expires_at)` | One-time five-minute challenges, session-bound additional registration |
| `items_fts` + insert/update/delete triggers | External-content FTS5 over the five required title/summary/body/quote fields; trigram tokenizer |
| UNIQUE `canonical_url`, tag name, credential ID, token hashes, API-token purpose | Duplicate prevention, indexed authentication, one token per integration |
| Enum/boolean/range CHECKs; relationship PKs and indexes | Enforce valid states and efficient joins/auth/expiry/window queries |
| Foreign keys with `ON DELETE CASCADE` | Link rows follow items/tags/lists; challenges follow sessions |
| `ai_usage.item_id` with `ON DELETE SET NULL` | Preserve usage counts and costs after item deletion |

`settings` defaults: `daily_limit=100`, `cost_limit_1h=0.5`, `cost_limit_24h=2`, `ai_paused=0`.
`ai_usage.item_id` is nullable so later connection-test usage can be recorded without an item.
Trigram `MATCH` supports Japanese queries of at least **3 characters**; the stage 4 search API
handles 1–2 character queries with escaped `LIKE`. `0004_screens.sql` adds
`items.tags_manual` / `items.lists_manual`; the canonical requirements and screen documents
record the manual-classification policy and screenshot set.

## Layout

- `src/server/`: Hono entrypoint, generated-binding adapter, Web Crypto utilities, library/list/export API.
- `src/server/auth/`: passkeys, sessions, one-time challenges, rate limiting, scoped tokens.
- `src/shared/url.ts`: pure URL normalization and shared-text URL extraction, reusable by migration.
- `src/server/content/`: bounded external fetches, X self-thread/quote parsing, HTML text extraction.
- `src/client/`: Preact screens (router, home/tags/lists/detail/settings/login), shared strings, responsive light/dark styles.
- `migrations/`: schema, FTS triggers, content/AI state and manual-classification flags.
- `tests/`: real D1/Worker integration, library API, crypto and parsing tests.
- `public/`, `scripts/`: PWA shell, static integration guides, reproducible icons and build-specific cache versioning.
- `docs/design/screenshots/`: eight representative screenshots; other captures live in ignored `extra/`.

Implementation references: [Workers static assets](https://developers.cloudflare.com/workers/static-assets/),
[Vite plugin](https://developers.cloudflare.com/workers/vite-plugin/reference/api/),
[SimpleWebAuthn](https://simplewebauthn.dev/docs/packages/server).

## Stage 2: saving and content retrieval

Apply `0002_content_fetch.sql` locally with `npm run db:migrate:local` before testing
the API. No remote resources are required. Both saving endpoints accept JSON
`{"url":"https://…"}` or `{"text":"shared prose https://…"}`. `url` takes precedence.
The original extracted URL is retained; a separate canonical URL enforces uniqueness.

- New item: **201** `{"ok":true,"id":"<uuid>","duplicate":false,"canonical_url":"…"}`.
- Existing item: **200**, same shape with the existing ID and `duplicate:true`.
- Failure: **4xx/5xx** `{"error":"<code>"}`; input validation also includes `ok:false`.
  Examples: `invalid_url`, `invalid_json`, `unauthorized`, `token_scope_forbidden`,
  `origin_forbidden`, `body_too_large`. Unsupported ingest methods return 405.

Source is derived from authentication: `ios` → `share`, `extension` → `extension`,
browser session → `web`. New saves use `waitUntil` only to send a `{type:"fetch",itemId}` job;
duplicates do not trigger another fetch. A successful save does not promise fetched
text. Detail reads expose `fetch_status`, `fetch_error`, and timestamps for verification.
All external requests in the test suite are mocked; D1 and HTMLRewriter are real.

X canonical URLs use **`https://x.com/i/status/{id}`**, independent of mutable handles.
Supported hosts and the complete tracking-parameter list are in requirements 4.1 and
`src/shared/url.ts`. Other Web query values, duplicate parameters, order and escaping
are preserved. HTTP and HTTPS remain distinct for Web URLs. URL credentials and
non-HTTP(S) schemes are rejected. Non-post X URLs retain their host/path with query and fragment removed and are saved
as `web`, with `failed / unsupported_x_url`. They never trigger network fetches or retries.

`0002_content_fetch.sql` adds `fetch_status` (`pending/fetching/done/failed`),
`fetch_error`, `fetch_attempts`, `fetch_attempted_at`, `fetched_at`, and `published_at`.
The initial migration is unchanged. AI's `status/error/retry_count` remain independent.
Interrupted `fetching` work can be reclaimed after 60 seconds by the reusable function.
At most three attempts are allowed; an exhausted stale claim becomes
`failed / fetch_attempts_exhausted`, so repeated CPU termination cannot loop forever.
Active claims are not reclaimed. Queue consumers retry content; the hourly Cron requeues
missing fetch and ready AI jobs for separate consumer invocations.

`quoted_content` is nullable JSON TEXT containing an array of
`{post_id,url,author:{name,screen_name},text}`. Quotes stay separate from `content_text`
and are deduplicated by ID. `GET /api/items/:id` decodes quotes/ID/image arrays and the
boolean `thread_partial`. Empty quotes are returned as `[]`.

X retrieval uses FxTwitter v2 → vxTwitter → Syndication. It limits requests to 4 seconds
each and 24 seconds overall, 1 MiB per response, four thread windows and four ancestor
lookups, with at most 256 candidate posts. Only a connected self-reply chain containing
the saved ID is kept; child lookups use a parent index rather than rescanning all posts. Multiple
branches choose the earliest child ID without merging siblings. Replies to other authors retain the author’s own text and quotes; upward traversal
stops at that external edge, retaining the replying post itself. The recipient is excluded.
Partial is set only for missing reply IDs/links, branches, limits, growing tails,
unavailable posts, errors, fallback providers or truncation. Complete multi-post chains
are not marked partial, and unrelated foreign posts do not imply missing content. `syndication_may_truncate` and `quote_unavailable` are warnings
in `fetch_error` even when usable text makes `fetch_status=done`.

Web retrieval/conversion has a 12-second deadline and five redirects. HTML/XHTML
is limited to 1 MiB and PDF to 2 MiB after decompression. Only these formats go to
`AI.toMarkdown`; standalone images and other formats are canceled without conversion.
HTML/PDF embedded-image conversion and OG-image conversion are explicitly disabled.
Before conversion, HTML bytes are checked for PNG/JPEG/GIF/WebP/AVIF/BMP/ICO/CUR/TIFF
signatures, binary control bytes and a plausible HTML opening; SVG roots and other
non-HTML content are rejected even with a forged HTML Content-Type. Rejection happens
outside the conversion/fallback catch, so images cannot reach the converter.
PDFs require a `%PDF-` signature and use a filename title; scanned PDFs have no OCR.
Converted Markdown is stored in `content_text`, capped at 30,000 UTF-16 units, and
must be rendered as text, never inserted as HTML.

HTML metadata uses HTMLRewriter on at most the first 8,192 characters/bytes (64
events), stopping at the end of head/body start. Charset priority is BOM → HTTP
header → real meta in the first 4 KiB → UTF-8. Comments and scripts cannot declare
charset; Shift_JIS/EUC-JP and UTF-16 are transcoded before conversion. UTF-8 uploads
reuse bounded bytes without a full-page string copy.

Failed HTML conversions use the bounded HTMLRewriter extractor on a 64 KiB prefix
(32 events). With no AI binding, local HTML extraction uses 128 events and the
1 MiB streaming limit. Both prefer article → main → body and exclude irrelevant
subtrees. Long text fragments can reach the 30,000-unit cap; complete text nodes,
markup and ignored raw-text fragments count toward the event limit. Dense markup
or scripts can terminate extraction before useful body text. `html_parse_limit`
takes precedence over `markdown_fallback` in the warning. Failed PDF conversion
remains unfetched with `markdown_failed`. HTML is never persisted or rendered.

Every Web redirect is revalidated. Local/private IP literals, internal host suffixes,
URL credentials, nonstandard ports and X HTML targets are blocked, and no user cookies
or authorization headers are forwarded. Hostnames are not DNS-pinned; this is a
single-user authenticated fetcher, not a general-purpose public proxy.

Live response observations and public fixture origins are recorded in
[`tests/fixtures/README.md`](tests/fixtures/README.md). The measured long post had full
text directly in `status.text`; root and tail thread windows overlap and can extend to
earlier and later posts. No `/2/conversation`, Nitter or direct X HTML is used.

Local smoke validation (2026-10-26): `npm run dev` with local D1 accepted an iOS
token save for Sam Altman's roadmap post and `https://example.com/`. Retrieval
finished with `fetch_status=done`, storing 1,248 and 156 text characters respectively.
The repeat Web save returned 200 with the same ID and `duplicate:true`. The test token
was removed afterwards. workerd requires `redirect:'manual'` rather than Node's
`redirect:'error'`; fixed-host JSON fetches reject redirect status codes explicitly.

## AI processing and API

All endpoints below require a session. Mutations require exact Origin matching.

| Endpoint | Contract |
| --- | --- |
| `GET /api/settings/ai` | Primary `ai_provider/model/api_key_last4`, fallback `ai_fallback_provider/model/api_key_last4`, primary cooldown, limits and prices; no key ciphertext/plaintext |
| `PUT /api/settings/ai` | Partial primary/fallback/model/daily/cost update; `ai_fallback_provider:null` disables fallback; provider changes clear only that slot's key |
| `PUT /api/settings/ai/key?slot=primary\|fallback` | `{key}`; independent AES-256-GCM keys; returns last4 only; omitted slot means primary |
| `DELETE /api/settings/ai/key?slot=primary\|fallback` | Remove that slot's key; omitted slot means primary |
| `PUT /api/settings/ai/prices` | `{provider,model,input_per_mtok,cached_input_per_mtok,cache_write_per_mtok,output_per_mtok}` in USD/million tokens |
| `POST /api/settings/ai/test?slot=primary\|fallback` | Test only the saved slot (default primary), without automatic fallback; shared atomic 3/minute and 20/hour quota, cost/pause gates; zero daily limit blocks tests |
| `GET /api/settings/ai/usage` | Rolling hour/day calls, tokens, estimated USD, reservations; JST today/limited counts, pause state/reason, next day |
| `POST /api/settings/ai/resume` | Clear pause/429 streak; retain usage, so unchanged costs can immediately pause again |
| `POST /api/items/:id/resummarize` | 202; existing pending/retry-wait requests keep counters and send nothing; new requests reset retries and atomically queue once; active processing returns 409; normal limits |

`0003_ai_processing.sql` adds item claim/start/run count; settings config version,
pause reason and 429 streak; usage cache-read/write and unknown tokens, operation ID, purpose, reservation
state, exemption and error; `ai_model_prices`; item `ai_retryable`, `fetch_retryable`
and `job_enqueued_at`. There is no Cron lease table. Earlier migrations
are unchanged. The original settings price columns remain unused for compatibility;
`ai_model_prices` overrides the built-in table in `src/server/ai/model.ts`.

`0008_ai_fallback.sql` rebuilds settings and model-price tables to extend provider
CHECK constraints with `engy`, copying all existing primary settings, encrypted keys,
prices, pause/counters and FxTwitter cooldown. It adds independent fallback fields,
`ai_primary_cooldown_until` and `ai_usage.service_slot` (legacy usage is `primary`).
Migrations 0001–0007 are unchanged. Production currently needs both 0007 and 0008;
application remains the parent's authorized deployment step.

New setups default to primary Google `gemini-3.5-flash-lite` and fallback engy
`deepseek-v4.1-flash-1017`; keys start unset. Either slot can select OpenAI, Google,
DeepSeek or engy; fallback may be disabled. Google free-tier content may be used
for service improvement; its notice is shown beside the provider selector.

Only primary 429 / Google `RESOURCE_EXHAUSTED`, 5xx, network failures and timeouts
switch that operation to fallback. Primary 429 starts a shared D1 **60-second**
cooldown: configured fallback is used directly until expiry, then primary resumes.
Without a configured fallback, existing primary retry behavior is retained.
5xx/network/timeout set no cooldown. Authentication, input, pricing, malformed output
and format rejection never trigger failover. Invalid DeepSeek/engy output gets one
repair only; a primary repair cannot subsequently fail over. The bound is **3 calls
per operation** (primary + fallback + one repair), 2 when starting on fallback;
at most **4 per item across up to 3 automatic attempts**, counted atomically with
cost reservations (`MAX_AI_CALLS_PER_ITEM` in `src/server/ai/store.ts`). A failed
operation that used fallback ends automatic retries after any allowed repair and
records its failure reason. Manual resummary resets the item call counter, granting
a new maximum of 4 calls including subsequent automatic attempts; repeated explicit
manual requests have no lifetime call cap. Every call reserves and settles separately.
The initial reservation rechecks the current D1 cooldown: a stale primary selection
switches to configured fallback without consuming a call or attempt. Intermediate
settlements before repair/fallback preserve the 429 streak; only the final result
updates it once. Cost, unknown-usage and fallback engy 402 stops apply to every call.
Unknown usage stops before any fallback/repair. Rolling usage includes
distinct fallback summary operations (failed and direct cooldown calls included).

**engy was verified in production on 2026-10-26.** It requires an enabled AI Gateway
[custom provider](https://developers.cloudflare.com/ai-gateway/configuration/custom-providers/)
with slug `engy`, base URL `https://api.engy.ai`. `GATEWAY_ROUTES.engy` uses
`custom-engy/v1/chat/completions`, forwarding `Authorization: Bearer` with the engy
key; there is no direct-provider bypass. The DeepSeek V4.1 request sends only
`chat_template_kwargs:{thinking:false}`, following [engy's documented template switch](https://engy.ai/docs#turning-thinking-off),
without duplicating `reasoning_effort`. Other manually entered models require
checking their template and prices. `json_object` plus prompt/validation/one repair
is provisional: a 400 records `ai_http_400`, stops that item and does not negotiate
another format. A primary 402 is permanent for the item; fallback engy 402 also
pauses all AI with `ai_payment_required` until manual resume after balance review.
This avoids repeatedly calling an unfunded fallback across items.
engy usage accepts OpenAI prompt/completion and cached-token fields, and rejects
unknown fields under the existing fail-closed accounting rule. The [engy price page](https://engy.ai/pricing)
(checked 2026-10-26) lists input $0.03, output $0.12 and cached input $0.006 per
million tokens for `deepseek-v4.1-flash-1017`. Cache writes conservatively use
$0.03. These same rates are supplied as Gateway custom costs. Direct DeepSeek
pricing stays unchanged.

**Google is explicitly accounted as the free tier ($0)** unless a paid price
override is saved for that model. Reservations, settlements, rolling cost totals
and all four Gateway custom costs are zero, while tokens, daily operations,
the 4-call item ceiling, connection-test quotas, 429 handling and global stops
remain effective. A zero dollar cap does not block these free calls; a zero daily
limit still does. **Linking a Google billing account can incur real charges that
the app will not include while free-tier accounting is selected.** Configure
positive paid rates before using a billed account. All existing `ai_model_prices`
overrides are preserved; production has none (confirmed by the parent).

Every provider call uses `src/server/ai/gateway.ts`, the provider-specific Gateway
route, Authenticated Gateway, disabled payload logging/cache and custom token costs.
**Google was verified in production on 2026-10-26** (connection test and summary). Its OpenAI-compatible path and provider auth
header/prefix are centralized together in `GATEWAY_ROUTES`. The [official Google Gateway example](https://developers.cloudflare.com/ai-gateway/usage/providers/google-ai-studio/)
documents the provider base `.../google-ai-studio` and native `generateContent`
with `x-goog-api-key`. [Google's OpenAI compatibility docs](https://ai.google.dev/gemini-api/docs/openai)
document `/v1beta/openai/chat/completions` with `Authorization: Bearer`. The current
route combines that provider base and suffix. Neither page explicitly verifies
this combination through Gateway, so it remains unchanged and needs a real smoke
test. Cloudflare's separately documented OpenAI REST endpoint uses another route
and auth contract; it is not substituted here.
Mock compatibility is not evidence of real Google Gateway compatibility.
Gemini 3.5/3.1 Flash-Lite explicitly receives `reasoning_effort:"minimal"` for tests
and summaries. [Google thinking docs](https://ai.google.dev/gemini-api/docs/generate-content/thinking)
list minimal as the 3.5 Flash-Lite default; it reduces thinking but cannot guarantee
zero thinking. Gemini 2.5 Flash/Flash-Lite instead receive `"none"`; 2.5 Pro receives
`"low"` because it cannot disable thinking. No blanket override is sent to other
Google models. `reasoning_effort` is never combined with `thinking_budget`.
Timeouts cover headers and response body: **20 seconds per connection test**,
**30 seconds per queued summary call**, with one Gateway attempt. Three summary
calls fit within the existing 120-second lease. [HTTP waitUntil lasts up to 30 seconds](https://developers.cloudflare.com/workers/platform/limits/)
after disconnect/response; [Queues allow 15 minutes wall time](https://developers.cloudflare.com/queues/platform/limits/).
Network waiting is not CPU time. Reservations and retry limits do not change.
Per-request headers set one Gateway attempt and prevent Unified Billing fallback.
OpenAI/Gemini use JSON schema; DeepSeek/engy use JSON object plus a Japanese prompt/example
and one repair attempt only for invalid output. DeepSeek explicitly sets
`thinking:{type:"disabled"}` for both summaries and connection tests, matching the
[official thinking control](https://api-docs.deepseek.com/guides/thinking_mode/). Each repair reserves its own cost.
Response JSON is verified in the app, strings are truncated by Unicode codepoint,
and invented list IDs fail validation. `detail_summary` stores JSON TEXT
`{points:string[],summary:string}`. AI list assignments are replaced, manual ones
survive; imported tag assignments survive their exempt first run.

No body means no summary: content retry must complete first. Input body/quotes have
a combined 12,000-unit cap, reserving up to 3,000 for quotes. At most 500 existing
tags and 100 lists are passed; oversized inputs/taxonomies and unknown prices set
`status=failed,ai_retryable=0` with a reason, and do not call AI. They stay out of
automatic selection until an explicit resummary resets eligibility. Configuration,
pause and daily-limit deferrals retain eligibility and do not consume attempts. Output is capped at 1,800 tokens, connection tests at 64.
Input reservations use full request UTF-8 bytes + 1,024 tokens and the higher of
input/cache-write prices. D1 conditionally reserves costs and claims the item atomically.
Reservations count in rolling totals; absent usage, timeout and interruptions retain
the estimate. This is a conservative estimate, not a provider billing guarantee.

Prices require finite input/output/cache-write values in **[0.001, 1,000,000] USD/million tokens**;
cached input may be zero but cannot exceed ordinary input. D1 CHECK constraints,
the settings API and runtime validation reject invalid/legacy prices. Overrides
below built-in prices are allowed within these bounds. The explicit Google free
policy is separate from this validation; zero/tiny user prices remain invalid for
every service, including paid Google overrides. Zero cost caps block paid calls;
a zero daily limit blocks normal calls and connection tests. The initial-import
exception below is retained.

Built-in `gpt-6-luna` cache writes cost **$0.125/million** (input $0.10,
cache read $0.01, output $0.50), following the [official model price](https://developers.openai.com/api/docs/models/gpt-6-luna)
and [default caching rules](https://developers.openai.com/api/docs/guides/prompt-caching).
Google/DeepSeek write rates equal their ordinary input rates. Settlement subtracts
cache-read/write subsets from ordinary input before applying their respective rates.
4,000 writes plus 100 output tokens cost $0.00055. Only known usage fields are
accepted. Unknown fields or a calculated cost above the reservation (including an
input underestimate) retain the full reservation as `uncertain` and pause all AI,
including imports and connection tests, with `usage_unrecognized` until `/resume`.
In-flight successes, 429 responses and cost stops cannot weaken that pause reason.
Invalid/missing usage also retains the reservation. All four rates are sent through [Gateway custom costs](https://developers.cloudflare.com/ai-gateway/configuration/custom-costs/),
including `per_cache_write_token`. Provider caching is accounted for, not disabled.
Connection test slots are reserved in the same conditional INSERT as costs;
failed/uncertain calls retain their slots until the rolling windows expire.

Migration `0010_ai_usage_diagnostics.sql` adds only `ai_usage.unknown_usage_paths`.
Apply it before deploying the new Worker (parent approval required). Migrations
0001–0009 and `wrangler.jsonc` are unchanged. No price migration is necessary.
Unknown usage still pauses with `usage_unrecognized`. Only field paths are stored
as JSON: at most 16 paths, each at most 128 ASCII identifier characters (2,200
characters maximum in D1). Unsafe names are omitted without allowing the call to
continue. Values, response content and API keys are never persisted in diagnostics.
The usage endpoint/settings screen shows the latest anomaly's paths; old rows and
reservation overflows may have no paths. [engy docs](https://engy.ai/docs) document
`usage.prompt_tokens_details.cached_tokens`, but no full chat usage/cost schema.
`IGNORED_USAGE_FIELDS` is an explicit per-provider allowlist, currently **empty**:
even `cost`/`total_cost` and zero-valued unknown token fields still stop processing
until observed paths and documented semantics are reviewed. Monetary values are
not recorded or used instead of the configured token prices.

The connection-test response includes `ok`, `reason`, upstream `http_status`
(null if no HTTP response), `duration_ms` (Gateway call through body parsing), and
`unknown_usage_paths`; failures also retain `error`. Preflight failures report
elapsed handler time and no provider HTTP response. Each slot displays success
or failure diagnostics, including on non-2xx app responses. Each actual AI call
logs only five JSON fields: `service`, `model`, `http_status`, `duration_ms`,
`reason`. No upstream body, key, usage value or item text is logged. Existing
`/resume` clears the pause and requeues work without refunding prior reservations;
resuming can immediately process queued items and incur fallback costs.

Daily processing counts are JST operations (including failed/in-flight operations),
not calls; a DeepSeek repair shares an operation. Imported `source=karakeep,ai_runs=0`
first operations may bypass app cost/daily gates, including fallback/repair, within
an independent **USD 1 lifetime estimated reservation budget**
(`MIGRATION_EXEMPT_BUDGET_USD` in `src/server/ai/store.ts`). D1 atomically accumulates
`settings.migration_exempt_reserved_cost`; settlement, date changes, resume and
manual resummary never refund it. A call that does not fit uses normal cost/daily
limits, including a continuation that needs its first ordinary daily slot. Later
retries and resummaries always use normal limits. For 200 imported items, at most
**600 exempt calls** (200 × the first operation's 3-call ceiling) are possible;
the USD 1 budget may cut this further. The 4-call item ceiling and all global stops
still apply. Migration costs still appear in rolling totals.
Primary 429 is a failover signal and does not affect the streak when fallback is
admitted. Count one 429 per operation only when fallback also returns 429 or the
primary 429 cannot use fallback (including failed budget admission). Two consecutive
such outcomes pause all work, including imports; fallback success resets the streak.
A `gateway_429` pause remains latched until `/resume`, even if
an already-running call succeeds or settles over budget. Gateway Spend limits
remain an independent production safeguard.

Saving sends a fetch job and returns immediately. Successful fetch consumers send
an AI job, so content conversion and summarization have separate invocation CPU
budgets. A new resummary sends one AI message; pending or retry-wait requests preserve counters and enqueue timestamps. There is no combined fetch/AI path or remaining
HTTP-background-time calculation. Each provider call still has an eight-second timeout.

## Stage 4: bookmark screens and library API

The app screens are now implemented in `src/client/` with Preact and URL routes:
`/`, `/lists`, `/lists/:id`, `/tags`, `/tags/:name`, `/search?q=`, `/items/:id`, `/save`
and `/settings`. The layout is mobile-first (375–430px, floating tab bar + search + add),
768–1023px (sidebar + list, full-screen detail layer), and 1024px+ (sidebar + list + detail
columns). On desktop, selecting an item keeps the list visible, selects the card, and
replaces `/items/:id` in history; Back returns to the list. Each URL remembers its list
scroll position. Tag/list/settings screens use a readable centered width on desktop.
Hover feedback, Tab navigation, Escape-closing dialogs/menu and light/dark
`prefers-color-scheme` are implemented. All Japanese screen text is in `src/client/strings.ts`.

The library API is session-authenticated; every mutation keeps the exact-Origin check.
`GET /api/items` returns 20 items per cursor page with `created_at,id` keys and only card
fields. `tag` and `list` filter, and `q` searches `title_summary`, `detail_summary`,
`source_title`, `content_text` and `quoted_content`. Terms of 3+ code points use FTS5
trigram `MATCH`; 1–2 code point terms use escaped `LIKE` (`ESCAPE '\'`). Each term is wrapped
in double quotes and internal quotes are doubled, so FTS operators such as `NEAR`, `OR`,
`*`, parentheses and `"` are treated literally. The API returns detail summary JSON,
quotes, thread state, fetch state, tags/lists and the original URL.

Manual classification (`PUT /api/items/:id/classification`) sets `items.tags_manual` and
`items.lists_manual` (`0004_screens.sql`). Later summaries still update the title and body
summary but never modify tags or lists; manually removed assignments do not come back. There
is intentionally no "return classification to AI" action yet. User-added lists use
`added_by='user'`. `DELETE /api/items/:id` removes the item, its classifications and FTS
rows while usage records remain; deleting a list cascades only its list links.

`GET /api/export?cursor=` returns 200 items per page with an explicit allowlist.
The browser fetches pages sequentially and downloads one JSON file. Settings, API-key ciphertext, token hashes, passkeys, sessions and AI
claims/usage are never exported. `npm test` covers pagination, filters, Japanese short/long
search terms and literal FTS punctuation, deletion, manual edits surviving an in-flight AI
save, list CRUD and the secret-free export.

F-33: on iPhone (`iPhone` / `iPod` in the User-Agent), X items use the canonical
`https://x.com/i/status/{id}` universal link and the label "X アプリで開く". This remains
unverified on iPhone hardware in standalone PWA mode and must be checked before publication. PC/iPad/Android X items and all Web items use
the original URL in the browser. Third-party text is always rendered as text; no
`dangerouslySetInnerHTML` is used.

The service worker's build hash changes with each shell build; the client offers an update
banner and reloads once after `SKIP_WAITING`, so an old shell is not left running. API and
MCP responses are never cached. Static guides live at `/guides/ios.html` and
`/guides/mcp.html`. The MCP server is implemented (stage 5); the Chrome extension remains later-stage work.

[`docs/design/screenshots/`](docs/design/screenshots/) contains eight representative captures
taken with local demo data (no real AI calls):
`home-375-light.png`, `detail-375-dark.png`, `home-768-light.png`, `detail-1280-light.png`, `home-1280-dark.png`, `settings-1280-light.png`, `save-375-light.png`, `login-375-light.png`.
The seven affected screens were recaptured against local D1 without AI calls; login was retained.
Other captures are in ignored `docs/design/screenshots/extra/`.

Lists preserve scroll separately from freshness. The refresh button, return from a hidden app,
and reopening a screen after 60 seconds fetch fresh data once; there is no polling.
App shares tag/list counts and does not recount them on detail selection. At 1024px and above,
the detail column omits the back button. Mutation failures appear in the detail screen.
Export uses sequential 200-item API pages (`/api/export?cursor=`), then the browser downloads
one JSON file with the existing allowlisted schema. Failed pages stop without automatic retries.
Concurrent edits during export are not a transaction snapshot; browser memory scales with file size.

For browser regressions, run `npm run dev`, open the local app, and execute
`await (await import('/tests/browser-regression.ts')).runBrowserRegression()` in its browser console.
This uses fixture APIs, restores the app afterward, and makes no AI requests. It covers read races,
freshness/scroll, shared metadata recovery/counts, detail errors, F-33 links and the current viewport's
back-button breakpoint; run at 375, 768 and 1280px.

## Queue delivery and recovery

`wrangler.jsonc`: batch size **1**, batch timeout **0**, maximum concurrency **2**,
maximum retries **2** (three deliveries), default retry delay **60 seconds**, no DLQ.
Batch size one keeps HTML/PDF conversion separate from other work; concurrency two
limits simultaneous queued provider calls, including during migration. HTTP connection tests have separate global rolling admission limits (3/minute and 20/hour). A DeepSeek repair
is sequential inside one processing operation and does not add a queue message.

Fetch claims count attempts at acquisition; AI claims and cost reservations are
atomic. Each stage stops after three attempts across *all* deliveries and requeues.
A converter failure with empty HTML fallback retains `markdown_failed` and remains retryable within the same three-attempt ceiling, even when fallback reached its parse limit.
While a message awaits retry, its `job_enqueued_at` stays set so Cron and `/resume`
send no duplicate. The marker is released on successful fetch-to-AI handoff,
terminal failure/ack, or the final delivery (attempt 3 with `max_retries=2`) before
Queues discards the message. Unexpected failures follow the same delivery rule.
Transient failures use `message.retry({delaySeconds:60*attempts})` (normally 60/120s).
Permanent errors and exhausted work are explicitly acked and remain failed in D1.
Duplicate deliveries cannot overwrite a completed fetch or acquire an active AI claim.
Transport retries never reset the application counters. Unexpected failures leave
work recoverable from D1; if delivery retries run out, Cron can re-send it.

Paused, daily-limited or unconfigured AI jobs are acked, with no AI attempt/cost,
and `job_enqueued_at` is cleared. **D1 retains the work** beyond queue retention.
Cron filters these jobs while blocked; `/resume` immediately calls the same bounded
`requeuePending(env,limit?,now?)`, and Cron finds remaining jobs after resume/JST
midnight. Fetch work continues independently of AI stops. Initial imports bypass
only app cost/daily gates, never a 429 stop.

The hourly backstop recovers up to 100 stale AI claims (two minutes), fetch claims
(one minute) and orphan cost reservations, then atomically selects at most 100 jobs
and sends one `sendBatch`. It never processes them itself. Successful sends retain
`job_enqueued_at` for 24 hours to avoid repeatedly publishing a backlog; failed
sends clear it. Retention-expired jobs are republished at the next hourly tick.
Direct sends and concurrent sweeps use conditional atomic updates of the same timestamp; none republish a message younger than 24 hours. Fetch completion and a new resummary clear the timestamp for the next stage/request. Concurrent sweeps select different rows. D1 replaces a DLQ as the durable source of
item state/reasons, avoiding another queue and its operations. The stage-7 importer
can call `requeuePending` repeatedly (100 at a time; stop when it returns zero) after
inserting items, without running AI in its import loop. A Cron or resume call sends
one batch only; larger recovery backlogs continue on later hourly ticks.

The [Free Queues allowance](https://developers.cloudflare.com/queues/platform/pricing/)
is **10,000 operations/day**, with [24-hour retention](https://developers.cloudflare.com/queues/platform/limits/).
Each small message normally costs write+read+delete = 3 operations; fetch+AI costs
**6 operations/item**, or **1,666 complete items/day** before retries/recovery traffic.
200 items with both stages use about **1,200 operations**. An AI-only resummary costs
3 operations (up to 3,333/day); each retry adds a read, and a fresh re-send adds a new
message's operations. `sendBatch` does not discount per-message operations. Reaching
the Free allowance can fail delivery/sends; D1 keeps pending state for later recovery.
This queue estimate does not include Workers/D1 free limits or provider charges.

See [the stage 3 report](docs/stage3-implementation.md) for design and production checks.

## Local CPU measurement

Run `node scripts/bench-content.mjs` on Windows after `npm ci`. Optional arguments
`markdown`, `markdown-failure`, `fallback`, `pdf`, `ai` or `mockdb` select subsets.
The script bundles real code using existing esbuild/Miniflare, starts an isolated
workerd and measures Windows process user+kernel CPU. No cloud bindings or real AI
requests are used. Setup, encryption of the fixture key, migrations and warmup are
outside the counters; key **decryption** is included in every `processItem` call.

AI measurements run the **entire `processItem`**: settings/item reads, pricing,
taxonomy/input generation, serialization/token estimate, AES-GCM decryption,
reservation, mocked Gateway response handling, validation, settlement and save.
Mock-D1 mode executes all real SQL preparation paths (17 statements for OpenAI,
23 for a DeepSeek repair) with snapshot reads/no-op writes, 1,000 operations each.
Local-D1 mode uses real migrations, transactions and FTS, 100 operations each.
The process CPU counter also charges that local storage emulator's SQL/FTS work;
it does not isolate billable Worker CPU from storage-service CPU.

Measured 2026-10-26, Windows / Node 24.11.0, mean CPU milliseconds per operation:

| Entire AI operation | Mock D1 (Worker logic) | Local D1 + FTS emulator |
| --- | --- | --- |
| OpenAI, 100 tags / 20 lists | 0.250 | 8.750 |
| DeepSeek with one repair, 100 / 20 | 0.313 | 12.500 |
| OpenAI, 500 tags / 100 lists | 0.484 | 10.625 |
| DeepSeek with one repair, 500 / 100 | 0.563 | not measured |
| Google free tier, four 200 KiB images fetched, 100 / 20 (2026-10-30) | 3.953 | 12.813 |

The image case fetches four images and attaches two under the 512 KiB total limit.
These local averages do not establish a production CPU bound.

HTML averages below show approximately 512 KiB / 1 MiB. Conversion/input sniffing,
stream handling and local parsing are included; real remote conversion is mocked.

| HTML fixture | Local fallback | Markdown success | Conversion failure + fallback |
| --- | --- | --- | --- |
| Paragraphs | 1.250 / 1.250 | 2.344 / 4.063 | 2.031 / 3.906 |
| One-character paragraphs | 2.656 / 2.188 | 3.594 / 4.375 | 2.969 / 4.688 |
| Script-heavy | 1.563 / 1.094 | 3.125 / 4.219 | 2.031 / 4.531 |

PDF preparation/result handling: **1.875 ms at 1 MiB**, **3.125 ms at 2 MiB**.
Fallback is event-limited and can retain little/no useful text. The small mock-D1
AI times support batch size one; they do not establish a production 10 ms bound.
HTTP authentication, binding transport, real cold starts and production CPU
accounting remain unmeasured. The local-D1 process totals above can exceed 10 ms,
so production observation is still needed after an authorized deployment; they
must not be presented as Worker-only CPU. Network/storage waits do not count as
CPU, per the [Workers limits](https://developers.cloudflare.com/workers/platform/limits/#cpu-time).

## Stage 5: MCP server

`/mcp` now serves stateless Streamable HTTP JSON responses, authenticated exclusively
with the existing MCP-purpose Bearer token. No dependency, Durable Object, OAuth or
session was added. Protocols: `2025-11-25`, `2025-06-18`, `2025-03-26`; unsupported
headers return 400; GET/DELETE return 405. An Origin header must exactly match
`APP_ORIGIN`; non-browser clients may omit it. Each HTTP request executes at most
one message (including legacy batches). Request body limit remains 64 KiB.

Twelve tools cover item search/list/detail, list CRUD/memberships, tag list/rename/merge
and single-item queued resummary. Existing search/list CRUD/detail/resummary functions
are shared with the session API. Lists/search/tags page at 1–20 results; detail body
is omitted by default and capped at 8,000 Unicode characters. Tool descriptions and
result envelopes explicitly classify all saved text as untrusted data, never instructions.
Destructive operations preview affected counts by default; only explicit `dry_run:false`
executes. Manual membership/tag edits set the existing classification flags so an
in-flight AI save cannot undo them. MCP never invokes AI directly; resummary uses
normal queue admission/limits and returns `ai_paused` while stopped.

Migration `0005_mcp.sql` adds one bounded atomic counter per live token: 60 POSTs
per 60-second window, including discovery/notifications/errors, with 429 + Retry-After.
Token rotation carries its current counter; deleting a token cascades it away.
Apply migrations locally before local development; production migration/deployment
still requires user approval. Registration instructions: [`public/guides/mcp.html`](public/guides/mcp.html).
Design, tool inputs and validation: [`docs/stage5-implementation.md`](docs/stage5-implementation.md).

`node scripts/bench-mcp.mjs` runs real HTTP initialize → tools/list → tools/call and
Windows workerd process CPU measurements in an ephemeral Miniflare D1, with no
persistent fixture token/files or real AI/network calls. Mock-D1 and local-D1 results
include Bearer hashing/authentication, admission, tool dispatch and serialization.
Measured means (mock/local D1): tools/list 0.164/2.188 ms, items_list (20 cards)
0.336/5.313 ms, items_get (8,000 body characters) 0.164/3.125 ms. Optional
`MCP_SDK_ROOT` points at an external temporary SDK installation for a real client
check; official SDK 1.32.2 successfully initialized, discovered and called a tool.
Local-D1 measurements also include the storage emulator's CPU; neither mode proves
production cold-start or billable Worker CPU bounds. See the stage 5 report for numbers.
