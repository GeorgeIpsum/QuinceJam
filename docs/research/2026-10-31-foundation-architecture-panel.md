# QuinceJam Foundation: final design

Date: 2026-10-31. Scope: the "Foundation" milestone only (monorepo, Cloudflare topology, metadata DB and schema, auth, entitlements and rate limiting, BoardRoom DO skeleton, self-host story, CI/CD, observability, dev loop). No canvas, no billing.

Standing question from the owner ("is there something besides CRDT for multiplayer / multi-source edits?"): yes, and the answer shaped one part of this design. See "Sync model and the non-CRDT seam" in section 2. Short version: the production families are (1) server-ordered last-writer-wins per object property (Figma/FigJam, which explicitly say they are not using true CRDTs; Excalidraw with per-element version counters), (2) server-reconciliation / client-rebase engines (tldraw sync in a Durable Object, Replicache -> Rocicorp Zero, Linear), (3) Operational Transformation (Google Docs, ShareDB; strong for linear text, awkward for scene graphs), (4) event-sourced command logs with deterministic replay (LiveStore), and (5) coarse locking / object ownership. CRDTs (Loro, Yjs, Automerge) are the only family that gives true offline merge plus git-like history without server code per conflict, which is why Loro stays, but the BoardRoom keeps document bytes opaque behind a `SyncEngine` seam so a Figma-style engine can be dropped in later as an experiment and measured with the Go load generator.

---

## 1. Three approaches at a glance

