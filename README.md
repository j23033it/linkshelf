# linkshelf

Personal bookmark PWA on Cloudflare Workers + D1. Stage 1 provides authentication,
the complete initial schema, a placeholder home, and temporary authentication settings.
No ingestion, AI processing, bookmark screens or MCP tools are implemented yet.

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
| `/api/ingest` | Bearer `ios` / `extension` only; authenticated stub returns 501 |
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
- `src/client/`: temporary Preact screens, shared Japanese strings, light/dark styles.
- `migrations/`: initial whole-application schema and FTS triggers.
- `tests/`: real D1/Worker integration and crypto tests.
- `public/`, `scripts/`: PWA shell, reproducible icons and build-specific cache versioning.

Implementation references: [Workers static assets](https://developers.cloudflare.com/workers/static-assets/),
[Vite plugin](https://developers.cloudflare.com/workers/vite-plugin/reference/api/),
[SimpleWebAuthn](https://simplewebauthn.dev/docs/packages/server).
