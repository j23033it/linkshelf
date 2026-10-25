# linkshelf

Personal bookmark PWA on Cloudflare Workers + D1. Stages 1–2 provide authentication,
the schema, URL ingestion and background X/Web text retrieval, a placeholder home,
and temporary authentication settings. AI processing, bookmark screens and MCP tools
are not implemented yet.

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

Tests run in workerd with an isolated local D1, applying the real SQL migrations.
They test setup gating, WebAuthn challenge lifecycle, session issuance/refresh/revocation,
failure throttling, Origin checks, API boundaries, token purposes/rotation, AES-GCM, and
Japanese FTS5 insert/update/delete. Only WebAuthn signature verification is mocked;
options generation and all D1 operations are real. A real authenticator still needs
manual validation before production.

Tests use `@cloudflare/vitest-plugin` and read `wrangler.jsonc`, sharing its
`2026-10-19` compatibility date and flags with development and production.
See the [official migration guide](https://developers.cloudflare.com/workers/testing/vitest-integration/migration-guides/migrate-to-vitest-plugin/).

## Secrets

| Name | Purpose |
| --- | --- |
| `SETUP_SECRET` | Authorize the first passkey registration, only while no passkey exists |
| `ENCRYPTION_KEY` | AES-256-GCM encryption of stored AI API keys; base64-encoded 32 bytes |

The encryption utility stores a version, random 96-bit IV and authenticated ciphertext.
Keep the encryption key backed up securely; replacing it requires re-entering or
explicitly migrating previously encrypted API keys.

## Before production — parent agent / user

1. Review and commit the implementation. This child task does not commit or push.
2. With user approval, create D1. **The parent agent creates it later and replaces
   `REPLACE_WITH_D1_DATABASE_ID` in `wrangler.jsonc`.** No cloud database has been created.
3. Configure both Workers Secrets securely, and apply the migrations to production
   through an explicitly authorized operation. Never put their values in this repo.
4. Configure a private GitHub repository and Workers Builds: build command
   `npm ci && npm run build`, deploy command `npx wrangler deploy`, production branch
   `main`, and disable builds/deploys for nonproduction branches.
5. Verify the custom domain `linkshelf.0030514.xyz`, WebAuthn RP/Origin values, real
   passkey flows on iPhone/PC, cookie persistence, and shell update/offline behavior.
6. **Ask the user before every deployment**, including a push that triggers Workers Builds,
   remote resource changes, and any update to the Personal Lab index page.

Production migrations and deployment are intentionally not hidden inside build scripts.
There is no Cron trigger until stage 3. `migration/data/` is ignored and unused here.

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
| `GET /api/items/:id` | Session; item with JSON arrays decoded for inspection |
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
options are requested; no scheduled task is needed yet.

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
Trigram `MATCH` supports Japanese queries of at least **3 characters**; a later search API
must handle 1–2 character queries explicitly (for example, escaped `LIKE`). Local tests
verify trigram support and this short-query limitation. The parent agent should fold these
decisions into the canonical requirements/screens documents with its review commit.

## Layout

- `src/server/`: Hono entrypoint, generated-binding adapter, Web Crypto utilities.
- `src/server/auth/`: passkeys, sessions, one-time challenges, rate limiting, scoped tokens.
- `src/shared/url.ts`: pure URL normalization and shared-text URL extraction, reusable by migration.
- `src/server/content/`: bounded external fetches, X self-thread/quote parsing, HTML text extraction.
- `src/client/`: temporary Preact screens, shared Japanese strings, light/dark styles.
- `migrations/`: initial whole-application schema and FTS triggers.
- `tests/`: real D1/Worker integration and crypto tests.
- `public/`, `scripts/`: PWA shell, reproducible icons and build-specific cache versioning.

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
browser session → `web`. New saves schedule `fetchItemContent(db,id)` with `waitUntil`;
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
Active claims are not reclaimed. There is no Cron yet. Stage 3's AI entry point is marked after retrieval persistence.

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

Web retrieval limits the entire request/body to 12 seconds, five redirects, and 1 MiB
after decompression. Body reads explicitly honor the deadline even when a stream stalls. Only HTML/XHTML is parsed; other content keeps a filename title and
`fetch_status=failed,fetch_error=non_html`. One HTMLRewriter pass ignores irrelevant subtrees and
prefers article → main → general body text, including HTML with no explicit body tag.
Input is fed in 512-byte slices (4 KiB inside script/style) and canceled at the
30,000 UTF-16-unit collection limit or 256 parser events. The event limit records
`html_parse_limit`, with `done` if text exists or `failed` otherwise. Dense markup
can stop well before 30,000 characters; later article/main content may be omitted.
The already-fed slice finishes parsing before input stops. Quote text has a separate
combined 30,000-unit cap. These bounds retain useful summary/search text while reducing CPU work. HTML is never persisted or rendered. The
small `entities` dependency decodes HTML character references without adding a DOM or
article-extraction library. Charset priority is UTF-8/UTF-16LE/UTF-16BE BOM → HTTP header → real meta in the
first 4 KiB → UTF-8. Comments and script text cannot declare a charset. Shift_JIS and
EUC-JP are supported (tested in workerd). OG title/site metadata and author meta are retained.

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

Local CPU measurement: run `node scripts/bench-content.mjs` on Windows after `npm ci`.
It bundles the real extractor with the existing esbuild/Miniflare dependencies, starts
an isolated workerd, and reads that process's Windows user+kernel CPU counter before
and after 100 extractions (five warmups). Each fixture is about 512 KiB or 1 MiB:
normal paragraphs, single-character paragraphs, and a script-heavy page. Output reports
input bytes, bytes actually read, retained text, average CPU and average wall time.
All fixture responses are local mock streams; no cloud resources or external requests
are used. Workerd startup is excluded; mock streaming, extraction, and local request
handling are included. CPU counter granularity and other workerd background activity
add noise. These values do not establish production invocation CPU, which also includes
authentication and D1/FTS work; the [Workers CPU limit](https://developers.cloudflare.com/workers/platform/limits/#cpu-time)
still needs production observation after an authorized deployment.

Measured on 2026-10-26 (Windows, Node 24.11.0; 512 KiB / 1 MiB respectively):
normal paragraphs **5.938 / 5.938 ms CPU**, one-character paragraphs
**6.875 / 6.875 ms**, script-heavy HTML **7.969 / 8.281 ms** per extraction.
Actual input consumed was 8,192 / 4,096 / 262,144 bytes, retaining 4,210 / 250 / 0
characters. All six cases reached the parser-event limit: script-heavy pages can
stop before the useful body and remain `failed / html_parse_limit`. The 30,000-unit
text cap primarily helps pages with fewer, longer text nodes. The event cap is a
CPU/content tradeoff, not a guarantee of a complete article or a production CPU bound.
