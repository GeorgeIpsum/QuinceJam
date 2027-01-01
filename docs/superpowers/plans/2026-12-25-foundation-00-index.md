# Foundation milestone: plan index and shared contract

Date: 2026-12-25. Spec: `docs/superpowers/specs/2026-10-31-foundation-design.md` (called "the spec" below). Product context: `docs/superpowers/specs/2026-10-31-quincejam-product-scope.md`.

This document is normative for all eight Foundation plans. The plans are written by engineers who cannot see each other's work, so every name that crosses a plan boundary is pinned here. Rules of use:

1. If a plan brief and this index disagree, this index wins. If this index and the spec disagree, the disagreement is listed in section 9 ("Decisions made here") with the reason; anything not listed there is a mistake in the index and the spec wins.
2. Every file has exactly one owning plan (section 1.3). A plan never edits a file it does not own, except where this index names the seam.
3. Signatures, export names, binding names, route paths, DTO names and env var names in this document are copied into code exactly. Function bodies are the owning plan's business.
4. Contract-first fallback: if a plan executes before the owner of something it needs, it creates the file with exactly the declarations given here (bodies `throw new Error("not implemented: plan NN")`), and the owner later fills bodies in without changing signatures.
5. No plan adds a dependency version by hand. All npm versions come from the pnpm catalog (section 3.4) as `"catalog:"`. A plan may append a catalog entry for a dependency only it uses; it never changes an existing entry.
6. Library facts marked "verified" were checked on 2026-12-25 against the published package (types or source of the exact pinned version) or the vendor docs. Facts marked "unverified" must be checked by the plan that depends on them.

## 1. Plan order and dependency graph

### 1.1 Execution order

Plans execute and merge in numeric order: 01, 02, 03, 04, 05, 06, 07, 08. The order is a valid topological order of the graph below, so a plan that runs in order never needs a stub for a package, only for a running service.

| Plan | Depends on (code it imports or runs) |
|---|---|
| 01 monorepo-tooling | none |
| 02 database-entitlements | 01 |
| 03 auth-api | 01, 02 |
| 04 realtime | 01, 02, 03 |
| 05 jobs-usage-webhooks | 01, 02, 03 (04 only at run time: `WorkspaceMeterRpc.flush` is declared in `@quincejam/protocol/rpc` by 03 and faked in tests) |
| 06 codegen-sdks-cli-web | 01, 02 (generated `packages/entitlements/src/types.ts` and `packages/db/src/seed.ts` are drift-checked), 03, 04 |
| 07 selfhost | 01 to 06 |
| 08 cicd-observability | 01 to 07 |

### 1.2 What each plan consumes and what it may stub