**P1. Cloudflare-native maximalist.** Strongest idea: structural self-host parity. The exact `wrangler deploy --dry-run` bundles run inside Miniflare (workerd plus Cloudflare's own KV/R2/D1/Queues/ratelimit simulators) in one container, so there is no second implementation of any binding to drift from production; only AI and Email need shims. Also the best realtime auth design (60 s HS256 board tickets with entitlement limits embedded in the claims, so `rt` never touches a database; revocation by closing sockets by tag). Dealbreaker as judged: the per-workspace Durable Object as the primary metadata store with a non-transactional D1 projection (`user_workspaces`, `share_link_index`, `workspaces_index`) healed by an outbox and a nightly cron. That is a dual-write distributed-systems problem shipped before the canvas exists, makes billing reconciliation and admin queries fan-out jobs, and sits on top of a Better Auth-on-D1 identity layer that verification showed is non-atomic for multi-step writes. It also pinned the self-host runtime to a Miniflare 5 beta option surface.

**P2. Portable Core / thin Cloudflare runtime.** Strongest idea: a boring product layer. Postgres is the only system of record (Drizzle, partitioned `usage_events`, `UPSERT ... RETURNING` quota checks, a `subscriptions` table already shaped for Stripe/Polar), Better Auth's organization plugin supplies workspaces/members/invites, there is exactly one DO class, the DO treats document bytes as opaque (`meta.codec`), blob storage is the durable copy with `BoardRoom.load()` rebuilding from the last snapshot, and `qj selfhost doctor` exists. It also gives the clearest written answer to the non-CRDT question. Dealbreaker as judged: six ports times two drivers (S3 via aws4fetch, a Postgres jobs table, a hand-written SMTP-over-`connect()` client, OpenAI-compatible LLM, LRU, token bucket) plus a Go ticker sidecar, a router Worker and a hand-maintained Cap'n Proto template, all because it refuses Miniflare's simulators in self-host. That is the largest parity surface of the three, and Rust/wasm is essentially not exercised (the board model is duplicated in TS and Rust).

**P3. Rust-first learning vehicle.** Strongest idea: the complete learning payload and the best "later milestones" scaffolding: a pure `qj-core` Rust crate with native `cargo test`, the full Loro Rust `ExportMode` surface (verification showed `StateOnly` and `SnapshotAt` are Rust-only), `WorkspaceMeter` DO for strict quotas, DO-backed `JobQueue`/`RateLimiter` as self-host drivers that need no sidecar, `gen-capnp.ts` deriving the workerd config from the wrangler files, `spec/features.yaml` as the single source for entitlement keys, a `check-do-lifecycle` CI rule, Neon branch-per-PR, ADRs. Dealbreaker as judged: a workers-rs Durable Object in the hot path from day one. 5-15 s incremental rebuilds, experimental RPC forcing a hand-rolled api->DO HTTP protocol, cross-language HMAC parity, a ~1.17 MB gzipped Loro wasm (larger than the proposal cited), and a $5/month floor from day one. Verification also found its self-host Hyperdrive designator (a `network` service) is wrong; it must be an `external` tcp service.

### Judges' scores

| Proposal | Self-host parity | Solo velocity / free tier | Learning + foundation | Total (of 30) |
|---|---|---|---|---|
| P1 Cloudflare-native maximalist | 8.0 | 6.5 | 7.5 | **22.0** |
| P2 Portable Core | 7.0 | 7.5 | 6.5 | 21.0 |
| P3 Rust-first | 7.0 | 4.5 | 8.5 | 20.0 |

P1 is the base. The grafts below are exactly what all three judges converged on: P1's runtime and realtime design, P2's product layer (Postgres + organization plugin + opaque bytes + durable-copy snapshots), P3's `WorkspaceMeter`, pure-Rust `qj-doc`, `features.yaml`, CI lifecycle rule and ADR habit.

---

## 2. Recommended design

### 2.1 Principles that decide every tie

1. One codebase, one set of bundles, two runtimes: Cloudflare in prod, Miniflare-on-workerd in Docker for self-host. Adapters only where Cloudflare has no local equivalent (AI, email delivery, optional BYO S3).
2. Postgres is the only system of record for metadata. Durable Objects hold per-board document state and per-workspace strict counters; nothing else.
3. D1 and KV are not used anywhere. Two fewer simulators, no non-atomic auth, nothing trapped in dev-tool formats.
4. The DO is TypeScript in Foundation. Rust lives in `crates/qj-doc` (board schema, board-as-text, native tests) compiled to wasm for the browser and linked natively by the CLI. The DO treats Loro bytes as opaque.
5. Everything that will matter for billing (plans, features, subscriptions, overrides, usage ledger, audit) is modeled now in Postgres; no provider code.

### 2.2 Repo layout

```
quincejam/
  package.json                     # pnpm 10 workspace root (packageManager pinned); scripts: dev, build, gen, test, lint, check, selfhost:*
  pnpm-workspace.yaml              # packages: apps/*, packages/*, sdks/ts, tools/*; catalog pins wrangler, miniflare, workerd, loro-crdt
  turbo.json                       # futureFlags: { experimentalCargoWorkspaces, experimentalGoWorkspaces, experimentalTaskCommand }
  Cargo.toml                       # [workspace] members = ["crates/*"], resolver = "3"; [workspace.metadata] name = "qj-cargo"
  Cargo.lock
  rust-toolchain.toml              # channel = "stable" (>= 1.91), targets = ["wasm32-unknown-unknown"]
  go.work                          # go 1.25; use ./go/sdk ./go/loadgen ./go/mailrelay   (last path segments must be unique)
  go.work.sum
  biome.json  lefthook.yml  .npmrc
  .github/workflows/               # ci.yml, deploy-staging.yml, deploy-prod.yml, selfhost-image.yml, neon-preview.yml
  docs/adr/                        # 0001-sync-model-crdt-vs-alternatives.md, 0002-postgres-over-d1.md, 0003-miniflare-as-selfhost-runtime.md
  apps/
    web/                           # Vite + React 19 SPA; wrangler.jsonc (assets only); src/console/ (in-app console); public/wasm/ (qj-doc)
    api/                           # Hono 4 + hono-openapi (zod v4) + Better Auth + Drizzle; src/{index.ts, auth.ts, routes/v1/*, mcp/*, internal/*}
    rt/                            # Realtime Worker: src/{index.ts, do/board-room.ts, do/workspace-meter.ts, sync/{engine.ts, loro-engine.ts}}
    jobs/                          # Queue consumers + crons: src/{index.ts, consumers/*, crons/*}
    selfhost/                      # Dockerfile, compose.yaml, server.ts (Miniflare bootstrap), migrate.ts, shims/ai-shim/, caddy/Caddyfile, .env.example
  packages/
    db/                            # Drizzle schema (schema/*.ts), migrations/*.sql, client.ts (postgres.js via HYPERDRIVE), seed.ts (from spec/features.yaml)
    auth/                          # createAuth(env) Better Auth factory + client; ticket.ts (HS256 board tickets, TS mint + verify)
    entitlements/                  # types generated from spec/features.yaml, resolveEntitlements() pure fn, assert helpers
    adapters/                      # getAI(env), getMailer(env), getBlobs(env); cloudflare/, selfhost/, console drivers
    protocol/                      # zod schemas: WS frames, REST DTOs, queue messages, webhook payloads; msgpackr codecs
    do-schema/                     # SQL DDL + migrate() for BoardRoom and WorkspaceMeter SQLite (schema_version table)
    log/                           # structured JSON logger, request-id middleware, Sentry wrapper (no-op without DSN)
    doc-engine-wasm/               # wasm-pack output of crates/qj-doc for the browser (committed .d.ts, artefact built in CI)
    config/                        # tsconfig.base.json, biome preset, vitest presets
  crates/
    qj-doc/                        # pure Rust: board schema over loro 1.17 (Tree/Map/MovableList/Text), validation, board-as-text codec, history helpers; lib + cdylib
    qj-cli/                        # `qj` CLI (clap, reqwest, tokio-tungstenite); uses qj-doc natively and qj-sdk
    qj-sdk/                        # progenitor-generated client from spec/openapi.json
  go/
    sdk/                           # oapi-codegen client, module github.com/quincejam/quincejam/go/sdk
    loadgen/                       # WebSocket load generator (N clients x M boards, latency histograms); used by CI smoke and the CRDT-vs-LWW experiment
    mailrelay/                     # HTTP JSON -> SMTP (STARTTLS) sidecar for self-host
  sdks/
    ts/                            # @quincejam/sdk via @hey-api/openapi-ts + hand-written realtime client
    python/                        # openapi-python-client output; pyproject (uv); driven by a plain `gen` task, not experimentalPythonWorkspaces
  spec/
    openapi.json                   # emitted by `pnpm --filter api gen:openapi`; committed; CI fails on drift
    features.yaml                  # entitlement feature keys, kinds, plan defaults (source for packages/entitlements types and packages/db seed)
    ws-protocol.md                 # frame catalogue and versioning
    board-text.md                  # board-as-text (.qj.yaml) format
  tools/
    gen/                           # gen-openapi.ts, gen-sdks.sh, gen-features.ts, check-drift.sh
    scripts/                       # check-do-lifecycle.ts, size-report.ts, do-export.ts, seed-plans.ts
```

Turborepo notes baked into `turbo.json`: `cache: true` must be set explicitly on `qj-doc#build` (library crate builds are uncached by default); declare `inputs` for any `include_str!` that leaves a crate and `env` for build-script variables; `cargo run`/`go run` tasks are never cached; Go module names derive from the last path segment, so `go/sdk`, `go/loadgen`, `go/mailrelay` are distinct and the pnpm package is `@quincejam/sdk` to avoid a graph-name collision; `go` and `cargo` must be on PATH for every `turbo` invocation including `turbo prune` in CI images (ship a devcontainer and install both toolchains in every workflow job). Remote cache: Vercel Remote Cache (free, zero ops, embedded sccache for Cargo) by default; the AdiRishi Workers+R2 cache is a documented alternative.

### 2.3 Cloudflare topology

Workers (names, suffix `-staging` for the staging env):

| Worker | Domain (prod / staging) | Role | Key bindings |
|---|---|---|---|
| `qj-web` | `quincejam.com` / `staging.quincejam.com` | Static Assets SPA (`not_found_handling: single-page-application`, `run_worker_first: ["/healthz", "/.well-known/*"]`); no data access | `ASSETS` |
| `qj-api` | `api.quincejam.com` / `api.staging.quincejam.com` | Better Auth at `/auth/*`, REST `/v1/*`, `/openapi.json`, MCP at `/mcp` (Streamable HTTP), ticket minting, webhooks mgmt, usage ledger writes | `HYPERDRIVE`, `BLOBS` (R2), `EVENTS` + `WEBHOOKS` (Queue producers), `BOARD_ROOM` + `WORKSPACE_METER` (DO, `script_name: qj-rt`), `AI`, `EMAIL` (send_email, prod only), `RL_AUTH`, `RL_API_FREE`, `RL_API_PRO`, `METRICS` (Analytics Engine), `VERSION` |
| `qj-rt` | `rt.quincejam.com` / `rt.staging.quincejam.com` | Exports DO classes `BoardRoom` and `WorkspaceMeter` (both `storage: "sqlite"`); WS upgrade `/v1/boards/:id/ws?ticket=`; REST `/v1/boards/:id/snapshot` and `POST .../updates` for SDKs/CLI/offline sync | `BOARD_ROOM`, `WORKSPACE_METER` (self), `BLOBS`, `EVENTS`, `HYPERDRIVE` (WorkspaceMeter only), `TICKET_SECRET`, `TICKET_SECRET_PREV`, `METRICS` |
| `qj-jobs` | no route | Queue consumers `qj-events` (batch 100, timeout 5 s, retries 5, DLQ `qj-dlq`) and `qj-webhooks` (batch 10, retries 8, delay 30 s); crons `*/5 * * * *` (usage rollup, meter flush sweep) and `0 3 * * *` (snapshot GC, audit export, partition creation) | `HYPERDRIVE`, `BLOBS`, `EMAIL`/mailer, `AI`, `BOARD_ROOM`, `WORKSPACE_METER` |

Why both DO classes live in `qj-rt`: a Worker whose config contains `exports` entries cannot use `wrangler versions upload` (verified), so keeping `qj-api` and `qj-web` free of DO exports lets them use PR preview versions and gradual rollouts, while `qj-rt` always deploys with plain `wrangler deploy` behind the CI lifecycle rule.

Declarative DO lifecycle in `apps/rt/wrangler.jsonc`:

```jsonc
"exports": {
  "BoardRoom":      { "type": "durable-object", "storage": "sqlite" },
  "WorkspaceMeter": { "type": "durable-object", "storage": "sqlite" }
}
```

`qj-api` binds them with `durable_objects.bindings: [{ name: "BOARD_ROOM", class_name: "BoardRoom", script_name: "qj-rt", environment: "<env>" }, ...]`. `migrations` arrays are never used (mutually exclusive with DO entries in `exports`). Renames use the three-deploy `state: "renamed"` flow; a `deleted` tombstone destroys data and is gated by CI and prod approval.

Environments: `env.staging` and `env.production` blocks per Worker; non-inheritable bindings (R2, Queues, DO, Hyperdrive) redefined per env with `-staging` suffixes; routes use `custom_domain: true`. Hyperdrive configs `qj-pg-production` (Neon `main` branch) and `qj-pg-staging` (Neon `staging` branch); Free allows 10 configs. R2 buckets `qj-blobs`, `qj-blobs-staging`. Queues `qj-events`, `qj-webhooks`, `qj-dlq` (+`-staging`). Observability `head_sampling_rate` 1 on staging, 0.1 on prod. Compatibility date pinned per Worker (`2026-10-01`) and bumped deliberately (the 2026-04-07 WebSocket close-frame auto-reply change is an example of why).

### 2.4 Metadata DB: Postgres (Neon) via Hyperdrive

Decision: Postgres 17 on Neon (Free: 0.5 GB, 100 CU-hours/month, branching) reached through Hyperdrive (Free: 10 configs, ~20 origin connections, 100k queries/day, 60 s statement cap, TLS required) with `postgres.js` over `cloudflare:sockets`; Drizzle ORM; `drizzle-kit generate` SQL migrations committed under `packages/db/migrations`. Only `qj-api` and `qj-jobs` open Postgres connections (plus `WorkspaceMeter` for its flush); `BoardRoom` never does. Self-host: `postgres:17` container through the same `HYPERDRIVE` binding (Miniflare's hyperdrive plugin points it at an `external` tcp service), so no code branches.

Why not D1: no self-host path outside Miniflare's simulator, Better Auth's D1 dialect runs multi-step auth writes non-atomically (verified), and cross-tenant billing/admin queries want one relational store. Why not the Workspace-DO-as-store: dual-write drift (judged dealbreaker). The "new tech" budget is spent on Hyperdrive + Neon branching, DO SQLite for boards and meters, workerd/Miniflare as a product runtime, and Rust->wasm.

Ids are ULIDs as `text` unless noted; timestamps are `timestamptz`; Better Auth tables use its defaults with `modelName` mapping where renamed.

**Better Auth core**
- `user(id PK, name, email UNIQUE, email_verified bool, image, is_anonymous bool, handle UNIQUE NULL, created_at, updated_at)`
- `session(id PK, user_id FK, token UNIQUE, expires_at, ip_address, user_agent, active_organization_id NULL, created_at, updated_at)`
- `account(id PK, user_id FK, provider_id, account_id, access_token, refresh_token, id_token, access_token_expires_at, refresh_token_expires_at, scope, password NULL, created_at, updated_at)`
- `verification(id PK, identifier, value, expires_at, created_at, updated_at)`
- `passkey(id PK, user_id FK, name, public_key, credential_id UNIQUE, counter int, device_type, backed_up bool, transports, aaguid, created_at)`

**Workspaces (organization plugin, remapped)**
- `workspace(id PK, name, slug UNIQUE, logo NULL, metadata jsonb, created_at)`  (organization -> `workspace`)
- `member(id PK, workspace_id FK, user_id FK, role text CHECK IN ('owner','admin','member'), created_at, UNIQUE(workspace_id, user_id))`
- `invitation(id PK, workspace_id FK, email, role, status text, expires_at, inviter_id FK, created_at)`

**Boards and access**
- `boards(id PK, workspace_id FK, title, slug, created_by FK user, visibility enum('private','workspace','link'), doc_codec text DEFAULT 'loro-v1', doc_schema_version int, snapshot_key text NULL, snapshot_seq bigint DEFAULT 0, doc_frontiers jsonb NULL, size_bytes bigint DEFAULT 0, thumbnail_key NULL, last_edited_at, archived_at NULL, deleted_at NULL, created_at, updated_at; INDEX(workspace_id, updated_at DESC))`
- `board_acl(board_id FK, principal_type enum('user','workspace'), principal_id text, role enum('owner','editor','commenter','viewer'), granted_by FK, created_at; PK(board_id, principal_type, principal_id))`
- `share_links(id PK, board_id FK, token_hash text UNIQUE, role enum('editor','commenter','viewer'), password_hash NULL, allow_anonymous bool, expires_at NULL, max_uses int NULL, use_count int DEFAULT 0, created_by FK, revoked_at NULL, created_at)`
- `board_versions(id PK, board_id FK, label, message NULL, frontiers jsonb, snapshot_key, author_id FK, parent_version_id NULL, created_at; INDEX(board_id, created_at DESC))`  (schema only; git-like history UX is a later milestone)

**Programmatic surfaces**
- `api_keys(id PK, workspace_id FK, user_id FK, name, prefix char(8) UNIQUE, key_hash, scopes text[], last_used_at NULL, expires_at NULL, revoked_at NULL, created_at)`
- `webhooks(id PK, workspace_id FK, url, secret_hash, events text[], active bool, failure_count int DEFAULT 0, created_at)`
- `webhook_deliveries(id PK, webhook_id FK, event_type, payload jsonb, status enum('pending','ok','failed','dead'), attempts int, next_attempt_at NULL, response_code int NULL, created_at; INDEX(webhook_id, created_at DESC))`

**Plans and entitlements**
- `plans(id text PK ('free','pro','team','selfhost'), name, is_default bool, is_public bool, rank int, created_at)`
- `plan_features(plan_id FK, feature_key text, value jsonb {kind:'limit'|'flag'|'enum', value}; PK(plan_id, feature_key))`  (keys from `spec/features.yaml`: `boards.max_per_workspace`, `board.max_bytes`, `board.max_concurrent_editors`, `workspace.max_members`, `history.retention_days`, `storage.max_bytes`, `api.rpm_tier`, `api.requests_per_day`, `ai.units_per_day`, `webhooks.max`, `sharelinks.enabled`, `sharelinks.password`, `guests.allowed`, `export.formats`)
- `subscriptions(id PK, workspace_id FK, plan_id FK, status enum('active','trialing','past_due','canceled','paused','comped'), provider enum('none','stripe','polar') DEFAULT 'none', provider_customer_id NULL, provider_subscription_id NULL, provider_price_id NULL, current_period_start NULL, current_period_end NULL, cancel_at NULL, trial_end NULL, metadata jsonb, created_at, updated_at; UNIQUE partial index on workspace_id WHERE status IN ('active','trialing','past_due','comped'))`
- `entitlement_overrides(id PK, scope_type enum('workspace','user'), scope_id text, feature_key, value jsonb, reason, expires_at NULL, created_by FK, created_at; INDEX(scope_type, scope_id))`
- `billing_customers(scope_type, scope_id, provider, provider_customer_id, created_at; PK(scope_type, scope_id, provider))`  (empty until billing)

**Usage and audit**
- `usage_events(id bigint GENERATED, workspace_id, user_id NULL, board_id NULL, feature_key, qty bigint, occurred_at, idempotency_key text UNIQUE, meta jsonb) PARTITION BY RANGE(occurred_at)` monthly; the nightly cron creates next month's partition
- `usage_counters(workspace_id, feature_key, period enum('day','month','lifetime'), period_start date, qty bigint, updated_at; PK(workspace_id, feature_key, period, period_start))`
- `audit_events(id PK, workspace_id, actor_type enum('user','api_key','system','share_link'), actor_id, action text, target_type, target_id, ip inet NULL, user_agent NULL, meta jsonb, created_at; INDEX(workspace_id, created_at DESC))`

**Durable Object SQLite (per object; DDL in `packages/do-schema`, idempotent `migrate()` keyed on a `schema_version` table)**
- `BoardRoom`: `meta(k TEXT PK, v BLOB)` (board_id, workspace_id, codec, schema_version, snapshot_seq, snapshot_vv, snapshot_key, size_bytes, ent_json, ent_fetched_at); `updates(seq INTEGER PK AUTOINCREMENT, bytes BLOB, author TEXT, ts INTEGER)` (one row per flush, not per message); `snapshot(part INTEGER PK, bytes BLOB)` (chunks of 900 KB; the row limit is 2 MB)
- `WorkspaceMeter`: `counters(feature_key TEXT, period_start TEXT, qty INTEGER, dirty INTEGER, PK(feature_key, period_start))`; `ent_cache(k TEXT PK, json TEXT, fetched_at INTEGER)`

**Blob keys (R2 `qj-blobs` / S3)**: `boards/{board_id}/snap/{seq}.loro`, `boards/{board_id}/versions/{version_id}.loro`, `boards/{board_id}/thumb.png`, `uploads/{workspace_id}/{ulid}.{ext}`, `usage/{workspace_id}/{yyyy-mm}.ndjson`, `audit/{workspace_id}/{yyyy-mm-dd}.ndjson`, `exports/{job_id}.zip`.

### 2.5 Auth

`packages/auth/createAuth(env)` builds Better Auth (pinned 1.7.x) with `database: drizzleAdapter(db, { provider: "pg" })`, `baseURL: env.PUBLIC_API_URL`, `basePath: "/auth"`, `trustedOrigins` from env, `advanced.crossSubDomainCookies: { enabled: true, domain: ".quincejam.com" }` (disabled when `QJ_SINGLE_HOST=true` in self-host), `session.cookieCache` enabled (5 min) to keep Hyperdrive's 100k/day Free query budget off the hot path, and `advanced.database.generateId: ulid`.

Plugins: `passkey()` from `@better-auth/passkey` with `registration.requireSession: false` + `resolveUser` for passkey-first onboarding (shipped in 1.6); `magicLink({ sendMagicLink })` through `getMailer(env)`; `anonymous({ onLinkAccount })` re-pointing `boards.created_by`, `board_acl` rows and `usage_events` to the linked user; social Google + GitHub (only when client ids are set, so self-host works without them); `organization({ schema: { organization: { modelName: "workspace" } }, allowUserToCreateOrganization: u => !u.isAnonymous, creatorRole: "owner" })`; `bearer()` so SDKs/CLI can present session tokens; `openAPI()` so the auth section lands in `spec/openapi.json`.

API keys: `qj_live_<prefix>_<secret>` / `qj_test_...`; SHA-256 `key_hash`; scopes `boards:read`, `boards:write`, `workspace:admin`, `mcp`; Hono middleware resolves to `ctx.principal = { type, userId, workspaceId, scopes }`; the MCP server reuses the same resolver (`Authorization: Bearer qj_...`).

Board tickets (`packages/auth/ticket.ts`): `POST /v1/boards/:id/ticket` (session cookie, bearer, API key, or `?share=<token>`) checks `board_acl` / `share_links` / `visibility`, asks `WorkspaceMeter` for the resolved entitlements, writes a `board.session` usage event, and returns an HS256 token `{ sub, bid, wid, role, cid, anon, lim: { editors, bytes }, jti, exp: now+60s }` signed with `TICKET_SECRET`. `rt` verifies with `TICKET_SECRET` then `TICKET_SECRET_PREV` (two-secret rotation) and never touches Postgres. Revocation: on ACL change `api` calls `BOARD_ROOM.get(boardId).revoke(userId)`, which closes sockets tagged `u:{userId}` with code 4401. Share-link tokens are 32 random bytes base64url stored as SHA-256; link passwords via WebCrypto PBKDF2. ES256 via the Better Auth `jwt` plugin and JWKS is the documented alternative if a shared secret between Workers ever becomes a problem.

Self-host: `PUBLIC_URL` drives `baseURL`, `rpID` and cookie domain; `QJ_AUTH_SECRET` and `TICKET_SECRET` are generated into `/data/secrets.json` on first boot; `MAIL_DRIVER=console` prints the first magic link to the container log so the operator can sign in before SMTP is configured.

### 2.6 Entitlements and rate limiting

`spec/features.yaml` is the single source: `tools/gen/gen-features.ts` emits `packages/entitlements/types.ts` (feature key union, kinds) and `packages/db/seed.ts` (plans + plan_features rows). `resolveEntitlements({ plan, overrides, usage }) => Entitlements` is a pure, dependency-free function returning `{ [key]: { limit, used, remaining, source: 'plan'|'override' } }`. Precedence: `SELFHOST=1` -> plan `selfhost` (unlimited unless `SELFHOST_PLAN` is set); else active/trialing/past_due/comped subscription -> plan; else `plans.is_default`; then `plan_features`; then non-expired `entitlement_overrides` (workspace scope, then user scope; later `created_at` wins).

`WorkspaceMeter` DO (one per workspace, `idFromName(workspaceId)`) is the single serialization point for money-adjacent counts: `check({ feature, delta })` compares `counters + delta` against the cached limit in one SQLite transaction and returns `{ ok, used, limit }`; `getEntitlements()` returns the resolved object, cached 5 min in `ent_cache` and refreshed from Postgres on miss; `invalidate()` is called by `api` on subscription/override change; a 60 s alarm flushes dirty counters to `usage_counters` via Hyperdrive and clears the alarm when clean so the object can hibernate. `api` middleware `requireEntitlement('boards.max_per_workspace')` calls the meter before the Postgres write. `BoardRoom` enforces `board.max_concurrent_editors` on upgrade and `board.max_bytes` on ingest from the limits embedded in the ticket (no outbound calls). Denials are `ENTITLEMENT_EXCEEDED` with `feature_key`, `current`, `limit` (402-style body, 429 status) so UI and SDKs can upsell later.

Usage ledger: `recordUsage({ workspaceId, featureKey, qty, idempotencyKey })` inserts `usage_events`; hard daily quotas (`api.requests_per_day`, `ai.units_per_day`) go through `WorkspaceMeter.check`. The 5-minute cron rolls `usage_events` into month/lifetime `usage_counters` and appends NDJSON to `usage/{ws}/{yyyy-mm}.ndjson` in the blob store, which is the ledger a billing provider reconciles against. Billing later = a webhook handler writing `subscriptions` rows; nothing else changes.

Rate limiting, three layers:
1. Native `ratelimits` bindings (approximate, per Cloudflare location, `period` 10 or 60, static per namespace, so one namespace per tier): `RL_AUTH` (1001, 20/60 s by IP) on `/auth/*` and ticket minting; `RL_API_FREE` (1002, 300/60 s) and `RL_API_PRO` (1003, 3000/60 s) keyed by `u:{userId}` | `k:{prefix}` | `ip:{ip}` on `/v1/*` and `/mcp`, selected by `api.rpm_tier`. Self-host: Miniflare's ratelimit simulator resolves the same bindings (single process, so exact).
2. Strict quotas in `WorkspaceMeter` (daily request and AI counts, boards, members, storage).
3. Per-socket token bucket in `BoardRoom` (120 frames/s, 1 MiB max frame) stored in the WebSocket attachment so it survives hibernation. Better Auth's own limiter stays on for auth routes.

### 2.7 BoardRoom DO skeleton and the sync model

**Sync model and the non-CRDT seam.** `apps/rt/src/sync/engine.ts` defines `SyncEngine { ingest(bytes, author): { accepted, broadcast } ; since(vv): bytes ; snapshot(): bytes ; loadFrom(snapshot, updates[]) }`. `LoroEngine` (shipped) wraps `loro-crdt` 1.17 and only needs the four JS export modes (`snapshot`, `update` from a version vector, `shallow-snapshot`, `updates-in-range`). Because one DO per board is a single ordering point, a `ServerLwwEngine` (Figma-style: server-ordered last-writer-wins per object property, tree moves cycle-checked server-side, no vector clocks) or a rebase engine (tldraw/Zero style) can be dropped in later behind the same frames, persistence and auth. `boards.doc_codec` records which engine wrote a board; mixed-mode boards are not supported. `go/loadgen` is the measuring stick for that experiment; ADR-0001 records the trade-off (CRDT is the only family that gives offline merge and git-like history for free; LWW is cheaper and what FigJam uses).

```ts
// apps/rt/src/do/board-room.ts  (TypeScript, SQLite-backed, Hibernation API)
import { DurableObject } from "cloudflare:workers";
import { LoroEngine } from "../sync/loro-engine";
import { migrateBoard } from "@quincejam/do-schema";
import { verifyTicket } from "@quincejam/auth/ticket";
import { decodeFrame, frame } from "@quincejam/protocol";

type Attach = { uid: string; cid: string; role: Role; anon: boolean; lim: { editors: number; bytes: number }; bucket: { t: number; ts: number } }; // <= 16 KiB

export class BoardRoom extends DurableObject<Env> {
  private engine?: LoroEngine;             // lazily loaded; dropped on last close so the object hibernates light
  private pending: Uint8Array[] = []; private pendingBytes = 0;
  private sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { migrateBoard(this.sql); });                 // idempotent DDL, schema_version
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));   // keepalive never wakes the object
  }

  async fetch(req: Request) {
    const url = new URL(req.url);
    if (req.headers.get("Upgrade") === "websocket") {
      const c = await verifyTicket(url.searchParams.get("ticket"), this.env);          // HS256, TICKET_SECRET then _PREV; 401 on failure
      const editors = this.ctx.getWebSockets("r:editor").length;
      if (c.role === "editor" && editors >= c.lim.editors)
        return Response.json({ code: "ENTITLEMENT_EXCEEDED", feature_key: "board.max_concurrent_editors" }, { status: 429 });
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], [`u:${c.sub}`, `r:${c.role}`]);                 // max 10 tags, 256 chars each
      pair[1].serializeAttachment(<Attach>{ uid: c.sub, cid: c.cid, role: c.role, anon: c.anon, lim: c.lim, bucket: { t: 120, ts: Date.now() } });
      const e = await this.load();
      pair[1].send(frame.hello({ seq: this.lastSeq(), vv: e.versionVector(), codec: "loro-v1", peers: this.presence() }));
      this.broadcast(frame.join({ cid: c.cid, uid: c.sub }), pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (url.pathname.endsWith("/snapshot")) return new Response((await this.load()).snapshot());           // SDK/CLI/offline bootstrap
    if (url.pathname.endsWith("/updates") && req.method === "POST") return this.ingestRest(req);           // authenticated by api via service binding
    return new Response("not found", { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, msg: ArrayBuffer | string) {
    const a = ws.deserializeAttachment() as Attach;
    if (!takeToken(a.bucket)) return ws.close(1008, "rate");
    ws.serializeAttachment(a);
    const f = decodeFrame(msg);                                                           // zod, binary: byte0 = type
    switch (f.t) {
      case "update": {
        if (a.role !== "editor") return ws.send(frame.error("READ_ONLY"));
        if (f.bytes.byteLength > 1 << 20) return ws.close(1009);
        if (this.metaNum("size_bytes") + this.pendingBytes + f.bytes.byteLength > a.lim.bytes)
          return ws.send(frame.error("ENTITLEMENT_EXCEEDED", { feature_key: "board.max_bytes" }));
        const e = await this.load();
        const r = e.ingest(f.bytes, a.cid); if (!r.accepted) return ws.send(frame.error("BAD_UPDATE"));
        this.pending.push(f.bytes); this.pendingBytes += f.bytes.byteLength;
        this.broadcast(msg, ws);
        await this.scheduleFlush(2_000); break; }
      case "sync":     ws.send(frame.syncReply((await this.load()).since(f.vv))); break;   // reconnect / offline catch-up; full snapshot if vv predates shallow start
      case "presence": this.broadcast(msg, ws); break;                                      // ephemeral, never persisted
    }
  }
  async webSocketClose(ws: WebSocket, code: number) {
    const a = ws.deserializeAttachment() as Attach | null;
    this.broadcast(frame.leave({ cid: a?.cid }), ws);
    if (this.ctx.getWebSockets().length === 0) await this.scheduleFlush(0);
  }
  async webSocketError(ws: WebSocket) { ws.close(1011); }

  // Persistence: alarm-based debounce (timers would block hibernation); one `updates` row per flush keeps row writes ~ flushes, not messages
  private async scheduleFlush(ms: number) { if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now() + ms); }
  async alarm() {
    await this.flush();
    if (this.shouldSnapshot()) await this.snapshot();
    if (this.pending.length) await this.scheduleFlush(2_000);                            // otherwise leave no alarm armed -> hibernation
    if (this.ctx.getWebSockets().length === 0) this.engine = undefined;
  }
  private async flush() {
    if (!this.pending.length) return;
    const merged = this.engine!.since(this.metaBlob("flushed_vv"));                      // one coalesced Loro update since the last flush
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO updates(bytes, author, ts) VALUES (?,?,?)", merged, "multi", Date.now());
      this.setMeta("flushed_vv", this.engine!.versionVector()); this.bumpMeta("size_bytes", this.pendingBytes);
    });
    this.pending = []; this.pendingBytes = 0;
  }
  private shouldSnapshot() { const r = this.sql.exec("SELECT count(*) c, coalesce(sum(length(bytes)),0) b FROM updates").one(); return r.c >= 200 || r.b >= 1_000_000 || (r.c > 0 && Date.now() - this.metaNum("snapshot_at") > 60_000); }
  private async snapshot() {
    const e = await this.load(); const bytes = e.snapshot(); const seq = this.lastSeq();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM snapshot");
      chunk(bytes, 900_000).forEach((p, i) => this.sql.exec("INSERT INTO snapshot VALUES (?,?)", i, p));
      this.sql.exec("DELETE FROM updates WHERE seq <= ?", seq);
      this.setMeta("snapshot_seq", seq); this.setMeta("snapshot_vv", e.versionVector()); this.setMeta("snapshot_at", Date.now());
    });
    const key = `boards/${this.boardId}/snap/${seq}.loro`;
    await getBlobs(this.env).put(key, bytes, { contentType: "application/x-loro" });      // R2 binding in prod; R2 simulator or S3 in self-host
    this.setMeta("snapshot_key", key);
    await this.env.EVENTS.send({ t: "board.snapshotted", boardId: this.boardId, key, seq, sizeBytes: bytes.byteLength, frontiers: e.frontiers() }); // jobs updates boards.*
  }
  // Load: local snapshot + updates; if SQLite is empty (fresh object or lost self-host volume) rebuild from the last blob key
  private async load() {
    if (this.engine) return this.engine;
    let snap = concat(this.sql.exec("SELECT bytes FROM snapshot ORDER BY part").toArray().map(r => r.bytes as ArrayBuffer));
    if (!snap.byteLength) { const key = this.metaStr("snapshot_key"); if (key) snap = await getBlobs(this.env).get(key); }
    const updates = this.sql.exec("SELECT bytes FROM updates ORDER BY seq").toArray().map(r => r.bytes as ArrayBuffer);
    this.engine = LoroEngine.loadFrom(snap, updates); this.setMeta("flushed_vv", this.engine.versionVector());
    return this.engine;
  }
  // RPC used by api/jobs (typed methods on the class): revoke(uid), stats(), exportAt(frontiers) -> blob key, refreshEntitlements()
  revoke(uid: string) { for (const ws of this.ctx.getWebSockets(`u:${uid}`)) ws.close(4401, "revoked"); }
  stats() { return { sockets: this.ctx.getWebSockets().length, pendingBytes: this.pendingBytes, snapshotSeq: this.metaNum("snapshot_seq"), dbBytes: this.sql.databaseSize }; }
}
```

Rules the skeleton honors: no `setTimeout`/`setInterval`, alarms armed only while writes are pending (a scheduled alarm does not block hibernation; a running handler does); attachments <= 16 KiB; 10 tags per socket; 32 MiB platform receive limit but 1 MiB enforced; 2 MB SQLite row limit respected by 900 KB chunks; per-object storage 10 GB on Paid but 1 GB on Free; 1,000 req/s soft limit per object; incoming WS messages billed 20:1 so clients batch local ops every 50-100 ms; in-memory state is assumed lost at any time (local `wrangler dev` hibernates and evicts too). Durability stance: the <=2 s unflushed tail can be lost on a crash or eviction; because clients are local-first, they hold those ops and re-send them on `sync`, and the blob snapshot is the durable copy of record for a lost self-host volume. Shallow snapshots are only used by the retention GC in `jobs`, never while a peer may still hold updates older than the trim frontiers (the server falls back to a full snapshot for a stale `sync`).

Protocol (`packages/protocol`): binary frames, byte 0 = type (`HELLO 0x01, UPDATE 0x02, SYNC 0x03, SYNC_REPLY 0x04, SNAPSHOT_REQ 0x05, SNAPSHOT 0x06, PRESENCE 0x10, JOIN 0x11, LEAVE 0x12, ERROR 0x7f`), remainder Loro bytes or msgpack. Documented in `spec/ws-protocol.md`.

Tests: `@cloudflare/vitest-pool-workers` with `runInDurableObject` for BoardRoom and WorkspaceMeter, including a forced-eviction test (`/internal/evict`) that proves the reload path.

### 2.8 Self-host story

**Runtime.** One Docker image, `node:22-slim` plus a pinned Miniflare 4.x (stable `latest` line; the `workerd` npm version is pinned through the pnpm catalog to match wrangler). Miniflare is Cloudflare's local-development runtime (workerd plus simulator Workers), not a hardened multi-tenant sandbox; that is acceptable because only first-party code runs. Reason for Miniflare over bare workerd: workerd natively provides DO+SQLite (`enableSql`, `localDisk`), service bindings, `connect()`, `disk`, `network`/`external`, `fromEnvironment`, `memoryCache`, but its `r2Bucket`/`queue`/`kvNamespace`/`analyticsEngine`/`hyperdrive` bindings are only designators to an HTTP or TCP service you must supply, and it has no D1, AI, email or ratelimit binding at all. Miniflare supplies those services (R2, Queues, ratelimit, assets, email capture, Hyperdrive tcp designator) as workerd-hosted Workers persisted under `defaultPersistRoot`.

`apps/selfhost/server.ts` (Miniflare options = the config outline):

```ts
new Miniflare({
  host: "0.0.0.0", port: 8787, defaultPersistRoot: "/data",
  workers: [
    { name: "qj-web",  modules: true, scriptPath: "dist/web/index.js",  assets: { directory: "dist/web/assets", binding: "ASSETS" }, routes: [`${WEB_HOST}/*`] },
    { name: "qj-api",  modules: true, scriptPath: "dist/api/index.js",  compatibilityFlags: ["nodejs_compat"], routes: [`${API_HOST}/*`],
      hyperdrives: { HYPERDRIVE: env.DATABASE_URL },                          // Miniflare creates the external tcp designator to postgres:5432
      r2Buckets: ["BLOBS"], queueProducers: { EVENTS: "qj-events", WEBHOOKS: "qj-webhooks" },
      durableObjects: { BOARD_ROOM: { className: "BoardRoom", scriptName: "qj-rt", useSQLite: true }, WORKSPACE_METER: { className: "WorkspaceMeter", scriptName: "qj-rt", useSQLite: true } },
      ratelimits: { RL_AUTH: { simple: { limit: 20, period: 60 } }, RL_API_FREE: { simple: { limit: 300, period: 60 } }, RL_API_PRO: { simple: { limit: 3000, period: 60 } } },
      serviceBindings: { AI: "ai-shim" }, bindings: { QJ_RUNTIME: "selfhost", SELFHOST: "1", MAIL_DRIVER, BLOB_DRIVER, ...secrets } },
    { name: "qj-rt",   modules: true, scriptPath: "dist/rt/index.js",   routes: [`${RT_HOST}/*`], durableObjects: { BOARD_ROOM: { className: "BoardRoom", useSQLite: true }, WORKSPACE_METER: { className: "WorkspaceMeter", useSQLite: true } }, hyperdrives: {...}, r2Buckets: ["BLOBS"], queueProducers: {...} },
    { name: "qj-jobs", modules: true, scriptPath: "dist/jobs/index.js", queueConsumers: { "qj-events": { maxBatchSize: 100, maxBatchTimeout: 5, maxRetries: 5, deadLetterQueue: "qj-dlq" }, "qj-webhooks": { maxBatchSize: 10, maxRetries: 8 } }, hyperdrives: {...}, r2Buckets: ["BLOBS"], serviceBindings: { AI: "ai-shim" } },
    { name: "ai-shim", modules: true, scriptPath: "dist/ai-shim/index.js", bindings: { QJ_AI_BASE_URL, QJ_AI_API_KEY } },
  ],
});
```

Under the hood the generated workerd config has: one `worker` service per entry above; a `DiskDirectory` service (`/data/do`, `writable = true`) referenced by `durableObjectStorage = (localDisk = ...)` with per-class `uniqueKey` directories and `<id>.sqlite` files (experimental, so `tools/scripts/do-export.ts` can dump any object to NDJSON); an `external` tcp service for the Hyperdrive designator; simulator Workers for R2/Queues/ratelimit/assets backed by DO SQLite under `/data`. Routing: by Host header (`app.`, `api.`, `rt.` on the operator's domain) or `QJ_SINGLE_HOST=true` path-prefix routing (`/api/*`, `/rt/*` via the web Worker's `run_worker_first`). Crons: Miniflare exposes `/cdn-cgi/handler/scheduled?cron=...`; `server.ts` runs a `croner` ticker that calls it for the two declared schedules.

**Native (1:1, no adapter):** Workers bundles and compatibility flags; service bindings and Workers RPC; Durable Objects with SQLite, alarms, hibernatable WebSockets (workerd-native, on `/data/do`); Static Assets; R2 (simulator, blobs on `/data`); Queues with batching/retries/DLQ (simulator); `ratelimits` (simulator, exact because single-process); Hyperdrive -> Postgres container; `cloudflare:sockets`; cron via scheduled endpoint + ticker; Analytics Engine binding resolves (writes discarded locally).

**Adapters (`packages/adapters`, driver chosen by env, Cloudflare binding auto-detected when present):**

| Port | Prod driver | Self-host driver(s) |
|---|---|---|
| `getAI(env)` | Workers AI binding `AI` | `ai-shim` Worker over service binding -> OpenAI-compatible endpoint (`QJ_AI_BASE_URL`, default `http://ollama:11434/v1`) with a model map; `none` disables AI and `/v1/capabilities` reports it |
| `getMailer(env)` | `resend` (HTTPS, Resend free 3k/mo) until the account is on Workers Paid, then `cloudflare` (`send_email` binding, arbitrary recipients need Paid; verified destination addresses are free on any plan) | `smtp-relay` -> `go/mailrelay` sidecar (HTTP JSON -> SMTP STARTTLS, `SMTP_URL`), `resend`, or `console` (first boot). Miniflare's email simulator only captures mail, so delivery always goes through this port |
| `getBlobs(env)` | R2 binding `BLOBS` for reads/writes; aws4fetch SigV4 against R2's S3 endpoint for presigned browser uploads | default `r2` (Miniflare simulator on `/data`, presign replaced by `/v1/blobs/:key` proxy routes); optional `s3` (aws4fetch -> MinIO/Garage/any S3, `BLOB_DRIVER=s3`, `S3_*` vars) for bring-your-own object storage |

**Compose** (`apps/selfhost/compose.yaml`): `quincejam` (image, `:8787`, volume `qj-data:/data`), `postgres:17` (volume `pgdata`), `migrate` one-shot (`drizzle-kit migrate`, `depends_on: service_completed_successfully`), `mailrelay`, `caddy` (ACME TLS), profiles `ollama` and `minio`. Backups: `pg_dump` + tar of `/data` (+ bucket sync if S3). `qj selfhost doctor` (CLI subcommand) checks Postgres reachability through the binding, blob put/get round trip, DO disk writable, ticker alive. Honesty: single process, single node; no horizontal scaling of BoardRooms (workerd's new S3-backed cluster mode is a future path); durability is the SQLite files on the volume plus the blob snapshots; upgrading Miniflare/workerd majors may change the on-disk layout, so the image pins both and `do-export` exists.

**Image build** (`apps/selfhost/Dockerfile`, multi-stage): stage 1 (node 22 + Rust stable + wasm-pack + Go 1.25) runs `pnpm turbo run build` and `wrangler deploy --dry-run --outdir dist/<worker>` for each Worker, which guarantees the self-host bundles are byte-identical to what prod deploys; stage 2 is `node:22-slim` + miniflare + `dist/` + the `qj` CLI binary + `mailrelay`. Multi-arch (amd64/arm64) to `ghcr.io/<owner>/quincejam:<tag>`.

Deferred (see section 5): a bare-workerd variant (would reuse P3's DO-backed `JobQueue`/`RateLimiter` and `gen-capnp.ts`).

### 2.9 Codegen and shared types (OpenAPI-first)

`apps/api` routes are declared with `hono-openapi` + zod v4; `pnpm --filter api gen:openapi` emits `spec/openapi.json` (OpenAPI 3.1, conservative subset: no nested `oneOf`, because progenitor and openapi-python-client lag 3.1). `tools/gen/gen-sdks.sh` fans out: TS `@hey-api/openapi-ts` -> `sdks/ts` (`@quincejam/sdk`), Go `oapi-codegen` -> `go/sdk`, Rust `progenitor` -> `crates/qj-sdk`, Python `openapi-python-client` -> `sdks/python`. MCP tools are generated from the same zod route definitions (`x-mcp` extensions) and served by `@modelcontextprotocol/sdk` at `/mcp`. The WS protocol, queue messages and webhook payloads are zod schemas in `packages/protocol`; the Rust CLI's wire types for the WS protocol are generated from a JSON Schema export of those zod schemas (`gen:protocol`), so TS is the source of truth for transport while Rust (`qj-doc`) is the source of truth for the document schema and board-as-text. All generated output is committed; `tools/gen/check-drift.sh` fails CI on drift. Turborepo caches `gen` by the hash of `spec/openapi.json` and `spec/features.yaml`.

### 2.10 CI/CD

- `ci.yml` (PR + main): setup pnpm 10 / Node 22 / Rust stable + wasm32 (`Swatinem/rust-cache`) / Go 1.25 in every job (Turborepo needs both toolchains on PATH); `pnpm install --frozen-lockfile`; `pnpm turbo run lint check test build gen --affected` with `TURBO_TOKEN`/`TURBO_TEAM`; drift check on `spec/` and generated SDKs; Worker tests under `@cloudflare/vitest-pool-workers` (real workerd, DO tests with eviction); `cargo test --workspace --locked`; `go test ./...`; `wrangler deploy --dry-run --outdir dist` per Worker; `tools/scripts/size-report.ts` fails if `doc-engine-wasm` exceeds 1.3 MB gzipped (Loro's current CI report is ~1.17 MB gzipped) or the web bundle grows unexpectedly; `tools/scripts/check-do-lifecycle.ts` fails a PR that changes `exports` in `apps/rt/wrangler.jsonc` together with unrelated code; on PRs, `wrangler versions upload --env staging` for `qj-api` and `qj-web` only (no DO exports there) and post preview URLs.
- `neon-preview.yml` (PR): `neondatabase/create-branch-action` -> `pr-<n>` branch, `drizzle-kit migrate`, comment the URL; deleted on close.
- `deploy-staging.yml` (push main): `drizzle-kit migrate` against the Neon `staging` branch direct URL (not Hyperdrive); deploy order `rt` (plain `wrangler deploy --env staging`) -> `jobs` -> `api` -> `web` with `cloudflare/wrangler-action@v3`; smoke: `GET /healthz` on api/rt, `go/loadgen --boards 2 --clients 10 --seconds 20` against rt staging, Playwright login via magic link.
- `deploy-prod.yml` (tag `v*`, GitHub environment `production` with required reviewer = owner): expand/contract migrations first; `rt` via `wrangler deploy` (lifecycle changes are atomic, not gradual, not rollback-safe); `api` and `web` via `wrangler versions upload` + `wrangler versions deploy` 10% -> 100%; `jobs` plain deploy; then `gh release create` with `qj` CLI binaries (darwin/linux, arm64/amd64), npm publish `@quincejam/sdk`, PyPI publish, Go module tag.
- `selfhost-image.yml` (tag `v*`): buildx multi-arch image; `docker compose -f apps/selfhost/compose.yaml up -d` in CI; smoke (console magic link login, create board, open WS, snapshot lands in the blob store, `qj selfhost doctor` green); push on success.
- Secrets: `wrangler secret put` per env for `BETTER_AUTH_SECRET`, `TICKET_SECRET`, `TICKET_SECRET_PREV`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_SECRET`, `RESEND_API_KEY`, `SENTRY_DSN` (optional); `.dev.vars` locally; `.env` for compose. Wrangler pinned >= 4.107 (first release with `exports`).
- Ops tooling: `tools/scripts/do-export.ts` dumps a BoardRoom/WorkspaceMeter to NDJSON in the blob store; PITR via `getBookmarkForTime` + `onNextSessionRestoreBookmark` (30-day window on Cloudflare).

### 2.11 Observability

`observability.enabled = true` on every Worker (Workers Logs); `packages/log` emits one JSON line per event `{ lvl, msg, reqId, wid, bid, uid, ms }` and propagates `X-QJ-Request-Id` web -> api -> rt -> jobs; Analytics Engine dataset `qj_metrics` (binding `METRICS`) for `ws_connect`, `update_bytes`, `flush_ms`, `snapshot_ms`, `meter_check`, `hyperdrive_ms` (discarded locally, which is fine); `@sentry/cloudflare` `withSentry()` as a no-op when `SENTRY_DSN` is absent so self-host stays clean (GlitchTip-compatible); `/healthz` on every Worker returns `{ version: env.VERSION.id, runtime: QJ_RUNTIME, checks: { postgres, blobs, queue } }`; `BoardRoom.stats()` surfaced at `GET /v1/admin/boards/:id/stats` and `WorkspaceMeter` at `/v1/admin/workspaces/:id/meter` for the owner; `wrangler tail --env staging --format pretty` in the dev loop; self-host logs to stdout as JSON with an optional OTLP exporter (`@microlabs/otel-cf-workers`) behind `OTEL_EXPORTER_OTLP_ENDPOINT` for a Grafana/Tempo/Loki compose profile. `audit_events` is the product-level trail.

### 2.12 Dev loop

`pnpm i` once (Node 22 via corepack, pnpm 10, Rust stable + wasm-pack, Go 1.25; or open the devcontainer). `pnpm dev` = `turbo run dev` starting in parallel: `wrangler dev -c apps/api/wrangler.jsonc -c apps/rt/wrangler.jsonc -c apps/jobs/wrangler.jsonc --persist-to .wrangler/state` (one process so the `script_name` DO bindings and service bindings resolve; R2/Queues/DO/ratelimit simulated; crons via `curl localhost:8787/cdn-cgi/handler/scheduled`), Vite on :5173 proxying `/api` -> :8787 and `/rt`, and `wasm-pack build --dev --watch` for `crates/qj-doc` into `packages/doc-engine-wasm`. Postgres: either `docker compose -f dev/compose.yml up -d postgres` with `hyperdrive.localConnectionString` or a Neon `dev` branch via `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` (no Docker needed). Email: `MAIL_DRIVER=console` (magic links printed). AI: `QJ_AI_DRIVER=none` or Ollama. `pnpm db:generate | db:migrate | db:seed | db:studio` (Drizzle Studio). `pnpm gen` regenerates spec, SDKs, feature types and protocol types. Tests: `pnpm test` (vitest-pool-workers, cargo, go); `pnpm test:e2e` (Playwright against wrangler dev); `pnpm selfhost:dev` runs the Miniflare bootstrap locally with `/tmp/qj-data` as the closest-to-Docker loop; `pnpm selfhost:up` builds and runs the compose stack. Rust loop: `cargo watch -x 'test -p qj-doc'` is sub-second because `qj-doc` has no wasm deps; wasm rebuilds only matter for the browser facade. CLI: `cargo run -p qj-cli -- boards list --api http://localhost:8787`. Pre-commit (lefthook): biome, `cargo fmt --check`, `go vet`, `turbo run check --affected`. Chrome DevTools via `wrangler dev --inspector-port`.

### 2.13 Free-tier cost estimate

Dogfood (owner + a few small teams): $0/month plus the domain (~$10/yr). Workers Free: 100k requests/day across Workers (static assets not counted), 10 ms CPU per HTTP request. Durable Objects on Free: SQLite-only, 100k requests/day, 13k GB-s/day, 5M rows read/day, 100k rows written/day, 5 GB account total and 1 GB per object; incoming WS messages billed 20:1, outgoing free, hibernating objects accrue no duration; the per-flush row design (<=0.5 rows/s per active board) keeps a 5-person dogfood team far under 100k writes/day. R2 Free: 10 GB, 1M Class A, 10M Class B, zero egress. Queues Free: 10k ops/day, 24 h retention (snapshot notifications + webhooks fit; usage rollups are cron). Hyperdrive Free: 10 configs, ~20 origin connections, 100k queries/day (cookie cache + meter DO keep auth and quota reads off Postgres). Neon Free: 0.5 GB, 100 CU-hours/month, branching included. Workers AI: 10k neurons/day. Email: Resend free 3k/month (Cloudflare Email Service arbitrary-recipient sending needs Workers Paid). Vercel Remote Cache, Sentry developer, Grafana Cloud free. Exceeding any Free daily limit fails operations rather than billing, so the owner will see it.

Budget for the first paid step: Workers Paid at $5/month before inviting outside teams, and possibly earlier if Loro import/snapshot inside the DO exceeds the Free CPU budget (the 10 ms figure is documented for Worker HTTP requests; the DO page documents 30 s default without a plan split, so measure instead of assuming). Paid brings 30 s CPU (to 5 min), 10 GB per DO, 50M included DO row writes, 1M Queue ops, 3k emails/month on Email Service. Expected cost at public free-with-limits launch: $5-10/month; the first overage will be DO row writes or Queue ops, both capped by the free plan's entitlements (3 boards, 5 editors, 10 MB per board, 7-day history).

---

## 3. Corrections applied

Every refuted or caveated claim from verification and what changed:

1. **Better Auth on D1 is non-atomic.** The D1 dialect throws on transactions; `batch()` is used only for introspection. Combined with the dual-write Workspace DO projection, this is why the metadata store moved from D1 to Postgres via Hyperdrive and D1 is not used anywhere.
2. **Miniflare `resourcePersistencePath` and `useSQLite` are version-specific.** `resourcePersistencePath` exists only in the 5.x beta line; stable 4.x uses `defaultPersistRoot` plus per-resource persist options, and `useSQLite` is per-binding. The self-host bootstrap pins stable Miniflare 4.x and uses `defaultPersistRoot` and per-binding `useSQLite: true`.
3. **Miniflare does emulate email and Browser Rendering locally, but email is capture-only.** The Email shim as a Worker was dropped; email delivery is a plain adapter port (`resend` / `smtp-relay` / `console`). No Browser Rendering shim is needed (not used anyway). Workers AI and Vectorize remain remote-proxy-only, so the AI shim stays.
4. **Free-plan per-object DO storage is 1 GB, not 10 GB** (10 GB is Paid). Documented in limits; `board.max_bytes` on the free plan is set far below it.
5. **`wrangler versions upload` fails for any Worker whose config has `exports` entries.** P1 planned preview versions for api and rt, P3 planned gradual rollouts for api with a `WorkspaceMeter` export in api. Both DO classes now live in `qj-rt`; `qj-api` and `qj-web` keep previews and gradual rollouts; `qj-rt` always uses plain `wrangler deploy` behind the lifecycle CI rule. Wrangler is pinned >= 4.107. Deploys to prod cannot roll back across a lifecycle change.
6. **`exports` mutual exclusivity is with DO entries only; `migrations` is legacy, not removed; new namespaces must be `sqlite`.** Reflected in the wrangler config section; `legacy-kv` is never used.
7. **Local `wrangler dev` does hibernate and evict Durable Objects** (the "never evicted" note is pre-Oct-2023 behavior). The skeleton assumes in-memory loss everywhere, and the test suite includes a forced-eviction test. A scheduled alarm does not keep a DO in memory; only running handlers and timers do, which is why debounce is alarm-based.
8. **`loro-crdt` (JS/wasm) exposes only four export modes** (`snapshot`, `update`, `shallow-snapshot`, `updates-in-range`); `StateOnly` and `SnapshotAt` are Rust-only. The TypeScript `LoroEngine` uses only the four; git-like history features that need `SnapshotAt`/`fork_at` will come from `crates/qj-doc` (Rust) in the history milestone. `loro` (Rust) and `loro-crdt` (JS) are pinned to the same minor (1.17) so encodings match.
9. **Shallow snapshots strand any peer holding updates not covered by the start frontiers.** Retention GC only trims after all known peers have synced past the trim point, and a stale `sync` request gets a full snapshot instead of an update range.
10. **Loro's browser wasm is now ~3.5 MB raw / ~1.17 MB gzipped / ~820 KB brotli** (not ~3 MB / 992 KB). The CI size gate is set at 1.3 MB gzipped; streaming compile and brotli are required on the web Worker.
11. **Turborepo polyglot caveats.** Cargo/Go discovery shipped across 2.10.x canaries and stabilized in 2.11.0; `experimentalTaskCommand` is only needed for command overrides; uv/Python is a third flag (`experimentalPythonWorkspaces`) that is not enabled (Python SDK uses a plain task); Go has no `check` task; `go` and `cargo` are needed on PATH for every `turbo` run including `prune` in node-only images; Go package names derive from the last module path segment and must be unique across the whole graph; library crate builds are uncached unless `cache: true`; `cargo run` tasks are never cached; cross-crate `include_str!` inputs and build-script env must be declared. All reflected in the repo layout and `turbo.json` notes.
12. **workerd binding facts.** D1/AI/ratelimit APIs can be declared via the generic `wrapped` binding, but the backing HTTP services still have to be supplied; the Hyperdrive designator must be an `external` tcp service (a `network` service as P3 sketched is wrong, and a Worker service crashes workerd); `analyticsEngine` and `localDisk` are experimental and the DiskDirectory must be `writable = true`; `uniqueKey` must never change; workerd now has an experimental S3-coordinated cluster mode. Miniflare handles the designator wiring; the bare-workerd variant is deferred with these notes attached.
13. **Rate limiting binding is approximate, per location, eventually consistent, static per namespace, and needs Wrangler >= 4.36.** Strict limits moved to `WorkspaceMeter`; one namespace per plan tier.
14. **Hyperdrive Free is capped at 100k queries/day and requires TLS to the origin.** Session cookie cache and the meter DO keep per-request Postgres reads near zero; Neon provides TLS; the self-host path goes through Miniflare's tcp designator where TLS is not enforced.
15. **Email Service nuances.** Only arbitrary-recipient sending needs Workers Paid; verified destination addresses are free on any plan. Resend stays the default prod driver; the `cloudflare` driver can be enabled for a verified-address dogfood team without Paid.
16. **Workers Free 10 ms CPU is documented for Worker HTTP requests, not explicitly for DOs.** The cost section now says "measure before upgrading" rather than asserting a $5 floor, while still budgeting for it.
17. **Figma/Replicache facts hold; Zero docs describe rollback-and-replay without the word "rebase".** The sync-model text says "server-reconciliation / client-rebase (rollback and replay)" and cites Replicache as maintenance-mode (repo archived June 2026) with Zero as successor.
18. **workers-rs 0.8.7 API surface is real but RPC is experimental and MSRV jumped to 1.91.** Not used in Foundation; recorded as the input to open decision 1.
19. **Queues on Free: 24 h non-configurable retention and 10k queues cap; Workers AI 10k neurons/day applies on Paid too.** Noted in the cost section; the DLQ is drained by the nightly cron within retention.

---

## 4. Open decisions for the owner

1. **BoardRoom engine language.** Recommended default: TypeScript DO with `loro-crdt` now; `crates/qj-doc` stays pure Rust with native tests. Alternative: workers-rs 0.8.7 DO (5-15 s rebuilds, experimental RPC, HMAC parity across languages). Revisit at the history milestone, when Rust-only `SnapshotAt`/`fork_at` are needed.
2. **Metadata database.** Recommended default: Postgres 17 on Neon via Hyperdrive. Alternative: D1 (fewer accounts, but non-atomic Better Auth writes and no portable self-host story). Not recommended, but it is the owner's "explore new tech" budget.
3. **Workspaces via the Better Auth organization plugin** (recommended; members/invites/roles for free, remapped to `workspace`) versus custom tables (full control, more code). Both authorization models (org roles, board roles) are combined only in the ACL middleware either way.
4. **Turborepo remote cache.** Recommended default: Vercel Remote Cache (free, embedded sccache). Alternative: self-hosted `turborepo-remote-cache-cloudflare` on Workers+R2 to avoid a Vercel dependency.
5. **Self-host blob default.** Recommended default: Miniflare's R2 simulator on the `/data` volume (zero config) with `BLOB_DRIVER=s3` optional. Alternative: require S3-compatible storage (MinIO in compose) so snapshots never live in a dev-tool format.
6. **When to move to Workers Paid.** Recommended default: stay on Free through solo dogfood, measure DO CPU per flush/snapshot and daily row writes, upgrade ($5/mo) before inviting outside teams. Alternative: Paid from day one to stop thinking about the 10 ms budget.

---

## 5. Out of scope for Foundation

- The canvas engine, scene graph rendering, and the `qj-doc` container layout beyond a placeholder schema version.
- Git-like history UX (branches, tags, diff, checkout): schema (`board_versions`) and blob keys exist; `SnapshotAt`/`fork_at` via Rust are deferred to the history milestone.
- Comments, thumbnails, exports (PNG/SVG/PDF renderer), uploads UI (presign routes exist, UI does not).
- Billing provider integration (Stripe/Polar webhooks writing `subscriptions`), plan upgrade UI, invoices.
- Multi-region or sharded boards (fan-out relay DOs), self-host HA/clustering (workerd cluster mode), horizontal scaling of self-host.
- Bare-workerd self-host variant (`gen-capnp.ts`, DO-backed `JobQueue`/`RateLimiter`), Cloudflare Containers for heavy exports.
- The `ServerLwwEngine` experiment itself (only the `SyncEngine` seam and the load generator ship now) and ADR-0001 beyond the decision record.
- OpenTelemetry tracing beyond the optional exporter; Logpush; WAF rate-limiting rules (zero-code, configured in the dashboard when needed).
- Workflows, Vectorize, Browser Rendering, Images, KV, D1: not used.
- Python SDK publishing automation beyond generation (uv workspace flag stays off).