| Plan | Consumes (deliverable, owner) | May stub until the dependency lands |
|---|---|---|
| 01 | nothing | n/a |
| 02 | `@quincejam/config` presets, root scripts and catalog, scaffolds of `packages/db`, `packages/entitlements`, `tools/gen` (01) | Nothing. Plan 02 has no code dependency on later plans. |
| 03 | `@quincejam/db` (schema, `createDb`, `withWorkspace`, `recordUsage`, `recordAudit`, testing fixtures), `@quincejam/entitlements` (02); `@quincejam/log`, Worker skeleton and `wrangler.jsonc` for `apps/api` (01) | The three Durable Objects: api tests bind `BOARD_ROOM`, `WORKSPACE_METER`, `SIGNALING` to `FakeBoardRoom`, `FakeWorkspaceMeter`, `FakeSignaling` from `@quincejam/protocol/testing` (owned by 03). The queue consumers: api only asserts what it sent. MCP: `apps/api/src/mcp/index.ts` returns 501 `NOT_IMPLEMENTED` until 06. Self-host adapter drivers: stub files that throw until 07. |
| 04 | `@quincejam/auth/ticket` (`verifyTicket`, `canEdit`, `TicketClaims`), `@quincejam/adapters` (`getBlobs`), `@quincejam/protocol` (`errors`, `rpc`, `queue`, `constants`) (03); `@quincejam/db` and `@quincejam/entitlements` for the WorkspaceMeter (02); `apps/rt` skeleton (01) | The jobs consumer of `board.snapshotted`: rt tests assert the message on the `EVENTS` queue only. The api: tickets come from `mintTestTicket` in `@quincejam/auth/testing`. |
| 05 | `@quincejam/protocol/queue`, `@quincejam/protocol/webhooks` (03); `@quincejam/db` (02); `@quincejam/adapters` (03); `WorkspaceMeterRpc.flush` (declared by 03 in `@quincejam/protocol/rpc`, implemented by 04); `recordAudit` with `id` and `recordUsage` (02); `apps/jobs` skeleton (01) | The WorkspaceMeter: `FakeWorkspaceMeter` from `@quincejam/protocol/testing`, so Plan 05 imports nothing from `apps/rt`. Producers: tests build messages with the schema constructors and `createMessageBatch` from `cloudflare:test`. |
| 06 | `spec/openapi.json` and the api app (03); `@quincejam/protocol/frames` and the JSON Schema export (04); `apps/rt` (04); `crates/qj-doc` skeleton, `packages/doc-engine-wasm`, Go module skeletons, `apps/web` Worker skeleton (01) | A running rt for unit tests of the realtime client: an in-memory `Transport` pair. The self-host subcommand of the CLI: `crates/qj-cli/src/commands/selfhost.rs` prints "not implemented" and exits 2 until 07 (06's `crates/qj-cli/tests/cli.rs` pins that in the test `selfhost_doctor_is_a_stub_until_plan_07`, which 07 deletes). |
| 07 | Worker bundles from `pnpm turbo run build` (01, 03, 04, 05, 06); adapter ports and stub driver files (03); `qj` CLI (06); `dev/postgres/Dockerfile` (02) | Nothing in production code. The compose smoke may skip the SPA and drive the flow with `curl` and the CLI. |
| 08 | Everything. `go/loadgen` flags (06); `/internal/outbox` and `/healthz?deep=1` (03, 04, 05); `metric()` call sites (03, 04, 05); `tools/gen/check-drift.sh` (06); compose stack (07) | Nothing. Workflows that need a secret that is not provisioned yet are written in full and skip the dependent step when the secret is empty. |

### 1.3 File ownership

Plan 01 scaffolds every workspace member listed in section 3 (a `package.json` with the pinned `name`, `exports` and scripts, a `tsconfig.json`, and an empty entry file; `Cargo.toml` plus `src/lib.rs` or `src/main.rs` for crates; `go.mod` plus one `.go` file for Go modules). Scaffolding is not ownership of content. If a scaffold is missing when a plan starts, that plan creates it exactly as section 3 describes.

| Path | Content owner | Notes |
|---|---|---|
| Root: `package.json`, `pnpm-workspace.yaml`, `turbo.json`, `Cargo.toml`, `rust-toolchain.toml`, `go.work`, `biome.json`, `lefthook.yml`, `.npmrc`, `.node-version`, `.gitignore`, `.devcontainer/devcontainer.json`, `CONTRIBUTING.md` (the devcontainer and the dev-loop guide of spec section 13) | 01 | Complete from day one: every root script in section 7 and every turbo task exists even when its target lands later. Later plans append catalog entries and `[workspace.dependencies]` entries only. |
| `apps/*/wrangler.jsonc` | 01 | Complete from day one with every binding in section 4. Later plans do not rename or add bindings. Seams for 08 only: the Hyperdrive `id` values in `env.staging` and `env.production` (01 writes the config name as a placeholder, 08 writes the 32-hex id), and `preview_urls: true` in `env.staging` of `apps/api` and `apps/web`. |
| `packages/config`, `packages/log` | 01 | 08 may extend `packages/log/src/sentry.ts`, add `src/otel.ts`, add the dependency `@sentry/cloudflare` to `packages/log/package.json` and add the exports of 5.12 to `src/index.ts`. The conformance tests in `packages/config/test/` (`root-files`, `wrangler`, `native`, `workspace-members`) belong to 01; a later plan that legitimately changes what they assert (a new export subpath, a wrangler seam below) updates the assertion in the same commit. |
| `apps/cache` | 01 | |
| `apps/web/src/worker.ts`, `apps/web/src/env.ts`, `apps/web/test/**`, `apps/web/wrangler.jsonc` | 01 | The front-door Worker (section 4.9). |
| `apps/web/package.json`, `apps/web/tsconfig.json`, `apps/web/vitest.config.ts` | 01, then 06 | 01 writes them for the Worker; 06 adds the SPA dependencies, the `tsconfig` for `src/app`, and turns `vitest.config.ts` into two projects (section 8.4). 06 keeps 01's scripts `dev`, `dev:workers`, `build`, `test`, `test:e2e` by name. |
| `apps/web/index.html`, `apps/web/vite.config.ts`, `apps/web/src/app/**`, `apps/web/e2e/**` | 06 | 01 creates placeholder `index.html` and `vite.config.ts` so `vite build` works from the first commit. |
| `dev/compose.yml`, `dev/postgres/Dockerfile` | 02 | Section 8.2. |
| `packages/db/**`, `packages/entitlements/**`, `spec/features.yaml`, `tools/gen/gen-features.ts` | 02 | 02 appends `yaml` and `tsx` to the devDependencies of `tools/gen/package.json` (append only). |
| `packages/auth/**`, `apps/api/**` except `apps/api/src/mcp/**` | 03 | |
| `packages/adapters/**` except `packages/adapters/src/selfhost/**` | 03 | 03 creates the three stub files under `src/selfhost/`. |
| `packages/adapters/src/selfhost/**` | 07 | |
| `packages/protocol/src/{errors,constants,rpc,queue,webhooks,dto,testing}.ts` | 03 | Normative content in section 5. |
| `packages/protocol/src/{frames,msgpack}.ts`, `packages/protocol/json-schema/**`, `tools/gen/gen-protocol.ts`, `spec/ws-protocol.md` | 04 | |
| `packages/do-schema/**`, `apps/rt/**` | 04 | |
| `tools/gen/gen-openapi.ts`, `spec/openapi.json` | 03 | 06 regenerates `spec/openapi.json` only by running `pnpm gen`. |
| `apps/jobs/**` | 05 | |
| `apps/api/src/mcp/**`, `apps/api/test/mcp/**` | 06 | 03 creates the stub. 06 appends the MCP dependencies (`@modelcontextprotocol/sdk`, `@hono/mcp`, `@cfworker/json-schema`) to `apps/api/package.json` (append only). |
| `tools/gen/gen-sdks.sh`, `tools/gen/check-drift.sh`, `tools/gen/openapi-subset.ts` with its test and fixtures, `tools/gen/vitest.config.ts`, the `test` and `check` scripts of `tools/gen/package.json`, `sdks/**`, `go/sdk/**`, `go/loadgen/**`, `crates/qj-sdk/**`, `crates/qj-cli/**` except `src/commands/selfhost.rs`, `crates/qj-doc/**`, `packages/doc-engine-wasm/**`, `spec/board-text.md` | 06 | 01 owns the skeletons until 06 starts. |
| `apps/selfhost/**`, `go/mailrelay/**`, `crates/qj-cli/src/commands/selfhost.rs`, `tools/scripts/do-export.ts`, `docs/selfhost/**` | 07 | Seams in 06's files: 07 deletes the stub test `selfhost_doctor_is_a_stub_until_plan_07` from `crates/qj-cli/tests/cli.rs` and may add a missing `workspace = true` dependency to `crates/qj-cli/Cargo.toml`. 07 appends `esbuild` to the catalog. Seam for 08 in `apps/selfhost/server.ts`: when `OTEL_EXPORTER_OTLP_ENDPOINT` is set, the runtime's stdout lines are also passed to `createOtlpSink` from `@quincejam/log` (5.12). |
| `.github/workflows/**`, `.github/actions/**`, `.github/compose.ci.yaml`, `tools/ops/**` (new workspace member `@quincejam/ops`, section 3.1), `tools/scripts/{check-do-lifecycle,size-report,seed-plans}.ts`, `tools/scripts/vitest.config.ts`, `tools/scripts/test/**`, the `test` and `check` scripts and devDependencies of `tools/scripts/package.json`, `docs/adr/**`, `docs/runbooks/**` | 08 | 01 writes the minimal `ci.yml`; 08 replaces it. `tools/scripts/package.json` is shared with 07 (`do-export.ts`): both append only. |

### 1.4 Scope adjustments relative to the plan briefs

| Change | From | To | Why |
|---|---|---|---|
| `recordUsage` and `recordAudit` implementation | 03 | 02 (`@quincejam/db`) | jobs must call the same function; 03 only calls it. |
| `packages/protocol` scaffold plus `errors`, `constants`, `rpc`, `queue`, `webhooks`, `dto`, `testing` | 04 | 03 | 03 runs first and needs them; 04 adds frames, msgpack and the JSON Schema export. Content is normative here, so who types it does not matter. |
| `dev/compose.yml` and the Postgres image with pg_partman and pgvector | unassigned | 02 | Tests in 02 need it first (decision D3). |
| `job_state` table | not in spec 5.1 | 02 | Decision D12. |
| Front-door routing in `apps/web/src/worker.ts` (`/api/*`, `/rt/*`, `/jobs/*`) and `/.well-known/quincejam.json` | unassigned | 01 | Decision D5. |
| `metric()` helper and call sites | 08 | helper in 01, call sites in 03, 04, 05; 08 verifies | Avoids 08 editing other plans' files. |
| `/internal/outbox` test endpoint and the outbox messenger decorator | unassigned | 03 | Decision D14; needed by the 08 Playwright smoke. |
| `qj-dlq` consumer in `qj-jobs` | unassigned | 05 (binding declared by 01) | Decision D11. |
| Scaffolds for every workspace member | owners | 01 | Stable install and turbo graph from the first commit. |

## 2. Global constraints

### 2.1 Copied verbatim from the spec

Section 2 (principles that decide ties):

> 1. One codebase, one set of bundles, two runtimes: Cloudflare in production, Miniflare-on-workerd in Docker for self-host. Adapters only where Cloudflare has no local equivalent.
> 2. Postgres is the only system of record for metadata. Durable Objects hold per-board document state and per-workspace strict counters, nothing else.
> 3. D1 and KV are not used anywhere.
> 4. The Durable Objects are TypeScript in this milestone. Rust lives in `crates/qj-doc` (board schema, board-as-text, native tests), compiled to wasm for the browser and linked natively by the CLI. The BoardRoom treats document bytes as opaque.
> 5. Everything billing will need (plans, features, subscriptions, overrides, usage ledger, audit) is modeled now with no provider code.
> 6. The realtime Worker never opens a database connection. Everything it needs rides in the ticket.

Section 3 (tooling):

> Package manager pnpm 10 (pinned via `packageManager`). Turborepo 2.11 pinned exactly with `futureFlags: { experimentalCargoWorkspaces, experimentalGoWorkspaces, experimentalTaskCommand }`. Root virtual Cargo workspace (`members = ["crates/*"]`, resolver 3, `[workspace.metadata] name = "qj-cargo"`), `rust-toolchain.toml` (stable, wasm32-unknown-unknown target), root `go.work` (Go 1.25). Biome for TypeScript lint and format, lefthook for pre-commit. Remote cache self-hosted on Cloudflare (Workers plus R2, the `turborepo-remote-cache-cloudflare` project) as a fifth internal Worker.

> Turborepo rules (verified against 2.11 docs): library crate builds must set `cache: true` explicitly; `cargo run` and `go run` tasks are never cached; declare `inputs` for cross-crate `include_str!` and `env` for build-script variables; Go package names derive from the last path segment and must be unique across the whole graph (hence `@quincejam/sdk` for the npm package); `cargo` and `go` must be on PATH for every turbo invocation including `turbo prune` in CI images.

> Languages in this milestone: TypeScript for Workers, web, TS SDK; Rust for qj-doc, CLI, Rust SDK; Go for SDK, load generator, mail relay; Python for the generated SDK only.

Section 4 (forbidden services and environment conventions):

> Not used: D1, KV, Pages, Workflows, Vectorize, Browser Rendering, Email Service.

> `migrations` arrays are never used (mutually exclusive with DO exports). Renames use the three-deploy `state: "renamed"` flow; `deleted` tombstones destroy data and are gated by CI plus production approval.

> Environments: `env.staging` and `env.production` blocks per Worker; non-inheritable bindings (R2, Queues, DO, Hyperdrive) redefined per env with `-staging` suffixes; `custom_domain: true` routes. Hyperdrive configs: `qj-pg-production` and `qj-pg-production-nocache` (Neon `main`), `qj-pg-staging` and `qj-pg-staging-nocache` (Neon `staging`). R2 buckets `qj-blobs`, `qj-blobs-staging`, `qj-turbo-cache`. Queues `qj-events`, `qj-webhooks`, `qj-dlq` (plus `-staging`). Observability `head_sampling_rate` 1 on staging, 0.1 on production. Compatibility date pinned per Worker (`2026-10-01`) and bumped deliberately.

The compatibility date in the last quote is superseded by decision D1: every Worker uses `2026-07-30`.

Section 5 (database conventions):

> Postgres 18 on Neon, reached through Hyperdrive with `postgres.js` over `cloudflare:sockets`, Drizzle ORM, SQL migrations committed under `packages/db/migrations`. Two Hyperdrive configs per environment: the default (cached) for plans and the boards index, and a caching-disabled one for sessions, ACLs and share links, because Hyperdrive has no write invalidation. Only `qj-api` and `qj-jobs` open connections, plus `WorkspaceMeter` for its flush.

> Conventions: ids are UUIDv7 generated in the Worker and stored as native `uuid` (the ULID extension is Neon-only); timestamps are `timestamptz`; emails get a unique index on `lower(email)` (no citext); JSONB columns get GIN `jsonb_path_ops` indexes where queried; generated columns are `STORED`; quota checks use atomic `UPDATE ... RETURNING`, never advisory locks, and nothing uses session-level `SET`, `LISTEN/NOTIFY` or prepared-statement session state, because Hyperdrive rejects them. Partitioned tables are hand-written SQL migrations (Drizzle cannot model `PARTITION BY`); partition maintenance is called from the nightly Workers cron via `partman.run_maintenance_proc()`.

> Row-level security is enabled as defense in depth: each request transaction sets `app.workspace_id` via `set_config(..., true)` and `SET LOCAL ROLE app_user`; policies are declared with Drizzle `pgPolicy`. The primary ACL gate stays in the Worker. pg_stat_statements is enabled from day one. pgvector is installed but no vector columns exist yet.

Section 5.3 (blob keys):

> `boards/{board_id}/snap/{seq}.loro`, `boards/{board_id}/versions/{version_id}.loro`, `boards/{board_id}/thumb.png`, `uploads/{workspace_id}/{uuid}.{ext}`, `usage/{workspace_id}/{yyyy-mm}.ndjson`, `audit/{workspace_id}/{yyyy-mm-dd}.ndjson`, `exports/{job_id}.zip`.

Other pins stated in the spec: Hono 4, hono-openapi with zod 4, Better Auth 1.7.x, `loro` (Rust) and `loro-crdt` (JS) 1.17 on the same minor, React 19, Node 22, Miniflare 4.x stable with the `workerd` npm version matching wrangler, Wrangler at or above 4.107, `node:22-slim` for the self-host image.

### 2.2 Resolved toolchain versions

Every version below exists in its registry (checked 2026-12-25). Each is the highest release inside the line the spec pins, except the Cloudflare toolchain, which is fixed by D1.

| Tool | Version | Where pinned |
|---|---|---|
| Node | 22.24.0 (`engines.node`: `>=22.18.0 <23`) | `.node-version`, root `package.json` |
| pnpm | 10.34.10 | `packageManager: "pnpm@10.34.10"` |
| Turborepo | 2.11.17 (exact, no caret) | catalog |
| Rust | one exact stable release (`channel = "1.101.0"` on 2026-12-25; Dependabot's `rust-toolchain` ecosystem proposes the next), target `wasm32-unknown-unknown` | `rust-toolchain.toml` |
| Go | `go 1.26.12`, an exact patch release (D25). No `toolchain` line. No pinned dependency declares more, so `go get` and `go mod tidy` leave the line alone | `go.work` and every `go.mod` |
| Postgres | 18 (base image `postgres:18.7@sha256:<digest>`, tag and digest together; Neon Postgres 18 in the cloud) | `dev/postgres/Dockerfile`, compose |
| wrangler | 4.116.0 | catalog |
| miniflare | 4.20260730.0 | catalog |
| workerd | 1.20260730.1 | catalog and `pnpm.overrides` |
| Compatibility date | `2026-07-30` on every Worker | each `wrangler.jsonc`, `apps/selfhost/server.ts` |
| Compatibility flags | `["nodejs_compat"]` on every Worker | each `wrangler.jsonc` |

Why these three Cloudflare versions: wrangler 4.116.0 is the last wrangler that depends on Miniflare 4.x; it depends on exactly miniflare 4.20260730.0 and workerd 1.20260730.1, and `@cloudflare/vitest-pool-workers` 0.19.1 depends on exactly that wrangler and that miniflare (verified from the package manifests). Its config schema contains `exports` and `ratelimits` (verified). See D1.

### 2.3 Code conventions

- ESM only (`"type": "module"`), TypeScript `strict`, `moduleResolution: "Bundler"`, `target: "ES2023"`, `verbatimModuleSyntax`, `noUncheckedIndexedAccess`, extensionless relative imports.
- Biome: 2 spaces, double quotes, semicolons, trailing commas, line width 100.
- Internal workspace packages are consumed as TypeScript source (the `exports` map points at `./src/*.ts`); only `@quincejam/sdk` and `@quincejam/doc-engine-wasm` have a build output.
- Ids are generated with `uuidv7()` from the `uuidv7` npm package wherever one is needed. There is no wrapper.
- Zod schema constants are PascalCase with a `Schema` suffix (`BoardSchema`); the inferred type has the same name without the suffix (`Board`).
- Public JSON (REST bodies, webhook payloads, `/healthz`, `/.well-known/quincejam.json`) uses snake_case keys. Internal JSON (queue messages, RPC values, ticket claims, log lines) uses the camelCase or short names given here.
- REST DTOs never contain `null`. A value that is not set is omitted. This keeps the OpenAPI document free of `anyOf` null unions (spec section 10, "conservative subset").
- Commit messages follow Conventional Commits with the package as scope: `feat(db): ...`.
- No em dashes in docs or comments.

## 3. Names

### 3.1 npm workspace members

`pnpm-workspace.yaml` `packages`: `apps/*`, `packages/*`, `sdks/ts`, `tools/*`.

| Path | Package name | Worker name | `exports` subpaths (all resolve to `./src/<name>.ts` unless noted) |
|---|---|---|---|
| `apps/web` | `@quincejam/web` | `qj-web` | none |
| `apps/api` | `@quincejam/api` | `qj-api` | none |
| `apps/rt` | `@quincejam/rt` | `qj-rt` | none |
| `apps/jobs` | `@quincejam/jobs` | `qj-jobs` | none |
| `apps/cache` | `@quincejam/cache` | `qj-cache` | none |
| `apps/selfhost` | `@quincejam/selfhost` | n/a | none |
| `packages/config` | `@quincejam/config` | | `./tsconfig.base.json`, `./tsconfig.worker.json`, `./tsconfig.web.json`, `./biome.json`, `./vitest/node`, `./vitest/workers`, `./vitest/db` |
| `packages/log` | `@quincejam/log` | | `.` |
| `packages/db` | `@quincejam/db` | | `.`, `./schema`, `./keys`, `./testing`, `./testing/global-setup` |
| `packages/entitlements` | `@quincejam/entitlements` | | `.` |
| `packages/auth` | `@quincejam/auth` | | `.`, `./ticket`, `./client`, `./testing` |
| `packages/adapters` | `@quincejam/adapters` | | `.`, `./testing` |
| `packages/protocol` | `@quincejam/protocol` | | `./errors`, `./constants`, `./rpc`, `./queue`, `./webhooks`, `./dto`, `./frames`, `./testing`. There is no `.` export. |
| `packages/do-schema` | `@quincejam/do-schema` | | `.` |
| `packages/doc-engine-wasm` | `@quincejam/doc-engine-wasm` | | `.` (types `./pkg/qj_doc.d.ts`, default `./pkg/qj_doc.js`) and `./pkg/qj_doc_bg.wasm` (the binary itself, for tests and bundlers that read it from disk). wasm-pack `--target web` output in `./pkg`; `pkg/*.d.ts` committed, `.wasm` built. |
| `sdks/ts` | `@quincejam/sdk` (published) | | `.` (generated REST client), `./realtime` |
| `tools/gen` | `@quincejam/gen` | | none (flat scripts per spec: `gen-openapi.ts`, `gen-sdks.sh`, `gen-features.ts`, `gen-protocol.ts`, `check-drift.sh`) |
| `tools/scripts` | `@quincejam/scripts` | | none (flat: `check-do-lifecycle.ts`, `size-report.ts`, `do-export.ts`, `seed-plans.ts`) |
| `tools/ops` | `@quincejam/ops` | | none. Created by Plan 08 (not scaffolded by 01): the smoke library and CLI used by the workflows (`src/cli.ts` and one module per concern). Unconstrained in the dependency rules below, like `gen` and `scripts`. |

Allowed dependency directions between workspace packages (no cycles; turbo fails on a cyclic graph):

```
entitlements, log, do-schema, doc-engine-wasm, config   depend on no workspace package
db        -> entitlements
protocol  -> entitlements (types only)
adapters  -> protocol, log, db (only the ./keys subpath)
auth      -> db, protocol, adapters, entitlements, log
api       -> auth, db, protocol, adapters, entitlements, log
rt        -> auth (only the ./ticket subpath), db, protocol, adapters, entitlements, do-schema, log
jobs      -> db, protocol, adapters, entitlements, log
web       -> sdk, auth (only ./client), protocol (only ./frames, ./errors), doc-engine-wasm, log
sdk       -> protocol as a devDependency, inlined by the sdk build (sdk is published, protocol is private)
```

`@quincejam/auth/ticket` and `@quincejam/db/keys` must stay importable without pulling Better Auth or postgres.js: `ticket.ts` imports only `jose`, `uuidv7`, `@quincejam/protocol/errors` and `@quincejam/protocol/constants`; `keys.ts` imports nothing. `@quincejam/protocol/frames` imports only `msgpackr`, `zod`, `./errors` and `./constants`, so the published SDK can inline it.

### 3.2 Rust crates

Root `Cargo.toml`: virtual workspace, `members = ["crates/*"]`, `resolver = "3"`, `[workspace.metadata] name = "qj-cargo"`, shared versions in `[workspace.dependencies]`.

| Path | Crate | Rust path | Kind |
|---|---|---|---|
| `crates/qj-doc` | `qj-doc` | `qj_doc` | `lib` and `cdylib`; feature `wasm` gates `wasm-bindgen` |
| `crates/qj-sdk` | `qj-sdk` | `qj_sdk` | `lib`, progenitor output |
| `crates/qj-cli` | `qj-cli` | binary `qj` | `bin` |

`[workspace.dependencies]` pins (checked on crates.io): `loro = "=1.17.1"`, `wasm-bindgen = "0.2.131"`, `serde = "1"`, `serde_json = "1"`, `clap = "4.6"`, `reqwest = "0.13"`, `tokio = "1"`, `tokio-tungstenite = "0.30"`, `progenitor = "0.17.1"`, `progenitor-client = "0.17.1"`, `rmp-serde = "1.3"`, `typify = "0.11"`. Appended by Plan 06 (the only plan that adds Rust dependencies): `chrono = { version = "0.4", default-features = false, features = ["serde"] }`, `uuid = { version = "1", features = ["serde", "v7"] }`, `anyhow = "1"`, `futures-util = "0.3"`, `serde_bytes = "0.11"`, `toml = "1"`, `httpmock = "0.9"`, `assert_cmd = "2"`, `predicates = "3"`.

Turborepo package names are the crate names (`qj-doc`, `qj-sdk`, `qj-cli`) plus the workspace package `qj-cargo`. Built-in tasks per crate (verified in the Turborepo Rust guide): `build` (`cargo build --package=<crate> --locked`), `test`, `check`, `lint` (`cargo clippy`), `format`.

### 3.3 Go modules

The module prefix follows the repository remote (`git remote -v`): `github.com/GeorgeIpsum/QuinceJam`.

| Path | Module | Package | Turborepo name |
|---|---|---|---|
| `go/sdk` | `github.com/GeorgeIpsum/QuinceJam/go/sdk` | `sdk` | `sdk` |
| `go/loadgen` | `github.com/GeorgeIpsum/QuinceJam/go/loadgen` | `main` | `loadgen` |
| `go/mailrelay` | `github.com/GeorgeIpsum/QuinceJam/go/mailrelay` | `main` | `mailrelay` |

Pinned Go dependencies: `github.com/oapi-codegen/oapi-codegen/v2 v2.8.2` (tool, declared with a `tool` directive in `go/sdk/go.mod`), `github.com/oapi-codegen/runtime v1.8.0`, `github.com/coder/websocket v1.8.15`, `github.com/vmihailenco/msgpack/v5 v5.4.1`. These were chosen as the newest releases whose own `go.mod` says `go 1.25` or lower, when the Go line was 1.25. The line is now `go 1.26.12` (D25), so the next releases (`oapi-codegen/v2 v2.9.0`, `runtime v1.10.0` and `websocket v1.8.17`, which declare `go 1.26`) would build too; the plans keep the versions above, which they were written and checked against, and Dependabot proposes the newer ones afterwards. The `go` line of `go.work` and of every `go.mod` stays `go 1.26.12` exactly (`packages/config/test/native.test.ts`); a dependency that would raise it is a change of the Go version and is made as one.

Python: `sdks/python`, distribution and import name `quincejam`. The generator is `openapi-python-client` 0.30.0, pinned by Plan 06 inside `gen-sdks.sh` and run through `uv` (so `uv` is part of the toolchain of `pnpm gen`, the devcontainer and CI).

Container image: `ghcr.io/georgeipsum/quincejam:<tag>`. Postgres helper image: `ghcr.io/georgeipsum/quincejam-postgres:18` (local tag `quincejam-postgres:18`).

### 3.4 pnpm catalog

`pnpm-workspace.yaml`, written by Plan 01 in full (the 39 entries below; a fortieth, `wasm-pack: 0.15.2`, was removed on 2026-12-25 because the npm package downloads its binary with no checksum: wasm-pack is installed with `cargo install wasm-pack --version 0.15.2 --locked`, and in CI from a release archive with a SHA-256). All are exact versions. Entries appended later under rule 5, so the catalog at the end of the milestone is a superset of this block and Plan 01's conformance test asserts a superset, not equality: Plan 03 appends nothing (the only peer of `hono-openapi@1.7.0` is `hono`; its helper packages are regular dependencies and zod 4 needs neither `zod-to-json-schema` nor `zod-openapi`); Plan 06 `tsdown: 0.23.12` and `"@cfworker/json-schema": 4.2.0`; Plan 07 `esbuild: 0.28.1` (the version wrangler 4.116.0 depends on); Plan 08 `jsonc-parser: 3.3.1`. Plans 02, 03, 04 and 05 append nothing.

```yaml
catalog:
  # toolchain
  turbo: 2.11.17
  typescript: 5.9.3
  "@biomejs/biome": 2.6.12
  lefthook: 2.3.3
  tsx: 4.23.16
  "@types/node": 22.20.8
  # cloudflare
  wrangler: 4.116.0
  miniflare: 4.20260730.0
  workerd: 1.20260730.1
  "@cloudflare/workers-types": 5.20260730.1
  "@cloudflare/vitest-pool-workers": 0.19.1
  # test
  vitest: 4.1.12
  "@playwright/test": 1.66.1
  # server
  hono: 4.13.28
  hono-openapi: 1.7.0
  zod: 4.6.7
  better-auth: 1.7.32
  "@better-auth/passkey": 1.7.32
  drizzle-orm: 0.45.4
  drizzle-kit: 0.31.11
  postgres: 3.4.11
  jose: 6.3.1
  uuidv7: 1.2.1
  msgpackr: 2.1.5
  loro-crdt: 1.17.1
  aws4fetch: 1.0.20
  "@tilli.dev/nudge.js": 0.2.0
  "@sentry/cloudflare": 11.29.0
  "@modelcontextprotocol/sdk": 1.32.3
  "@hono/mcp": 0.4.2
  yaml: 2.9.1
  croner: 11.2.1
  # web and sdk
  react: 19.3.1
  react-dom: 19.3.1
  "@types/react": 19.3.4
  "@types/react-dom": 19.3.0
  vite: 8.4.6
  "@vitejs/plugin-react": 6.4.0
  "@hey-api/openapi-ts": 0.99.0
```

Root `package.json` also sets `pnpm.overrides` and no other pnpm setting: the pair `{ "workerd": "1.20260730.1", "miniflare": "4.20260730.0" }`, and three entries (`"miniflare>sharp": "0.35.6"`, `"miniflare>undici": "7.30.5"`, `"miniflare>ws": "8.23.4"`) that replace versions Miniflare 4 requires exactly and that carry high advisories with patched versions of the same release lines. Install scripts are decided in `pnpm-workspace.yaml`: `allowBuilds` runs the script of `lefthook` and denies those of `esbuild`, `workerd` and `msgpackr-extract` (the esbuild and workerd launchers find their platform binary without it), and `strictDepBuilds: true` fails the install on a build script that is not listed, so a plan that adds a dependency with a build script adds it to `allowBuilds` with `true` or `false` and a reason. The same file sets `minimumReleaseAge: 4320`, `trustPolicy: no-downgrade` (with one exception under `trustPolicyExclude`, `undici-types@6.21.0`) and `blockExoticSubdeps: true` (see "Dependencies and supply chain" in `CONTRIBUTING.md`); a catalog entry appended under rule 5 must be at least three days old or be listed, as `name@version`, under `minimumReleaseAgeExclude` with the reason. The `deps` job of CI runs `pnpm audit --audit-level high` over every dependency and `pnpm dedupe --check`, so a plan that changes the lockfile runs `pnpm dedupe` before it commits, and an appended dependency (development ones included) must have no open high advisory.

Compatibility facts checked against the manifests: `better-auth@1.7.32` peers `drizzle-orm ^0.45.2`, `drizzle-kit >=0.31.4`, depends on `zod ^4.6.6` and `jose ^6.2.3`; `hono-openapi@1.7.0` peers `hono ^4.11.2 || ^5`; `@cloudflare/vitest-pool-workers@0.19.1` peers `vitest ^4.1.0`; `vitest@4.1.12` accepts `vite ^6 || ^7 || ^8`; `@vitejs/plugin-react@6.4.0` peers `vite ^8`; `@hey-api/openapi-ts@0.99.0` needs Node `>=22.18.0`; `drizzle-orm@0.45.4` peers `postgres >=3`; the Hyperdrive guide recommends Postgres.js 3.4.5 or later.

## 4. Workers: bindings, Env interfaces, variables, secrets

### 4.1 Common shape of every `wrangler.jsonc`

- `name` at top level is the production name. `env.production.name` repeats it; `env.staging.name` is `<name>-staging`.
- The top-level block (no `--env`) is local development: local connection strings, simulator buckets, `QJ_ENV = "development"`.
- `compatibility_date: "2026-07-30"`, `compatibility_flags: ["nodejs_compat"]`, `observability: { enabled: true, head_sampling_rate: 1 }` (0.1 in `env.production`), `upload_source_maps: true`.
- `version_metadata: { binding: "VERSION" }` on the four product Workers.
- Routes: `{ "pattern": "<host>", "custom_domain": true }` per env. `qj-jobs` has no route and `workers_dev: false`.

Types below come from `@cloudflare/workers-types`. Each Env interface is hand-written in `apps/<app>/src/env.ts` and exported; tests add `declare global { namespace Cloudflare { interface Env extends ApiEnv {} } }` (or the matching interface) in `test/env.d.ts` so `import { env } from "cloudflare:workers"` is typed.

### 4.2 Variables shared by all four product Workers

```ts
export interface CommonVars {
  QJ_RUNTIME: "cloudflare" | "selfhost";
  QJ_ENV: "production" | "staging" | "development" | "test" | "selfhost";
  QJ_VERSION?: string;            // fallback when VERSION is absent (self-host: the image tag)
  QJ_SINGLE_HOST?: "true" | "false";
  PUBLIC_WEB_URL: string;         // https://quincejam.com, https://staging.quincejam.com, http://localhost:5173
  PUBLIC_API_URL: string;         // https://api.quincejam.com, or <web>/api in single-host and dev. No trailing slash.
  PUBLIC_RT_URL: string;          // https://rt.quincejam.com, or <web>/rt in single-host and dev. No trailing slash.
  SELFHOST?: "1";
  SELFHOST_PLAN?: string;
  SENTRY_DSN?: string;            // secret, optional
  INTERNAL_TOKEN?: string;        // secret, staging and development only (section 6.4)
  VERSION?: WorkerVersionMetadata;
  METRICS?: AnalyticsEngineDataset;
}
```

Version string everywhere: `env.VERSION?.id ?? env.QJ_VERSION ?? "dev"`.

### 4.3 `qj-web` (`apps/web`)

```ts
export interface WebEnv extends CommonVars {
  ASSETS: Fetcher;
  API?: Fetcher;   // service binding to qj-api: development and self-host only
  RT?: Fetcher;    // service binding to qj-rt: development and self-host only
  JOBS?: Fetcher;  // service binding to qj-jobs: development and self-host only
}
```

`assets: { directory: "./dist/client", binding: "ASSETS", not_found_handling: "single-page-application", run_worker_first: ["/healthz", "/.well-known/*", "/api/*", "/rt/*", "/jobs/*"] }`, `main: "src/worker.ts"`. The three service bindings are declared only in the top-level (development) block, never in `env.staging` or `env.production`.

### 4.4 `qj-api` (`apps/api`)

```ts
export interface ApiEnv extends CommonVars {
  HYPERDRIVE: Hyperdrive;                 // cached config
  HYPERDRIVE_NOCACHE: Hyperdrive;         // caching disabled
  BLOBS?: R2Bucket;                       // absent in self-host (BLOB_DRIVER=s3)
  EVENTS: Queue<EventsMessage>;           // qj-events producer
  WEBHOOKS: Queue<WebhooksMessage>;       // qj-webhooks producer
  BOARD_ROOM: DurableObjectNamespace;     // class BoardRoom, script_name qj-rt
  WORKSPACE_METER: DurableObjectNamespace;// class WorkspaceMeter, script_name qj-rt
  SIGNALING: DurableObjectNamespace;      // class Signaling, script_name qj-rt
  AI?: Ai | Fetcher;                      // Workers AI binding in the cloud, service binding to ai-shim in self-host
  RL_AUTH: RateLimit;                     // 20 per 60 s
  RL_API_FREE: RateLimit;                 // 300 per 60 s
  RL_API_PRO: RateLimit;                  // 3000 per 60 s
  // variables
  TRUSTED_ORIGINS?: string;               // comma-separated; PUBLIC_WEB_URL is always trusted
  COOKIE_DOMAIN?: string;                 // ".quincejam.com"; empty or unset disables cross-subdomain cookies
  MESSENGER_DRIVER?: "nudge" | "smtp-relay" | "console" | "test";
  BLOB_DRIVER?: "r2" | "s3" | "memory";
  QJ_AI_DRIVER?: "workers-ai" | "ai-shim" | "none";
  QJ_OUTBOX?: "1";                        // staging, development, test: enables the outbox decorator and /internal/outbox
  GOOGLE_CLIENT_ID?: string;
  GITHUB_CLIENT_ID?: string;
  TURN_KEY_ID?: string;
  NUDGE_BASE_URL?: string;
  // secrets
  BETTER_AUTH_SECRET: string;
  TICKET_SECRET: string;
  TICKET_SECRET_PREV?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_SECRET?: string;
  NUDGE_API_KEY?: string;
  TURN_API_TOKEN?: string;
  // self-host only (set by apps/selfhost/server.ts)
  S3_ENDPOINT?: string; S3_REGION?: string; S3_BUCKET?: string;
  S3_ACCESS_KEY_ID?: string; S3_SECRET_ACCESS_KEY?: string;
  S3_FORCE_PATH_STYLE?: "true" | "false"; S3_PUBLIC_ENDPOINT?: string;
  MAILRELAY_URL?: string;                 // http://mailrelay:8025
}
```

Wrangler config per env:

| Kind | Binding | production | staging | development (top level) |
|---|---|---|---|---|
| `hyperdrive` | `HYPERDRIVE` | config `qj-pg-production` | `qj-pg-staging` | `localConnectionString: postgres://qj:qj@127.0.0.1:54329/quincejam` |
| `hyperdrive` | `HYPERDRIVE_NOCACHE` | `qj-pg-production-nocache` | `qj-pg-staging-nocache` | same local string |
| `r2_buckets` | `BLOBS` | `qj-blobs` | `qj-blobs-staging` | simulator bucket `qj-blobs` |
| `queues.producers` | `EVENTS` | `qj-events` | `qj-events-staging` | `qj-events` |
| `queues.producers` | `WEBHOOKS` | `qj-webhooks` | `qj-webhooks-staging` | `qj-webhooks` |
| `durable_objects.bindings` | `BOARD_ROOM`, `WORKSPACE_METER`, `SIGNALING` | `script_name: "qj-rt"` | `script_name: "qj-rt-staging"` | `script_name: "qj-rt"` |
| `ai` | `AI` | yes | yes | omitted (`QJ_AI_DRIVER=none`) |
| `ratelimits` | `RL_AUTH` | `namespace_id: "1001"`, `simple: { limit: 20, period: 60 }` | `"2001"` | `"1001"` |
| `ratelimits` | `RL_API_FREE` | `"1002"`, `{ limit: 300, period: 60 }` | `"2002"` | `"1002"` |
| `ratelimits` | `RL_API_PRO` | `"1003"`, `{ limit: 3000, period: 60 }` | `"2003"` | `"1003"` |
| `analytics_engine_datasets` | `METRICS` | `qj_metrics` | `qj_metrics_staging` | `qj_metrics` |
| `routes` | | `api.quincejam.com` | `api.staging.quincejam.com` | none |

### 4.5 `qj-rt` (`apps/rt`)

```ts
export interface RtEnv extends CommonVars {
  BOARD_ROOM: DurableObjectNamespace;      // self
  WORKSPACE_METER: DurableObjectNamespace; // self
  SIGNALING: DurableObjectNamespace;       // self
  BLOBS?: R2Bucket;
  EVENTS: Queue<EventsMessage>;
  HYPERDRIVE: Hyperdrive;                  // WorkspaceMeter only; points at the nocache config (D8)
  BLOB_DRIVER?: "r2" | "s3" | "memory";
  TICKET_SECRET: string;
  TICKET_SECRET_PREV?: string;
  S3_ENDPOINT?: string; S3_REGION?: string; S3_BUCKET?: string;
  S3_ACCESS_KEY_ID?: string; S3_SECRET_ACCESS_KEY?: string; S3_FORCE_PATH_STYLE?: "true" | "false";
}
```

`exports` block exactly as in spec section 4 (`BoardRoom`, `WorkspaceMeter`, `Signaling`, each `{ "type": "durable-object", "storage": "sqlite" }`); `durable_objects.bindings` to self without `script_name`; `hyperdrive` `HYPERDRIVE` uses `qj-pg-<env>-nocache`; `r2_buckets`, `queues.producers` (`EVENTS` only), `analytics_engine_datasets` as in 4.4; routes `rt.quincejam.com`, `rt.staging.quincejam.com`. `qj-rt` is always deployed with plain `wrangler deploy`.

The Plan 01 skeleton of `apps/rt/src/index.ts` must already export three empty classes `BoardRoom`, `WorkspaceMeter`, `Signaling` extending `DurableObject`, or the `exports` block does not validate.

### 4.6 `qj-jobs` (`apps/jobs`)

```ts
export interface JobsEnv extends CommonVars {
  HYPERDRIVE: Hyperdrive;                  // points at the nocache config (D8)
  BLOBS?: R2Bucket;
  AI?: Ai | Fetcher;
  BOARD_ROOM: DurableObjectNamespace;      // script_name qj-rt
  WORKSPACE_METER: DurableObjectNamespace; // script_name qj-rt
  WEBHOOKS: Queue<WebhooksMessage>;        // producer, for fan-out (D10)
  BLOB_DRIVER?: "r2" | "s3" | "memory";
  QJ_AI_DRIVER?: "workers-ai" | "ai-shim" | "none";
  S3_ENDPOINT?: string; S3_REGION?: string; S3_BUCKET?: string;
  S3_ACCESS_KEY_ID?: string; S3_SECRET_ACCESS_KEY?: string; S3_FORCE_PATH_STYLE?: "true" | "false";
}
```

| Kind | Value |
|---|---|
| `queues.consumers` | `qj-events`: `max_batch_size: 100`, `max_batch_timeout: 5`, `max_retries: 5`, `dead_letter_queue: "qj-dlq"` |
| `queues.consumers` | `qj-webhooks`: `max_batch_size: 10`, `max_retries: 8`, `retry_delay: 30`, `dead_letter_queue: "qj-dlq"` |
| `queues.consumers` | `qj-dlq`: `max_batch_size: 100`, `max_batch_timeout: 30`, `max_retries: 3` (D11) |
| `queues.producers` | `WEBHOOKS` to `qj-webhooks` |
| `triggers.crons` | `"*/5 * * * *"` (usage rollup, meter flush sweep) and `"0 3 * * *"` (snapshot GC, audit export, partition maintenance, DLQ archive purge, anonymous purge) |

Queue names take the `-staging` suffix in `env.staging`, including `dead_letter_queue`.

### 4.7 `qj-cache` (`apps/cache`)

`qj-cache` is a first-party Worker written by Plan 01 that speaks the Turborepo remote-cache HTTP API; the upstream project (`turborepo-remote-cache`, which the spec calls `turborepo-remote-cache-cloudflare`) is not used: Plan 01 found it is now a Nitro monorepo that needs Node 24 and provisions a D1 database, and D1 is forbidden (D26, owner flag 6). It keeps the upstream names so the upstream docs still apply: R2 binding `R2_STORE` on bucket `qj-turbo-cache`, secret `TURBO_TOKEN`, variable `BUCKET_OBJECT_EXPIRATION_HOURS` (`720`), cron `0 3 * * *` running `deleteExpired(env: CacheEnv, now: Date): Promise<{ deleted: number }>`, route `cache.quincejam.com`. `CacheEnv` is `{ R2_STORE: R2Bucket; TURBO_TOKEN?: string; BUCKET_OBJECT_EXPIRATION_HOURS?: number | string; QJ_RUNTIME: "cloudflare"; QJ_VERSION?: string; SENTRY_DSN?: string }`. `apps/cache/wrangler.jsonc` has no `env` blocks (one deployment serves every environment) and deploys with a plain `wrangler deploy`; it is the only Worker for which that is allowed. CI uses `TURBO_API=https://cache.quincejam.com`, `TURBO_TEAM=quincejam`, `TURBO_TOKEN`.

### 4.8 Secrets and where they live

| Secret | Workers | Notes |
|---|---|---|
| `BETTER_AUTH_SECRET` | api | Generated into `/data/secrets.json` in self-host. |
| `TICKET_SECRET`, `TICKET_SECRET_PREV` | api, rt | Must be identical on both Workers. Generated in self-host. |
| `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_SECRET` | api | Social sign-in is enabled only when the matching `*_CLIENT_ID` variable and secret are both set. |
| `NUDGE_API_KEY` | api | |
| `TURN_API_TOKEN` | api | With variable `TURN_KEY_ID`. |
| `SENTRY_DSN` | all | Optional. |
| `INTERNAL_TOKEN` | api, rt | Staging and development only. Never set in production. |
| `TURBO_TOKEN` | cache | |

Local development: `apps/<app>/.dev.vars` (gitignored) with a committed `.dev.vars.example`. Fixed development values: `BETTER_AUTH_SECRET=dev-better-auth-secret-0123456789abcdef0123456789`, `TICKET_SECRET=dev-ticket-secret-0123456789abcdef0123456789abcd`, `INTERNAL_TOKEN=dev-internal-token`. `apps/api/.dev.vars.example` holds those three lines in that order; `apps/rt/.dev.vars.example` holds the `TICKET_SECRET` and `INTERNAL_TOKEN` lines.

Variables Plan 01 writes into `wrangler.jsonc` beyond 4.2 (they are plain `vars`, not secrets; later plans read them and never add them): development (top level) `MESSENGER_DRIVER: "console"`, `QJ_AI_DRIVER: "none"`, `QJ_OUTBOX: "1"` on api and `QJ_AI_DRIVER: "none"` on jobs; staging `COOKIE_DOMAIN: ".staging.quincejam.com"` and `QJ_OUTBOX: "1"`; production `COOKIE_DOMAIN: ".quincejam.com"` and no `QJ_OUTBOX`. The client ids `GOOGLE_CLIENT_ID`, `GITHUB_CLIENT_ID` and `TURN_KEY_ID` are not in `wrangler.jsonc`: where they are used, Plan 08 sets them with `wrangler secret put` next to their secrets, so no account identifier is committed. `NUDGE_API_KEY` is set in production only and is forbidden on staging: with `MESSENGER_DRIVER` unset the staging messenger resolves to `console` (5.4), and with `QJ_OUTBOX=1` its mail is readable through `/internal/outbox` and is never sent. Hyperdrive `id` values: `local-dev-only` with `localConnectionString` at the top level; in `env.staging` and `env.production` the placeholder is the config name (`qj-pg-<env>` and `qj-pg-<env>-nocache`) until Plan 08 writes the 32-hex id (1.3). The skeleton Env interfaces of Plan 01 type queues as `Queue<unknown>`; the owning plan narrows them to the message types of 5.7. `CommonVars` (the variables of 4.2 as an interface) is exported from `@quincejam/log` (`packages/log/src/env.ts`) and every `*Env` interface extends it.

Self-host operator inputs (`.env` for compose, read by `apps/selfhost/server.ts`, which derives the Worker variables above): `PUBLIC_URL`, `QJ_SINGLE_HOST`, `DATABASE_URL`, `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_PUBLIC_ENDPOINT`, `MESSENGER_DRIVER`, `SMTP_URL` (read by `go/mailrelay`), `NUDGE_API_KEY`, `QJ_AI_DRIVER`, `QJ_AI_BASE_URL`, `QJ_AI_API_KEY`, `SELFHOST_PLAN`, `OTEL_EXPORTER_OTLP_ENDPOINT`. Derivation: single-host gives `PUBLIC_WEB_URL = PUBLIC_URL`, `PUBLIC_API_URL = PUBLIC_URL + "/api"`, `PUBLIC_RT_URL = PUBLIC_URL + "/rt"`; multi-host expects `PUBLIC_URL = https://app.<domain>` and gives `https://api.<domain>` and `https://rt.<domain>`. `server.ts` always sets `QJ_RUNTIME=selfhost`, `QJ_ENV=selfhost`, `SELFHOST=1`, `BLOB_DRIVER=s3`, and `hyperdrives: { HYPERDRIVE: DATABASE_URL, HYPERDRIVE_NOCACHE: DATABASE_URL }`. The list above is ordered; Plan 07's `OPERATOR_INPUTS` constant, `.env.example` and `docs/selfhost/README.md` follow that order.

Further self-host names owned by Plan 07 (not operator inputs in the sense of the list above, so they are not part of `OPERATOR_INPUTS`): optional `.env` values `QJ_AI_MODEL` (model name passed to the OpenAI-compatible endpoint), `SMTP_FROM` (read by `go/mailrelay`), and the compose-only `POSTGRES_PASSWORD`, `QJ_SITE_ADDRESS`, `QJ_HTTP_PORT`, `QJ_HTTPS_PORT`, `QJ_PORT`, `QJ_IMAGE_TAG`, `QJ_MINIO_IMAGE`; variables read only by `apps/selfhost/server.ts` and set by the image or the compose file: `QJ_DATA_DIR` (default `/data`), `QJ_DIST_ROOT` (default `/app/dist`), `PORT` (default 8787), `QJ_ALLOW_LAYOUT_CHANGE`, `S3_FORCE_PATH_STYLE`, `MAILRELAY_URL` (the URL the `mailrelay` messenger driver posts to) and `MAILRELAY_ADDR` (the listen address of `go/mailrelay`, port 8025). When set in the environment, `server.ts` passes these through to qj-api unchanged: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `TURN_KEY_ID`, `TURN_API_TOKEN`, `NUDGE_BASE_URL`, `TRUSTED_ORIGINS`, `SENTRY_DSN`; `OTEL_EXPORTER_OTLP_ENDPOINT` goes to all four Workers as a plain binding. Files in the data directory: `secrets.json` (the generated `BETTER_AUTH_SECRET` and `TICKET_SECRET`) and `runtime.json` (the Miniflare and workerd versions that wrote the Durable Object storage; a start with other versions is refused unless `QJ_ALLOW_LAYOUT_CHANGE=1`). `go/mailrelay` serves `POST /send` and `GET /healthz`. Compose services: `quincejam` (publishes 8787), `postgres`, `minio`, `migrate`; `apps/selfhost/test/compose.smoke.yaml` additionally publishes MinIO on `127.0.0.1:59001`. Commands other plans call: `pnpm --filter @quincejam/selfhost smoke` (prints `smoke: <step> ok` per step, then `smoke: PASS`) and, inside the container, `qj selfhost doctor --wait 120`.

### 4.9 Front door, URLs and ports

`wrangler dev` with several `-c` files exposes only the first Worker over HTTP; the others are reachable through bindings only (verified in the wrangler 4.116.0 source). So the web Worker is the front door wherever several Workers share one origin (D5):

- `apps/web/src/worker.ts` handles, in this order: `GET /healthz`; `GET /.well-known/quincejam.json`; `/api/*` to `env.API`, `/rt/*` to `env.RT`, `/jobs/*` to `env.JOBS` with the prefix stripped and the request (including WebSocket upgrades) forwarded unchanged; 404 with the standard error body when the binding is absent; everything else to `env.ASSETS`.
- `GET /.well-known/quincejam.json` returns `{ "api_url": PUBLIC_API_URL, "rt_url": PUBLIC_RT_URL, "web_url": PUBLIC_WEB_URL, "version": "<version>", "runtime": QJ_RUNTIME }`. The SPA loads it once at boot; the web bundle contains no baked URLs, so the same bundle serves production and self-host.
- `qj-api` and `qj-rt` never see the `/api` or `/rt` prefix. They build external URLs only from `PUBLIC_API_URL`, `PUBLIC_RT_URL`, `PUBLIC_WEB_URL`.

Local ports: wrangler dev (web front door) 8787; Vite 5173 with a proxy for `/api`, `/rt`, `/jobs`, `/healthz`, `/.well-known` to 8787 (`ws: true`); Postgres 54329; MinIO 9000 and 9001; mailrelay 8025; self-host 8787. Development values: `PUBLIC_WEB_URL=http://localhost:5173`, `PUBLIC_API_URL=http://localhost:5173/api`, `PUBLIC_RT_URL=http://localhost:5173/rt`.

`pnpm dev` runs `wrangler dev -c apps/web/wrangler.jsonc -c apps/api/wrangler.jsonc -c apps/rt/wrangler.jsonc -c apps/jobs/wrangler.jsonc --persist-to .wrangler/state --port 8787`, Vite, and the wasm watcher. The paths are written from the repository root; the actual script is `@quincejam/web`'s `dev:workers`, which runs in `apps/web` with the equivalent relative paths (section 7). Suites that start their own stack use their own state directory and, when they must not collide with a running `pnpm dev`, their own port: Playwright (Plan 06) uses `--persist-to .wrangler/e2e-state` on 8787 behind `vite preview` on 5173; the local smoke of Plan 08 uses a temporary directory and port 8791. The skeleton 404 of every Worker is the standard error body `{ "code": "NOT_FOUND", "message": "Not found" }`. Health URLs in development: `http://localhost:8787/healthz`, `/api/healthz`, `/rt/healthz`, `/jobs/healthz`.

## 5. Cross-plan TypeScript contracts

### 5.1 `@quincejam/entitlements` (Plan 02)

`spec/features.yaml` format:

```yaml
version: 1
plans:
  free:     { name: Free,        rank: 0,   is_default: true,  is_public: true }
  pro:      { name: Pro,         rank: 10,  is_default: false, is_public: true }
  team:     { name: Team,        rank: 20,  is_default: false, is_public: true }
  selfhost: { name: Self-hosted, rank: 100, is_default: false, is_public: false }
usage_keys: [board.session]
features:
  boards.max_per_workspace: { kind: limit, period: lifetime, defaults: { free: 3, pro: 100, team: null, selfhost: null } }
  # one entry per key; null means unlimited
```

Feature table (free values come from the architecture panel; pro and team values are placeholders, D15):

| Key | kind | period | free | pro | team | selfhost |
|---|---|---|---|---|---|---|
| `boards.max_per_workspace` | limit | lifetime | 3 | 100 | null | null |
| `board.max_bytes` | limit | none | 10485760 | 104857600 | 524288000 | null |
| `board.max_concurrent_editors` | limit | none | 5 | 25 | 100 | null |
| `workspace.max_members` | limit | lifetime | 5 | 25 | 250 | null |
| `history.retention_days` | limit | none | 7 | 90 | 365 | null |
| `storage.max_bytes` | limit | lifetime | 104857600 | 10737418240 | 107374182400 | null |
| `api.rpm_tier` | enum | none | `"free"` | `"pro"` | `"pro"` | `"pro"` |
| `api.requests_per_day` | limit | day | 10000 | 250000 | 1000000 | null |
| `ai.units_per_day` | limit | day | 50 | 1000 | 5000 | null |
| `webhooks.max` | limit | lifetime | 2 | 20 | 100 | null |
| `sharelinks.enabled` | flag | none | true | true | true | true |
| `sharelinks.password` | flag | none | false | true | true | true |
| `guests.allowed` | flag | none | true | true | true | true |
| `rooms.peer_enabled` | flag | none | true | true | true | true |
| `export.formats` | enum (list) | none | `["png","pdf","csv"]` | `["png","pdf","csv","svg","md","json"]` | same as pro | same as pro |

`period` says how the WorkspaceMeter counts a limit: `day` (key `YYYY-MM-DD`, UTC), `lifetime` (key `1970-01-01`), `none` (a static cap that is never counted by the meter; it rides in the ticket or is checked inline).

Generated by `tools/gen/gen-features.ts` into `packages/entitlements/src/types.ts` (header `// GENERATED by tools/gen/gen-features.ts. Do not edit.`):

```ts
export const PLAN_IDS = ["free", "pro", "team", "selfhost"] as const;
export type PlanId = (typeof PLAN_IDS)[number];
export const FEATURE_KEYS = [/* the 15 keys above, in table order */] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];
export type FeatureKind = "limit" | "flag" | "enum";
export type FeaturePeriod = "day" | "month" | "lifetime" | "none";
export const FEATURES: Record<FeatureKey, { kind: FeatureKind; period: FeaturePeriod }>;
export const USAGE_KEYS = ["board.session"] as const;
export type UsageKey = (typeof USAGE_KEYS)[number];
export type FeatureValue =
  | { kind: "limit"; value: number | null }
  | { kind: "flag"; value: boolean }
  | { kind: "enum"; value: string | string[] };
export const PLAN_DEFAULTS: Record<PlanId, Record<FeatureKey, FeatureValue>>;
```

`plan_features.value` and `entitlement_overrides.value` hold a `FeatureValue`.

Hand-written, `packages/entitlements/src/index.ts` (re-exports everything from `./types`):

```ts
export interface Entitlement {
  kind: FeatureKind;
  limit: number | null;          // limit kind: the cap, null = unlimited. flag and enum: null
  used: number;                  // 0 for flag and enum
  remaining: number | null;      // null = unlimited or not applicable; never negative
  enabled: boolean;              // flag: its value. limit: limit === null || limit > 0. enum: true
  value: string | string[] | null; // enum: the value. otherwise null
  source: "plan" | "override";
}
export type Entitlements = Record<FeatureKey, Entitlement>;
export type SubscriptionStatus = "active" | "trialing" | "past_due" | "canceled" | "paused" | "comped";

export interface PlanInput { id: PlanId; features: Partial<Record<FeatureKey, FeatureValue>> }
export interface OverrideInput {
  scopeType: "workspace" | "user";
  featureKey: string;
  value: FeatureValue;
  expiresAt: Date | null;
  createdAt: Date;
}
export type UsageInput = Partial<Record<FeatureKey, number>>;

export function selectPlanId(input: {
  selfhost: boolean;                       // env.SELFHOST === "1"
  selfhostPlan?: string | null;            // env.SELFHOST_PLAN
  subscription?: { planId: string; status: SubscriptionStatus } | null;
  defaultPlanId: PlanId;
}): PlanId;

export function resolveEntitlements(input: {
  plan: PlanInput;
  overrides?: OverrideInput[];
  usage?: UsageInput;
  now?: Date;
}): Entitlements;

export function assertEntitlement(ents: Entitlements, key: FeatureKey, delta?: number): void; // throws EntitlementExceededError
export function hasFeature(ents: Entitlements, key: FeatureKey): boolean;
export function ticketLimits(ents: Entitlements): { editors: number | null; bytes: number | null };

export interface EntitlementExceededBody {
  code: "ENTITLEMENT_EXCEEDED";
  message: string;
  feature_key: string;
  current: number;
  limit: number;
}
export class EntitlementExceededError extends Error {
  readonly code: "ENTITLEMENT_EXCEEDED";
  readonly status: 429;
  constructor(featureKey: string, current: number, limit: number);
  readonly featureKey: string;
  readonly current: number;
  readonly limit: number;
  toBody(): EntitlementExceededBody;
}
```

Semantics: `selectPlanId` implements the first three precedence steps of spec section 7 (`selfhost` true selects `selfhostPlan` if it is a valid `PlanId`, otherwise `selfhost`; else a subscription whose status is active, trialing, past_due or comped; else the default). `resolveEntitlements` applies plan features (falling back to `PLAN_DEFAULTS[plan.id]` for a missing key), then non-expired overrides, workspace scope before user scope, later `createdAt` winning inside a scope. The package has no dependencies. `EntitlementExceededError` satisfies `isQjError` from 5.5 by shape.

### 5.2 `@quincejam/db` (Plan 02)

```ts
// packages/db/src/index.ts
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import * as schema from "./schema";
export * from "./schema";
export { schema };

export type Db = PostgresJsDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbOrTx = Db | Tx;

export interface HyperdriveLike { connectionString: string }
export interface DbEnv { HYPERDRIVE: HyperdriveLike; HYPERDRIVE_NOCACHE?: HyperdriveLike }
export type DbMode = "cached" | "nocache";
export interface DbClient { db: Db; close(): Promise<void> }

/** One client per request or per DO call. "nocache" falls back to HYPERDRIVE when HYPERDRIVE_NOCACHE is absent. */
export function createDb(env: DbEnv, mode: DbMode): DbClient;
/** Node scripts, migrations, tests. */
export function createDbFromUrl(url: string, opts?: { max?: number }): DbClient;

export interface RlsContext { workspaceId: string; userId?: string | null }
/** Opens a transaction, runs set_config('app.workspace_id', ..., true), set_config('app.user_id', ..., true), SET LOCAL ROLE app_user, then fn. */
export function withWorkspace<T>(db: Db, ctx: RlsContext, fn: (tx: Tx) => Promise<T>): Promise<T>;

export interface RecordUsageInput {
  workspaceId: string;
  featureKey: UsageKey;                 // from @quincejam/entitlements
  qty: number;
  idempotencyKey: string;
  userId?: string | null;
  boardId?: string | null;
  occurredAt?: Date;                    // default: now. A value four or more UTC months ahead is not stored as sent: see the usage_events column rule
  meta?: Record<string, unknown>;
}
export function recordUsage(db: DbOrTx, input: RecordUsageInput): Promise<{ inserted: boolean }>;

export interface RecordAuditInput {
  id?: string;                          // default: uuidv7(). Queue consumers pass the message id (spec 14: idempotent on event id)
  workspaceId: string;
  actorType: "user" | "api_key" | "system" | "share_link";
  actorId: string;
  action: string;                       // "<resource>.<verb>", for example "board.create"
  targetType: string;
  targetId: string;
  ip?: string | null;
  userAgent?: string | null;
  meta?: Record<string, unknown>;
  createdAt?: Date;
}
/** One insert with ON CONFLICT (id) DO NOTHING. inserted is false when a row with that id already exists. */
export function recordAudit(db: DbOrTx, input: RecordAuditInput): Promise<{ inserted: boolean }>;

export function seedPlans(db: Db): Promise<void>;   // idempotent upsert of plans and plan_features from the generated data
export const authSchema: {
  user: typeof schema.user; session: typeof schema.session; account: typeof schema.account;
  verification: typeof schema.verification; passkey: typeof schema.passkey;
  workspace: typeof schema.workspace; member: typeof schema.member; invitation: typeof schema.invitation;
};
```

Table exports from `@quincejam/db/schema` (and re-exported from `.`):

| SQL table | Export | SQL table | Export |
|---|---|---|---|
| `user` | `user` | `api_keys` | `apiKeys` |
| `session` | `session` | `webhooks` | `webhooks` |
| `account` | `account` | `webhook_deliveries` | `webhookDeliveries` |
| `verification` | `verification` | `plans` | `plans` |
| `passkey` | `passkey` | `plan_features` | `planFeatures` |
| `workspace` | `workspace` | `subscriptions` | `subscriptions` |
| `member` | `member` | `entitlement_overrides` | `entitlementOverrides` |
| `invitation` | `invitation` | `billing_customers` | `billingCustomers` |
| `boards` | `boards` | `usage_events` | `usageEvents` |
| `board_acl` | `boardAcl` | `usage_counters` | `usageCounters` |
| `share_links` | `shareLinks` | `audit_events` | `auditEvents` |
| `board_versions` | `boardVersions` | `job_state` | `jobState` |

Enum exports (`pgEnum`, SQL type name in parentheses): `boardVisibility` (`board_visibility`), `roomMode` (`room_mode`), `aclPrincipalType` (`acl_principal_type`), `boardRole` (`board_role`), `shareLinkRole` (`share_link_role`), `webhookDeliveryStatus` (`webhook_delivery_status`), `subscriptionStatus` (`subscription_status`), `billingProvider` (`billing_provider`), `scopeType` (`scope_type`), `usagePeriod` (`usage_period`), `auditActorType` (`audit_actor_type`). Role export: `appUser` (`pgRole("app_user")`).

Column rules:

- The TypeScript property is the camelCase of the column name in spec 5.1 (`boards.workspace_id` is `boards.workspaceId`). SQL names stay snake_case.
- `uuid` columns are `string`; `timestamptz` columns are `Date` (`timestamp({ withTimezone: true, mode: "date" })`); `bigint` columns use `mode: "number"`; `jsonb` columns are typed with `$type<>()`.
- Better Auth tables use Better Auth field names as properties, because the Drizzle adapter looks fields up by property (verified in `@better-auth/drizzle-adapter` 1.7.32): `user.emailVerified`, `user.isAnonymous`, `session.activeOrganizationId` (column `active_organization_id`), `session.ipAddress`, `session.userAgent`, `account.accessTokenExpiresAt`, `account.refreshTokenExpiresAt`, `passkey.credentialID` (column `credential_id`), `passkey.publicKey`, `passkey.deviceType`, `passkey.backedUp`. The organization plugin is mapped so that `member.workspaceId` and `invitation.workspaceId` are the properties (columns `workspace_id`); see 5.3.
- `workspace.metadata` is a `jsonb` column whose TypeScript type is `string | null`: Better Auth reads and writes organization metadata as a JSON string (verified). Plan 02 declares it with a Drizzle `customType` that passes the JSON text through to `jsonb` and returns text.
- `usage_events`: Postgres requires the partition key in every unique constraint, so the primary key is `(id, occurred_at)` and the unique index is `(idempotency_key, occurred_at)` (D4). `recordUsage` uses `ON CONFLICT (idempotency_key, occurred_at) DO NOTHING`. Idempotent retries must pass the same `occurredAt`; queue messages carry it.
  - Partition horizon (as built in Plan 02, commits 5811e7d and 971df0b; it differs from the Plan 02 Task 12 text; accepted by controller ruling and confirmed by the owner on 2026-12-25). Migration 0006 sets `infinite_time_partitions = true` in `partman.part_config` after `create_parent`, so maintenance keeps four months premade while the ledger is idle. One future-dated row in `usage_events_default` makes pg_partman skip the partition set with only a WARNING, so `recordUsage` keeps such rows out: an `occurredAt` at or past the start of the UTC month four ahead of the caller's clock is stored at the last millisecond before that month, and the value sent is written to `meta.claimedOccurredAt` (ISO string, replacing a caller's key of that name). The event therefore sits, and is rolled up, in the month three ahead and not in the month claimed.
  - For an `occurredAt` from the start of the next UTC month on, `recordUsage` first looks the idempotency key up on its own and returns `inserted: false` when any event has it, because the stored instant of a moved event changes from month to month. For those events an idempotency key must be unique per event, not per `(key, occurredAt)`. Events dated up to the end of the current month take the single `ON CONFLICT` insert. A moved event can still be stored twice when two calls overlap while a UTC month ends, or when the retry comes more than three calendar months after the first call.
  - Only `recordUsage` is guarded. A direct SQL insert of a future-dated row into `usage_events` is not, and nothing in the database rejects it (see Plan 05 Task 10).
- `job_state(key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL)` (D12). Keys in use: `usage.rollup.watermark` (`{ lastId: number }`), `cron.5m.last_run`, `cron.nightly.last_run` (`{ at: string }`).
- Extensions: `pg_partman` in schema `partman`, `vector`, `pg_stat_statements`. Migrations use only pg_partman 5.x calls that exist from 5.1 on. Neon's extension table lists pg_partman 5.5.0 for Postgres 18 (checked 2026-12-25; its `pg_partman_bgw` library entry still reports 5.1.0, which is why the floor stays at 5.1) and the local image has 5.5.1.
- Role `app_user` (NOLOGIN) is created by a migration and granted to the migrating role; it has SELECT, INSERT, UPDATE, DELETE on every table. RLS is enabled, with a policy `workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid` (through the board for board child tables; the `nullif` matters because a setting that was once set in a pooled session reads back as an empty string, and `''::uuid` raises instead of matching no row), on: `boards`, `board_acl`, `share_links`, `board_versions`, `api_keys`, `webhooks`, `webhook_deliveries`, `usage_counters`, `audit_events`. Code outside `withWorkspace` runs as the owner role and is not restricted (Better Auth, crons, cross-tenant reads).
- `audit_events.id` is the primary key; `recordAudit` relies on it for `ON CONFLICT (id) DO NOTHING`. `audit_events.ip` is `inet`: `recordAudit` stores `NULL` for a value Postgres does not accept as `inet`, so a malformed forwarded address never loses the audit row.
- `seedPlans` writes the generated constants `SEED_PLANS` and `SEED_PLAN_FEATURES` of `packages/db/src/seed.ts` (generated by `gen-features.ts`, drift-checked). `truncateAll` leaves `plans` and `plan_features` in place.
- One migration stream: `packages/db/migrations`, config `packages/db/drizzle.config.ts`, applied with `drizzle-kit migrate` against `DATABASE_URL` (a direct URL, never Hyperdrive). Hand-written SQL (extensions, roles, partitions) is added with `drizzle-kit generate --custom` so the same command applies everything.

Writers of `usage_counters` (prevents double counting between 04 and 05): the WorkspaceMeter flush is the only writer for entitlement keys whose `period` is `day` or `lifetime`, and writes absolute values. The five-minute rollup is the only writer for `USAGE_KEYS`, and adds increments to the `month` and `lifetime` rows. `recordUsage` accepts `UsageKey` only.

Blob key helpers, `@quincejam/db/keys` (a pure module, no imports):

```ts
export const blobKeys: {
  boardSnapshot(boardId: string, seq: number): string;        // boards/{board_id}/snap/{seq}.loro
  boardSnapshotPrefix(boardId: string): string;               // boards/{board_id}/snap/
  boardVersion(boardId: string, versionId: string): string;   // boards/{board_id}/versions/{version_id}.loro
  boardThumb(boardId: string): string;                        // boards/{board_id}/thumb.png
  upload(workspaceId: string, id: string, ext: string): string; // uploads/{workspace_id}/{uuid}.{ext}
  usageLedger(workspaceId: string, month: string): string;    // usage/{workspace_id}/{yyyy-mm}.ndjson
  auditExport(workspaceId: string, day: string): string;      // audit/{workspace_id}/{yyyy-mm-dd}.ndjson
  exportZip(jobId: string): string;                           // exports/{job_id}.zip
  deadLetter(queue: string, day: string, messageId: string): string; // dlq/{queue}/{yyyy-mm-dd}/{message_id}.json (D11)
  outbox(recipientSha256Hex: string): string;                 // outbox/{sha256}.json (D14)
  health(worker: string): string;                             // _health/{worker}.txt
};
export function parseBoardSnapshotKey(key: string): { boardId: string; seq: number } | null;
```

### 5.3 `@quincejam/auth` (Plan 03)

```ts
// packages/auth/src/index.ts
export interface AuthEnv extends DbEnv /* from @quincejam/db */ {
  BETTER_AUTH_SECRET: string;
  PUBLIC_API_URL: string;
  PUBLIC_WEB_URL: string;
  TRUSTED_ORIGINS?: string;
  COOKIE_DOMAIN?: string;
  QJ_SINGLE_HOST?: "true" | "false";
  GOOGLE_CLIENT_ID?: string; GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID?: string; GITHUB_CLIENT_SECRET?: string;
}
export function createAuth(env: AuthEnv & AdaptersEnv, opts?: { db?: Db; waitUntil?: (p: Promise<unknown>) => void }): Auth;   // waitUntil: api passes c.executionCtx.waitUntil so mail sends outlive the response
export type Auth = /* the Better Auth instance type returned by createAuth */;

export type PrincipalType = "user" | "api_key" | "share_link";
export type ApiScope = "boards:read" | "boards:write" | "workspace:admin" | "mcp";
export const API_SCOPES: readonly ApiScope[];
export interface Principal {
  type: PrincipalType;
  userId: string | null;        // null only for a share-link request that has no session
  workspaceId: string | null;   // api_key: the key's workspace. user: session.activeOrganizationId. share_link: the board's workspace
  scopes: ApiScope[];           // user: all scopes. api_key: the key's scopes. share_link: []
  anonymous: boolean;
  sessionId?: string;
  apiKeyId?: string;
  apiKeyPrefix?: string;
  shareLink?: { id: string; boardId: string; role: "editor" | "commenter" | "viewer" };
}
```

Better Auth configuration facts that Plans 02 and 03 must agree on (option names verified against 1.7.32 types):

- `database: drizzleAdapter(db, { provider: "pg", schema: authSchema, transaction: true })` imported from `better-auth/adapters/drizzle`.
- `baseURL: env.PUBLIC_API_URL + "/auth"` and `basePath: "/auth"`. Better Auth uses a base URL that already has a path as it is (verified in `getBaseURL`), so the api rewrites the incoming request URL to the external URL (`PUBLIC_API_URL` origin and path prefix plus the request path) before calling `auth.handler`. In production the two are equal.
- `advanced.database.generateId: () => uuidv7()`; cross-subdomain cookies on `COOKIE_DOMAIN` unless it is empty or `QJ_SINGLE_HOST === "true"`; `session.cookieCache` 5 minutes.
- `advanced.ipAddress.ipAddressHeaders: ["cf-connecting-ip"]`: Better Auth's own rate limiter keys on that header only. The default, `x-forwarded-for`, is a header any client can send. Cloudflare sets `CF-Connecting-IP` and replaces a client's value; a self-host front door must do the same (Plan 07's Caddy does).
- `organization({ schema: { organization: { modelName: "workspace" }, member: { fields: { organizationId: "workspaceId" } }, invitation: { fields: { organizationId: "workspaceId" } } }, creatorRole: "owner", allowUserToCreateOrganization: (user) => !user.isAnonymous, invitationExpiresIn: 172800 })`. Endpoint paths stay `/auth/organization/*`.
- `user.additionalFields.handle` (string, optional, unique, `input: false`); `passkey({ rpID: <hostname of PUBLIC_WEB_URL>, origin: PUBLIC_WEB_URL, registration: { requireSession: false, resolveUser } })` from `@better-auth/passkey` (`resolveUser` is required when `requireSession` is false); `anonymous({ onLinkAccount })`; `magicLink`, `emailOTP`, `bearer()`, `openAPI()` from `better-auth/plugins`.
- A personal workspace is created in `databaseHooks.user.create.after` for non-anonymous users.
- Trusted origins are `PUBLIC_WEB_URL` plus the comma-separated `TRUSTED_ORIGINS`; Better Auth also trusts the origin of its own base URL. Clients that are not browsers (the CLI, the smokes of Plans 07 and 08) therefore send `Origin` equal to the web origin or the api origin on cookie or state-changing `/auth` requests, or use a bearer token. The `bearer()` plugin returns the session token in the `set-auth-token` response header, which the api CORS configuration exposes.
- Mail: every auth message goes through `getMessenger(env)` with the templates `magic-link` (tags `url`), `email-otp` (tags `code`) and `workspace-invite` (tags `url`, `workspace_name`, `inviter_name`). The invite URL is `PUBLIC_WEB_URL + "/invite/" + <invitation id>`; the SPA route `/invite/:invitationId` (8.4, Plan 06) accepts it through `POST /auth/organization/accept-invitation`. The magic-link URL is Better Auth's own `<PUBLIC_API_URL>/auth/magic-link/verify?token=...&callbackURL=...`: opened with a `callbackURL` it sets the session cookie and redirects (302); called without one it answers with the session JSON.

Tickets, `@quincejam/auth/ticket`:

```ts
export type { TicketRole, RoomMode } from "@quincejam/protocol/constants";   // declared there so protocol does not depend on auth
export interface TicketLimits { editors: number | null; bytes: number | null }   // null = unlimited
export interface TicketClaims {
  sub: string;        // user id
  bid: string;        // board id, or room id for ephemeral and peer rooms
  wid: string;        // workspace id
  role: TicketRole;   // rooms: "owner" is the host, "editor" is a guest
  cid: string;        // client id, a UUID; chosen by the client or generated by api
  anon: boolean;
  mode: RoomMode;
  lim: TicketLimits;
  jti: string;        // UUIDv7
  iat: number;        // seconds
  exp: number;        // iat + 60
}
export const TICKET_TTL_SECONDS = 60;
export const TICKET_ISSUER = "qj-api";
export const TICKET_AUDIENCE = "qj-rt";
export type MintTicketInput = Omit<TicketClaims, "jti" | "iat" | "exp">;
export function mintTicket(
  input: MintTicketInput,
  env: { TICKET_SECRET: string },
  opts?: { now?: number; ttlSeconds?: number },   // now: epoch seconds, default Math.floor(Date.now() / 1000)
): Promise<{ ticket: string; claims: TicketClaims }>;
/** Tries TICKET_SECRET then TICKET_SECRET_PREV. Throws QjError("TICKET_INVALID") or QjError("TICKET_EXPIRED"). */
export function verifyTicket(
  ticket: string | null | undefined,
  env: { TICKET_SECRET: string; TICKET_SECRET_PREV?: string },
  opts?: { now?: number },                        // epoch seconds
): Promise<TicketClaims>;
export function canEdit(role: TicketRole): boolean;   // owner or editor
```

HS256 compact JWT via `jose`, header `{ alg: "HS256", typ: "JWT" }`, claims `iss` and `aud` set to the constants above and checked on verify. `jti` is not tracked for replay in Foundation.

`@quincejam/auth/client` exports `createQjAuthClient(apiUrl: string)` returning the Better Auth client with the matching client plugins (`organizationClient`, `magicLinkClient`, `emailOTPClient`, `anonymousClient`, `passkeyClient`), `baseURL = apiUrl + "/auth"`. `@quincejam/auth/testing` exports `TEST_TICKET_SECRET = "test-ticket-secret-0123456789abcdef0123456789abcd"` and `mintTestTicket(overrides?: Partial<MintTicketInput>, secret?: string): Promise<string>`.

Credential formats: API keys are `qj_live_<prefix>_<secret>` or `qj_test_<prefix>_<secret>`, prefix `[a-z0-9]{8}`, secret 64 lowercase hex characters, `key_hash` = SHA-256 hex of the whole key string; `qj_test_` keys are rejected when `QJ_ENV === "production"`. An `Authorization: Bearer` value that starts with `qj_live_` or `qj_test_` is an API key; any other bearer value is a Better Auth session token. Share-link tokens are 32 random bytes in base64url, `token_hash` = SHA-256 hex, presented as query `share=<token>` or header `X-QJ-Share-Token`, with the link password in `X-QJ-Share-Password`; the public link is `PUBLIC_WEB_URL + "/s/" + token`.

### 5.4 `@quincejam/adapters` (Plan 03; self-host drivers Plan 07)

```ts
// packages/adapters/src/index.ts
export type MessageTemplate = "magic-link" | "email-otp" | "verify-email" | "reset-password" | "workspace-invite" | "mention";
export type MessageChannel = "email" | "sms";
export type MessengerDriver = "nudge" | "smtp-relay" | "console" | "test";
export interface MessengerSendInput {
  template: MessageTemplate;
  channel: MessageChannel;
  to: string;                          // email address or E.164 phone
  tags: Record<string, string>;
  idempotencyKey: string;
}
export interface Messenger {
  readonly driver: MessengerDriver;
  send(input: MessengerSendInput): Promise<{ id: string | null }>;
}

export type AiDriver = "workers-ai" | "ai-shim" | "none";
export interface AiRunInput {
  messages: { role: "system" | "user" | "assistant"; content: string }[];
  model?: string;
  maxTokens?: number;
  temperature?: number;
}
export interface AiRunResult { text: string; model: string; units: number }
export interface AiPort {
  readonly driver: AiDriver;
  readonly enabled: boolean;
  run(input: AiRunInput): Promise<AiRunResult>;   // driver "none" throws QjError("CAPABILITY_DISABLED")
}

export type BlobDriver = "r2" | "s3" | "memory";
export type BlobBody = ArrayBuffer | Uint8Array | string;
export interface BlobHead { key: string; size: number; etag: string | null; contentType: string | null; uploadedAt: Date | null }
export interface BlobObject extends BlobHead { arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string> }
export interface Blobs {
  readonly driver: BlobDriver;
  get(key: string): Promise<BlobObject | null>;
  head(key: string): Promise<BlobHead | null>;
  put(key: string, body: BlobBody, opts?: { contentType?: string }): Promise<BlobHead>;
  delete(keys: string | string[]): Promise<void>;
  list(opts: { prefix: string; cursor?: string; limit?: number }): Promise<{ objects: BlobHead[]; cursor: string | null }>;
  presignPut(key: string, opts: { contentType: string; expiresIn: number }): Promise<{ url: string; headers: Record<string, string> }>;
  presignGet(key: string, opts: { expiresIn: number }): Promise<{ url: string }>;
}

export interface AdaptersEnv {
  QJ_RUNTIME?: string; QJ_ENV?: string; QJ_OUTBOX?: string;
  MESSENGER_DRIVER?: string; NUDGE_API_KEY?: string; NUDGE_BASE_URL?: string; MAILRELAY_URL?: string;
  QJ_AI_DRIVER?: string; AI?: unknown;
  BLOB_DRIVER?: string; BLOBS?: unknown;
  S3_ENDPOINT?: string; S3_REGION?: string; S3_BUCKET?: string; S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string; S3_FORCE_PATH_STYLE?: string; S3_PUBLIC_ENDPOINT?: string;
}
export function getMessenger(env: AdaptersEnv): Messenger;
export function getAI(env: AdaptersEnv): AiPort;
export function getBlobs(env: AdaptersEnv): Blobs;
```

Driver selection:

| Port | Rule |
|---|---|
| messenger | `MESSENGER_DRIVER` if set; else `nudge` when `NUDGE_API_KEY` is set; else `console`. When `QJ_OUTBOX === "1"` the chosen driver is wrapped by a decorator that also writes the last message per recipient to `blobKeys.outbox(sha256(lowercase(to)))` as JSON `MessengerSendInput`. |
| ai | `QJ_AI_DRIVER` if set; else `workers-ai` when `QJ_RUNTIME === "cloudflare"` and `AI` is bound; else `none`. Never detect by probing methods on `env.AI`: a service-binding stub answers to every method name. |
| blobs | `BLOB_DRIVER` if set; else `r2` when `BLOBS` is bound; else an error at first use. |

Driver files and factory names:

| File | Export | Owner |
|---|---|---|
| `src/cloudflare/r2-blobs.ts` | `createR2Blobs(env): Blobs` | 03 |
| `src/cloudflare/workers-ai.ts` | `createWorkersAi(env): AiPort` | 03 |
| `src/cloudflare/nudge-messenger.ts` | `createNudgeMessenger(env): Messenger` | 03 |
| `src/console/console-messenger.ts` | `createConsoleMessenger(env): Messenger` | 03 |
| `src/test/*.ts` and `src/testing.ts` | `createMemoryBlobs(): Blobs`, `createTestMessenger(): Messenger`, `getTestOutbox(): MessengerSendInput[]`, `resetTestOutbox(): void`, `createTestAi(reply?: string): AiPort` | 03 |
| `src/selfhost/s3-blobs.ts` | `createS3Blobs(env): Blobs` | 07 (stub by 03) |
| `src/selfhost/smtp-relay-messenger.ts` | `createSmtpRelayMessenger(env): Messenger` | 07 (stub by 03) |
| `src/selfhost/ai-shim.ts` | `createAiShim(env): AiPort` | 07 (stub by 03) |

Template tags (the Nudge merge tags; every template also receives `app_name: "QuinceJam"`): `magic-link` `{ url }`; `email-otp` `{ code, purpose }`; `verify-email` `{ url }`; `reset-password` `{ url }`; `workspace-invite` `{ url, workspace_name, inviter_name }`; `mention` `{ url, board_title, actor_name }`. Nudge call (verified against `@tilli.dev/nudge.js` 0.2.0): `createNudgeClient({ apiKey, baseUrl? }).sendByTemplate({ externalRef: template, channel, to: { email } | { phone }, mergeTags: tags, idempotencyKey })`; the test driver uses `createFakeTransport`.

Console driver output, relied on by the self-host smoke: exactly one log line through `@quincejam/log` at level `info` with `msg: "messenger.console"` and fields `template`, `to`, `tags`. The magic link is `tags.url`.

The `r2` driver implements `presignPut` and `presignGet` only when S3 credentials for R2 are configured; no Foundation route calls them.

Additions made by Plan 03 that Plans 05, 07 and 08 rely on: `nudgeMessengerWith(client: NudgeClient, driver: MessengerDriver): Messenger` (the Nudge driver with an injected client, for tests), `withOutbox(inner: Messenger, env: AdaptersEnv): Messenger` (the D14 decorator), and `DEFAULT_AI_MODEL`, the Workers AI model used when a call names none. Self-host drivers (Plan 07, same factory names as the stub files): the `smtp-relay` messenger posts the `MessengerSendInput` JSON to `MAILRELAY_URL + "/send"` and expects 202 with `{ "id": string }`; it supports the `email` channel only (`CAPABILITY_DISABLED` otherwise). The `ai-shim` driver posts to `POST /v1/run` of a Miniflare Worker named `ai-shim` (`apps/selfhost/src/ai-shim.ts`), which forwards to the OpenAI-compatible endpoint at `QJ_AI_BASE_URL` with `QJ_AI_API_KEY` and model `QJ_AI_MODEL` (required when `QJ_AI_DRIVER=ai-shim`). The internal route host of qj-jobs inside the self-host process is `jobs.qj.internal`.

### 5.5 `@quincejam/protocol/errors` and `/constants` (Plan 03)

```ts
// packages/protocol/src/errors.ts
import { z } from "zod";

export const ERROR_STATUS = {
  BAD_REQUEST: 400,
  VALIDATION_FAILED: 400,
  BAD_FRAME: 400,
  BAD_UPDATE: 400,
  ROOM_MODE_UNSUPPORTED: 400,
  UNAUTHENTICATED: 401,
  TICKET_INVALID: 401,
  TICKET_EXPIRED: 401,
  SHARE_LINK_INVALID: 401,
  SHARE_LINK_PASSWORD_REQUIRED: 401,
  REVOKED: 401,
  FORBIDDEN: 403,
  READ_ONLY: 403,
  EMAIL_NOT_VERIFIED: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  ROOM_NOT_OPEN: 409,
  ROOM_HOST_TAKEN: 409,
  PAYLOAD_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  ENTITLEMENT_EXCEEDED: 429,
  INTERNAL: 500,
  NOT_IMPLEMENTED: 501,
  CAPABILITY_DISABLED: 501,
  UPSTREAM_FAILED: 502,
} as const;
export type ErrorCode = keyof typeof ERROR_STATUS;

export const ErrorBodySchema = z.object({
  code: z.string(),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
  feature_key: z.string().optional(),   // ENTITLEMENT_EXCEEDED only
  current: z.number().optional(),       // ENTITLEMENT_EXCEEDED only
  limit: z.number().optional(),         // ENTITLEMENT_EXCEEDED only
}).meta({ id: "Error" });
export type ErrorBody = z.infer<typeof ErrorBodySchema>;

export class QjError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;
  constructor(code: ErrorCode, message?: string, opts?: { status?: number; details?: Record<string, unknown>; cause?: unknown });
  toBody(): ErrorBody;
}
/** True for QjError and for any error with a string `code`, a numeric `status` and a `toBody()` method (EntitlementExceededError). */
export function isQjError(e: unknown): e is { code: string; status: number; message: string; toBody(): ErrorBody };
export function toErrorBody(e: unknown): { status: number; body: ErrorBody };   // unknown errors become INTERNAL with a generic message

export const WS_CLOSE = { UNAUTHORIZED: 4401, ROOM_CLOSED: 4410, RATE: 1008, TOO_LARGE: 1009, INTERNAL: 1011 } as const;
```

REST error body: `{ code, message, details? }`, plus `feature_key`, `current`, `limit` at the top level for `ENTITLEMENT_EXCEEDED` (HTTP 429). `VALIDATION_FAILED` puts the zod issues in `details.issues`. Routes under `/auth/*` return Better Auth's own error body and are outside this convention.

```ts
// packages/protocol/src/constants.ts
export const DOC_CODEC = "loro-v1";
export type DocCodec = typeof DOC_CODEC;
export type TicketRole = "owner" | "editor" | "commenter" | "viewer";
export type RoomMode = "hosted" | "e2e" | "ephemeral" | "peer";
export const DOC_SCHEMA_VERSION = 0;          // board schema v0; api writes it to boards.doc_schema_version
export const PROTOCOL_VERSION = 1;
export const MAX_FRAME_BYTES = 1_048_576;     // 1 MiB
export const FRAMES_PER_SECOND = 120;
export const REQUEST_ID_HEADER = "X-QJ-Request-Id";
export const INTERNAL_TOKEN_HEADER = "X-QJ-Internal-Token";
export const SHARE_TOKEN_HEADER = "X-QJ-Share-Token";
export const SHARE_PASSWORD_HEADER = "X-QJ-Share-Password";
export const QUEUE_NAMES = { events: "qj-events", webhooks: "qj-webhooks", dlq: "qj-dlq" } as const;
```

### 5.6 `@quincejam/protocol/rpc` (Plan 03 declares, Plan 04 implements)

Durable Object ids: `BOARD_ROOM.idFromName(boardId)`, `WORKSPACE_METER.idFromName(workspaceId)`, `SIGNALING.idFromName(roomId)`. Callers never use the namespaces directly; they go through the three stub helpers. Every RPC method takes an optional trailing `meta` that carries the request id.

```ts
import type { Entitlements, FeatureKey } from "@quincejam/entitlements";

export interface RpcMeta { reqId?: string }
export type LoroFrontiers = { peer: string; counter: number }[];

export interface BoardRoomStats {
  boardId: string | null;          // null until the first ticket has been seen
  workspaceId: string | null;
  sockets: number;
  editors: number;
  pendingBytes: number;
  sizeBytes: number;
  snapshotSeq: number;
  snapshotKey: string | null;
  updateRows: number;
  dbBytes: number;
  engineLoaded: boolean;
}
export interface BoardRoomRpc {
  /** Closes every socket tagged u:{uid} with code 4401. */
  revoke(uid: string, meta?: RpcMeta): Promise<{ closed: number }>;
  stats(meta?: RpcMeta): Promise<BoardRoomStats>;
  /** Foundation: frontiers must be null (current state). Forces a snapshot to blobs and returns its key. Non-null throws NOT_IMPLEMENTED. */
  exportAt(frontiers: LoroFrontiers | null, meta?: RpcMeta): Promise<{ key: string; seq: number; sizeBytes: number }>;
  /** Re-reads limits from the WorkspaceMeter and rewrites `lim` in every socket attachment. */
  refreshEntitlements(meta?: RpcMeta): Promise<void>;
}

export interface MeterCheckInput { workspaceId: string; feature: FeatureKey; delta: number; userId?: string }
export interface MeterCheckResult { ok: boolean; used: number; limit: number | null }
export interface WorkspaceMeterStats {
  workspaceId: string | null;
  planId: string | null;
  counters: { featureKey: string; periodStart: string; qty: number; dirty: boolean }[];
  entitlementsFetchedAt: number | null;
  alarmAt: number | null;
}
export interface WorkspaceMeterRpc {
  /** If used + delta is within the limit, adds delta to the counter and returns ok: true. delta 0 only reads. A negative delta releases. */
  check(input: MeterCheckInput, meta?: RpcMeta): Promise<MeterCheckResult>;
  getEntitlements(input: { workspaceId: string; userId?: string }, meta?: RpcMeta): Promise<Entitlements>;
  invalidate(input: { workspaceId: string }, meta?: RpcMeta): Promise<void>;
  flush(meta?: RpcMeta): Promise<{ flushed: number }>;
  stats(meta?: RpcMeta): Promise<WorkspaceMeterStats>;
}

export interface SignalingInfo { open: boolean; hostUid: string | null; workspaceId: string | null; peers: number }
export interface SignalingRpc {
  info(meta?: RpcMeta): Promise<SignalingInfo>;
  close(reason: string, meta?: RpcMeta): Promise<{ closed: number }>;
}

export interface DoNamespaceLike { idFromName(name: string): unknown; get(id: never): unknown }
export function boardRoomStub(ns: DoNamespaceLike, boardId: string): BoardRoomRpc;
export function workspaceMeterStub(ns: DoNamespaceLike, workspaceId: string): WorkspaceMeterRpc;
export function signalingStub(ns: DoNamespaceLike, roomId: string): SignalingRpc;
```

The DO classes in `apps/rt` declare `implements BoardRoomRpc` and so on (methods may be synchronous inside the class; callers always see promises). `@quincejam/protocol/testing` exports Durable Object classes `FakeBoardRoom`, `FakeWorkspaceMeter`, `FakeSignaling` that implement the same interfaces with in-memory state, plus `setFakeMeter(behaviour: { limits?: Partial<Record<FeatureKey, number | null>>; entitlements?: Entitlements }): void` (`{}` restores the defaults), `setFakeSignaling(info: Partial<SignalingInfo>): void`, `getFakeCalls(): { kind: "board" | "meter" | "signaling"; method: string; args: unknown[] }[]` and `resetFakes(): void` to steer and inspect them from a test.

Errors across DO RPC: a thrown error loses its class and prototype methods at the RPC boundary, so the caller never receives a `QjError` and `isQjError` (which needs `toBody()`) is false for it. With compatibility date `2026-07-30` the flag `enhanced_error_serialization` is on (default from 2026-04-21), so `name`, `message` and serializable own properties such as `code` and `status` do arrive; under `legacy_error_serialization` only `name` and `message` do. The contract does not depend on the flag: every `QjError` thrown from an RPC method of Plan 04 has a message that starts with `"<CODE>: "` (for example `NOT_IMPLEMENTED: ...`). The stub helpers are plain casts (`ns.get(ns.idFromName(name))` typed as the RPC interface) and do not translate errors; a caller that wants the code matches the message prefix, and an unmatched RPC failure surfaces as `INTERNAL`. Expected denials are data, not errors: `check` returns `ok: false` with the numbers, and api turns that into `EntitlementExceededError`. `WorkspaceMeterRpc.check` with a negative `delta` releases units: api calls it with `delta: -1` for `boards.max_per_workspace` when a board is deleted, so a deleted board frees its slot at once. BoardRoom also has `evictForTest(): void`, called only by `POST /internal/evict` (6.4); it is not part of `BoardRoomRpc`.

Who calls what: api calls `check` from `requireEntitlement`, `getEntitlements` when minting tickets and for `/v1/workspaces/:id/entitlements`, `invalidate` from the admin route, `stats` from the admin routes, `revoke` on ACL removal, `info` on room guest tickets. jobs calls `flush` in the five-minute sweep. BoardRoom calls `getEntitlements` from `refreshEntitlements`.

### 5.7 `@quincejam/protocol/queue` (Plan 03)

All queue messages are JSON objects (the default `contentType`). Every message has the envelope fields `id` (UUIDv7, the idempotency key for consumers), `v: 1`, `ts` (ms since epoch), `reqId?`.

```ts
import { z } from "zod";
import { WEBHOOK_EVENT_TYPES } from "./webhooks";

const envelope = { id: z.uuid(), v: z.literal(1), ts: z.number().int(), reqId: z.string().optional() };

export const BoardSnapshottedMessageSchema = z.object({
  ...envelope, type: z.literal("board.snapshotted"),
  boardId: z.uuid(), workspaceId: z.uuid(), key: z.string(),
  seq: z.number().int().nonnegative(), sizeBytes: z.number().int().nonnegative(),
  frontiers: z.array(z.object({ peer: z.string(), counter: z.number().int() })),
  editedAt: z.number().int(),
});
export const UsageRecordMessageSchema = z.object({
  ...envelope, type: z.literal("usage.record"),
  workspaceId: z.uuid(), userId: z.uuid().optional(), boardId: z.uuid().optional(),
  featureKey: z.string(), qty: z.number().int(), occurredAt: z.number().int(),
  idempotencyKey: z.string(), meta: z.record(z.string(), z.unknown()).optional(),
});
export const AuditRecordMessageSchema = z.object({
  ...envelope, type: z.literal("audit.record"),
  workspaceId: z.uuid(), actorType: z.enum(["user", "api_key", "system", "share_link"]), actorId: z.string(),
  action: z.string(), targetType: z.string(), targetId: z.string(),
  ip: z.string().optional(), userAgent: z.string().optional(),
  meta: z.record(z.string(), z.unknown()).optional(), createdAt: z.number().int(),
});
export const DomainEventMessageSchema = z.object({
  ...envelope, type: z.literal("domain.event"),
  workspaceId: z.uuid(), eventType: z.enum(WEBHOOK_EVENT_TYPES), data: z.record(z.string(), z.unknown()),
});
export const HealthPingMessageSchema = z.object({ ...envelope, type: z.literal("health.ping") });

export const EventsMessageSchema = z.discriminatedUnion("type", [
  BoardSnapshottedMessageSchema, UsageRecordMessageSchema, AuditRecordMessageSchema,
  DomainEventMessageSchema, HealthPingMessageSchema,
]);
export type EventsMessage = z.infer<typeof EventsMessageSchema>;

export const WebhookDeliverMessageSchema = z.object({ ...envelope, type: z.literal("webhook.deliver"), deliveryId: z.uuid() });
export const WebhooksMessageSchema = WebhookDeliverMessageSchema;
export type WebhooksMessage = z.infer<typeof WebhooksMessageSchema>;

/** Fills id, v and ts. */
export function makeMessage<T extends EventsMessage | WebhooksMessage>(body: Omit<T, "id" | "v" | "ts">): T;
```

Producers and consumers:

| Message | Queue | Producer | Consumer effect in jobs |
|---|---|---|---|
| `board.snapshotted` | `qj-events` | BoardRoom after a snapshot | `UPDATE boards SET snapshot_key, snapshot_seq, size_bytes, doc_frontiers, last_edited_at WHERE id = boardId AND workspace_id = workspaceId AND snapshot_seq < seq` (`updated_at` keeps its value; `key` must be the board's own snapshot key for `seq`, or the message is invalid), then fan-out of webhook event `board.snapshotted`, only when the board is not soft-deleted and its row is at exactly this `seq` and `key` afterwards. A message for a missing or soft-deleted board is acked without fan-out (the room of a deleted board still flushes one last snapshot). |
| `usage.record` | `qj-events` | any Worker without a database handle | `recordUsage` with `occurredAt` from the message. |
| `audit.record` | `qj-events` | api on every mutating `/v1` route; rt on revoke | `recordAudit` with `id` set to the message id and `createdAt` from the message, so a redelivery inserts nothing. |
| `domain.event` | `qj-events` | api (`board.created`, `board.updated`, `board.deleted`) | Fan-out: one `webhook_deliveries` row (`pending`, `payload` = the webhook payload) per active webhook of the workspace subscribed to `eventType`, then one `webhook.deliver` per row. |
| `health.ping` | `qj-events` | `/healthz?deep=1` | Acked and ignored. |
| `webhook.deliver` | `qj-webhooks` | jobs fan-out; api for `POST /v1/webhooks/:id/ping` (it inserts the row itself) | Signed delivery (5.8). |

api never fans out except for ping (D10). Consumers are idempotent on `id`, and each handler is safe to repeat. `id` is the body's `id`, not the queue's message id: the audit row takes it, and a delivery id is derived from it and the webhook id, so a redelivery under another queue message id inserts nothing.

Consumer rules fixed by Plan 05 that producers and Plans 07 and 08 rely on: `batch.queue` carries the `-staging` suffix on staging, so jobs dispatches on the name with one trailing `-staging` removed (`baseQueueName`); a message that can never succeed (schema failure, unknown usage key, a snapshot key of another board, a `ts`, `editedAt`, `occurredAt` or `createdAt` outside the range of a JavaScript `Date`) is archived to `blobKeys.deadLetter(queue, day, id)` with `reason: "invalid"` and acked, never retried, and logged as `queue.message` at `warn` with a `reason`; a body with a `type` or a `v` the consumer does not know fails the schema in the same way, so jobs is deployed before any producer that sends a new message type or envelope version (deploy order, Plan 08); a message on `qj-dlq` that cannot be archived retries after `min(30 * 2^(attempts-1), 300)` seconds; other failures on `qj-events` retry after `min(5 * 2^(attempts-1), 300)` seconds. Entry seams of `apps/jobs` (used by Plan 07's ticker and by tests): `handleQueue(batch, env, ctx, overrides?)` in `src/queues/dispatch.ts`, `handleScheduled(controller, env, ctx, overrides?)` in `src/crons/index.ts`, and the constants `CRON_FIVE_MINUTE = "*/5 * * * *"`, `CRON_NIGHTLY = "0 3 * * *"` and `CRON_HEALTH_MAX_AGE_MS = 11 * 60_000`. A cron invocation runs every step even when one fails, writes `cron.<name>.last_run`, then throws if any step failed. The nightly steps run in the order partition maintenance, audit export, DLQ archive purge, anonymous purge, snapshot GC: the GC has no bound on one run, so it is last and cannot starve the others of the invocation's subrequests or time. The GC looks at boards edited in the last 7 days (Plan 05's P11 said 2, which left a single night to collect the last snapshots of a board that goes idle). The usage rollup writes the ledger line of an event whose workspace has been deleted but no counter row for it, because `usage_counters` references the workspace and `usage_events` does not.

### 5.8 `@quincejam/protocol/webhooks` (Plan 03 declares, Plan 05 delivers)

```ts
export const WEBHOOK_EVENT_TYPES = ["ping", "board.created", "board.updated", "board.deleted", "board.snapshotted"] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export const WebhookPayloadSchema = z.object({
  id: z.uuid(),                  // the webhook_deliveries id
  type: z.enum(WEBHOOK_EVENT_TYPES),
  created_at: z.iso.datetime(),
  workspace_id: z.uuid(),
  data: z.record(z.string(), z.unknown()),
}).meta({ id: "WebhookPayload" });
export type WebhookPayload = z.infer<typeof WebhookPayloadSchema>;

export const WEBHOOK_HEADERS = { signature: "X-QJ-Signature", event: "X-QJ-Event", delivery: "X-QJ-Delivery" } as const;
export const WEBHOOK_MAX_ATTEMPTS = 8;
export const WEBHOOK_DISABLE_AFTER_FAILURES = 8;

/** key = the hex-decoded secret_hash column. Returns "t=<unix seconds>,v1=<hex HMAC-SHA256(key, `${t}.${body}`)>". */
export function signWebhook(secretHashHex: string, timestampSeconds: number, body: string): Promise<string>;
/** For receivers and tests: hashes the plain secret with SHA-256, then checks the header. */
export function verifyWebhookSignature(secret: string, header: string, body: string, toleranceSeconds?: number): Promise<boolean>;
```

`data` per type: `board.created`, `board.updated`, `board.deleted` carry `{ board: Board }` (the REST DTO); `board.snapshotted` carries `{ board_id, seq, size_bytes }`; `ping` carries `{}`. The webhook secret is shown once as `whsec_<64 hex>`; the database stores `secret_hash` = SHA-256 hex of that string, and that hash is the HMAC key (D9). Delivery state: `pending`, then `ok` on any 2xx; `failed` after a failed attempt that will be retried (`next_attempt_at` set, retry delay `min(30 * 2^(attempts-1), 3600)` seconds through `message.retry({ delaySeconds })`); `dead` when `attempts` reaches 8 or the webhook is inactive. `webhooks.failure_count` goes up on every failed attempt and resets to 0 on success; at 8 the webhook is set `active = false`.

Delivery rules fixed by Plan 05: the deliveries of one `qj-webhooks` batch run side by side, at most five requests are open at once (a Workers invocation may have six connections waiting for response headers), and the 10 s timeout of a request starts when the request does, not while it waits for a slot. `X-QJ-Request-Id` is sent only when the message's `reqId` matches `^[A-Za-z0-9._:-]{1,128}$`, the pattern of 5.12. jobs sends nothing to a stored URL that does not parse, is not `http:` or `https:`, or carries a username or a password: that is a failed attempt with no response code, and the URL is never logged. A failure only ever switches `active` off (`active = active AND failure_count + 1 < 8`), so a webhook its owner switched off during a request stays off. The failure that switches a webhook off writes one `webhook.disabled` log line at `warn` with `webhookId`, `wid` and `failureCount`; no audit event is written for it.

### 5.9 `@quincejam/protocol/frames` (Plan 04)

Binary WebSocket messages only. The single text message is `ping`, answered `pong` by `setWebSocketAutoResponse`; any other text message is `BAD_FRAME`.

| Constant | Byte 0 | Direction | Body after byte 0 |
|---|---|---|---|
| `HELLO` | `0x01` | server to client | byte 1 = `PROTOCOL_VERSION`, then msgpack `{ seq: number, vv: bin, codec: string, peers: Peer[], cid: string, role: TicketRole, mode: RoomMode }` |
| `UPDATE` | `0x02` | both | raw engine bytes |
| `SYNC` | `0x03` | client to server | raw version vector bytes (Loro `VersionVector.encode()`); empty means "I have nothing" |
| `SYNC_REPLY` | `0x04` | server to client | raw engine update bytes, possibly empty |
| `SNAPSHOT_REQ` | `0x05` | client to server | empty |
| `SNAPSHOT` | `0x06` | server to client | raw snapshot bytes |
| `PRESENCE` | `0x10` | both | msgpack `{ cid: string, data: unknown }`, relayed unchanged |
| `JOIN` | `0x11` | server to client | msgpack `Peer` |
| `LEAVE` | `0x12` | server to client | msgpack `{ cid: string }` |
| `SIGNAL` | `0x20` | both (Signaling DO) | msgpack `{ kind: "offer" or "answer" or "ice" or "bye", to?: string, from?: string, data: unknown }`; the server sets `from` |
| `ERROR` | `0x7f` | server to client | msgpack `ErrorBody & { fatal: boolean }` |

`Peer = { cid: string, uid: string, role: TicketRole, anon: boolean }`. `HELLO.peers` lists the other live sockets of the room at accept time and never the receiver; `HELLO.cid` is the receiver's own client id. A new socket with a `cid` that is already connected for the same user replaces the old socket (the old one is closed); the same `cid` under another user is `CONFLICT`. `UPDATE` relay: the server forwards the accepted payload to every other socket byte for byte in a new `UPDATE` frame, so a sender can match a relayed frame by hashing its payload (the load generator does). The server never echoes an `UPDATE` to its sender, and a client sends `SYNC` only in response to `HELLO`. msgpack is plain MessagePack: maps with string keys, binary as `bin`, no extension types and no msgpackr record structures, so `rmp-serde` and `vmihailenco/msgpack` decode it.

```ts
export const FRAME = {
  HELLO: 0x01, UPDATE: 0x02, SYNC: 0x03, SYNC_REPLY: 0x04, SNAPSHOT_REQ: 0x05, SNAPSHOT: 0x06,
  PRESENCE: 0x10, JOIN: 0x11, LEAVE: 0x12, SIGNAL: 0x20, ERROR: 0x7f,
} as const;
export type FrameType = (typeof FRAME)[keyof typeof FRAME];

export type Frame =
  | { t: "hello"; v: number; seq: number; vv: Uint8Array; codec: string; peers: Peer[]; cid: string; role: TicketRole; mode: RoomMode }
  | { t: "update"; bytes: Uint8Array }
  | { t: "sync"; vv: Uint8Array }
  | { t: "syncReply"; bytes: Uint8Array }
  | { t: "snapshotReq" }
  | { t: "snapshot"; bytes: Uint8Array }
  | { t: "presence"; cid: string; data: unknown }
  | { t: "join"; peer: Peer }
  | { t: "leave"; cid: string }
  | { t: "signal"; kind: "offer" | "answer" | "ice" | "bye"; to?: string; from?: string; data: unknown }
  | { t: "error"; error: ErrorBody; fatal: boolean };

export function encodeFrame(frame: Frame): Uint8Array;
export function decodeFrame(data: ArrayBuffer | Uint8Array): Frame;      // throws QjError("BAD_FRAME")
export function frameType(data: ArrayBuffer | Uint8Array): FrameType | null;  // peeks byte 0
export const frame: {
  hello(body: Omit<Extract<Frame, { t: "hello" }>, "t" | "v">): Uint8Array;
  update(bytes: Uint8Array): Uint8Array;
  sync(vv: Uint8Array): Uint8Array;
  syncReply(bytes: Uint8Array): Uint8Array;
  snapshotReq(): Uint8Array;
  snapshot(bytes: Uint8Array): Uint8Array;
  presence(cid: string, data: unknown): Uint8Array;
  join(peer: Peer): Uint8Array;
  leave(cid: string): Uint8Array;
  signal(msg: Omit<Extract<Frame, { t: "signal" }>, "t">): Uint8Array;
  error(error: ErrorBody, fatal?: boolean): Uint8Array;
};
// zod schemas of the msgpack bodies, also exported:
// HelloBodySchema, PeerSchema, PresenceBodySchema, LeaveBodySchema, SignalBodySchema, ErrorFrameBodySchema
```

`frames.ts` imports `TicketRole` and `RoomMode` from `./constants` (5.5), never from `@quincejam/auth`.

JSON Schema export (`tools/gen/gen-protocol.ts`, run by `@quincejam/protocol`'s `gen` script, zod 4 `z.toJSONSchema`): `packages/protocol/json-schema/frames.schema.json`, `queue.schema.json`, `webhooks.schema.json`, each with `$defs` named after the schema constants without the `Schema` suffix, and `$id` `https://quincejam.com/schemas/<file name>`. A byte field (`z.instanceof(Uint8Array)` in zod) is exported as `{ "type": "array", "items": { "type": "integer", "minimum": 0, "maximum": 255 }, "x-msgpack": "bin" }`; generators map that shape to their byte type (`serde_bytes::ByteBuf` in the CLI). Committed. Plan 06 vendors copies for consumers that cannot import the workspace package: `sdks/ts/src/protocol/` (verbatim copies of `frames.ts`, `errors.ts` and `constants.ts`, inlined into the published SDK) and `crates/qj-cli/schema/frames.schema.json`; both are rewritten by `gen-sdks.sh` (steps `ts` and `wire`, section 7) and covered by the drift check. The `ts` step fails when a copied protocol file imports anything other than `msgpackr`, `zod`, `./errors` or `./constants` (3.1). `packages/protocol/src/msgpack.ts` is internal to the package (no export subpath).

Error handling on the socket: non-fatal errors (`READ_ONLY`, `BAD_FRAME`, `BAD_UPDATE`, `ENTITLEMENT_EXCEEDED` for `board.max_bytes`) are `ERROR` frames with `fatal: false`. Fatal closes use `WS_CLOSE`: 4401 after `revoke` or a failed ticket, 1008 when the token bucket is empty, 1009 for a frame over `MAX_FRAME_BYTES`, 1011 on an internal error, 4410 when a Signaling host leaves. The editor-limit rejection happens before the upgrade as HTTP 429 with the `ENTITLEMENT_EXCEEDED` body; a bad ticket is HTTP 401; a request to a WebSocket route without `Upgrade: websocket` is HTTP 426 (`BAD_REQUEST` body). The request id of a socket is the `X-QJ-Request-Id` header of the upgrade, else the query parameter `rid` (browsers cannot set headers on a WebSocket), else a new UUIDv7; it is kept in the socket attachment.

### 5.10 SyncEngine (Plan 04, `apps/rt/src/sync/engine.ts`)

```ts
import type { DocCodec } from "@quincejam/protocol/constants";

export interface SyncEngine {
  ingest(bytes: Uint8Array, author: string): { accepted: boolean; broadcast: boolean };
  since(vv: Uint8Array): Uint8Array | null;   // null => caller sends a full snapshot
  snapshot(): Uint8Array;
  versionVector(): Uint8Array;
  frontiers(): unknown;
}
export interface SyncEngineFactory {
  readonly codec: DocCodec;
  loadFrom(snapshot: Uint8Array | null, updates: Uint8Array[]): SyncEngine;
}
```

The spec's `static loadFrom` cannot be part of a TypeScript interface, so it is a factory (`LoroEngineFactory`). Wire facts other plans rely on (verified against `loro-crdt` 1.17.1 types): the version vector on the wire is `doc.oplogVersion().encode()`; updates are `doc.export({ mode: "update", from })`; snapshots are `doc.export({ mode: "snapshot" })`; frontiers are `doc.oplogFrontiers()`, an array of `{ peer: string, counter: number }` (`LoroFrontiers`); `doc.import(bytes)` returns `{ success, pending }`. `LoroEngine.ingest` rejects bytes that Loro cannot import, so every client that sends `UPDATE` (the TS realtime client, `qj board watch`, `go/loadgen`) must send real Loro updates. `go/loadgen` replays a fixture corpus generated with `loro-crdt` (Plan 06 owns the generator and the corpus).

BoardRoom accepts only `mode: "hosted"` in Foundation; any other mode is `ROOM_MODE_UNSUPPORTED`. Signaling accepts only `mode: "peer"`. BoardRoom learns `board_id` and `workspace_id` from the first verified ticket and stores them in `meta`. Socket tags are `u:{sub}`, `r:{role}`, and `cap:edit` when `canEdit(role)`; the editor count is the number of sockets tagged `cap:edit`.

### 5.11 `@quincejam/do-schema` (Plan 04)

```ts
export const BOARD_ROOM_SCHEMA_VERSION: number;
export const WORKSPACE_METER_SCHEMA_VERSION: number;
export function migrateBoardRoom(sql: SqlStorage): void;
export function migrateWorkspaceMeter(sql: SqlStorage): void;
export function migrateSignaling(sql: SqlStorage): void;   // creates schema_version only
```

Tables exactly as spec 5.2. `tools/scripts/do-export.ts` (Plan 07) reads the SQLite files on disk with these table names; it does not call a Worker.

### 5.12 `@quincejam/log` (Plan 01)

```ts
export type LogLevel = "debug" | "info" | "warn" | "error";
export interface LogFields { reqId?: string; wid?: string; bid?: string; uid?: string; ms?: number; [key: string]: unknown }
export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields & { err?: unknown }): void;
  child(fields: LogFields): Logger;
}
/** One JSON line per call: { lvl, msg, ts, svc, reqId, wid, bid, uid, ms, ...rest }. */
export function createLogger(base: LogFields & { svc: string }, opts?: { level?: LogLevel; sink?: (line: string) => void }): Logger;

export const REQUEST_ID_HEADER = "X-QJ-Request-Id";
export function getRequestId(request: Request): string;                 // header value or a new UUIDv7
export function requestHeaders(reqId: string): Record<string, string>;  // { "X-QJ-Request-Id": reqId } for outbound fetches
/** Hono middleware: sets c.var.reqId and c.var.log, echoes the header on the response, logs one "request" line with ms. */
export function requestId(svc: string): MiddlewareHandler<{ Variables: { reqId: string; log: Logger } }>;

export type MetricName = "ws_connect" | "update_bytes" | "flush_ms" | "snapshot_ms" | "meter_check" | "hyperdrive_ms";
/** No-op when METRICS is absent. writeDataPoint({ indexes: [name], blobs: [name, wid ?? "", bid ?? "", ok === false ? "0" : "1"], doubles: [value] }). */
export function metric(
  env: { METRICS?: { writeDataPoint(p: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void } },
  name: MetricName,
  value: number,
  dims?: { wid?: string; bid?: string; ok?: boolean },
): void;

/** Plan 01 ships pass-throughs. Plan 08 wires @sentry/cloudflare; both stay no-ops without SENTRY_DSN. */
export function withSentry<E extends { SENTRY_DSN?: string }, H extends ExportedHandler<E>>(handler: H): H;
export function sentryDurableObject<C extends abstract new (...args: never[]) => object>(cls: C): C;

export type HealthStatus = "ok" | "fail" | "skip";
export interface HealthzBody { version: string; runtime: "cloudflare" | "selfhost"; checks: Record<string, HealthStatus> }
/** Shallow unless the URL has deep=1. 200 when no check is "fail", otherwise 503. Checks named postgres, blobs and queue are always present. */
export function healthz(
  request: Request,
  env: { VERSION?: { id: string }; QJ_VERSION?: string; QJ_RUNTIME: string },
  checks?: Record<string, () => Promise<boolean>>,
): Promise<Response>;
```

`REQUEST_ID_HEADER` exists in both `@quincejam/log` and `@quincejam/protocol/constants` with the same value, because log may not import a workspace package.

Facts fixed by Plan 01 that later plans parse or assert:

- Log line: `ts` is `Date.now()` (epoch milliseconds, a number), never an ISO string. `svc` is the short Worker name: `web`, `api`, `rt`, `jobs`, `cache`; sub-loggers that are not a Worker use their own name (`messenger`, `selfhost`). The default level is `info`. Plan 08's log tooling keys on these values.
- `err` on a log line is `{ name, message, stack, cause? }`. For a failed query (Drizzle's `Failed query: <sql>\nparams: <values>`) the message and the stack end before `params`, so the bound values of a statement are never logged; `cause` is `{ name, message, code? }` of the wrapped error, one level deep, which for a failed query is the database's message and SQLSTATE.
- `getRequestId` accepts an incoming header only when it matches `^[A-Za-z0-9._:-]{1,128}$`; anything else is replaced by a new UUIDv7.
- Only the Hono `requestId(svc)` middleware echoes `X-QJ-Request-Id` on the response (api and rt use it). The web and jobs health handlers do not have to echo it (as built, jobs kept its Hono app with the middleware and does echo it); Plan 08's health check asserts the echo for api and rt only.
- `healthz`: `version` is `env.VERSION?.id || env.QJ_VERSION || "dev"` (an empty `VERSION.id`, as in local development, falls through); every check runs with a 5000 ms timeout and a timeout counts as `fail`.
- `CommonVars` is exported here (4.8). `qj-jobs` writes no metric (`MetricName` has no jobs metric).
- Exports added by Plan 08 (1.3): `sentryOptions(env)` (the options `withSentry` and `sentryDurableObject` pass to `@sentry/cloudflare`: `environment` from `QJ_ENV`, `release` the same version string as `healthz`), and from `src/otel.ts` `createOtlpSink`, `lineToLogRecord` and `pipeLines` with their `Otlp*` types, used only by `apps/selfhost` to forward log lines to `OTEL_EXPORTER_OTLP_ENDPOINT`. They change no signature above.

Request id propagation: the SDK and the SPA send `X-QJ-Request-Id` on every api call; api passes `c.var.reqId` as `meta.reqId` on every RPC and as `reqId` in every queue message; rt takes the id from the upgrade request header or query `rid`, else generates one, and stamps it on the `board.snapshotted` messages of that flush; jobs logs with the `reqId` of each message. Metric emission points: `ws_connect` (rt, on accept, value 1), `update_bytes` (rt, per accepted UPDATE), `flush_ms` and `snapshot_ms` (rt), `meter_check` (rt meter, per `check`, `ok` dimension), `hyperdrive_ms` (api, per request that opened a client). Every default-export handler is wrapped as `export default withSentry({ fetch, queue, scheduled })`, and every DO class is exported through `sentryDurableObject`.

Health checks per Worker (keys of `checks`; `deep=1` only): web none (all `skip`); api `postgres` (`select 1`), `blobs` (put, get, delete `blobKeys.health("api")`), `queue` (send `health.ping`); rt `postgres` (skip), `blobs`, `queue`, `do` (a `stats()` call on the meter named `_health`); jobs `postgres`, `blobs`, `queue` (skip), `cron` (`job_state` key `cron.5m.last_run` younger than 11 minutes). The api's deep check is public and has side effects, so it sits behind `RL_AUTH`: 20 per minute per IP, then `429 RATE_LIMITED`. Its shallow check has no limit.

### 5.13 api application seams (Plan 03, consumed by 06 and 08)

```ts
// apps/api/src/app-env.ts
export type AppEnv = {
  Bindings: ApiEnv;
  Variables: { reqId: string; log: Logger; principal: Principal | null; db: (mode: DbMode) => Db; auth: Auth };
};
// apps/api/src/app.ts
export function createApp(): Hono<AppEnv>;          // all routes; used by index.ts, tools/gen/gen-openapi.ts and the MCP server
// apps/api/src/middleware/index.ts
export function principal(): MiddlewareHandler<AppEnv>;                       // sets c.var.principal or null
export function requireAuth(opts?: { scopes?: ApiScope[]; allowAnonymous?: boolean; allowShareLink?: boolean }): MiddlewareHandler<AppEnv>;   // allowShareLink: a valid share token alone is a principal (type "share_link")
export function requireEntitlement(key: FeatureKey, opts?: { delta?: number }): MiddlewareHandler<AppEnv>;
export function rateLimit(tier: "auth" | "api"): MiddlewareHandler<AppEnv>;
// apps/api/src/mcp/index.ts  (stub by 03, real by 06)
export const mcpApp: Hono<AppEnv>;                  // mounted with app.route("/mcp", mcpApp) behind requireAuth({ scopes: ["mcp"] })
```

Route declaration (verified against `hono-openapi` 1.7.0: `describeRoute`, `resolver`, `validator`, `generateSpecs`, `openAPIRouteHandler` are all exported from `"hono-openapi"`, and operations accept `x-` extension fields):

```ts
import { describeRoute, resolver, validator } from "hono-openapi";

app.get(
  "/v1/boards",
  describeRoute({
    operationId: "boardsList",
    tags: ["boards"],
    "x-mcp": { tool: "boards_list", readOnly: true },
    responses: {
      200: { description: "OK", content: { "application/json": { schema: resolver(BoardListSchema) } } },
      401: { description: "Unauthenticated", content: { "application/json": { schema: resolver(ErrorBodySchema) } } },
    },
  }),
  requireAuth({ scopes: ["boards:read"] }),
  validator("query", BoardListQuerySchema),
  handler,
);
```

Rules: every operation has a unique camelCase `operationId` (section 6); every DTO schema carries `.meta({ id: "<Name>" })` so it lands in `components.schemas`; `x-mcp` is `{ tool: string, readOnly: boolean }`; MCP tools call the route through `createApp().request(...)` with the caller's `Authorization` header, so they share validation, entitlements and audit. `tools/gen/gen-openapi.ts` merges `generateSpecs(createApp())` with Better Auth's generated schema under `/auth` and writes `spec/openapi.json` with sorted keys. It runs under Node through `tsx`, so the module graph reachable from `createApp()` must not import a `cloudflare:` module at module scope. progenitor 0.17.1 rejects OpenAPI 3.1 (`invalid version: 3.1.0`, checked by Plan 06) and needs a unique `operationId` on every operation, so `gen-sdks.sh` derives `crates/qj-sdk/openapi.v1.json` with `tools/gen/openapi-subset.ts`: OpenAPI 3.0.3, only the `/v1` operations (no `/auth`, `/mcp`, `/healthz`, `/openapi.json`), 3.1 constructs such as `type: ["string", "null"]` rewritten. That file is committed, is the input of the Go, Rust and Python generators, and is covered by the drift check; `spec/openapi.json` stays 3.1 and is the input of the TypeScript generator and the MCP server.

MCP (Plan 06): one tool per operation that has `x-mcp`, named by `x-mcp.tool`; the tool arguments are one flat object merging path parameters, query parameters and the JSON body fields; arguments are validated with `@cfworker/json-schema` against the operation's schemas before the route is called. The endpoint is stateless Streamable HTTP: `POST /mcp` only; any other method answers 405 with `Allow: POST`. Until Plan 06 lands, the stub answers 501 `NOT_IMPLEMENTED` to an authenticated caller with scope `mcp`.

Rate limit keys: `RL_AUTH` by `ip:{ip}` on `/auth/*`, ticket routes and `GET /v1/share/:token`; `RL_API_FREE` or `RL_API_PRO` (chosen by `api.rpm_tier`) by `u:{userId}`, `k:{prefix}` or `ip:{ip}` on `/v1/*` and `/mcp`. `api.requests_per_day` is counted through the meter for `api_key` principals only (D13).

### 5.14 SDK realtime Transport (Plan 06, `@quincejam/sdk/realtime`)

```ts
export interface Transport {
  send(bytes: Uint8Array): void;
  onMessage: ((bytes: Uint8Array) => void) | null;
  close(code?: number, reason?: string): void;
  onOpen: (() => void) | null;
  onClose: ((event: { code: number; reason: string }) => void) | null;
}
export function createWebSocketTransport(url: string, opts?: { WebSocket?: typeof WebSocket }): Transport;
export function createWebRtcTransport(): Transport;                    // stub: throws QjError("NOT_IMPLEMENTED")
export function createBroadcastChannelTransport(name: string): Transport; // stub: throws QjError("NOT_IMPLEMENTED")
export function createMemoryTransportPair(): [Transport, Transport];   // tests

export interface RealtimeClientOptions {
  getTicket: () => Promise<{ ticket: string; ws_url: string }>;   // normally the Ticket DTO from POST /v1/boards/:id/ticket
  transport?: (url: string) => Transport;                         // default createWebSocketTransport
}
export function connectBoard(opts: RealtimeClientOptions): RealtimeClient;
```

`RealtimeClient` (Plan 06) exposes `status: RealtimeStatus` (`"connecting" | "open" | "reconnecting" | "closed"`), `hello: HelloFrame | null` (the `HELLO` of the current connection), `sendUpdate(bytes)`, `sync(vv)`, `close()` and `on(event, listener)` returning an unsubscribe function, with the events of `RealtimeEvents`: `status(status)`, `hello(hello)`, `update(bytes, kind)` with `kind` `"update" | "syncReply" | "snapshot"` (never called with empty bytes), `synced()` (after every `SYNC_REPLY` or `SNAPSHOT`, empty or not), `presence(cid, data)`, `join(peer)`, `leave(cid)`, `error(error, fatal)` and `close({ code, reason, willReconnect })`. `sendUpdate` and `sync` return `false` and send nothing unless the status is `open`. Exported constants: `RECONNECT_BASE_MS = 250`, `RECONNECT_MAX_MS = 10_000`, `MAX_CONNECT_FAILURES = 5`, `NO_RECONNECT_CODES = [1000, 1008, 1009, 4401, 4410]`, `KEEPALIVE_MS = 30_000` (the text `ping`). Every reconnect mints a new ticket through `getTicket`; a `getTicket` rejection with status 401, 403 or 404 ends in `closed` without a retry. The client never sends `SYNC` on its own: the caller does, on `hello`. `@quincejam/sdk/realtime` re-exports `frame`, `decodeFrame`, `frameType`, `FRAME` and `DOC_SCHEMA_VERSION` from its vendored protocol copy.

`send`, `onMessage` and `close` are the spec's three members; `onOpen` and `onClose` are additions. The client connects to `ws_url` from the ticket response as given; it never builds realtime URLs itself.

### 5.15 CLI and load generator (Plan 06; `selfhost` subcommand Plan 07)

- `qj` reads `QJ_API_URL` and `QJ_TOKEN` (an API key or a session token, sent as `Authorization: Bearer`), with `--api` and `--token` flags and `~/.config/qj/config.toml` as fallbacks. Precedence: flag, environment, config file, then `DEFAULT_API_URL = "https://api.quincejam.com"`. The config path is `$QJ_CONFIG`, else `$XDG_CONFIG_HOME/qj/config.toml`, else `$HOME/.config/qj/config.toml` on every platform. Exit codes: 0 success, 1 an api or network failure (printed as `error: <code>: <message>`), 2 usage errors.
- Commands: `qj login`, `qj boards list`, `qj board watch <board-id>`, `qj selfhost doctor`. The clap `Selfhost` variant calls `commands::selfhost::run(args) -> anyhow::Result<()>` in `crates/qj-cli/src/commands/selfhost.rs`.
- `qj selfhost doctor [--url <PUBLIC_URL>] [--wait <seconds>] [--json]` (`--url` defaults to `QJ_SELFHOST_URL`, else `http://localhost:8787`; `--wait` retries until green for that many seconds, default 0) calls `GET /healthz?deep=1` on the web, api, rt and jobs health URLs through the front-door paths (`/healthz`, `/api/healthz`, `/rt/healthz`, `/jobs/healthz`, which Plan 07 binds in single-host and multi-host mode) and passes when all four answer 200 and api `postgres` and `blobs`, rt `do`, and jobs `cron` are `ok`. Output: eight lines (`web http`, `api http`, `api postgres`, `api blobs`, `rt http`, `rt do`, `jobs http`, `jobs cron`), then `doctor: ok` or `doctor: FAILED (<n> of 8)`; exit 0 or 1. Plan 06's stub declares `SelfhostArgs { command: SelfhostCommand }` with `SelfhostCommand::Doctor { url: Option<String> }`; Plan 07 keeps `SelfhostArgs` and `run`, and replaces the variant with `Doctor(DoctorArgs)`.
- `go/loadgen` flags: `--api <url>`, `--api-key <key>` (or `QJ_API_URL`, `QJ_API_KEY`), `--boards N`, `--clients N` (total, spread round-robin over the boards), `--seconds N`, `--max-p99-ms N` (default 2000), `--json`. It creates the boards through REST, mints one ticket per client, uses `ws_url`, deletes the boards at the end, and exits non-zero on any failed client or a p99 above the threshold. `--boards 2 --clients 10` fits the free plan (3 boards, 5 editors per board). It is run from the repository root as `go run ./go/loadgen` (resolved through `go.work`). Board create and ticket mint both answer 201 (6.1); anything else fails that client. Updates come from the embedded corpus `go/loadgen/corpus/corpus.msgpack` (real Loro updates generated by Plan 06 with `loro-crdt`), at most 10 frames per second per socket; latency is measured from a sender's write to another client's read of an `UPDATE` with the same payload (5.9). The report line carries `sent`, `received`, `expected`, `failed`, `p50_ms`, `p95_ms`, `p99_ms`, `max_ms` and `ok`; `--json` prints the same fields as one object.

### 5.16 `@quincejam/doc-engine-wasm` and `qj-doc` (Plan 01 skeleton, Plan 06 content)

wasm-pack `--target web`, crate feature `wasm`. JavaScript surface: `default export init(input?): Promise<void>`, `schemaVersion(): number`, `newBoardDoc(): Uint8Array`, `validateBoardDoc(bytes: Uint8Array): string[]` (empty means valid), `boardToText(bytes: Uint8Array): string`, `textToBoard(text: string): Uint8Array`. Plan 01 ships `init` and `schemaVersion` only. Rust surface: `qj_doc::SCHEMA_VERSION: u32` (0), `qj_doc::BoardDoc`, and from Plan 06 `board_to_text`, `text_to_board`, `validate_board_doc`, `Note`, `DocError`. `schemaVersion()` must equal `DOC_SCHEMA_VERSION`. The build passes `--out-name qj_doc`, so the files are `pkg/qj_doc.js`, `pkg/qj_doc.d.ts`, `pkg/qj_doc_bg.wasm` and `pkg/qj_doc_bg.wasm.d.ts` (the two `.d.ts` files are committed). The `dev` script is `node scripts/watch.mjs` (wasm-pack has no watch mode). Board schema v0 and the board-as-text format v0 (`qj-board 0` on the first line) are specified by Plan 06 in `spec/board-text.md`; an empty v0 document is what `newBoardDoc()` returns, and every client starts from it.

## 6. Routes

### 6.1 Conventions

- Hosts: api serves `/healthz`, `/openapi.json`, `/auth/*`, `/v1/*`, `/mcp`, `/internal/outbox`. rt serves the routes in 6.4. Paths below never include the `/api` or `/rt` front-door prefix.
- Auth column: `public`; `user` (cookie session, bearer session or API key; the scope an API key needs is given, sessions hold every scope); `user+anon` (anonymous sessions allowed); `owner` (role `owner` in the workspace); `admin` (role `owner` or `admin`). Anonymous users are rejected unless the column says `+anon`.
- Lists: query `cursor` (opaque) and `limit` (1 to 100, default 50); response `{ items: T[], next_cursor?: string }`.
- Ids in paths are UUIDs. Timestamps are ISO 8601 strings. Deletes return 204 with no body. Creates return 201, and so does every other POST that mints something: `POST /v1/boards/:boardId/ticket`, `POST /v1/rooms/:roomId/ticket`, `POST /v1/turn/credentials` and `POST /v1/webhooks/:webhookId/ping`. Generated clients therefore expose those results on the 201 member (`JSON201` in the Go SDK), and callers that check a status check for 201, not 200. `POST /v1/admin/workspaces/:workspaceId/meter/invalidate` returns 204.
- Routes that take `workspace_id` default it to `principal.workspaceId` and check membership.

### 6.2 `/auth` (Better Auth 1.7.32, paths verified in the package)

All under `/auth`, described in `spec/openapi.json` by Better Auth's `openAPI()` plugin; request and response shapes are Better Auth's.

| Method | Path | Purpose |
|---|---|---|
| POST | `/auth/sign-up/email` | Email and password sign-up (verification required before the session is usable) |
| POST | `/auth/sign-in/email` | Email and password sign-in |
| POST | `/auth/sign-out` | |
| GET | `/auth/get-session` | Current session and user |
| POST | `/auth/send-verification-email`, GET `/auth/verify-email` | Email verification |
| POST | `/auth/request-password-reset`, POST `/auth/reset-password` | Password reset |
| POST | `/auth/sign-in/magic-link`, GET `/auth/magic-link/verify` | Magic link |
| POST | `/auth/email-otp/send-verification-otp`, POST `/auth/sign-in/email-otp`, POST `/auth/email-otp/verify-email`, POST `/auth/email-otp/reset-password` | Email OTP |
| POST | `/auth/sign-in/anonymous` | Anonymous guest |
| POST | `/auth/sign-in/social`, GET `/auth/callback/:id` | Google and GitHub |
| POST | `/auth/passkey/generate-register-options`, `/auth/passkey/verify-registration`, `/auth/passkey/generate-authenticate-options`, `/auth/passkey/verify-authentication` | Passkeys |
| POST | `/auth/organization/create`, `/auth/organization/set-active`, `/auth/organization/invite-member`, `/auth/organization/accept-invitation`; GET `/auth/organization/list`, `/auth/organization/get-full-organization` | Workspaces through the organization plugin |
| GET | `/auth/list-sessions`; POST `/auth/revoke-session`, `/auth/revoke-sessions` | Session list and log-out-everywhere |

### 6.3 `/v1` on api

| Method | Path | Auth | Request DTO | Response DTO | operationId | x-mcp tool |
|---|---|---|---|---|---|---|
| GET | `/healthz` | public | | `Healthz` | `healthz` | |
| GET | `/v1/capabilities` | public | | `Capabilities` | `capabilitiesGet` | `capabilities_get` |
| GET | `/v1/me` | user+anon | | `Me` | `meGet` | `whoami` |
| GET | `/v1/workspaces` | user | | `WorkspaceList` | `workspacesList` | `workspaces_list` |
| POST | `/v1/workspaces` | user, scope `workspace:admin` | `CreateWorkspaceRequest` | `Workspace` | `workspacesCreate` | |
| GET | `/v1/workspaces/:workspaceId` | user | | `Workspace` | `workspacesGet` | |
| PATCH | `/v1/workspaces/:workspaceId` | admin, scope `workspace:admin` | `UpdateWorkspaceRequest` | `Workspace` | `workspacesUpdate` | |
| GET | `/v1/workspaces/:workspaceId/members` | user | | `MemberList` | `workspaceMembersList` | |
| GET | `/v1/workspaces/:workspaceId/entitlements` | user | | `EntitlementsResponse` | `workspaceEntitlementsGet` | |
| GET | `/v1/boards` | user, scope `boards:read` | query `workspace_id?`, `cursor?`, `limit?` | `BoardList` | `boardsList` | `boards_list` |
| POST | `/v1/boards` | user, scope `boards:write`; `requireEntitlement("boards.max_per_workspace")` | `CreateBoardRequest` | `Board` | `boardsCreate` | `boards_create` |
| GET | `/v1/boards/:boardId` | user+anon, scope `boards:read`, or share link | | `Board` | `boardsGet` | `boards_get` |
| PATCH | `/v1/boards/:boardId` | user, scope `boards:write`, board role owner or editor | `UpdateBoardRequest` | `Board` | `boardsUpdate` | `boards_update` |
| DELETE | `/v1/boards/:boardId` | user, scope `boards:write`, board role owner | | 204 | `boardsDelete` | `boards_delete` |
| GET | `/v1/boards/:boardId/acl` | user, scope `boards:read`, board role owner | | `AclList` | `boardAclList` | |
| PUT | `/v1/boards/:boardId/acl` | user, scope `boards:write`, board role owner | `PutAclRequest` | `AclEntry` | `boardAclPut` | |
| DELETE | `/v1/boards/:boardId/acl/:principalType/:principalId` | user, scope `boards:write`, board role owner | | 204 | `boardAclDelete` | |
| GET | `/v1/boards/:boardId/share-links` | user, scope `boards:read`, board role owner | | `ShareLinkList` | `shareLinksList` | |
| POST | `/v1/boards/:boardId/share-links` | user, scope `boards:write`, board role owner; needs `sharelinks.enabled`, and `sharelinks.password` when a password is set | `CreateShareLinkRequest` | `ShareLinkCreated` | `shareLinksCreate` | |
| DELETE | `/v1/boards/:boardId/share-links/:shareLinkId` | user, scope `boards:write`, board role owner | | 204 | `shareLinksRevoke` | |
| GET | `/v1/share/:token` | public, `RL_AUTH` | | `ShareLinkInfo` | `shareLinksResolve` | |
| POST | `/v1/boards/:boardId/ticket` | user+anon (session, API key with `boards:read`, optionally a share token), `RL_AUTH` | `TicketRequest` | `Ticket` | `boardTicketCreate` | |
| POST | `/v1/rooms/:roomId/ticket` | user+anon, scope `boards:write`, `RL_AUTH`; needs `rooms.peer_enabled` | `RoomTicketRequest` | `Ticket` | `roomTicketCreate` | |
| POST | `/v1/turn/credentials` | user+anon, scope `boards:write` | | `TurnCredentials` | `turnCredentialsCreate` | |
| GET | `/v1/api-keys` | admin, scope `workspace:admin` | query `workspace_id?` | `ApiKeyList` | `apiKeysList` | |
| POST | `/v1/api-keys` | admin (session only, never an API key) | `CreateApiKeyRequest` | `ApiKeyCreated` | `apiKeysCreate` | |
| DELETE | `/v1/api-keys/:apiKeyId` | admin, scope `workspace:admin` | | 204 | `apiKeysRevoke` | |
| GET | `/v1/webhooks` | admin, scope `workspace:admin` | query `workspace_id?` | `WebhookList` | `webhooksList` | |
| POST | `/v1/webhooks` | admin, scope `workspace:admin`; `requireEntitlement("webhooks.max")` | `CreateWebhookRequest` | `WebhookCreated` | `webhooksCreate` | |
| GET | `/v1/webhooks/:webhookId` | admin, scope `workspace:admin` | | `Webhook` | `webhooksGet` | |
| PATCH | `/v1/webhooks/:webhookId` | admin, scope `workspace:admin` | `UpdateWebhookRequest` | `Webhook` | `webhooksUpdate` | |
| DELETE | `/v1/webhooks/:webhookId` | admin, scope `workspace:admin` | | 204 | `webhooksDelete` | |
| GET | `/v1/webhooks/:webhookId/deliveries` | admin, scope `workspace:admin` | | `WebhookDeliveryList` | `webhookDeliveriesList` | |
| POST | `/v1/webhooks/:webhookId/ping` | admin, scope `workspace:admin` | | `WebhookDelivery` | `webhooksPing` | |
| GET | `/v1/admin/boards/:boardId/stats` | owner, scope `workspace:admin` | | `BoardStats` | `adminBoardStats` | |
| GET | `/v1/admin/workspaces/:workspaceId/meter` | owner, scope `workspace:admin` | | `MeterStats` | `adminWorkspaceMeter` | |
| POST | `/v1/admin/workspaces/:workspaceId/meter/invalidate` | owner, scope `workspace:admin` | | 204 | `adminWorkspaceMeterInvalidate` | |
| GET | `/openapi.json` | public | | OpenAPI 3.1 document | | |
| POST | `/mcp` | user, scope `mcp` | MCP Streamable HTTP, stateless (5.13); other methods 405 with `Allow: POST` | | | |
| GET | `/internal/outbox` | header `X-QJ-Internal-Token`; registered only when `QJ_OUTBOX === "1"` and `QJ_ENV !== "production"`; hidden from OpenAPI | query `to` | the stored `MessengerSendInput` JSON, or 404 | | |

DTOs (all in `@quincejam/protocol/dto`, Plan 03; schema constant is the name plus `Schema`):

| DTO | Fields |
|---|---|
| `Healthz` | `version`, `runtime`, `checks: Record<string, "ok" or "fail" or "skip">` |
| `Capabilities` | `runtime`, `version`, `api_url`, `rt_url`, `ai: { enabled, driver }`, `auth: { email_password, email_otp, magic_link, passkey, anonymous, google, github }` (booleans), `messenger: { driver }`, `realtime: { protocol_version, codecs: string[], modes: string[] }` |
| `Me` | `user: { id, name, email, email_verified, image?, is_anonymous, handle? }`, `principal: { type, workspace_id?, scopes }`, `workspaces: Workspace[]` |
| `Workspace` | `id`, `name`, `slug`, `logo?`, `role` (the caller's), `plan_id`, `created_at` |
| `WorkspaceList` | `items: Workspace[]` |
| `CreateWorkspaceRequest` | `name`, `slug?` |
| `UpdateWorkspaceRequest` | `name?`, `slug?`, `logo?` |
| `Member`, `MemberList` | `id`, `user_id`, `name`, `email`, `role`, `created_at` |
| `EntitlementsResponse` | `plan_id`, `entitlements: Record<string, EntitlementDto>`; `EntitlementDto` is `{ kind, limit?, used, remaining?, enabled, value?, source }` |
| `Board` | `id`, `workspace_id`, `title`, `slug`, `visibility`, `room_mode`, `doc_codec`, `doc_schema_version`, `snapshot_seq`, `size_bytes`, `created_by`, `last_edited_at?`, `archived_at?`, `created_at`, `updated_at` |
| `BoardList` | `items: Board[]`, `next_cursor?` |
| `CreateBoardRequest` | `workspace_id?`, `title`, `visibility?` (default `private`). `room_mode` is always `hosted` in Foundation. |
| `UpdateBoardRequest` | `title?`, `visibility?`, `archived?: boolean` |
| `AclEntry`, `AclList` | `board_id`, `principal_type`, `principal_id`, `role`, `granted_by`, `created_at` |
| `PutAclRequest` | `principal_type`, `principal_id`, `role` |
| `ShareLink`, `ShareLinkList` | `id`, `board_id`, `role`, `has_password`, `allow_anonymous`, `expires_at?`, `max_uses?`, `use_count`, `revoked_at?`, `created_by`, `created_at` |
| `CreateShareLinkRequest` | `role`, `password?`, `allow_anonymous?` (default false), `expires_at?`, `max_uses?` |
| `ShareLinkCreated` | `ShareLink` fields plus `token`, `url` (shown once) |
| `ShareLinkInfo` | `board_id`, `board_title`, `role`, `requires_password`, `allow_anonymous` |
| `TicketRequest` | `cid?` |
| `RoomTicketRequest` | `mode: "peer" or "ephemeral"`, `host: boolean`, `workspace_id?` (required when `host` is true), `cid?` |
| `Ticket` | `ticket`, `expires_at`, `ws_url`, `board_id`, `workspace_id`, `role`, `mode`, `cid` |
| `TurnCredentials`, `IceServer` | `ice_servers: IceServer[]`, `ttl`; `IceServer` is `{ urls: string[], username?, credential? }` |
| `ApiKey`, `ApiKeyList` | `id`, `workspace_id`, `user_id`, `name`, `prefix`, `scopes`, `last_used_at?`, `expires_at?`, `revoked_at?`, `created_at` |
| `CreateApiKeyRequest` | `workspace_id?`, `name`, `scopes`, `expires_at?`, `mode?: "live" or "test"` (default `live`) |
| `ApiKeyCreated` | `ApiKey` fields plus `key` (shown once) |
| `Webhook`, `WebhookList` | `id`, `workspace_id`, `url`, `events`, `active`, `failure_count`, `created_at` |
| `CreateWebhookRequest` | `workspace_id?`, `url` (https only outside development and self-host), `events: WebhookEventType[]` |
| `UpdateWebhookRequest` | `url?`, `events?`, `active?` (setting `true` resets `failure_count`) |
| `WebhookCreated` | `Webhook` fields plus `secret` (shown once) |
| `WebhookDelivery`, `WebhookDeliveryList` | `id`, `webhook_id`, `event_type`, `status`, `attempts`, `next_attempt_at?`, `response_code?`, `created_at` |
| `BoardStats` | snake_case of `BoardRoomStats` |
| `MeterStats` | snake_case of `WorkspaceMeterStats` |
| `Error` | `ErrorBodySchema` |

Ticket rules. Boards: the effective role is the highest of the `board_acl` user entry, the `board_acl` workspace entry (members only), `visibility = "workspace"` (members get `editor`), and a valid share link (its role; counts a use). A request with a share token but no session gets `UNAUTHENTICATED` with `details.hint = "anonymous_sign_in"`; the client then calls `POST /auth/sign-in/anonymous` and retries. Anonymous users pass only through a share link with `allow_anonymous` in a workspace with `guests.allowed`. The handler asks the meter for entitlements, sets `lim = ticketLimits(ents)`, records `board.session` usage with `idempotencyKey = jti`, and returns `ws_url = <PUBLIC_RT_URL as ws or wss>/v1/boards/{boardId}/ws?ticket=<jwt>`. Rooms: `host: true` requires a non-anonymous member of `workspace_id` and mints `role: "owner"`; `host: false` asks `signalingStub(...).info()`, fails with `ROOM_NOT_OPEN` when the host is not connected, and mints `role: "editor"` with the room's `workspaceId`; `ws_url` is `.../v1/rooms/{roomId}/signal?ticket=<jwt>`. `mode: "ephemeral"` tickets are minted but no Foundation Durable Object accepts them. TURN: `POST https://rtc.live.cloudflare.com/v1/turn/keys/{TURN_KEY_ID}/credentials/generate-ice-servers` with `Authorization: Bearer {TURN_API_TOKEN}` and body `{ "ttl": 3600 }`, response `{ iceServers }` (verified in the Cloudflare Realtime docs); `CAPABILITY_DISABLED` when either value is missing, `UPSTREAM_FAILED` on a non-2xx.

Audit actions written by api (`audit.record`): `workspace.create`, `workspace.update`, `board.create`, `board.update`, `board.delete`, `acl.put`, `acl.delete`, `sharelink.create`, `sharelink.revoke`, `apikey.create`, `apikey.revoke`, `webhook.create`, `webhook.update`, `webhook.delete`, `meter.invalidate`.

### 6.4 rt routes (Plan 04; documented in `spec/ws-protocol.md`, not in OpenAPI)

| Method | Path | Auth | Behaviour |
|---|---|---|---|
| GET | `/healthz` | public | 5.12 |
| GET | `/v1/boards/:boardId/ws?ticket=` | ticket, `bid` must equal `:boardId` | WebSocket upgrade into BoardRoom |
| GET | `/v1/boards/:boardId/snapshot` | ticket as `Authorization: Bearer <ticket>` or query `ticket` | `application/octet-stream` snapshot bytes |
| POST | `/v1/boards/:boardId/updates` | ticket with `canEdit(role)` | Body: raw update bytes. 202 `{ "accepted": true }`, or the standard error |
| GET | `/v1/rooms/:roomId/signal?ticket=` | ticket with `mode: "peer"` | WebSocket upgrade into Signaling |
| POST | `/internal/evict` | header `X-QJ-Internal-Token`; registered only when `QJ_ENV` is `staging`, `development` or `test` | Body `{ "kind": "board" or "meter" or "signaling", "id": string }`; aborts that object so the next request reloads it. 202 `{ "evicted": true }`; 404 where the route is not registered (production, self-host) |

Status mapping on rt: missing `Upgrade` header 426; bad or expired ticket 401 (`TICKET_INVALID`, also when `bid` does not equal the id in the path, or `TICKET_EXPIRED`); a mode the object does not accept 400 (`ROOM_MODE_UNSUPPORTED`); editor limit 429 (`ENTITLEMENT_EXCEEDED`); on `POST .../updates` a viewer is 403 `READ_ONLY`, bytes Loro rejects are 400 `BAD_UPDATE`, a body over `MAX_FRAME_BYTES` is 413. rt answers CORS for `PUBLIC_WEB_URL` on its REST routes and echoes `X-QJ-Request-Id`.

In-process tests use `evictDurableObject(stub)` from `cloudflare:test` (present in `@cloudflare/vitest-pool-workers` 0.19.1, verified) instead of the HTTP route.

## 7. Root scripts and turbo tasks

Root `package.json` scripts (Plan 01 writes all of them):

| Script | Command |
|---|---|
| `dev` | `turbo run dev --filter=@quincejam/web --filter=@quincejam/doc-engine-wasm` (persistent: the multi-config `wrangler dev` of 4.9, Vite, wasm watcher). The filter is required: with the Cargo and Go flags on, an unfiltered `turbo run dev` also schedules `cargo run` for `qj-cli`, `go run` for `loadgen` and `mailrelay`, and `@quincejam/selfhost#dev`. |
| `build` | `turbo run build` |
| `lint` | `turbo run lint` |
| `check` | `turbo run check` |
| `test` | `turbo run test` |
| `test:e2e` | `pnpm --filter @quincejam/web test:e2e` |
| `format` | `biome format --write . && cargo fmt --all && gofmt -w go` |
| `gen` | `turbo run gen` |
| `gen:check` | `turbo run gen --force && bash tools/gen/check-drift.sh` (`--force` because generators write outside their package directory, so a cache hit restores nothing and the drift check would always pass) |
| `db:up` | `docker compose -f dev/compose.yml up -d --wait postgres` |
| `db:down` | `docker compose -f dev/compose.yml down` |
| `db:generate`, `db:migrate`, `db:seed`, `db:studio` | `pnpm --filter @quincejam/db <same name>` |
| `selfhost:dev` | `pnpm --filter @quincejam/selfhost dev` |
| `selfhost:up` | `docker compose -f apps/selfhost/compose.yaml up --build -d` |
| `selfhost:down` | `docker compose -f apps/selfhost/compose.yaml down` |
| `size` | `tsx tools/scripts/size-report.ts` |

Turbo tasks in `turbo.json`: `build` (`dependsOn: ["^build"]`), `dev` (`cache: false`, `persistent: true`), `lint`, `check` (`dependsOn: ["^build"]`), `test` (`dependsOn: ["^build"]`), `test:e2e` (`cache: false`), `gen` (`dependsOn: ["^gen"]`, `inputs` include `spec/openapi.json` and `spec/features.yaml`). `qj-doc#build` and `qj-sdk#build` (the two library crates) set `cache: true`.

Package script names (a package defines only the ones that apply): `build`, `dev`, `lint` (`biome check .`), `check` (`tsc --noEmit`), `test` (`vitest run`), `gen`. Crates and Go modules use Turborepo's built-in tasks. A package whose tests need two runners chains them in `test` (`apps/jobs`: `vitest run && vitest run --config vitest.node.config.ts`; `apps/web` after Plan 06: `vitest run && vitest run --config vitest.app.config.ts`).

`@quincejam/web` scripts (Plan 01, kept by name by Plan 06): `dev` is `vite`; `dev:workers` is `wrangler dev -c wrangler.jsonc -c ../api/wrangler.jsonc -c ../rt/wrangler.jsonc -c ../jobs/wrangler.jsonc --persist-to ../../.wrangler/state --port 8787`, started next to `dev` by turbo (`"@quincejam/web#dev": { "with": ["@quincejam/web#dev:workers"] }`) after `@quincejam/web#build`, because the front door serves built assets; `build` is `vite build && wrangler deploy --dry-run --outdir dist/worker && mv dist/worker/worker.js dist/worker/index.js` (wrangler names the bundle after `main`, `src/worker.ts`, so the rename is what gives the `dist/worker/index.js` listed under "Build outputs" below; `packages/config/test/wrangler.test.ts` pins the script); `test:e2e` is `playwright test -c e2e/playwright.config.ts` once Plan 06 lands. `@quincejam/doc-engine-wasm` scripts: `build` (wasm-pack, release), `build:dev`, `dev` (`node scripts/watch.mjs`). Turborepo also sees two synthetic packages, `qj-cargo` (the Cargo workspace root) and `go-workspace` (the `go.work` root); `turbo.json` overrides `qj-cargo#lint` so clippy runs once for the workspace with `-D warnings`. No script deploys a product Worker without `--env`: the top level of each `wrangler.jsonc` is the development block under the production name (owner flag 9).

`gen` graph (the only ordering `pnpm gen` relies on):

| Task | Runs | Extra `dependsOn` |
|---|---|---|
| `@quincejam/entitlements#gen` | `tsx ../../tools/gen/gen-features.ts` (writes `packages/entitlements/src/types.ts` and `packages/db/src/seed.ts`) | |
| `@quincejam/protocol#gen` | alias of `gen:protocol`: `tsx ../../tools/gen/gen-protocol.ts` (writes `packages/protocol/json-schema/*.schema.json`) | |
| `@quincejam/api#gen` | alias of `gen:openapi`: `tsx ../../tools/gen/gen-openapi.ts` (writes `spec/openapi.json`) | `^gen` |
| `@quincejam/gen#gen` | `bash gen-sdks.sh` (TS, Go, Rust, Python) | `@quincejam/api#gen`, `@quincejam/protocol#gen` |

`gen-sdks.sh` (Plan 06) runs these steps in order; `GEN_ONLY` is a comma-separated subset of the step names: `subset` (5.13, writes `crates/qj-sdk/openapi.v1.json`), `ts` (copies `packages/protocol/src/{frames,errors,constants}.ts` to `sdks/ts/src/protocol/`, then `@hey-api/openapi-ts` into `sdks/ts/src/client/`), `go` (`go tool oapi-codegen` in `go/sdk`, output `go/sdk/client.gen.go`), `rust` (no generated file: `progenitor::generate_api!` expands the committed subset at compile time, so the step is `cargo check -p qj-sdk --locked`), `python` (`uvx --from openapi-python-client==0.30.0 ...` into `sdks/python/quincejam/`), `wire` (copies `frames.schema.json` to `crates/qj-cli/schema/`), `fixtures` (`tsx tools/gen/gen-loro-fixtures.ts`, writing `go/loadgen/corpus/corpus.msgpack` and `crates/qj-doc/tests/fixtures/js-board.loro`). Exit codes: 0; 2 for an unknown step; 3 when a required tool is missing (`pnpm` always, `go`, `cargo`, `uv` for their steps), checked before any step runs. `tools/gen/check-drift.sh [path ...]` exits 1 with one `DRIFT: <file>` line per changed or untracked file under its paths, else prints `check-drift: clean (<N> paths)`. Its 13 default paths are every generated, committed output: `spec/openapi.json`, `packages/entitlements/src/types.ts`, `packages/db/src/seed.ts`, `packages/protocol/json-schema`, `sdks/ts/src/client`, `sdks/ts/src/protocol`, `go/sdk/client.gen.go`, `crates/qj-sdk/openapi.v1.json`, `sdks/python/quincejam`, `crates/qj-cli/schema`, `go/loadgen/corpus`, `crates/qj-doc/tests/fixtures`, `packages/doc-engine-wasm/pkg`. CI therefore needs Node, Go (the version of `go.work`), Rust and `uv` for `pnpm gen:check`, and Plan 08 calls nothing else for drift.

Build outputs other plans read: Worker apps build with `wrangler deploy --dry-run --outdir dist`, giving `apps/api/dist/index.js`, `apps/rt/dist/index.js`, `apps/jobs/dist/index.js`; web builds with `vite build` into `apps/web/dist/client` and then the dry-run into `apps/web/dist/worker/index.js`. The self-host image copies them to `/app/dist/{web,api,rt,jobs}`.

## 8. Shared test conventions

### 8.1 Presets (`@quincejam/config`, Plan 01)

| Import | Export | Use |
|---|---|---|
| `@quincejam/config/vitest/node` | `nodeProject(overrides?)` | Pure unit tests (entitlements, protocol, sdk). Environment `node`; default `include` is `src/**/*.test.ts` and `test/**/*.test.ts`. `overrides` is merged, except that `overrides.test.include` replaces the default include (so `nodeProject({ test: { include: ["test-node/**/*.contract.ts"] } })` collects only that directory). |
| `@quincejam/config/vitest/db` | `dbProject(overrides?)` | Node tests against Postgres; registers `@quincejam/db/testing/global-setup`. Same merge rule. The module also declares `ProvidedContext { databaseUrl: string }` for vitest's `inject`. |
| `@quincejam/config/vitest/workers` | `workersProject(opts)` | Tests inside workerd. |

`workersProject` wraps the pool's plugin (API verified against 0.19.1: `cloudflareTest` is exported from `@cloudflare/vitest-pool-workers`, takes `{ main?, wrangler: { configPath, environment? }, miniflare? }` or a function of `{ inject }`):

```ts
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export function workersProject(opts: {
  wranglerConfigPath: string;
  main?: string;
  database?: boolean;                       // true: adds the global setup and points both Hyperdrive bindings at the test database
  miniflare?: Record<string, unknown>;      // merged last
}) {
  return defineConfig({
    plugins: [
      cloudflareTest(({ inject }) => ({
        main: opts.main,
        wrangler: { configPath: opts.wranglerConfigPath },
        miniflare: {
          ...(opts.database
            ? { hyperdrives: { HYPERDRIVE: inject("databaseUrl"), HYPERDRIVE_NOCACHE: inject("databaseUrl") } }
            : {}),
          bindings: { QJ_ENV: "test", MESSENGER_DRIVER: "test", QJ_AI_DRIVER: "none" },
          ...opts.miniflare,
        },
      })),
    ],
    test: { globalSetup: opts.database ? ["@quincejam/db/testing/global-setup"] : [] },
  });
}
```

`opts.miniflare` is spread last and shallowly: a caller that passes `miniflare.bindings` replaces the three default bindings and must repeat `QJ_ENV: "test"` (and `MESSENGER_DRIVER: "test"`, `QJ_AI_DRIVER: "none"` where it needs them). Plans 03 and 04 do exactly that; Plan 05 passes no `bindings` for that reason.

Inside tests: `import { env, exports } from "cloudflare:workers"` (the `env` and `SELF` exports of `cloudflare:test` are deprecated in 0.19.1) and `import { runInDurableObject, runDurableObjectAlarm, evictDurableObject, createMessageBatch, getQueueResult, createExecutionContext, waitOnExecutionContext } from "cloudflare:test"`. Tests live in `test/**/*.test.ts` for apps and next to the source as `*.test.ts` for packages. `workersProject` sets no `include`, so vitest's default pattern applies: a package that also holds tests for another runner (Node tests, Playwright specs) wraps the result with `mergeConfig(workersProject(...), { test: { include: [...] } })` and gives the other runner its own config file (`apps/jobs`, `apps/web`; section 7). api tests set `main: "./test/entry.ts"`, which re-exports the api default export and the three fake DO classes, and override `durableObjects` to `{ BOARD_ROOM: "FakeBoardRoom", WORKSPACE_METER: "FakeWorkspaceMeter", SIGNALING: "FakeSignaling" }`.

### 8.2 Postgres for tests and development (Plan 02)

- `dev/postgres/Dockerfile`: `FROM postgres:18.7@sha256:<digest>` (tag and digest together; Dependabot moves both), then `apt-get install -y postgresql-18-partman postgresql-18-pgvector`. Verified on 2026-12-25: `postgres:18` (18.7) ships neither extension, and the PGDG repository inside the image offers `postgresql-18-partman` 5.5.1 and `postgresql-18-pgvector` 1.0.0.
- `dev/compose.yml` service `postgres`: `build: ./postgres`, `image: quincejam-postgres:18`, `command: postgres -c shared_preload_libraries=pg_stat_statements`, `POSTGRES_USER=qj`, `POSTGRES_PASSWORD=qj`, `POSTGRES_DB=quincejam`, port `127.0.0.1:54329:5432`, a healthcheck. A second service `minio` (ports 9000, 9001) is optional for development.
- Development URL: `postgres://qj:qj@127.0.0.1:54329/quincejam`. Test admin URL: `TEST_DATABASE_URL`, default `postgres://qj:qj@127.0.0.1:54329/postgres`.
- `@quincejam/db/testing/global-setup` (vitest `globalSetup`): fails fast with "run pnpm db:up" when Postgres is unreachable; creates database `qj_test_<random>`, applies all migrations, calls `seedPlans`, `provide("databaseUrl", url)`, and drops the database on teardown. CI runs `pnpm db:up` before `pnpm test`.

### 8.3 Fixture helpers

| Import | Exports |
|---|---|
| `@quincejam/db/testing` | `createTestDatabase(): Promise<{ url: string; db: Db; close(): Promise<void>; drop(): Promise<void> }>`, `truncateAll(db)`, `makeUser(db, overrides?)`, `makeWorkspace(db, { ownerId, planId?, ...overrides })` (also inserts the owner `member` row and a `comped` subscription when `planId` is given), `makeMember(db, { workspaceId, userId, role? })`, `makeBoard(db, { workspaceId, createdBy, ...overrides })`, `makeApiKey(db, { workspaceId, userId, scopes? }): Promise<{ row; key: string }>`, `makeShareLink(db, { boardId, createdBy, role?, ...overrides }): Promise<{ row; token: string }>`, `makeWebhook(db, { workspaceId, events?, ...overrides }): Promise<{ row; secret: string }>` |
| `@quincejam/auth/testing` | `TEST_TICKET_SECRET`, `mintTestTicket(overrides?, secret?)`, `signInTestUser(app, env, { email? }): Promise<{ userId: string; headers: Headers }>` (drives the email OTP flow through the test messenger and returns bearer headers) |
| `@quincejam/adapters/testing` | `createMemoryBlobs`, `createTestMessenger`, `getTestOutbox`, `resetTestOutbox`, `createTestAi` |
| `@quincejam/protocol/testing` | `FakeBoardRoom`, `FakeWorkspaceMeter`, `FakeSignaling`, `setFakeMeter`, `setFakeSignaling`, `getFakeCalls`, `resetFakes` (5.6) |

All `make*` helpers return the inserted row typed by Drizzle and generate ids with `uuidv7()`.

### 8.4 Other suites

- Rust: `cargo test --workspace --locked`. Go: `go test ./...` in each module. Both run through `turbo run test`.
- End to end: Playwright in `apps/web/e2e`, run by `pnpm test:e2e`. The config starts two servers from the repository root: the multi-config `wrangler dev` of 4.9 on port 8787 with `--persist-to .wrangler/e2e-state` (built assets, so `pnpm --filter @quincejam/web build` runs first), and `vite preview` on port 5173 proxying to it. The browser enters through `http://localhost:5173`, because the development values of `PUBLIC_WEB_URL`, `PUBLIC_API_URL` and `PUBLIC_RT_URL` name that origin and magic-link URLs and Better Auth's origin check depend on it. `pnpm db:up`, applied migrations and `apps/api/.dev.vars` (copied from the example) are prerequisites.
- `apps/web` holds three kinds of test file and each runner sees only its own: `test/**/*.test.ts` (the front-door Worker, vitest in workerd, `vitest.config.ts` with that `include`), `src/app/**/*.test.ts` (SPA logic, vitest in Node, `vitest.app.config.ts`), `e2e/*.spec.ts` (Playwright).
- SPA routes and test ids that Plans 07 and 08 drive: `/login` (`data-testid="login-email"`, `login-magic-link-submit`, `login-sent`), `/` (`user-menu`, `workspace-list`, `board-list`, `board-create`), `/debug/sync/:boardId` (`sync-status` with text `connected`, `sync-peer-a`, `sync-peer-b`, `sync-add-a`, `sync-add-b`, `sync-converged` with text `true`; optional query `share=<token>`), `/s/:token` (share link landing: `share-board-title`, `share-role`, `share-open`), `/invite/:invitationId` (the target of the `workspace-invite` mail, 5.3: `invite-accept`, `invite-error`). Any other path is the SPA's not-found view.
- Staging smoke login: request a magic link for a throwaway address, read it from `GET /internal/outbox?to=` with `X-QJ-Internal-Token`, open `tags.url`, expect `user-menu`.

## 9. Decisions made here

Each entry is an ambiguity or a conflict in the spec, the decision, and the reason.

- **D1. Compatibility date is `2026-07-30`, not `2026-10-01`; wrangler 4.116.0, miniflare 4.20260730.0, workerd 1.20260730.1, vitest-pool-workers 0.19.1.** The spec pins both Miniflare 4.x (with workerd matching wrangler) and compatibility date 2026-10-01. They cannot both hold: the last Miniflare 4.x is 4.20260730.0, and its workerd refuses to start a Worker dated 2026-10-01 ("the newest date supported by this server binary is 2026-08-06", reproduced locally). The Miniflare line is load-bearing for the self-host design (spec 16.2); the date is not, and 2026-07-30 is after the 2026-04-07 WebSocket close change the spec cares about. Miniflare 5 became stable on 2026-12-08, after the spec; moving to it is a separate owner decision (section 10).
- **D2. Registry `latest` is ignored where the spec pins a line.** Hono 4.13.28 (not 5), pnpm 10.34.10 (not 12), loro 1.17.1 (not 1.21), vitest 4.1.12 (not 5), TypeScript 5.9.3 (not 7), postgres.js 3.4.11 (not 4).
- **D3. Local and self-host Postgres is a custom image built from `postgres:18`.** The official image has neither pg_partman nor pgvector, so the spec's `postgres:18` container cannot run the migrations. Plan 02 owns `dev/postgres/Dockerfile`; Plan 07's compose builds or pulls `quincejam-postgres:18`. Local versions (partman 5.5.1, pgvector 1.0.0) differ from Neon's (partman 5.5.0 with a 5.1.0 background-worker library, pgvector 0.8.7, per Neon's extension table on 2026-12-25); migrations stay inside the common API.
- **D4. `usage_events` unique and primary keys include `occurred_at`.** Postgres rejects `idempotency_key UNIQUE` on a table partitioned by `occurred_at`.
- **D5. The web Worker is the front door in development and single-host self-host**, forwarding `/api/*`, `/rt/*`, `/jobs/*` over service bindings, and it serves `/.well-known/quincejam.json` for runtime configuration. Reason: multi-config `wrangler dev` exposes only the first Worker, so Vite cannot proxy to rt directly as spec 13 assumes; and baked URLs would break "byte-identical bundles". `pnpm dev` therefore lists `apps/web` first. Production `qj-web` still binds only `ASSETS`.
- **D6. Module layout of `@quincejam/protocol` and its split between Plans 03 and 04** (section 1.4), and `EntitlementExceededError` lives in the dependency-free entitlements package and matches `QjError` by shape.
- **D7. Public JSON is snake_case and never contains `null`; internal messages are camelCase.** The spec only fixes `feature_key`.
- **D8. `HYPERDRIVE` on `qj-rt` and `qj-jobs` points at the nocache config.** Both read rows they or api just wrote. Only `qj-api` has the cached config.
- **D9. Webhook signatures use `secret_hash` as the HMAC key.** The spec stores only a hash, and an HMAC needs a key the server still has. Receivers hash their secret once. No new column.
- **D10. Webhook fan-out happens in jobs** from `domain.event` and `board.snapshotted`; api only fans out `ping`. jobs therefore gets a `WEBHOOKS` producer binding that the spec's binding list omits.
- **D11. `qj-jobs` is also the push consumer of `qj-dlq`.** A cron cannot read a queue through a binding, and the simulator has no pull consumers. The consumer archives each dead message to `dlq/{queue}/{yyyy-mm-dd}/{message_id}.json`; the nightly "DLQ drain" step summarizes and purges archives older than 30 days.
- **D12. One table beyond spec 5.1: `job_state`.** The usage rollup needs a watermark that commits in the same transaction as the counters, and the jobs health check needs the last cron run.
- **D13. Limits use `null` for unlimited** (plan features, `Entitlement.limit`, ticket `lim`). `api.requests_per_day` is enforced through the meter for API-key principals only; interactive traffic is covered by the rate-limit bindings.
- **D14. Test support surface:** secret `INTERNAL_TOKEN`, `/internal/outbox` on api, `/internal/evict` on rt, the outbox decorator and `QJ_OUTBOX`. None is registered in production. The spec asks for a Playwright magic-link login on staging and a forced-eviction test without saying how either reaches the system.
- **D15. `spec/features.yaml` defaults.** Free values (3 boards, 5 editors, 10 MB, 7 days) come from the architecture panel; pro and team values are placeholders that only the owner can set.
- **D16. Room tickets.** `role: "owner"` marks the host and `"editor"` a guest; guests can only mint after the host is connected; BoardRoom accepts `hosted` only and Signaling `peer` only in Foundation; boards are created `hosted`.
- **D17. Ticket details the spec leaves open:** `iat`, `iss = "qj-api"`, `aud = "qj-rt"`; `canEdit` is owner or editor; socket tag `cap:edit` carries the editor count; rt REST routes authenticate with the same ticket.
- **D18. Admin routes are for the workspace `owner` role**, not a separate operator list. No new env var.
- **D19. Go module prefix and image name follow the git remote** (`github.com/GeorgeIpsum/QuinceJam`, `ghcr.io/georgeipsum/quincejam`), not the `github.com/quincejam/quincejam` placeholder in the research notes.
- **D20. `workspace.metadata` is `jsonb` in SQL and a JSON string in TypeScript**, because Better Auth treats organization metadata as a string.
- **D21. Driver selection is by env var, never by probing bindings** (`MESSENGER_DRIVER`, `BLOB_DRIVER`, `QJ_AI_DRIVER`), with the defaults in 5.4.
- **D22. msgpack library is `msgpackr`** restricted to plain MessagePack; ids come straight from `uuidv7`; JWTs use `jose`.
- **D23. `/healthz` is shallow by default and runs checks only with `deep=1`**, so uptime probes do not write to queues or buckets.
- **D24. Plans execute in numeric order**, with the ownership moves in 1.4 making that order dependency-safe.
- **D25. Go is 1.26.12, an exact patch release, not the spec's Go 1.25** (3.3). Changed on 2026-12-25 by the security review of the repository. Go supports its two newest lines, 1.27 and 1.26 on that date (`https://go.dev/dl/?mode=json`), so 1.25 gets no more security fixes: `govulncheck` listed 20 standard-library vulnerabilities for go1.25.14, every one fixed only in go1.26.9 to go1.26.12, and the `deps` job of CI would have turned red, with no fix on that line, as soon as Plan 06 added code that calls one. A bare `go 1.25` also let CI take whichever patch was newest; the exact version pins the toolchain the way `.node-version` pins Node. The pinned Go dependencies stay at the releases chosen for Go 1.25. This went in ahead of the owner's decision (section 10, item 7) and is one commit, so that it can be reverted alone.
- **D26. `qj-cache` is first-party code** that implements Turborepo's `/v8/artifacts` API under the upstream binding names (4.7), because the upstream project now needs Node 24 and a D1 database.
- **D27. Every POST that creates or mints answers 201** (6.1): resource creates, both ticket routes, TURN credentials and webhook ping. The spec gives no status for the minting routes; one rule keeps the four generated clients and the smokes from guessing.
- **D28. `recordAudit` takes an optional `id` and is idempotent on it** (5.2), and the `audit.record` consumer passes the queue message id. Spec section 14 requires consumers keyed on the event id; without the `id` the consumer would have to bypass `recordAudit` and its IP validation.
- **D29. The SPA has an `/invite/:invitationId` route** (8.4). Plan 03's invitation mail must link somewhere that can call `accept-invitation` with a session, and the spec's shell lists no such route.
- **D30. `/mcp` accepts `POST` only** (6.3). A stateless Streamable HTTP transport would answer `GET` with an SSE stream that never ends on Workers.
- **D31. Root `dev` is filtered and `gen:check` forces the generators** (section 7), for the reasons given there.
- **D32. `HELLO.peers` excludes the receiver and `UPDATE` payloads are relayed byte for byte** (5.9). Clients and the load generator rely on both.

## 10. Flags for the owner

These do not block the plans; each is a place where the approved spec could not be followed literally.

1. Toolchain age (D1): the pinned Cloudflare toolchain dates from 2026-07-30. Recommended follow-up after Foundation is green: move to Miniflare 5 stable with a current wrangler and restore a current compatibility date. That changes Miniflare option names in `apps/selfhost/server.ts` and probably the test pool package (the docs now show `@cloudflare/vitest-plugin`).
2. `postgres:18` cannot be used unmodified (D3).
3. Webhook secrets are stored as a hash that doubles as the signing key (D9). Encrypting the plain secret at rest would be stronger and needs a column the spec does not have.
4. Pro and team plan numbers are placeholders (D15).
5. Unverified items that the owning plan must check first: the five open items of spec section 17 (Plan 08). The two other items of the first draft are settled: the remote cache (D26) and progenitor's handling of OpenAPI 3.1 (5.13).
6. Remote cache (D26): the spec names an upstream Worker that no longer exists in that form. The plans ship a small first-party Worker instead. Accept, or choose another cache (Vercel's hosted cache, or none).
7. Go version (D25): the repository moved from the spec's Go 1.25 to Go 1.26.12 in the security review of 2026-12-25, because Go 1.25 no longer gets security fixes. The owner confirmed it on 2026-12-26 and the spec now says Go 1.26. The three Go dependencies that were held back for Go 1.25 can now be raised.
8. `board.max_bytes` against the 128 MB isolate: a hosted board is held in memory by its BoardRoom, so plan values near or above roughly 100 MB (the spec allows up to 500 MB and unlimited) cannot be honoured by one Durable Object. The plans enforce the number in the ticket and do not cap it.
9. Deploy footgun: the top level of every product `wrangler.jsonc` is the development configuration under the production Worker name, so `wrangler deploy` without `--env` would publish development settings to production. The plans guard it with a conformance test on package scripts and with CI being the only deployer; a rename of the top-level `name` (for example `qj-api-dev`) would remove the risk but changes spec section 4.
10. Limits and retention the spec defines but no Foundation plan enforces: `workspace.max_members` (invitations are not counted), `history.retention_days` (no trimming job), hard deletion of soft-deleted boards and their blobs, and closing live sockets when a share link is revoked (the next ticket is refused; open sockets stay until they reconnect).
11. API key management: the spec does not say who may list and revoke a workspace's API keys. Plan 03 decides it (an API key can never create another key; see its Task 15 for the list and revoke rule). Confirm that policy.
12. Webhook targets: only `https` URLs are accepted outside development and self-host, and redirects are not followed (Plan 05), but the spec defines no policy for private or link-local addresses. Say whether hosted needs a block list. As built, Plan 05 has no block list and no DNS check; it relies on the api's rule at registration and refuses only a stored URL with userinfo or another scheme (5.8).
13. Usage rollup locking: every five minutes the rollup takes `LOCK TABLE usage_events IN SHARE MODE` for one `max(id)` read (with a 5 s lock timeout) so that late-committing inserts are not skipped. It briefly blocks ticket minting. The alternative is a commit-ordered watermark column.
14. Neon scale-to-zero: the five-minute cron and the deep health checks open a database connection all day, so the Neon compute never suspends. On the free tier that consumes the monthly compute hours; either accept a paid tier for staging and production or relax the cron on staging.
15. Database role: `withWorkspace` runs `SET LOCAL ROLE app_user`, which needs the Hyperdrive login role to be a member of `app_user`. The migration grants it to the migrating role; if Hyperdrive connects as a different role, that role needs the same grant (runbook step in Plan 08).
16. Self-host durability: queues and rate-limit counters live inside the single Miniflare process, so a crash between enqueue and consume can drop a message (for example an `audit.record`). The spec accepts single-node self-host; say if queue durability must be stronger.
17. Self-host object store image: the compose file takes the MinIO image from `QJ_MINIO_IMAGE`, and Plan 07's default is a community fork (`pgsty/minio`), not an official MinIO image. Any S3-compatible store works; pick the default you want to stand behind.
18. Better Auth: option names were checked against the 1.7.32 types, but several behaviours the plans depend on (origin check without an `Origin` header, magic-link verify without `callbackURL`, organization hooks) were read from source, not run. Plan 03's tests are the first execution.
19. Nothing in these plans has been executed on the authoring machines beyond the checks each plan lists under its verified facts; the wasm build, the Docker image and the workflows run for the first time during execution.
20. Plan 03 is by far the largest plan (18 tasks). Splitting it into auth and api halves would make review easier and does not change any contract.
21. Webhook deliveries nothing picks up again: a retry exists only as a delayed queue message, and no code reads `next_attempt_at`. A delivery stays `pending` with `attempts` 0 when its source message died or an api ping could not be sent, and stays `failed` with `next_attempt_at` in the past when its delayed message is lost. On Cloudflare that needs a lost queue message; in self-host every restart of the Miniflare process strands the deliveries that were waiting (item 16). Plan 05 builds no sweep. One cron step keyed on `status IN ('pending', 'failed') AND coalesce(next_attempt_at, created_at) < now - slack` would cover both; say how old such a row must be. Until then Plan 07 lists it among its documented limits.
22. Webhook failure limit against the delivery schedule: `failure_count` counts failed attempts across all deliveries of a webhook, so the limit of 8 in a row is reached long before one delivery has used its 8 attempts whenever more than one delivery is open. Two queued events and a receiver that is down for 210 s switch the webhook off; eight deliveries in one batch do it in a single failed round. Later events are then dropped without a row, because fan-out skips inactive webhooks. This follows 5.8 and spec section 14 to the letter. Options: count one failure per webhook per backoff window, count only the final attempt of a delivery, or keep the rule. Plan 05 keeps it and logs `webhook.disabled`; no audit event is written.
23. Retry budget of `qj-events`: five retries at 5, 10, 20, 40 and 80 s, so after about 155 s of database trouble every `usage.record`, `audit.record`, `board.snapshotted` and `domain.event` in flight is archived under `dlq/qj-events/` and acked. Nothing replays an archive, and the nightly purge deletes it after 30 days. Usage events are the billing input and audit events the trail. Options: a longer backoff (Queues takes delays up to 12 h), and a replay script for `dlq/qj-events/`.
24. Usage ledger files: each `usage/{workspace}/{yyyy-mm}.ndjson` is read and rewritten whole every five minutes while its workspace is active, and the rollup's watermark is shared. One file that no longer fits in the isolate or does not parse stops the counters of every workspace until it is repaired (`usage_events` stays complete; the step's error names the key). Two runs that overlap can also leave a file short. Options: a second watermark for the ledger, size-capped part files (a new key shape in 5.2), or a single-flight rollup.
25. Defaults Plan 05 took where the owner had not ruled: no delivery sweep (item 21); no address block list (item 12); the table lock of item 13; the partition check after `partman.run_maintenance_proc()` only logs `partitions.behind` at `error` when the horizon partition is missing, it does not fail the step; and the procedure is called as the spec names it, although its session-level advisory lock could outlive a failed run on a pooled Hyperdrive connection (`partitions.behind` would report the result).
