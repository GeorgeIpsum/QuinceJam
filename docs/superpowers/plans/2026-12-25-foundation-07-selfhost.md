# Foundation Plan 07: Self-host Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `docker compose up` on one machine runs the production Worker bundles under Miniflare 4 with Postgres, an S3 store, a mail relay and Caddy, and a user can sign in with a console magic link, create a board, exchange Loro updates over WebSocket, see the snapshot in MinIO, and get a green `qj selfhost doctor`.

**Architecture:** `apps/selfhost` is a Node 22 process that builds one Miniflare instance from operator environment variables: four product Workers loaded from the same `dist` bundles production deploys, plus a small AI shim Worker. Hostname routes or the web Worker's front door select the Worker; a `croner` ticker fires the two cron schedules through Miniflare's scheduled endpoint; secrets are generated once into `/data/secrets.json`. The only adapters are the three self-host drivers in `packages/adapters/src/selfhost` (S3 blobs, SMTP relay messenger, AI shim client); everything else is the Cloudflare code path running on the simulator.

**Tech Stack:** Node 22, Miniflare 4.20260730.0 with workerd 1.20260730.1, croner 11, aws4fetch 1, esbuild 0.28.1, drizzle-kit, vitest 4, Go 1.26.12 (stdlib only; index D25) for `go/mailrelay`, Rust (clap, reqwest) for `qj selfhost doctor`, Docker Compose, Caddy 2.11, Postgres 18.

**Spec:** `/Users/g1n/lib/QuinceJam/docs/superpowers/specs/2026-10-31-foundation-design.md` (sections 9 and 6 "Self-host bootstrap") and the shared contract `/Users/g1n/lib/QuinceJam/docs/superpowers/plans/2026-12-25-foundation-00-index.md` (called "the index" below). The index is binding; where this plan names something the index does not define, the name is listed under "Names chosen here".

**Lands after:** Plans 01 to 06 (index 1.1). Per index 1.2 nothing in production code is stubbed by this plan. It replaces three stub files written by Plan 03 (`packages/adapters/src/selfhost/{s3-blobs,smtp-relay-messenger,ai-shim}.ts`) and one written by Plan 06 (`crates/qj-cli/src/commands/selfhost.rs`), keeping their exported signatures. What each task needs, so tasks can start early if a later plan is still open:

| Tasks | Need |
|---|---|
| 1, 2, 6, 7 | Plan 01 only (scaffold of `apps/selfhost`, `@quincejam/log`, catalog) |
| 3, 5 | Plan 03 (`@quincejam/adapters` ports, `@quincejam/protocol/errors`), Plan 02 (`@quincejam/db/keys`) |
| 4 | Plan 01 (`go/mailrelay` module skeleton) |
| 9 | Plan 02 (`packages/db/migrations`, `drizzle.config.ts`, `seedPlans`, `dev/postgres/Dockerfile`) |
| 8, 10, 11 | Built bundles of web, api, rt, jobs (Plans 01, 03, 04, 05, 06) |
| 12 | Plan 06 (`qj` CLI) |
| 13, 14, 15 | Everything above |

If a file this plan needs is missing when a task starts, create it exactly as the index declares it (index rule 4) and report it; never invent a different shape.

## Global Constraints

- Runtime image is `node:22-slim`; Node `>=22.18.0 <23`. workerd ships glibc Linux binaries only, so no Alpine.
- `miniflare` 4.20260730.0 and `workerd` 1.20260730.1 come from the pnpm catalog as `"catalog:"`; this plan never writes a version by hand except the one catalog entry it appends (`esbuild: 0.28.1`, the version wrangler 4.116.0 depends on).
- Every Worker runs with `compatibilityDate: "2026-07-30"` and `compatibilityFlags: ["nodejs_compat"]` (index D1).
- One set of bundles: the image copies `apps/{web,api,rt,jobs}/dist` produced by `pnpm turbo run build`. No Worker is rebuilt, patched or reconfigured for self-host.
- D1 and KV are not used. The R2 simulator is not used for blobs; `BLOB_DRIVER=s3` always.
- `server.ts` always sets `QJ_RUNTIME=selfhost`, `QJ_ENV=selfhost`, `SELFHOST=1`, `BLOB_DRIVER=s3`, and `hyperdrives: { HYPERDRIVE: DATABASE_URL, HYPERDRIVE_NOCACHE: DATABASE_URL }` (index 4.8).
- Driver selection is by env var, never by probing bindings (index D21).
- File ownership (index 1.3): this plan edits only `apps/selfhost/**`, `packages/adapters/src/selfhost/**`, `go/mailrelay/**`, `crates/qj-cli/src/commands/selfhost.rs`, `tools/scripts/do-export.ts`, `docs/selfhost/**`, plus one appended line in the `pnpm-workspace.yaml` catalog.
- Code conventions of index 2.3: ESM, TypeScript strict, extensionless relative imports, Biome formatting, snake_case public JSON, camelCase internal JSON, Conventional Commits with the package as scope, no em dashes in docs or comments.
- Self-host port is 8787. Mail relay port is 8025.
- Container image name `ghcr.io/georgeipsum/quincejam:<tag>`; Postgres image `ghcr.io/georgeipsum/quincejam-postgres:18` built from `dev/postgres` (index D3, D19).
- Supply-chain baseline, added on 2026-12-25 by the security review after this plan was written. Where Task 13 differs from it, the baseline wins:
  - Every image this plan pulls carries a tag and a sha256 digest, resolved when the file is written (`docker buildx imagetools inspect <image>:<tag> --format '{{json .Manifest.Digest}}'`): each `FROM` and each `COPY --from=<image>` of `apps/selfhost/Dockerfile` (`node:22.24.0-bookworm`, `golang:1.26.12-bookworm`, the Rust image, `node:22.24.0-bookworm-slim`), and each `image:` of `apps/selfhost/compose.yaml` that the stack does not build itself (MinIO, Caddy, Ollama), inside the `${VAR:-default}` form where the file uses one. `packages/config/test/policy.test.ts` fails on an image without both, and on a Dockerfile or compose file whose directory `.github/dependabot.yml` does not list: add `/apps/selfhost` to the `docker` and `docker-compose` entries.
  - `pnpm install` no longer provides `wasm-pack` (its npm package downloaded the binary with no checksum). The build stage installs `wasm-pack`, the `wasm-bindgen` CLI at the version of the crate in `Cargo.lock`, and `wasm-opt` before `pnpm turbo run build`, each from its release archive with a SHA-256 check, for both architectures of the image. The versions and the x86_64 sums are in the `verify` job of `.github/workflows/ci.yml`; `.devcontainer/post-create.sh` has the arm64 sum of binaryen. Without them on `PATH`, `wasm-pack` downloads the last two itself, unchecked.
  - Rust comes from `rust-toolchain.toml`: `rustup toolchain install` with no argument installs the exact release it names. `rustup toolchain install stable` would install another one.
  - `esbuild` and `workerd` run no install script (`allowBuilds` in `pnpm-workspace.yaml`); both work without it, and `pnpm deploy` needs no script approval for them.

## Review Focus

Conditions the spec implies and a self-hosting operator will hit, each pinned by a test in the task named.

1. `/data` is broken on a later boot: `secrets.json` truncated or hand-edited, or the directory is not writable (bind mount owned by root). Expected: the process refuses to start with a message naming the file; it never generates new secrets over an existing file, because that would silently log out every user and invalidate every ticket. Task 2.
2. All users share one IP behind the reverse proxy. Miniflare takes the client IP from the TCP peer and trusts a client-sent `CF-Connecting-IP` (verified). Expected: per-client rate limiting (`RL_AUTH` 20 per 60 s) keyed on the real client, and no spoofing from the internet. Tasks 8 (header is honored, limit is exact) and 13 (Caddy overwrites the header, port 8787 is published on loopback only).
3. The cron trigger endpoint is reachable from outside. With `unsafeTriggerHandlers` on, any request that reaches Miniflare with `Host: jobs.qj.internal` runs the crons (verified). Expected: 404 at the proxy for `/cdn-cgi/*`, 403 from Miniflare for a foreign Host. Tasks 8 and 13.
4. Operator URL mistakes: `PUBLIC_URL` with a trailing slash or a path, multi-host mode without the `app.` prefix, empty strings from compose defaults, an S3 variable missing. Expected: a boot error naming the variable, not half-working cookies or passkeys. Task 1.
5. Image upgrade across a Miniflare or workerd major with an existing `/data`. Expected: the process refuses to start and points at `do-export`, instead of starting with board state it cannot read. Task 2.

---

## Facts verified for this plan (2026-12-25)

Checked against the published `miniflare@4.20260730.0` types and by running it locally (host Node was 26, so Task 8 repeats every item under Node 22):

- Option names: shared `host`, `port`, `defaultPersistRoot`, `unsafeTriggerHandlers`, `handleRuntimeStdio(stdout, stderr)`; per Worker `name`, `modules`, `scriptPath`, `modulesRoot`, `modulesRules`, `compatibilityDate`, `compatibilityFlags`, `routes`, `bindings`, `serviceBindings`, `durableObjects: { B: { className, scriptName?, useSQLite } }`, `hyperdrives: Record<string, string>`, `queueProducers: { B: { queueName } }`, `queueConsumers: { name: { maxBatchSize, maxBatchTimeout, maxRetries, deadLetterQueue, retryDelay } }`, `ratelimits: { B: { namespace_id, simple: { limit, period: 10 | 60 } } }`, `analyticsEngineDatasets: { B: { dataset } }`, `assets: { directory, binding, routerConfig, assetConfig }`.
- The first Worker in `workers` is the fallback for requests no route matches. Routes like `api.example.com/*` select by Host header.
- Two `hyperdrives` entries with the same URL are accepted and each gets its own local proxy host (spec section 17, last item, at the option level; Task 8 proves live connections).
- `mf.dispatchFetch("http://jobs.qj.internal/cdn-cgi/handler/scheduled?cron=<urlencoded>&time=<ms>")` returns `200 ok` and runs `scheduled` of the Worker whose route matches that host, with `controller.cron` and `controller.scheduledTime` set. It needs `unsafeTriggerHandlers: true`. A foreign Host on `/cdn-cgi/*` gets `403 Invalid Host header`.
- Durable Object SQLite files are at `<defaultPersistRoot>/do/<workerName>-<ClassName>/<id>.sqlite` (plus `-wal` and `-shm`), where `id` for `idFromName(name)` is: `key = sha256(uniqueKey)`, `a = hmacSha256(key, name)[0..16]`, `b = hmacSha256(key, a)[0..16]`, `hex(a || b)`, with `uniqueKey = "<workerName>-<ClassName>"`.
- Queue and rate-limit state is in memory only: nothing but `do/` and `cache/` appears under the persist root.
- Assets: `routerConfig: { has_user_worker: true, invoke_user_worker_ahead_of_assets: false, static_routing: { user_worker: [...] } }` with `assetConfig.not_found_handling: "single-page-application"` reproduces `run_worker_first` plus SPA fallback.
- `aws4fetch`: `new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region, retries })`; `sign(url, { method, headers, aws: { signQuery: true, allHeaders: true } })` returns a `Request` whose `url` carries `X-Amz-SignedHeaders=content-type%3Bhost`; header-signed S3 requests carry `x-amz-content-sha256: UNSIGNED-PAYLOAD`.
- `croner`: `new Cron(pattern, { timezone, protect, catch, name }, fn)`, `job.trigger()`, `job.nextRun()`, `job.stop()`.
- Images: `minio/minio` is gone from Docker Hub (404) and `quay.io/minio/minio` is not anonymously pullable. `pgsty/minio:RELEASE.2026-08-04T00-00-00Z` (community fork, amd64 and arm64), `caddy:2.11`, `ollama/ollama:0.40.26`, `rclone/rclone:1`, `node:22-slim` all resolve. `postgres:18` moved its volume to `/var/lib/postgresql`.
- `node:sqlite` needs no flag from Node 22.13 (`new DatabaseSync(path, { readOnly: true })`). pnpm 10 `deploy` needs `--legacy` unless `injectWorkspacePackages` is set. `drizzle-kit@0.31.11` bin is `bin.cjs`.

## Names chosen here

Chosen by this plan and recorded in the index (4.8 for the variables, compose names and commands; 5.4 for the mail relay and AI shim; 5.15 for the doctor flags). They are not part of `OPERATOR_INPUTS`, which mirrors only the ordered list of index 4.8.

- Env read by `apps/selfhost` only: `QJ_AI_MODEL` (required with `QJ_AI_DRIVER=ai-shim`), `QJ_DATA_DIR` (default `/data`), `QJ_DIST_ROOT`, `PORT` (default 8787), `QJ_ALLOW_LAYOUT_CHANGE`, `S3_FORCE_PATH_STYLE` (default `true`), `MAILRELAY_URL` (default `http://mailrelay:8025`). Passed through to qj-api when set: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `TURN_KEY_ID`, `TURN_API_TOKEN`, `NUDGE_BASE_URL`, `TRUSTED_ORIGINS`, `SENTRY_DSN`. `OTEL_EXPORTER_OTLP_ENDPOINT` is passed to all four Workers as a plain binding.
- Env read by `go/mailrelay`: `SMTP_URL` (index), `SMTP_FROM`, `MAILRELAY_ADDR` (default `:8025`).
- Compose-only variables: `POSTGRES_PASSWORD`, `QJ_IMAGE_TAG`, `QJ_MINIO_IMAGE`, `QJ_SITE_ADDRESS`, `QJ_HTTP_PORT`, `QJ_HTTPS_PORT`, `QJ_PORT`.
- Internal route host of qj-jobs: `jobs.qj.internal`. Miniflare Worker name of the shim: `ai-shim`.
- Mail relay HTTP contract: `POST /send`, `GET /healthz` (Task 4). AI shim HTTP contract: `POST /v1/run`, `GET /healthz` (Task 5).
- Files in the data directory: `secrets.json`, `runtime.json`.
- `qj selfhost doctor` flags beyond `--url`: `--wait <seconds>`, `--json`.

## File map

```
apps/selfhost/
  package.json  tsconfig.json  vitest.config.ts  server.ts  build.ts
  Dockerfile  Dockerfile.dockerignore  compose.yaml  Caddyfile  .env.example  .env.dev
  src/config.ts        operator env to SelfhostConfig (validation, URL derivation)
  src/secrets.ts       data directory checks, secrets.json, runtime.json
  src/bucket.ts        ensureBucket (HEAD, then PUT bucket)
  src/workers.ts       resolveBundles, buildMiniflareOptions (pure)
  src/ticker.ts        croner ticker
  src/boot.ts          createServer, main
  src/migrate.ts       one-shot: drizzle-kit migrate, then seedPlans
  src/ai-shim.ts       Worker: POST /v1/run to an OpenAI-compatible endpoint
  scripts/backup.sh
  test/global-setup.ts  test/compose.test.yaml  test/compose.smoke.yaml  test/helpers.ts
  test/flow.ts         the Done-criterion flow, shared by the in-process test and the compose smoke
  test/*.test.ts       integration tests (Docker, Postgres, built bundles)
  test/smoke.ts        compose smoke entry
packages/adapters/src/selfhost/
  s3-blobs.ts  smtp-relay-messenger.ts  ai-shim.ts  (+ *.test.ts)
go/mailrelay/
  main.go  server.go  render.go  smtp.go  templates/*.txt  (+ *_test.go)
crates/qj-cli/src/commands/selfhost.rs
tools/scripts/do-export.ts
docs/selfhost/README.md  docs/selfhost/backup.md
```

`apps/selfhost` tests are two vitest projects in one config: `unit` (`src/**/*.test.ts`, no external services) and `int` (`test/**/*.test.ts`, needs Docker, `pnpm db:up` and built bundles). `pnpm test` runs both.

---

### Task 1: Package manifest and operator configuration

**Files:**
- Modify: `pnpm-workspace.yaml` (append `esbuild: 0.28.1` under the `# toolchain` catalog group)
- Modify: `apps/selfhost/package.json`
- Create: `apps/selfhost/vitest.config.ts`, `apps/selfhost/.env.dev`
- Create: `apps/selfhost/src/config.ts`
- Test: `apps/selfhost/src/config.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:

```ts
// apps/selfhost/src/config.ts
/** Index 4.8 operator inputs, in index order. Task 13 checks docs and .env.example against this list. */
export const OPERATOR_INPUTS = [
  "PUBLIC_URL", "QJ_SINGLE_HOST", "DATABASE_URL", "S3_ENDPOINT", "S3_REGION", "S3_BUCKET",
  "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_PUBLIC_ENDPOINT", "MESSENGER_DRIVER", "SMTP_URL",
  "NUDGE_API_KEY", "QJ_AI_DRIVER", "QJ_AI_BASE_URL", "QJ_AI_API_KEY", "SELFHOST_PLAN",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
] as const;
export const API_PASSTHROUGH = [
  "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET",
  "TURN_KEY_ID", "TURN_API_TOKEN", "NUDGE_BASE_URL", "TRUSTED_ORIGINS", "SENTRY_DSN",
] as const;

export interface SelfhostConfig {
  publicUrl: string;                                   // no trailing slash
  singleHost: boolean;
  hosts: { web: string; api: string | null; rt: string | null };   // hostnames without port; api and rt are null in single-host
  urls: { web: string; api: string; rt: string };      // PUBLIC_WEB_URL, PUBLIC_API_URL, PUBLIC_RT_URL
  cookieDomain: string | null;                         // ".<domain>" in multi-host, null in single-host
  databaseUrl: string;
  s3: { endpoint: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string;
        forcePathStyle: boolean; publicEndpoint: string | null };
  messenger: { driver: "nudge" | "smtp-relay" | "console"; nudgeApiKey: string | null; mailrelayUrl: string | null };
  ai: { driver: "ai-shim" | "none"; baseUrl: string | null; apiKey: string | null; model: string | null };
  selfhostPlan: string | null;
  otlpEndpoint: string | null;
  passthrough: Record<string, string>;                 // the API_PASSTHROUGH variables that are set
  dataDir: string; distRoot: string | null; port: number; version: string;
}
export class ConfigError extends Error { readonly variable: string; constructor(variable: string, message: string); }
export function loadConfig(env: Record<string, string | undefined>): SelfhostConfig;
```

Rules `loadConfig` implements (each has a test below): an empty string counts as unset. `PUBLIC_URL` is required, `http` or `https`, no path other than `/`, no query, no hash; the trailing slash is dropped. `QJ_SINGLE_HOST` is `"true"`, `"false"` or unset (unset means `false`). Single-host: `urls = { web: PUBLIC_URL, api: PUBLIC_URL + "/api", rt: PUBLIC_URL + "/rt" }`. Multi-host: the hostname must start with `app.`; `api` and `rt` replace that first label and keep scheme and port; `cookieDomain` is `"."` plus the hostname without `app.`. `DATABASE_URL` is required and starts with `postgres://` or `postgresql://`. `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` are required; `S3_REGION` defaults to `us-east-1`. Messenger: `MESSENGER_DRIVER` if set (only `nudge`, `smtp-relay`, `console`), else `nudge` when `NUDGE_API_KEY` is set, else `console`; `mailrelayUrl` is `MAILRELAY_URL ?? "http://mailrelay:8025"` for `smtp-relay`, else null. AI: unset means `none` (the Ollama service is an optional profile, so the default must not claim AI); `ai-shim` takes `QJ_AI_BASE_URL ?? "http://ollama:11434/v1"` without a trailing slash and requires `QJ_AI_MODEL`; `workers-ai` is rejected.

- [ ] **Step 1: Set up the manifest and test config**

`apps/selfhost/package.json`: `"type": "module"`, `"private": true`; scripts `dev: "tsx --env-file=.env.dev server.ts"`, `lint: "biome check ."`, `check: "tsc --noEmit"`, `test: "vitest run"`, `smoke: "tsx test/smoke.ts"` (the `build` script is added in Task 8). `dependencies` (the only packages left unbundled, so `pnpm deploy --prod` ships exactly these): `miniflare`, `workerd`, `drizzle-kit`, `drizzle-orm`, `postgres`, all `"catalog:"`. `devDependencies`: `@quincejam/web`, `@quincejam/api`, `@quincejam/rt`, `@quincejam/jobs`, `@quincejam/adapters`, `@quincejam/db`, `@quincejam/log`, `@quincejam/protocol`, `@quincejam/config` as `"workspace:*"` (the four apps are listed so turbo's `^build` produces their bundles before this package's tests), and `aws4fetch`, `croner`, `esbuild`, `loro-crdt`, `tsx`, `typescript`, `vitest`, `@types/node` as `"catalog:"`.

`apps/selfhost/vitest.config.ts`: `defineConfig({ test: { projects: [ { test: { name: "unit", include: ["src/**/*.test.ts"], environment: "node" } }, { test: { name: "int", include: ["test/**/*.test.ts"], environment: "node", globalSetup: ["@quincejam/db/testing/global-setup", "./test/global-setup.ts"], testTimeout: 120_000, hookTimeout: 300_000 } } ] } })`.

`apps/selfhost/.env.dev` (committed, development values only): `PUBLIC_URL=http://localhost:8787`, `QJ_SINGLE_HOST=true`, `DATABASE_URL=postgres://qj:qj@127.0.0.1:54329/quincejam`, `S3_ENDPOINT=http://127.0.0.1:9000`, `S3_BUCKET=qj-blobs`, `S3_ACCESS_KEY_ID=minioadmin`, `S3_SECRET_ACCESS_KEY=minioadmin`, `QJ_DATA_DIR=./.data`. These are the values of the development MinIO in `dev/compose.yml` (Plan 02 Task 4), so `pnpm selfhost:dev` needs `pnpm db:up` and `docker compose -f dev/compose.yml up -d minio` first; the bootstrap creates the bucket. Add `.data/` and `.env` to `apps/selfhost/.gitignore`.

Run: `pnpm install`
Expected: exit 0, lockfile gains `esbuild@0.28.1` as a direct dependency of `@quincejam/selfhost`.

- [ ] **Step 2: Write the failing test**

```ts
// apps/selfhost/src/config.test.ts
import { expect, test } from "vitest";
import { ConfigError, loadConfig } from "./config";

const base = {
  PUBLIC_URL: "https://quince.example.com", QJ_SINGLE_HOST: "true",
  DATABASE_URL: "postgres://qj:pw@postgres:5432/quincejam",
  S3_ENDPOINT: "http://minio:9000", S3_BUCKET: "qj-blobs", S3_ACCESS_KEY_ID: "ak", S3_SECRET_ACCESS_KEY: "sk",
};

test("single host serves api and rt under path prefixes", () => {
  const c = loadConfig({ ...base, PUBLIC_URL: "https://quince.example.com/" });
  expect(c.publicUrl).toBe("https://quince.example.com");
  expect(c.urls).toEqual({ web: "https://quince.example.com", api: "https://quince.example.com/api", rt: "https://quince.example.com/rt" });
  expect(c.hosts).toEqual({ web: "quince.example.com", api: null, rt: null });
  expect(c.cookieDomain).toBeNull();
});

test("multi host derives api. and rt. hosts and the cookie domain, keeping scheme and port", () => {
  const c = loadConfig({ ...base, QJ_SINGLE_HOST: undefined, PUBLIC_URL: "https://app.example.com:8443" });
  expect(c.singleHost).toBe(false);
  expect(c.urls).toEqual({ web: "https://app.example.com:8443", api: "https://api.example.com:8443", rt: "https://rt.example.com:8443" });
  expect(c.hosts).toEqual({ web: "app.example.com", api: "api.example.com", rt: "rt.example.com" });
  expect(c.cookieDomain).toBe(".example.com");
});

test("defaults", () => {
  const c = loadConfig(base);
  expect(c).toMatchObject({ port: 8787, dataDir: "/data", distRoot: null, version: "dev", selfhostPlan: null, otlpEndpoint: null });
  expect(c.s3).toMatchObject({ region: "us-east-1", forcePathStyle: true, publicEndpoint: null });
  expect(c.messenger).toEqual({ driver: "console", nudgeApiKey: null, mailrelayUrl: null });
  expect(c.ai).toEqual({ driver: "none", baseUrl: null, apiKey: null, model: null });
});

test("empty strings from compose defaults count as unset", () => {
  const c = loadConfig({ ...base, MESSENGER_DRIVER: "", QJ_AI_DRIVER: "", SELFHOST_PLAN: "", S3_PUBLIC_ENDPOINT: "", S3_REGION: "" });
  expect(c.messenger.driver).toBe("console");
  expect(c.ai.driver).toBe("none");
  expect(c.selfhostPlan).toBeNull();
  expect(c.s3.region).toBe("us-east-1");
});

test("messenger and ai selection", () => {
  expect(loadConfig({ ...base, NUDGE_API_KEY: "nk" }).messenger).toEqual({ driver: "nudge", nudgeApiKey: "nk", mailrelayUrl: null });
  expect(loadConfig({ ...base, MESSENGER_DRIVER: "smtp-relay" }).messenger.mailrelayUrl).toBe("http://mailrelay:8025");
  expect(loadConfig({ ...base, QJ_AI_DRIVER: "ai-shim", QJ_AI_MODEL: "m1" }).ai)
    .toEqual({ driver: "ai-shim", baseUrl: "http://ollama:11434/v1", apiKey: null, model: "m1" });
  expect(loadConfig({ ...base, GOOGLE_CLIENT_ID: "g", TURN_KEY_ID: "" }).passthrough).toEqual({ GOOGLE_CLIENT_ID: "g" });
});

test.each([
  ["PUBLIC_URL", { PUBLIC_URL: undefined }],
  ["PUBLIC_URL", { PUBLIC_URL: "https://x.example.com/quince" }],
  ["PUBLIC_URL", { PUBLIC_URL: "ftp://x.example.com" }],
  ["PUBLIC_URL", { PUBLIC_URL: "https://quince.example.com", QJ_SINGLE_HOST: "false" }],   // multi-host without app.
  ["QJ_SINGLE_HOST", { QJ_SINGLE_HOST: "yes" }],
  ["DATABASE_URL", { DATABASE_URL: undefined }],
  ["DATABASE_URL", { DATABASE_URL: "mysql://x" }],
  ["S3_ENDPOINT", { S3_ENDPOINT: undefined }],
  ["S3_BUCKET", { S3_BUCKET: "" }],
  ["S3_ACCESS_KEY_ID", { S3_ACCESS_KEY_ID: undefined }],
  ["S3_SECRET_ACCESS_KEY", { S3_SECRET_ACCESS_KEY: undefined }],
  ["MESSENGER_DRIVER", { MESSENGER_DRIVER: "test" }],
  ["QJ_AI_DRIVER", { QJ_AI_DRIVER: "workers-ai" }],
  ["QJ_AI_MODEL", { QJ_AI_DRIVER: "ai-shim" }],
  ["PORT", { PORT: "abc" }],
])("rejects a bad %s and names it", (variable, patch) => {
  const err = (() => { try { loadConfig({ ...base, ...patch }); } catch (e) { return e; } })();
  expect(err).toBeInstanceOf(ConfigError);
  expect((err as ConfigError).variable).toBe(variable);
  expect((err as ConfigError).message).toContain(variable);
});
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project unit src/config.test.ts`
Expected: FAIL, cannot resolve `./config`.

- [ ] **Step 4: Implement `loadConfig` in `apps/selfhost/src/config.ts`** by the signature and rules above. The multi-host error message is `PUBLIC_URL: multi-host mode expects https://app.<domain>; set QJ_SINGLE_HOST=true to serve everything from one host`.

- [ ] **Step 5: Run the test to verify it passes**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project unit src/config.test.ts`
Expected: PASS, 20 tests.

- [ ] **Step 6: Commit**

```bash
git add pnpm-workspace.yaml pnpm-lock.yaml apps/selfhost
git commit -m "feat(selfhost): operator configuration and package manifest"
```

---

### Task 2: Data directory, secrets bootstrap, runtime layout guard

**Files:**
- Create: `apps/selfhost/src/secrets.ts`
- Test: `apps/selfhost/src/secrets.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:

```ts
// apps/selfhost/src/secrets.ts
export interface Secrets { BETTER_AUTH_SECRET: string; TICKET_SECRET: string; TICKET_SECRET_PREV?: string }
export class DataDirError extends Error {}
export class SecretsError extends Error {}
export class LayoutError extends Error {}
/** mkdir -p dataDir and dataDir/do, then write and remove a probe file in each. */
export function prepareDataDir(dataDir: string): void;
export function loadOrCreateSecrets(dataDir: string, env: Record<string, string | undefined>): { secrets: Secrets; created: boolean };
export function runtimeVersions(): { miniflare: string; workerd: string };   // createRequire(import.meta.url)("<pkg>/package.json").version
export function checkRuntimeLayout(dataDir: string, runtime: { miniflare: string; workerd: string }, env: Record<string, string | undefined>): void;
```

`<dataDir>/secrets.json` is `{ "version": 1, "created_at": "<ISO 8601>", "BETTER_AUTH_SECRET": "<64 hex>", "TICKET_SECRET": "<64 hex>" }`, each secret `randomBytes(32).toString("hex")`, file mode `0600`, written to `secrets.json.tmp` and renamed. `BETTER_AUTH_SECRET` and `TICKET_SECRET` in `env` (32 characters or more) override the file values at read time and are never written. `TICKET_SECRET_PREV` comes from `env` only. `<dataDir>/runtime.json` is `{ "miniflare": "<version>", "workerd": "<version>", "written_at": "<ISO 8601>" }`; the major is the text before the first dot.

- [ ] **Step 1: Write the failing test**

```ts
// apps/selfhost/src/secrets.test.ts
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { DataDirError, LayoutError, SecretsError, checkRuntimeLayout, loadOrCreateSecrets, prepareDataDir } from "./secrets";

const dir = () => mkdtempSync(join(tmpdir(), "qj-secrets-"));
const HEX64 = /^[0-9a-f]{64}$/;

test("first boot generates both secrets into secrets.json with mode 0600", () => {
  const d = dir();
  const { secrets, created } = loadOrCreateSecrets(d, {});
  expect(created).toBe(true);
  expect(secrets.BETTER_AUTH_SECRET).toMatch(HEX64);
  expect(secrets.TICKET_SECRET).toMatch(HEX64);
  expect(secrets.TICKET_SECRET).not.toBe(secrets.BETTER_AUTH_SECRET);
  const file = JSON.parse(readFileSync(join(d, "secrets.json"), "utf8"));
  expect(file).toMatchObject({ version: 1, BETTER_AUTH_SECRET: secrets.BETTER_AUTH_SECRET, TICKET_SECRET: secrets.TICKET_SECRET });
  expect(Number.isNaN(Date.parse(file.created_at))).toBe(false);
  expect(statSync(join(d, "secrets.json")).mode & 0o777).toBe(0o600);
  expect(existsSync(join(d, "secrets.json.tmp"))).toBe(false);
});

test("later boots return the same secrets", () => {
  const d = dir();
  const first = loadOrCreateSecrets(d, {});
  const second = loadOrCreateSecrets(d, {});
  expect(second).toEqual({ secrets: first.secrets, created: false });
});

test("env overrides win, are not written, and TICKET_SECRET_PREV is env only", () => {
  const d = dir();
  const env = { TICKET_SECRET: "e".repeat(48), TICKET_SECRET_PREV: "p".repeat(48) };
  const { secrets } = loadOrCreateSecrets(d, env);
  expect(secrets.TICKET_SECRET).toBe("e".repeat(48));
  expect(secrets.TICKET_SECRET_PREV).toBe("p".repeat(48));
  const raw = readFileSync(join(d, "secrets.json"), "utf8");
  expect(raw).not.toContain("e".repeat(48));
  expect(raw).not.toContain("p".repeat(48));
  expect(JSON.parse(raw).TICKET_SECRET).toMatch(HEX64);
});

test.each(["", "{", '{"version":1}', '{"version":2,"BETTER_AUTH_SECRET":"' + "a".repeat(64) + '","TICKET_SECRET":"' + "b".repeat(64) + '"}',
  '{"version":1,"BETTER_AUTH_SECRET":"short","TICKET_SECRET":"' + "b".repeat(64) + '"}'])(
  "a damaged secrets.json stops the boot and is left untouched: %s", (content) => {
    const d = dir();
    writeFileSync(join(d, "secrets.json"), content);
    expect(() => loadOrCreateSecrets(d, {})).toThrow(SecretsError);
    expect(() => loadOrCreateSecrets(d, {})).toThrow(/secrets\.json.*Refusing to generate new secrets/s);
    expect(readFileSync(join(d, "secrets.json"), "utf8")).toBe(content);
  });

test("prepareDataDir creates do/ and rejects a directory it cannot write", { skip: process.getuid?.() === 0 }, () => {
  const d = dir();
  prepareDataDir(d);
  expect(statSync(join(d, "do")).isDirectory()).toBe(true);
  const ro = dir();
  chmodSync(ro, 0o555);
  expect(() => prepareDataDir(ro)).toThrow(DataDirError);
  expect(() => prepareDataDir(ro)).toThrow(new RegExp(ro));
});

test("runtime layout guard", () => {
  const d = dir();
  checkRuntimeLayout(d, { miniflare: "4.20260730.0", workerd: "1.20260730.1" }, {});
  expect(JSON.parse(readFileSync(join(d, "runtime.json"), "utf8"))).toMatchObject({ miniflare: "4.20260730.0", workerd: "1.20260730.1" });
  checkRuntimeLayout(d, { miniflare: "4.20270101.0", workerd: "1.20270101.0" }, {});            // same majors: accepted, file updated
  expect(JSON.parse(readFileSync(join(d, "runtime.json"), "utf8")).miniflare).toBe("4.20270101.0");
  expect(() => checkRuntimeLayout(d, { miniflare: "5.0.0", workerd: "1.20270101.0" }, {})).toThrow(LayoutError);
  expect(() => checkRuntimeLayout(d, { miniflare: "5.0.0", workerd: "1.20270101.0" }, {})).toThrow(/do-export/);
  expect(JSON.parse(readFileSync(join(d, "runtime.json"), "utf8")).miniflare).toBe("4.20270101.0"); // unchanged on refusal
  checkRuntimeLayout(d, { miniflare: "5.0.0", workerd: "1.20270101.0" }, { QJ_ALLOW_LAYOUT_CHANGE: "1" });
  expect(JSON.parse(readFileSync(join(d, "runtime.json"), "utf8")).miniflare).toBe("5.0.0");
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project unit src/secrets.test.ts`
Expected: FAIL, cannot resolve `./secrets`.

- [ ] **Step 3: Implement `apps/selfhost/src/secrets.ts`** by the signatures above. Error texts: `SecretsError`: `<path>/secrets.json is unreadable or incomplete. Restore it from a backup. Refusing to generate new secrets, because that would sign out every user and invalidate every ticket.` `LayoutError`: `<dataDir> was written by miniflare <old> / workerd <old>; this image runs <new>. Durable Object files may not be readable across majors. Export objects with do-export on the old image first (docs/selfhost/README.md, "Upgrading"), then set QJ_ALLOW_LAYOUT_CHANGE=1 once.` `DataDirError` names the directory and the failing syscall error code.

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project unit src/secrets.test.ts`
Expected: PASS, 10 tests (9 when run as root).

- [ ] **Step 5: Commit**

```bash
git add apps/selfhost/src/secrets.ts apps/selfhost/src/secrets.test.ts
git commit -m "feat(selfhost): secrets bootstrap and data directory guards"
```

---

### Task 3: S3 blobs driver, bucket bootstrap, integration harness

**Files:**
- Modify: `packages/adapters/src/selfhost/s3-blobs.ts` (replace the Plan 03 stub)
- Test: `packages/adapters/src/selfhost/s3-blobs.test.ts`
- Create: `apps/selfhost/src/bucket.ts`
- Create: `apps/selfhost/test/global-setup.ts`, `apps/selfhost/test/compose.test.yaml`
- Test: `apps/selfhost/test/s3-blobs.minio.test.ts`

**Interfaces:**
- Consumes: `Blobs`, `BlobHead`, `BlobObject`, `BlobBody`, `AdaptersEnv` and `getBlobs` from `packages/adapters/src/index.ts` (index 5.4; `getBlobs` already dispatches `BLOB_DRIVER=s3` to `createS3Blobs`, so `index.ts` is not edited); `QjError` from `@quincejam/protocol/errors`; `blobKeys` from `@quincejam/db/keys`; `SelfhostConfig["s3"]` (Task 1).
- Produces:

```ts
// packages/adapters/src/selfhost/s3-blobs.ts
export function createS3Blobs(env: AdaptersEnv): Blobs;      // driver: "s3"
// apps/selfhost/src/bucket.ts
export function ensureBucket(s3: SelfhostConfig["s3"], opts?: { timeoutMs?: number }): Promise<{ created: boolean }>;
// apps/selfhost/test/global-setup.ts provides to the int project:
declare module "vitest" { interface ProvidedContext {
  s3: { S3_ENDPOINT: string; S3_REGION: string; S3_BUCKET: string; S3_ACCESS_KEY_ID: string; S3_SECRET_ACCESS_KEY: string; S3_FORCE_PATH_STYLE: "true" };
  qjBin: string;      // absolute path of target/debug/qj
  repoRoot: string;
} }
```

Decisions for `createS3Blobs`:
- Throws `QjError("INTERNAL", "BLOB_DRIVER=s3 needs S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY")` at creation when one is missing. Region default `us-east-1`. One `AwsClient` per driver with `service: "s3"`, `retries: 2`.
- Object URL: path style (`S3_FORCE_PATH_STYLE !== "false"`) is `<endpoint>/<bucket>/<key>`; virtual-host style is `<scheme>://<bucket>.<endpoint host>/<key>`. Each key segment is `encodeURIComponent`-encoded; `/` separators are kept.
- `get`, `head`: 404 gives `null`. `delete`: one `DELETE` per key (no multi-object delete, so no Content-MD5 requirement on any store), at most 16 in flight, 404 ignored. `list`: `GET ?list-type=2&prefix=&max-keys=<limit, default 1000, capped at 1000>&continuation-token=<cursor>`; parse `<Contents>` (`Key`, `Size`, `ETag`, `LastModified`) and `<NextContinuationToken>` with a small string scanner (workerd has no DOMParser) and decode the five XML entities; `contentType` is `null` in list results.
- `put` returns `{ key, size: <byte length sent>, etag: <response ETag without quotes>, contentType: opts.contentType ?? null, uploadedAt: new Date() }` without a second request.
- Any other non-2xx: `QjError("UPSTREAM_FAILED", "s3 <op> failed", { details: { status, key } })`. A 403 is never reported as "not found".
- `presignPut(key, { contentType, expiresIn })`: `sign(url + "?X-Amz-Expires=" + expiresIn, { method: "PUT", headers: { "content-type": contentType }, aws: { signQuery: true, allHeaders: true } })`, returns `{ url: signed.url, headers: { "content-type": contentType } }`. `presignGet` is the same with `GET` and no headers. Both sign against `S3_PUBLIC_ENDPOINT ?? S3_ENDPOINT`. `expiresIn` outside 1 to 604800 seconds is `QjError("BAD_REQUEST")`.

Decisions for `ensureBucket`: `HEAD <endpoint>/<bucket>`; 200 gives `{ created: false }`; 404 leads to `PUT <endpoint>/<bucket>`, where 200 gives `{ created: true }` and 409 gives `{ created: false }`; 403 logs a warning and gives `{ created: false }` (an operator may hand out object-only credentials). A network error or a 5xx is retried every second until `timeoutMs` (default 60000), then throws `Error("S3 store at <endpoint> not reachable after 60 s")`. This is how "bucket created on first boot" is met without an init container.

- [ ] **Step 1: Write the failing unit test**

```ts
// packages/adapters/src/selfhost/s3-blobs.test.ts
import { afterEach, expect, test, vi } from "vitest";
import { createS3Blobs } from "./s3-blobs";

const env = { S3_ENDPOINT: "http://minio:9000", S3_REGION: "us-east-1", S3_BUCKET: "qj-blobs", S3_ACCESS_KEY_ID: "AK", S3_SECRET_ACCESS_KEY: "SK" };
const calls: Request[] = [];
function respond(...responses: Response[]) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new Request(input, init));
    return responses.shift() ?? new Response(null, { status: 404 });
  }));
}
afterEach(() => { vi.unstubAllGlobals(); calls.length = 0; });

test("put signs a path-style request and returns the head", async () => {
  respond(new Response(null, { status: 200, headers: { etag: '"abc123"' } }));
  const head = await createS3Blobs(env).put("boards/b1/snap/3.loro", new Uint8Array([1, 2, 3]), { contentType: "application/octet-stream" });
  expect(calls[0]!.method).toBe("PUT");
  expect(calls[0]!.url).toBe("http://minio:9000/qj-blobs/boards/b1/snap/3.loro");
  expect(calls[0]!.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 Credential=AK\/\d{8}\/us-east-1\/s3\/aws4_request/);
  expect(head).toMatchObject({ key: "boards/b1/snap/3.loro", size: 3, etag: "abc123", contentType: "application/octet-stream" });
  expect(createS3Blobs(env).driver).toBe("s3");
});

test("virtual-host style and key encoding", async () => {
  respond(new Response("x"), new Response("x"));
  await createS3Blobs({ ...env, S3_ENDPOINT: "https://s3.example.com", S3_FORCE_PATH_STYLE: "false" }).get("a/b.txt");
  expect(calls[0]!.url).toBe("https://qj-blobs.s3.example.com/a/b.txt");
  await createS3Blobs(env).get("uploads/w 1/a+b.png");
  expect(calls[1]!.url).toBe("http://minio:9000/qj-blobs/uploads/w%201/a%2Bb.png");
});

test("404 is null, 403 is an upstream failure, never 'not found'", async () => {
  respond(new Response(null, { status: 404 }), new Response(null, { status: 404 }), new Response("denied", { status: 403 }));
  const blobs = createS3Blobs(env);
  expect(await blobs.get("missing")).toBeNull();
  expect(await blobs.head("missing")).toBeNull();
  await expect(blobs.get("secret")).rejects.toMatchObject({ code: "UPSTREAM_FAILED", status: 502, details: { status: 403, key: "secret" } });
});

test("list parses ListObjectsV2 XML and the continuation token", async () => {
  respond(new Response(`<?xml version="1.0"?><ListBucketResult><IsTruncated>true</IsTruncated>
    <Contents><Key>boards/b1/snap/1.loro</Key><LastModified>2026-12-25T08:00:00.000Z</LastModified><ETag>&quot;e1&quot;</ETag><Size>10</Size></Contents>
    <Contents><Key>boards/b1/snap/a&amp;b.loro</Key><LastModified>2026-12-25T08:00:01.000Z</LastModified><ETag>"e2"</ETag><Size>20</Size></Contents>
    <NextContinuationToken>tok/2=</NextContinuationToken></ListBucketResult>`));
  const page = await createS3Blobs(env).list({ prefix: "boards/b1/snap/", limit: 2, cursor: "tok/1=" });
  const url = new URL(calls[0]!.url);
  expect(url.pathname).toBe("/qj-blobs");
  expect(Object.fromEntries(url.searchParams)).toEqual({ "list-type": "2", prefix: "boards/b1/snap/", "max-keys": "2", "continuation-token": "tok/1=" });
  expect(page.cursor).toBe("tok/2=");
  expect(page.objects).toEqual([
    { key: "boards/b1/snap/1.loro", size: 10, etag: "e1", contentType: null, uploadedAt: new Date("2026-12-25T08:00:00.000Z") },
    { key: "boards/b1/snap/a&b.loro", size: 20, etag: "e2", contentType: null, uploadedAt: new Date("2026-12-25T08:00:01.000Z") },
  ]);
});

test("delete sends one DELETE per key and tolerates 404", async () => {
  respond(new Response(null, { status: 204 }), new Response(null, { status: 404 }));
  await createS3Blobs(env).delete(["a", "b"]);
  expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`).sort()).toEqual(["DELETE /qj-blobs/a", "DELETE /qj-blobs/b"]);
});

test("presignPut signs the content type against the public endpoint", async () => {
  const { url, headers } = await createS3Blobs({ ...env, S3_PUBLIC_ENDPOINT: "https://s3.example.com" })
    .presignPut("uploads/w1/u1.png", { contentType: "image/png", expiresIn: 900 });
  const u = new URL(url);
  expect(u.origin + u.pathname).toBe("https://s3.example.com/qj-blobs/uploads/w1/u1.png");
  expect(u.searchParams.get("X-Amz-Expires")).toBe("900");
  expect(u.searchParams.get("X-Amz-SignedHeaders")).toBe("content-type;host");
  expect(u.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  expect(headers).toEqual({ "content-type": "image/png" });
  await expect(createS3Blobs(env).presignGet("k", { expiresIn: 604801 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("missing configuration fails at creation", () => {
  expect(() => createS3Blobs({ ...env, S3_BUCKET: undefined })).toThrow(/S3_BUCKET/);
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `pnpm --filter @quincejam/adapters exec vitest run src/selfhost/s3-blobs.test.ts`
Expected: FAIL with `not implemented: plan 07` from the stub.

- [ ] **Step 3: Implement `createS3Blobs`** in `packages/adapters/src/selfhost/s3-blobs.ts` by the decisions above. The file imports only `aws4fetch`, `@quincejam/protocol/errors` and the port types.

- [ ] **Step 4: Run it to verify it passes**

Run: `pnpm --filter @quincejam/adapters exec vitest run src/selfhost/s3-blobs.test.ts`
Expected: PASS, 7 tests.

- [ ] **Step 5: Write the integration harness and the failing MinIO test**

`apps/selfhost/test/compose.test.yaml`: one service `minio`, image `${QJ_MINIO_IMAGE:-pgsty/minio:RELEASE.2026-08-04T00-00-00Z}`, `command: server /data`, `MINIO_ROOT_USER=qjtest`, `MINIO_ROOT_PASSWORD=qjtest-secret`, port `127.0.0.1:59000:9000`, no volume.

`apps/selfhost/test/global-setup.ts` (default export `setup(project)`, returns the teardown): fail with `Docker is required for @quincejam/selfhost integration tests` when `docker version` fails; run `docker compose -p qj-selfhost-test -f test/compose.test.yaml up -d`; call `ensureBucket` on a bucket named `qj-test-<8 random hex>` at `http://127.0.0.1:59000`; `project.provide("s3", ...)`, `project.provide("repoRoot", ...)`; teardown runs `docker compose -p qj-selfhost-test -f test/compose.test.yaml down -v`. Later tasks extend this file (Task 8: bundle check and shim build; Task 12: `cargo build` and `qjBin`).

```ts
// apps/selfhost/test/s3-blobs.minio.test.ts
import { getBlobs } from "@quincejam/adapters";
import { blobKeys } from "@quincejam/db/keys";
import { expect, inject, test } from "vitest";
import { ensureBucket } from "../src/bucket";

const s3 = inject("s3");
const s3Blobs = (env: Record<string, string> = {}) => getBlobs({ BLOB_DRIVER: "s3", ...s3, ...env });   // the public factory, so Plan 03's selection is covered too
const cfg = { endpoint: s3.S3_ENDPOINT, region: s3.S3_REGION, bucket: s3.S3_BUCKET, accessKeyId: s3.S3_ACCESS_KEY_ID,
  secretAccessKey: s3.S3_SECRET_ACCESS_KEY, forcePathStyle: true, publicEndpoint: null };

test("ensureBucket creates once, then reports it exists", async () => {
  const fresh = { ...cfg, bucket: `qj-fresh-${Date.now()}` };
  expect(await ensureBucket(fresh)).toEqual({ created: true });
  expect(await ensureBucket(fresh)).toEqual({ created: false });
});

test("ensureBucket gives up on an unreachable store", async () => {
  await expect(ensureBucket({ ...cfg, endpoint: "http://127.0.0.1:59999" }, { timeoutMs: 1500 })).rejects.toThrow(/not reachable/);
});

test("round trip against MinIO with the spec's snapshot key", async () => {
  const blobs = s3Blobs();
  expect(blobs.driver).toBe("s3");
  const boardId = "0193e4a0-7b1c-7000-8000-000000000001";
  const key = blobKeys.boardSnapshot(boardId, 3);
  expect(key).toBe(`boards/${boardId}/snap/3.loro`);
  const bytes = crypto.getRandomValues(new Uint8Array(70_000));
  const put = await blobs.put(key, bytes, { contentType: "application/octet-stream" });
  expect(put.size).toBe(70_000);
  const got = await blobs.get(key);
  expect(new Uint8Array(await got!.arrayBuffer())).toEqual(bytes);
  expect(await blobs.head(key)).toMatchObject({ key, size: 70_000, etag: put.etag });
  const listed = await blobs.list({ prefix: blobKeys.boardSnapshotPrefix(boardId) });
  expect(listed.objects.map((o) => o.key)).toEqual([key]);
  expect(listed.cursor).toBeNull();
  await blobs.delete([key, "does/not/exist"]);
  expect(await blobs.get(key)).toBeNull();
});

test("a presigned PUT works from a plain client and enforces the signed content type", async () => {
  const blobs = s3Blobs();
  const { url, headers } = await blobs.presignPut("uploads/w1/u1.png", { contentType: "image/png", expiresIn: 60 });
  expect((await fetch(url, { method: "PUT", headers, body: "png-bytes" })).status).toBe(200);
  expect(await (await blobs.get("uploads/w1/u1.png"))!.text()).toBe("png-bytes");
  expect((await fetch(url, { method: "PUT", headers: { "content-type": "text/html" }, body: "x" })).status).toBe(403);
  const { url: getUrl } = await blobs.presignGet("uploads/w1/u1.png", { expiresIn: 60 });
  expect(await (await fetch(getUrl)).text()).toBe("png-bytes");
});

test("wrong credentials surface as an upstream failure", async () => {
  const bad = s3Blobs({ S3_SECRET_ACCESS_KEY: "wrong" });
  await expect(bad.get("anything")).rejects.toMatchObject({ code: "UPSTREAM_FAILED", details: { status: 403 } });
});
```

- [ ] **Step 6: Run it to verify it fails**

Run: `pnpm db:up && pnpm --filter @quincejam/selfhost exec vitest run --project int test/s3-blobs.minio.test.ts`
Expected: FAIL, cannot resolve `../src/bucket`.

- [ ] **Step 7: Implement `ensureBucket`** in `apps/selfhost/src/bucket.ts` by the decisions above (its own `AwsClient`, `retries: 0`, the retry loop is the function's).

- [ ] **Step 8: Run it to verify it passes**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project int test/s3-blobs.minio.test.ts`
Expected: PASS, 5 tests.

- [ ] **Step 9: Commit**

```bash
git add packages/adapters/src/selfhost/s3-blobs.ts packages/adapters/src/selfhost/s3-blobs.test.ts apps/selfhost/src/bucket.ts apps/selfhost/test
git commit -m "feat(adapters): s3 blobs driver over aws4fetch, bucket bootstrap"
```

---

### Task 4: `go/mailrelay`, the HTTP JSON to SMTP sidecar

**Files:**
- Create: `go/mailrelay/main.go` (replace the Plan 01 skeleton file), `go/mailrelay/server.go`, `go/mailrelay/render.go`, `go/mailrelay/smtp.go`
- Create: `go/mailrelay/templates/{magic-link,email-otp,verify-email,reset-password,workspace-invite,mention}.txt`
- Test: `go/mailrelay/server_test.go`, `go/mailrelay/render_test.go`, `go/mailrelay/smtp_test.go`

**Interfaces:**
- Consumes: nothing (Go stdlib only; `go.mod` stays `module github.com/GeorgeIpsum/QuinceJam/go/mailrelay`, `go 1.26.12`, no requirements).
- Produces the HTTP contract Task 5's driver calls:

| Request | Response |
|---|---|
| `POST /send`, JSON `{ "template", "channel", "to", "tags": { ... }, "idempotencyKey" }` (the `MessengerSendInput` of index 5.4), body at most 65536 bytes | `202 { "id": "<message-id>" }` |
| same `idempotencyKey` again within 24 h | `202` with the same `id`; no second SMTP delivery |
| unknown template, missing required tag, `to` not a single valid address, CR or LF in `to` or any tag | `400 { "code": "VALIDATION_FAILED", "message": "..." }` |
| `channel` other than `email`, or `SMTP_URL` unset | `501 { "code": "CAPABILITY_DISABLED", "message": "..." }` |
| body over 65536 bytes | `413 { "code": "PAYLOAD_TOO_LARGE", "message": "..." }` |
| SMTP dial, auth or delivery error | `502 { "code": "UPSTREAM_FAILED", "message": "..." }` |
| `GET /healthz` | `200 { "smtp": "configured" }` or `200 { "smtp": "unconfigured" }` |

Go surface:

```go
type SendRequest struct {
	Template       string            `json:"template"`
	Channel        string            `json:"channel"`
	To             string            `json:"to"`
	Tags           map[string]string `json:"tags"`
	IdempotencyKey string            `json:"idempotencyKey"`
}
type SMTPConfig struct { Host string; Port int; Username, Password string; ImplicitTLS bool }
type Sender func(ctx context.Context, from, to string, msg []byte) error
func ParseSMTPURL(raw string) (SMTPConfig, error)             // smtp://user:pass@host[:587] (STARTTLS when offered), smtps://user:pass@host[:465] (implicit TLS)
func (c SMTPConfig) Send(ctx context.Context, from, to string, msg []byte) error   // 15 s dial and session deadline
func Render(template string, tags map[string]string) (subject, body string, err error)
func BuildMessage(from, to, subject, body, messageID string, now time.Time) []byte // text/plain; charset=utf-8, CRLF line ends
func NewHandler(from string, send Sender, now func() time.Time) http.Handler       // send == nil means SMTP_URL is unset
```

Templates are Go `text/template` files with `Option("missingkey=error")`: line 1 is `Subject: ...`, line 2 is blank, the rest is the plain-text body. `app_name` defaults to `QuinceJam` when the tag is absent. Subjects: `magic-link` `Sign in to {{.app_name}}`; `email-otp` `{{.code}} is your {{.app_name}} code`; `verify-email` `Verify your email for {{.app_name}}`; `reset-password` `Reset your {{.app_name}} password`; `workspace-invite` `{{.inviter_name}} invited you to {{.workspace_name}} on {{.app_name}}`; `mention` `{{.actor_name}} mentioned you in {{.board_title}}`. Each body is one sentence and then the `url` (or the `code` and `purpose`) on its own line. `main.go`: flags `-version` (prints `mailrelay <version>`, version from `-ldflags "-X main.version=..."`, default `dev`) and `-healthcheck` (GET `http://127.0.0.1<MAILRELAY_ADDR>/healthz`, exit 0 on 200, else 1); env `MAILRELAY_ADDR` (default `:8025`), `SMTP_URL`, `SMTP_FROM` (default `QuinceJam <no-reply@localhost>`); message id `<32 hex from crypto/rand>@<domain of SMTP_FROM>`; the idempotency map holds at most 10000 keys for 24 h, oldest evicted first.

- [ ] **Step 1: Write the failing tests**

```go
// go/mailrelay/server_test.go
package main

import ( "bytes"; "context"; "encoding/json"; "net/http"; "net/http/httptest"; "strings"; "testing"; "time" )

type sent struct{ from, to string; msg string }

func post(t *testing.T, h http.Handler, body string) (*httptest.ResponseRecorder, map[string]string) {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/send", strings.NewReader(body)))
	out := map[string]string{}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec, out
}

func newTestHandler(fail error) (http.Handler, *[]sent) {
	var log []sent
	send := func(_ context.Context, from, to string, msg []byte) error {
		if fail != nil { return fail }
		log = append(log, sent{from, to, string(msg)}); return nil
	}
	return NewHandler("QuinceJam <no-reply@quince.example.com>", send, func() time.Time { return time.Unix(1798185600, 0) }), &log
}

const magic = `{"template":"magic-link","channel":"email","to":"ada@example.com","tags":{"url":"https://q.example.com/api/auth/magic-link/verify?token=t1"},"idempotencyKey":"k1"}`

func TestSendDeliversOnceAndIsIdempotent(t *testing.T) {
	h, log := newTestHandler(nil)
	rec, out := post(t, h, magic)
	if rec.Code != 202 || out["id"] == "" { t.Fatalf("got %d %v", rec.Code, out) }
	rec2, out2 := post(t, h, magic)
	if rec2.Code != 202 || out2["id"] != out["id"] { t.Fatalf("second send: %d %v", rec2.Code, out2) }
	if len(*log) != 1 { t.Fatalf("deliveries = %d, want 1", len(*log)) }
	m := (*log)[0]
	if m.to != "ada@example.com" || m.from != "no-reply@quince.example.com" { t.Fatalf("envelope %q -> %q", m.from, m.to) }
	for _, want := range []string{"Subject: Sign in to QuinceJam\r\n", "To: ada@example.com\r\n", "Message-ID: <" + out["id"] + ">\r\n",
		"Content-Type: text/plain; charset=utf-8\r\n", "https://q.example.com/api/auth/magic-link/verify?token=t1"} {
		if !strings.Contains(m.msg, want) { t.Errorf("message lacks %q", want) }
	}
}

func TestRejections(t *testing.T) {
	cases := []struct{ name, body string; status int; code string }{
		{"unknown template", `{"template":"nope","channel":"email","to":"a@b.co","tags":{},"idempotencyKey":"k"}`, 400, "VALIDATION_FAILED"},
		{"missing tag", `{"template":"magic-link","channel":"email","to":"a@b.co","tags":{},"idempotencyKey":"k"}`, 400, "VALIDATION_FAILED"},
		{"bad address", `{"template":"magic-link","channel":"email","to":"not an address","tags":{"url":"u"},"idempotencyKey":"k"}`, 400, "VALIDATION_FAILED"},
		{"header injection in to", `{"template":"magic-link","channel":"email","to":"a@b.co\r\nBcc: x@y.z","tags":{"url":"u"},"idempotencyKey":"k"}`, 400, "VALIDATION_FAILED"},
		{"header injection in a subject tag", `{"template":"workspace-invite","channel":"email","to":"a@b.co","tags":{"url":"u","workspace_name":"W\r\nBcc: x@y.z","inviter_name":"I"},"idempotencyKey":"k"}`, 400, "VALIDATION_FAILED"},
		{"sms", `{"template":"email-otp","channel":"sms","to":"+15550100","tags":{"code":"1","purpose":"sign-in"},"idempotencyKey":"k"}`, 501, "CAPABILITY_DISABLED"},
		{"too large", `{"template":"mention","pad":"` + strings.Repeat("x", 70000) + `"}`, 413, "PAYLOAD_TOO_LARGE"},
	}
	for _, c := range cases {
		h, log := newTestHandler(nil)
		rec, out := post(t, h, c.body)
		if rec.Code != c.status || out["code"] != c.code { t.Errorf("%s: got %d %v", c.name, rec.Code, out) }
		if len(*log) != 0 { t.Errorf("%s: delivered", c.name) }
	}
}

func TestSMTPFailureIs502AndIsNotRemembered(t *testing.T) {
	h, _ := newTestHandler(context.DeadlineExceeded)
	if rec, out := post(t, h, magic); rec.Code != 502 || out["code"] != "UPSTREAM_FAILED" { t.Fatalf("got %d %v", rec.Code, out) }
	ok, log := newTestHandler(nil)
	post(t, ok, magic)
	if len(*log) != 1 { t.Fatal("a failed key must stay retryable") }
}

func TestUnconfiguredAndHealth(t *testing.T) {
	h := NewHandler("x@y.z", nil, time.Now)
	if rec, out := post(t, h, magic); rec.Code != 501 || out["code"] != "CAPABILITY_DISABLED" { t.Fatalf("got %d %v", rec.Code, out) }
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/healthz", nil))
	if rec.Code != 200 || !bytes.Contains(rec.Body.Bytes(), []byte(`"smtp":"unconfigured"`)) { t.Fatalf("healthz %d %s", rec.Code, rec.Body) }
}
```

```go
// go/mailrelay/render_test.go
package main

import ( "strings"; "testing" )

func TestRenderEveryTemplate(t *testing.T) {
	cases := []struct{ name string; tags map[string]string; subject, inBody string }{
		{"magic-link", map[string]string{"url": "https://u/1"}, "Sign in to QuinceJam", "https://u/1"},
		{"email-otp", map[string]string{"code": "482913", "purpose": "sign-in"}, "482913 is your QuinceJam code", "482913"},
		{"verify-email", map[string]string{"url": "https://u/2"}, "Verify your email for QuinceJam", "https://u/2"},
		{"reset-password", map[string]string{"url": "https://u/3"}, "Reset your QuinceJam password", "https://u/3"},
		{"workspace-invite", map[string]string{"url": "https://u/4", "workspace_name": "Acme", "inviter_name": "Ada"}, "Ada invited you to Acme on QuinceJam", "https://u/4"},
		{"mention", map[string]string{"url": "https://u/5", "board_title": "Roadmap", "actor_name": "Lin"}, "Lin mentioned you in Roadmap", "https://u/5"},
	}
	for _, c := range cases {
		subject, body, err := Render(c.name, c.tags)
		if err != nil || subject != c.subject || !strings.Contains(body, c.inBody) { t.Errorf("%s: %q %q %v", c.name, subject, body, err) }
	}
	if s, _, _ := Render("magic-link", map[string]string{"url": "u", "app_name": "Quince Corp"}); s != "Sign in to Quince Corp" { t.Errorf("app_name override: %q", s) }
	if _, _, err := Render("mention", map[string]string{"url": "u"}); err == nil { t.Error("missing tags must fail") }
}
```

```go
// go/mailrelay/smtp_test.go
package main

import ( "bufio"; "context"; "net"; "strings"; "testing"; "time" )

func TestParseSMTPURL(t *testing.T) {
	c, err := ParseSMTPURL("smtp://user:p%40ss@mail.example.com")
	if err != nil || c != (SMTPConfig{Host: "mail.example.com", Port: 587, Username: "user", Password: "p@ss"}) { t.Fatalf("%+v %v", c, err) }
	c, _ = ParseSMTPURL("smtps://mail.example.com")
	if c.Port != 465 || !c.ImplicitTLS || c.Username != "" { t.Fatalf("%+v", c) }
	if c, _ = ParseSMTPURL("smtp://127.0.0.1:2525"); c.Port != 2525 { t.Fatalf("%+v", c) }
	for _, bad := range []string{"", "http://x", "smtp://"} {
		if _, err := ParseSMTPURL(bad); err == nil { t.Errorf("%q must fail", bad) }
	}
}

// fakeSMTP speaks just enough SMTP (no STARTTLS, no AUTH) and returns the DATA payload.
func fakeSMTP(t *testing.T) (addr string, data chan string) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil { t.Fatal(err) }
	data = make(chan string, 1)
	go func() {
		conn, err := ln.Accept(); if err != nil { return }
		defer conn.Close(); defer ln.Close()
		r, w := bufio.NewReader(conn), bufio.NewWriter(conn)
		say := func(s string) { w.WriteString(s + "\r\n"); w.Flush() }
		say("220 fake ESMTP")
		var body strings.Builder
		for inData := false; ; {
			line, err := r.ReadString('\n'); if err != nil { return }
			switch {
			case inData && line == ".\r\n": inData = false; data <- body.String(); say("250 ok")
			case inData: body.WriteString(line)
			case strings.HasPrefix(line, "EHLO"), strings.HasPrefix(line, "HELO"): say("250 fake")
			case strings.HasPrefix(line, "DATA"): inData = true; say("354 go")
			case strings.HasPrefix(line, "QUIT"): say("221 bye"); return
			default: say("250 ok")
			}
		}
	}()
	return ln.Addr().String(), data
}

func TestSendThroughSMTP(t *testing.T) {
	addr, data := fakeSMTP(t)
	cfg, _ := ParseSMTPURL("smtp://" + addr)
	msg := BuildMessage("QuinceJam <no-reply@q.example.com>", "ada@example.com", "Sign in to QuinceJam", "line one\nhttps://u/1\n", "abc@q.example.com", time.Unix(1798185600, 0).UTC())
	if err := cfg.Send(context.Background(), "no-reply@q.example.com", "ada@example.com", msg); err != nil { t.Fatal(err) }
	got := <-data
	for _, want := range []string{"From: QuinceJam <no-reply@q.example.com>\r\n", "Subject: Sign in to QuinceJam\r\n", "Date: Fri, 25 Dec 2026 08:00:00 +0000\r\n", "MIME-Version: 1.0\r\n", "line one\r\nhttps://u/1\r\n"} {
		if !strings.Contains(got, want) { t.Errorf("DATA lacks %q in %q", want, got) }
	}
}

func TestSendFailsFastWhenNothingListens(t *testing.T) {
	cfg, _ := ParseSMTPURL("smtp://127.0.0.1:1")
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second); defer cancel()
	if err := cfg.Send(ctx, "a@b.co", "c@d.co", []byte("x")); err == nil { t.Fatal("want an error") }
}
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd go/mailrelay && go test ./...`
Expected: FAIL to compile, `undefined: NewHandler`, `undefined: Render`, `undefined: ParseSMTPURL`.

- [ ] **Step 3: Implement the four Go files and the six templates** by the surface above. `Send` uses `net/smtp`: `smtps` dials with `tls.Dial` then `smtp.NewClient`; `smtp` dials plain, issues `STARTTLS` when the server advertises it, and uses `smtp.PlainAuth` only when a username is set. The envelope sender is the address part of `SMTP_FROM` (`net/mail.ParseAddress`). Routes are registered as `mux.HandleFunc("POST /send", ...)` and `mux.HandleFunc("GET /healthz", ...)`. A key is stored in the idempotency map only after a successful delivery.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd go/mailrelay && go vet ./... && go test ./...`
Expected: `ok  	github.com/GeorgeIpsum/QuinceJam/go/mailrelay`

- [ ] **Step 5: Commit**

```bash
git add go/mailrelay
git commit -m "feat(mailrelay): HTTP JSON to SMTP sidecar with templates and idempotency"
```

---

### Task 5: `smtp-relay` and `ai-shim` drivers, and the AI shim Worker

**Files:**
- Modify: `packages/adapters/src/selfhost/smtp-relay-messenger.ts`, `packages/adapters/src/selfhost/ai-shim.ts` (replace the Plan 03 stubs)
- Test: `packages/adapters/src/selfhost/smtp-relay-messenger.test.ts`, `packages/adapters/src/selfhost/ai-shim.test.ts`
- Create: `apps/selfhost/src/ai-shim.ts`
- Test: `apps/selfhost/src/ai-shim.test.ts`

**Interfaces:**
- Consumes: `Messenger`, `MessengerSendInput`, `AiPort`, `AiRunInput`, `AiRunResult`, `AdaptersEnv` (index 5.4); `QjError`; Task 4's HTTP contract.
- Produces:

```ts
// packages/adapters/src/selfhost/smtp-relay-messenger.ts
export function createSmtpRelayMessenger(env: AdaptersEnv): Messenger;   // driver: "smtp-relay"
// packages/adapters/src/selfhost/ai-shim.ts
export function createAiShim(env: AdaptersEnv): AiPort;                  // driver: "ai-shim"; enabled = env.AI != null
// apps/selfhost/src/ai-shim.ts  (a Worker; also runs under Node for tests)
export interface AiShimEnv { QJ_AI_BASE_URL: string; QJ_AI_MODEL: string; QJ_AI_API_KEY?: string }
declare const handler: { fetch(request: Request, env: AiShimEnv): Promise<Response> };
export default handler;
```

Decisions:
- `createSmtpRelayMessenger.send`: `channel !== "email"` throws `QjError("CAPABILITY_DISABLED")` without a request; missing `MAILRELAY_URL` throws `QjError("INTERNAL", "MAILRELAY_URL is not set")`; otherwise `POST <MAILRELAY_URL>/send` with the input as JSON, `signal: AbortSignal.timeout(10_000)`; 202 returns `{ id }` from the body; anything else throws `QjError("UPSTREAM_FAILED", "mail relay answered <status>", { details: { status, code } })` where `code` is the relay's error code.
- `createAiShim.run`: unbound `env.AI` throws `QjError("CAPABILITY_DISABLED")`; otherwise `env.AI.fetch("http://ai-shim/v1/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) })`; 200 returns the body as `AiRunResult`; anything else throws `QjError("UPSTREAM_FAILED", ..., { details: { status } })`. Presence of `env.AI` is the only thing inspected; no method is probed (index 5.4).
- Shim Worker routes: `POST /v1/run` with an `AiRunInput` body calls `POST <QJ_AI_BASE_URL>/chat/completions` with `{ model: input.model ?? QJ_AI_MODEL, messages, max_tokens: input.maxTokens, temperature: input.temperature, stream: false }` (absent fields omitted), `Authorization: Bearer <QJ_AI_API_KEY>` only when the key is set, `signal: AbortSignal.timeout(120_000)`. Success returns `200 { text: choices[0].message.content, model: <response model>, units: 1 }`; one unit per completed run. An empty or missing `messages` is `400 { code: "VALIDATION_FAILED" }`. A non-2xx, a network error or a body without `choices[0].message.content` is `502 { code: "UPSTREAM_FAILED", message, details: { status } }`. `GET /healthz` is `200 { ok: true }`. Anything else is `404 { code: "NOT_FOUND" }`.

- [ ] **Step 1: Write the failing tests**

```ts
// packages/adapters/src/selfhost/smtp-relay-messenger.test.ts
import { afterEach, expect, test, vi } from "vitest";
import { createSmtpRelayMessenger } from "./smtp-relay-messenger";

const input = { template: "magic-link", channel: "email", to: "ada@example.com", tags: { url: "https://u/1" }, idempotencyKey: "k1" } as const;
afterEach(() => vi.unstubAllGlobals());

test("posts the send input to the relay and returns its id", async () => {
  const fetchMock = vi.fn(async () => Response.json({ id: "m1@q" }, { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);
  const m = createSmtpRelayMessenger({ MAILRELAY_URL: "http://mailrelay:8025" });
  expect(m.driver).toBe("smtp-relay");
  expect(await m.send(input)).toEqual({ id: "m1@q" });
  const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("http://mailrelay:8025/send");
  expect(init.method).toBe("POST");
  expect(JSON.parse(init.body as string)).toEqual(input);
});

test("sms, a missing URL and relay errors", async () => {
  const fetchMock = vi.fn(async () => Response.json({ code: "UPSTREAM_FAILED", message: "smtp down" }, { status: 502 }));
  vi.stubGlobal("fetch", fetchMock);
  const m = createSmtpRelayMessenger({ MAILRELAY_URL: "http://mailrelay:8025" });
  await expect(m.send({ ...input, channel: "sms", to: "+15550100" })).rejects.toMatchObject({ code: "CAPABILITY_DISABLED" });
  expect(fetchMock).not.toHaveBeenCalled();
  await expect(m.send(input)).rejects.toMatchObject({ code: "UPSTREAM_FAILED", details: { status: 502, code: "UPSTREAM_FAILED" } });
  await expect(createSmtpRelayMessenger({}).send(input)).rejects.toThrow(/MAILRELAY_URL/);
});
```

```ts
// packages/adapters/src/selfhost/ai-shim.test.ts
import { expect, test, vi } from "vitest";
import { createAiShim } from "./ai-shim";

test("runs through the AI service binding", async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ text: "hi", model: "m1", units: 1 }));
  const ai = createAiShim({ AI: { fetch } });
  expect([ai.driver, ai.enabled]).toEqual(["ai-shim", true]);
  expect(await ai.run({ messages: [{ role: "user", content: "hello" }], maxTokens: 16 })).toEqual({ text: "hi", model: "m1", units: 1 });
  expect(fetch.mock.calls[0]![0]).toBe("http://ai-shim/v1/run");
  expect(JSON.parse(fetch.mock.calls[0]![1].body as string)).toEqual({ messages: [{ role: "user", content: "hello" }], maxTokens: 16 });
});

test("unbound binding and upstream failure", async () => {
  expect(createAiShim({}).enabled).toBe(false);
  await expect(createAiShim({}).run({ messages: [] })).rejects.toMatchObject({ code: "CAPABILITY_DISABLED" });
  const failing = createAiShim({ AI: { fetch: async () => Response.json({ code: "UPSTREAM_FAILED" }, { status: 502 }) } });
  await expect(failing.run({ messages: [{ role: "user", content: "x" }] })).rejects.toMatchObject({ code: "UPSTREAM_FAILED", details: { status: 502 } });
});
```

```ts
// apps/selfhost/src/ai-shim.test.ts
import { afterEach, expect, test, vi } from "vitest";
import shim from "./ai-shim";

const env = { QJ_AI_BASE_URL: "http://ollama:11434/v1", QJ_AI_MODEL: "m-default" };
const run = (body: unknown, e = env) => shim.fetch(new Request("http://ai-shim/v1/run", { method: "POST", body: JSON.stringify(body) }), e);
afterEach(() => vi.unstubAllGlobals());

test("forwards to the OpenAI-compatible chat completions endpoint", async () => {
  const upstream = vi.fn(async (_u: string, _i: RequestInit) => Response.json({ model: "m-default", choices: [{ message: { role: "assistant", content: "pong" } }] }));
  vi.stubGlobal("fetch", upstream);
  const res = await run({ messages: [{ role: "user", content: "ping" }], maxTokens: 32, temperature: 0.2 });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ text: "pong", model: "m-default", units: 1 });
  const [url, init] = upstream.mock.calls[0]!;
  expect(url).toBe("http://ollama:11434/v1/chat/completions");
  expect(JSON.parse(init.body as string)).toEqual({ model: "m-default", messages: [{ role: "user", content: "ping" }], max_tokens: 32, temperature: 0.2, stream: false });
  expect(new Headers(init.headers).has("authorization")).toBe(false);
});

test("model override and bearer key", async () => {
  const upstream = vi.fn(async (_u: string, _i: RequestInit) => Response.json({ model: "big", choices: [{ message: { content: "ok" } }] }));
  vi.stubGlobal("fetch", upstream);
  await run({ messages: [{ role: "user", content: "x" }], model: "big" }, { ...env, QJ_AI_API_KEY: "sk-1" });
  expect(JSON.parse(upstream.mock.calls[0]![1].body as string).model).toBe("big");
  expect(new Headers(upstream.mock.calls[0]![1].headers).get("authorization")).toBe("Bearer sk-1");
});

test("validation, upstream failure, health and unknown paths", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("model not found", { status: 404 })));
  expect((await run({ messages: [] })).status).toBe(400);
  const bad = await run({ messages: [{ role: "user", content: "x" }] });
  expect(bad.status).toBe(502);
  expect(await bad.json()).toMatchObject({ code: "UPSTREAM_FAILED", details: { status: 404 } });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ choices: [] })));
  expect((await run({ messages: [{ role: "user", content: "x" }] })).status).toBe(502);
  expect(await (await shim.fetch(new Request("http://ai-shim/healthz"), env)).json()).toEqual({ ok: true });
  expect((await shim.fetch(new Request("http://ai-shim/nope"), env)).status).toBe(404);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm --filter @quincejam/adapters exec vitest run src/selfhost && pnpm --filter @quincejam/selfhost exec vitest run --project unit src/ai-shim.test.ts`
Expected: FAIL, `not implemented: plan 07` in the two drivers, and cannot resolve `./ai-shim` in the selfhost package.

- [ ] **Step 3: Implement the two drivers and the shim Worker** by the decisions above. `apps/selfhost/src/ai-shim.ts` uses only web-standard APIs (no workspace import, no `cloudflare:` import), so the same file bundles for workerd and runs under vitest.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm --filter @quincejam/adapters exec vitest run src/selfhost && pnpm --filter @quincejam/selfhost exec vitest run --project unit src/ai-shim.test.ts`
Expected: PASS, 11 tests in adapters (7 from Task 3), 3 tests in selfhost.

- [ ] **Step 5: Commit**

```bash
git add packages/adapters/src/selfhost apps/selfhost/src/ai-shim.ts apps/selfhost/src/ai-shim.test.ts
git commit -m "feat(adapters): smtp-relay and ai-shim drivers, AI shim worker"
```

---

### Task 6: Miniflare options for the four Workers

**Files:**
- Create: `apps/selfhost/src/workers.ts`
- Test: `apps/selfhost/src/workers.test.ts`

**Interfaces:**
- Consumes: `SelfhostConfig` (Task 1), `Secrets` (Task 2), `MiniflareOptions` type from `miniflare`.
- Produces:

```ts
// apps/selfhost/src/workers.ts
export const COMPATIBILITY_DATE = "2026-07-30";
export const JOBS_INTERNAL_HOST = "jobs.qj.internal";
export const RUN_WORKER_FIRST = ["/healthz", "/.well-known/*", "/api/*", "/rt/*", "/jobs/*"];   // same list as apps/web/wrangler.jsonc
export interface BundlePaths { web: { script: string; assets: string }; api: string; rt: string; jobs: string; aiShim: string }
export class BundleError extends Error {}
/** distRoot set (image): <distRoot>/{web/worker/index.js, web/client, api/index.js, rt/index.js, jobs/index.js, ai-shim/index.js}.
 *  distRoot null (repo): <repoRoot>/apps/{web/dist/worker/index.js, web/dist/client, api/dist/index.js, rt/dist/index.js, jobs/dist/index.js, selfhost/dist/ai-shim/index.js}. */
export function resolveBundles(opts: { distRoot: string | null; repoRoot: string }): BundlePaths;
/** Throws BundleError("bundle not found: <path>. Run pnpm build first.") for the first missing file. aiShim is checked only when needed. */
export function assertBundles(bundles: BundlePaths, opts: { aiShim: boolean }): void;
export function buildMiniflareOptions(
  config: SelfhostConfig, secrets: Secrets, bundles: BundlePaths,
  opts?: { host?: string; stdio?: (stdout: import("node:stream").Readable, stderr: import("node:stream").Readable) => void },
): MiniflareOptions;
```

Every value below is asserted in Step 1. Shared options: `host` (default `"0.0.0.0"`), `port: config.port`, `defaultPersistRoot: config.dataDir`, `unsafeTriggerHandlers: true`, `handleRuntimeStdio: opts.stdio` when given. Worker order is `qj-web`, `qj-api`, `qj-rt`, `qj-jobs`, then `ai-shim` only when `config.ai.driver === "ai-shim"`; the first Worker is Miniflare's fallback, which makes the web Worker the front door. Every Worker has `modules: true`, `scriptPath`, `modulesRoot` (the script's directory), `compatibilityDate: "2026-07-30"`, `compatibilityFlags: ["nodejs_compat"]` and `modulesRules: [{ type: "CompiledWasm", include: ["**/*.wasm"] }, { type: "Text", include: ["**/*.txt", "**/*.html", "**/*.sql"] }, { type: "Data", include: ["**/*.bin"] }]` (the bundles import the Loro wasm as an extra module).

- [ ] **Step 1: Write the failing test**

```ts
// apps/selfhost/src/workers.test.ts
import { expect, test } from "vitest";
import { loadConfig } from "./config";
import { buildMiniflareOptions, resolveBundles } from "./workers";

const env = {
  PUBLIC_URL: "https://quince.example.com", QJ_SINGLE_HOST: "true", DATABASE_URL: "postgres://qj:pw@postgres:5432/quincejam",
  S3_ENDPOINT: "http://minio:9000", S3_BUCKET: "qj-blobs", S3_ACCESS_KEY_ID: "ak", S3_SECRET_ACCESS_KEY: "sk", QJ_VERSION: "1.2.3",
};
const secrets = { BETTER_AUTH_SECRET: "a".repeat(64), TICKET_SECRET: "b".repeat(64) };
const bundles = resolveBundles({ distRoot: "/app/dist", repoRoot: "/repo" });
const build = (patch: Record<string, string | undefined> = {}, s = secrets) => {
  const o = buildMiniflareOptions(loadConfig({ ...env, ...patch }), s, bundles) as any;
  return { o, w: Object.fromEntries(o.workers.map((x: any) => [x.name, x])) as Record<string, any> };
};

test("bundle paths for the image and for the repo", () => {
  expect(bundles).toEqual({ web: { script: "/app/dist/web/worker/index.js", assets: "/app/dist/web/client" }, api: "/app/dist/api/index.js",
    rt: "/app/dist/rt/index.js", jobs: "/app/dist/jobs/index.js", aiShim: "/app/dist/ai-shim/index.js" });
  expect(resolveBundles({ distRoot: null, repoRoot: "/repo" })).toEqual({ web: { script: "/repo/apps/web/dist/worker/index.js", assets: "/repo/apps/web/dist/client" },
    api: "/repo/apps/api/dist/index.js", rt: "/repo/apps/rt/dist/index.js", jobs: "/repo/apps/jobs/dist/index.js", aiShim: "/repo/apps/selfhost/dist/ai-shim/index.js" });
});

test("shared options and the worker list", () => {
  const { o, w } = build();
  expect(o).toMatchObject({ host: "0.0.0.0", port: 8787, defaultPersistRoot: "/data", unsafeTriggerHandlers: true });
  expect(o.workers.map((x: any) => x.name)).toEqual(["qj-web", "qj-api", "qj-rt", "qj-jobs"]);
  for (const x of o.workers) {
    expect(x).toMatchObject({ modules: true, compatibilityDate: "2026-07-30", compatibilityFlags: ["nodejs_compat"] });
    expect(x.modulesRules).toContainEqual({ type: "CompiledWasm", include: ["**/*.wasm"] });
    expect(x.bindings).toMatchObject({ QJ_RUNTIME: "selfhost", QJ_ENV: "selfhost", SELFHOST: "1", QJ_VERSION: "1.2.3", QJ_SINGLE_HOST: "true",
      PUBLIC_WEB_URL: "https://quince.example.com", PUBLIC_API_URL: "https://quince.example.com/api", PUBLIC_RT_URL: "https://quince.example.com/rt" });
    expect(x.r2Buckets).toBeUndefined();
    expect(x.kvNamespaces).toBeUndefined();
    expect(x.d1Databases).toBeUndefined();
  }
  expect(w["qj-api"].scriptPath).toBe("/app/dist/api/index.js");
});

test("web is the front door with assets and service bindings", () => {
  const { w } = build();
  expect(w["qj-web"].serviceBindings).toEqual({ API: "qj-api", RT: "qj-rt", JOBS: "qj-jobs" });
  expect(w["qj-web"].assets).toEqual({ directory: "/app/dist/web/client", binding: "ASSETS",
    routerConfig: { has_user_worker: true, invoke_user_worker_ahead_of_assets: false, static_routing: { user_worker: ["/healthz", "/.well-known/*", "/api/*", "/rt/*", "/jobs/*"] } },
    assetConfig: { not_found_handling: "single-page-application" } });
});

test("api bindings: hyperdrive pair, queues, rate limits, objects, s3, secrets", () => {
  const { w } = build();
  const api = w["qj-api"];
  expect(api.hyperdrives).toEqual({ HYPERDRIVE: "postgres://qj:pw@postgres:5432/quincejam", HYPERDRIVE_NOCACHE: "postgres://qj:pw@postgres:5432/quincejam" });
  expect(api.queueProducers).toEqual({ EVENTS: { queueName: "qj-events" }, WEBHOOKS: { queueName: "qj-webhooks" } });
  expect(api.ratelimits).toEqual({
    RL_AUTH: { namespace_id: "1001", simple: { limit: 20, period: 60 } },
    RL_API_FREE: { namespace_id: "1002", simple: { limit: 300, period: 60 } },
    RL_API_PRO: { namespace_id: "1003", simple: { limit: 3000, period: 60 } },
  });
  const remote = (className: string) => ({ className, scriptName: "qj-rt", useSQLite: true });
  expect(api.durableObjects).toEqual({ BOARD_ROOM: remote("BoardRoom"), WORKSPACE_METER: remote("WorkspaceMeter"), SIGNALING: remote("Signaling") });
  expect(api.analyticsEngineDatasets).toEqual({ METRICS: { dataset: "qj_metrics" } });
  expect(api.bindings).toMatchObject({ BLOB_DRIVER: "s3", S3_ENDPOINT: "http://minio:9000", S3_REGION: "us-east-1", S3_BUCKET: "qj-blobs",
    S3_ACCESS_KEY_ID: "ak", S3_SECRET_ACCESS_KEY: "sk", S3_FORCE_PATH_STYLE: "true",
    BETTER_AUTH_SECRET: "a".repeat(64), TICKET_SECRET: "b".repeat(64), MESSENGER_DRIVER: "console", QJ_AI_DRIVER: "none" });
  for (const absent of ["TICKET_SECRET_PREV", "COOKIE_DOMAIN", "SELFHOST_PLAN", "INTERNAL_TOKEN", "QJ_OUTBOX", "MAILRELAY_URL", "S3_PUBLIC_ENDPOINT"]) {
    expect(api.bindings).not.toHaveProperty(absent);
  }
  expect(api.serviceBindings ?? {}).not.toHaveProperty("AI");
});

test("rt and jobs bindings", () => {
  const { w } = build({}, { ...secrets, TICKET_SECRET_PREV: "c".repeat(64) });
  const local = (className: string) => ({ className, useSQLite: true });
  expect(w["qj-rt"].durableObjects).toEqual({ BOARD_ROOM: local("BoardRoom"), WORKSPACE_METER: local("WorkspaceMeter"), SIGNALING: local("Signaling") });
  expect(w["qj-rt"].hyperdrives).toEqual({ HYPERDRIVE: "postgres://qj:pw@postgres:5432/quincejam" });
  expect(w["qj-rt"].queueProducers).toEqual({ EVENTS: { queueName: "qj-events" } });
  expect(w["qj-rt"].bindings).toMatchObject({ TICKET_SECRET: "b".repeat(64), TICKET_SECRET_PREV: "c".repeat(64), BLOB_DRIVER: "s3" });
  expect(w["qj-rt"].bindings).not.toHaveProperty("BETTER_AUTH_SECRET");
  expect(w["qj-api"].bindings.TICKET_SECRET_PREV).toBe("c".repeat(64));
  const jobs = w["qj-jobs"];
  expect(jobs.routes).toEqual(["jobs.qj.internal/*"]);
  expect(jobs.hyperdrives).toEqual({ HYPERDRIVE: "postgres://qj:pw@postgres:5432/quincejam" });
  expect(jobs.queueProducers).toEqual({ WEBHOOKS: { queueName: "qj-webhooks" } });
  expect(jobs.queueConsumers).toEqual({
    "qj-events": { maxBatchSize: 100, maxBatchTimeout: 5, maxRetries: 5, deadLetterQueue: "qj-dlq" },
    "qj-webhooks": { maxBatchSize: 10, maxRetries: 8, retryDelay: 30, deadLetterQueue: "qj-dlq" },
    "qj-dlq": { maxBatchSize: 100, maxBatchTimeout: 30, maxRetries: 3 },
  });
  expect(Object.keys(jobs.durableObjects)).toEqual(["BOARD_ROOM", "WORKSPACE_METER"]);
  expect(jobs.durableObjects.BOARD_ROOM).toEqual({ className: "BoardRoom", scriptName: "qj-rt", useSQLite: true });
});

test("routing: path prefixes in single-host, hostnames in multi-host", () => {
  const single = build().w;
  expect([single["qj-web"].routes, single["qj-api"].routes, single["qj-rt"].routes]).toEqual([[], [], []]);
  const multi = build({ PUBLIC_URL: "https://app.example.com", QJ_SINGLE_HOST: "false" }).w;
  expect(multi["qj-web"].routes).toEqual(["app.example.com/*"]);
  expect(multi["qj-api"].routes).toEqual(["api.example.com/*"]);
  expect(multi["qj-rt"].routes).toEqual(["rt.example.com/*"]);
  expect(multi["qj-api"].bindings).toMatchObject({ COOKIE_DOMAIN: ".example.com", QJ_SINGLE_HOST: "false", PUBLIC_API_URL: "https://api.example.com" });
  expect(multi["qj-web"].serviceBindings).toEqual({ API: "qj-api", RT: "qj-rt", JOBS: "qj-jobs" });   // front-door health paths work in both modes
});

test("optional drivers and passthrough", () => {
  const { o, w } = build({ QJ_AI_DRIVER: "ai-shim", QJ_AI_MODEL: "m1", QJ_AI_API_KEY: "sk-1", MESSENGER_DRIVER: "smtp-relay",
    SELFHOST_PLAN: "team", OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel:4318", GOOGLE_CLIENT_ID: "g", S3_PUBLIC_ENDPOINT: "https://s3.example.com" });
  expect(o.workers.map((x: any) => x.name)).toEqual(["qj-web", "qj-api", "qj-rt", "qj-jobs", "ai-shim"]);
  expect(w["qj-api"].serviceBindings).toEqual({ AI: "ai-shim" });
  expect(w["qj-jobs"].serviceBindings).toEqual({ AI: "ai-shim" });
  expect(w["ai-shim"]).toMatchObject({ scriptPath: "/app/dist/ai-shim/index.js", bindings: { QJ_AI_BASE_URL: "http://ollama:11434/v1", QJ_AI_MODEL: "m1", QJ_AI_API_KEY: "sk-1" } });
  expect(w["qj-api"].bindings).toMatchObject({ QJ_AI_DRIVER: "ai-shim", MESSENGER_DRIVER: "smtp-relay", MAILRELAY_URL: "http://mailrelay:8025",
    SELFHOST_PLAN: "team", GOOGLE_CLIENT_ID: "g", S3_PUBLIC_ENDPOINT: "https://s3.example.com" });
  expect(w["qj-jobs"].bindings).toMatchObject({ QJ_AI_DRIVER: "ai-shim", SELFHOST_PLAN: "team" });
  for (const name of ["qj-web", "qj-api", "qj-rt", "qj-jobs"]) expect(w[name].bindings.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("http://otel:4318");
  expect(build({ NUDGE_API_KEY: "nk" }).w["qj-api"].bindings).toMatchObject({ MESSENGER_DRIVER: "nudge", NUDGE_API_KEY: "nk" });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project unit src/workers.test.ts`
Expected: FAIL, cannot resolve `./workers`.

- [ ] **Step 3: Implement `apps/selfhost/src/workers.ts`** by the signatures and the asserted values. Binding placement not already fixed by the tests: `METRICS` goes on all four Workers; S3 variables and `BLOB_DRIVER` go on api, rt and jobs; `S3_PUBLIC_ENDPOINT`, messenger variables, `BETTER_AUTH_SECRET`, `COOKIE_DOMAIN` and the `API_PASSTHROUGH` values go on api only (`SENTRY_DSN` on all four); `QJ_AI_DRIVER` and the `AI` service binding go on api and jobs. Optional values are omitted, never set to an empty string.

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project unit src/workers.test.ts`
Expected: PASS, 7 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/selfhost/src/workers.ts apps/selfhost/src/workers.test.ts
git commit -m "feat(selfhost): miniflare options for the four workers"
```

---

### Task 7: Cron ticker

**Files:**
- Create: `apps/selfhost/src/ticker.ts`
- Test: `apps/selfhost/src/ticker.test.ts`

**Interfaces:**
- Consumes: `croner` (`Cron`), `Logger` from `@quincejam/log`, `JOBS_INTERNAL_HOST` (Task 6).
- Produces:

```ts
// apps/selfhost/src/ticker.ts
export const CRON_5M = "*/5 * * * *";        // usage rollup, meter flush sweep (index 4.6)
export const CRON_NIGHTLY = "0 3 * * *";     // snapshot GC, audit export, partition maintenance, DLQ purge, anonymous purge
/** http://jobs.qj.internal/cdn-cgi/handler/scheduled?cron=<urlencoded>&time=<ms> */
export function scheduledUrl(cron: string, scheduledTime: number): string;
export type Trigger = (cron: string, scheduledTime: number) => Promise<void>;
export interface Ticker { stop(): void; nextRuns(): Record<string, string | null> }   // ISO strings keyed by cron
export function startTicker(trigger: Trigger, opts?: { log?: Logger; fireOnStart?: boolean }): Ticker;
```

One `Cron` per schedule with `{ timezone: "UTC", protect: true, catch: (err) => log.error("ticker.failed", { cron, err }), name: "qj:" + cron }` (Cloudflare crons are UTC; `protect` drops a tick while the previous run of the same schedule is still in flight). `fireOnStart` (default `true`) triggers `CRON_5M` once immediately: the jobs health check wants `cron.5m.last_run` younger than 11 minutes, and without the first run `qj selfhost doctor` would be red for up to five minutes after every boot. The nightly schedule never fires on start.

- [ ] **Step 1: Write the failing test**

```ts
// apps/selfhost/src/ticker.test.ts
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CRON_5M, CRON_NIGHTLY, scheduledUrl, startTicker } from "./ticker";

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-25T08:01:30Z")); });
afterEach(() => vi.useRealTimers());

test("the two schedules of spec section 4 and the scheduled URL", () => {
  expect([CRON_5M, CRON_NIGHTLY]).toEqual(["*/5 * * * *", "0 3 * * *"]);
  expect(scheduledUrl(CRON_5M, 1798185600000)).toBe("http://jobs.qj.internal/cdn-cgi/handler/scheduled?cron=*%2F5+*+*+*+*&time=1798185600000");
});

test("fires the five-minute schedule once on start, then on the clock in UTC", async () => {
  const calls: [string, number][] = [];
  const t = startTicker(async (cron, time) => { calls.push([cron, time]); });
  await vi.advanceTimersByTimeAsync(0);
  expect(calls.map((c) => c[0])).toEqual(["*/5 * * * *"]);
  expect(t.nextRuns()).toEqual({ "*/5 * * * *": "2026-12-25T08:05:00.000Z", "0 3 * * *": "2026-12-26T03:00:00.000Z" });
  await vi.advanceTimersByTimeAsync(4 * 60_000);          // 08:05:30
  expect(calls.length).toBe(2);
  expect(new Date(calls[1]![1]).toISOString().slice(0, 16)).toBe("2026-12-25T08:05");
  t.stop();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(calls.length).toBe(2);
});

test("a failing run is logged and the next tick still fires; an overrunning run is not doubled", async () => {
  const error = vi.fn();
  let n = 0;
  const t = startTicker(async () => { n++; if (n === 1) throw new Error("boom"); if (n === 2) await new Promise(() => {}); },
    { fireOnStart: false, log: { error, info: vi.fn(), warn: vi.fn(), debug: vi.fn(), child: vi.fn() } as never });
  await vi.advanceTimersByTimeAsync(4 * 60_000);          // 08:05: run 1 throws
  expect(n).toBe(1);
  expect(error).toHaveBeenCalledWith("ticker.failed", expect.objectContaining({ cron: "*/5 * * * *" }));
  await vi.advanceTimersByTimeAsync(5 * 60_000);          // 08:10: run 2 hangs
  await vi.advanceTimersByTimeAsync(5 * 60_000);          // 08:15: blocked by protect
  expect(n).toBe(2);
  t.stop();
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project unit src/ticker.test.ts`
Expected: FAIL, cannot resolve `./ticker`.

- [ ] **Step 3: Implement `apps/selfhost/src/ticker.ts`** by the signature above. `scheduledUrl` builds the query with `URLSearchParams` (which gives the `+` and `%2F` encoding the test pins). The start-up run goes through `job.trigger()` so it shares the `protect` and `catch` handling.

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project unit src/ticker.test.ts`
Expected: PASS, 3 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/selfhost/src/ticker.ts apps/selfhost/src/ticker.test.ts
git commit -m "feat(selfhost): croner ticker for the two cron schedules"
```

---

### Task 8: Server boot, bundling, and the Miniflare integration tests

**Files:**
- Create: `apps/selfhost/src/boot.ts`, `apps/selfhost/server.ts`, `apps/selfhost/build.ts`
- Modify: `apps/selfhost/package.json` (add `"build": "tsx build.ts"`), `apps/selfhost/test/global-setup.ts`
- Create: `apps/selfhost/test/helpers.ts`
- Test: `apps/selfhost/test/boot.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 2, 3 (`ensureBucket`), 6, 7; `createLogger` from `@quincejam/log`; `Miniflare` from `miniflare`; the built bundles `apps/{web,api,rt,jobs}/dist`; `HealthzBody` (index 5.12); `/.well-known/quincejam.json` (index 4.9); `GET /v1/share/:token` under `RL_AUTH` (index 6.3).
- Produces:

```ts
// apps/selfhost/src/boot.ts
export interface SelfhostServer {
  url: URL;                                             // http://<host>:<port>/
  mf: Miniflare;
  trigger(cron: string, scheduledTime?: number): Promise<void>;   // dispatchFetch(scheduledUrl(...)); throws unless 200
  close(): Promise<void>;                               // mf.dispose()
}
export function createServer(config: SelfhostConfig, secrets: Secrets,
  opts?: { bundles?: BundlePaths; host?: string; stdio?: (stdout: Readable, stderr: Readable) => void }): Promise<SelfhostServer>;
export function main(env?: Record<string, string | undefined>): Promise<void>;
// apps/selfhost/build.ts
export function buildAiShim(outDir?: string): Promise<void>;   // dist/ai-shim/index.js
export function buildAll(outDir?: string): Promise<void>;      // + dist/server.mjs, dist/migrate.mjs, dist/do-export.mjs
// apps/selfhost/test/helpers.ts
export interface TestServer {
  base: string; port: number; dataDir: string; lines: string[];            // lines: worker stdout, split per line
  request(path: string, init?: { method?: string; headers?: Record<string, string>; body?: string; host?: string }): Promise<{ status: number; json: any; text: string }>;
  server: SelfhostServer; close(): Promise<void>;
}
export function startTestServer(env?: Record<string, string>): Promise<TestServer>;
```

Decisions:
- `main` order: `loadConfig`; `prepareDataDir`; `checkRuntimeLayout(dataDir, runtimeVersions(), env)`; `loadOrCreateSecrets` (log `selfhost.secrets_created` when created); `ensureBucket`; `resolveBundles` and `assertBundles`; `createServer`; `startTicker(server.trigger)`; one log line `selfhost.ready` with `{ url: publicUrl, mode: "single-host" | "multi-host", messenger, ai, version }`; when the messenger is `console`, a second line `selfhost.hint` with `msg` text `Sign in at <PUBLIC_WEB_URL>/login. Magic links and codes are printed to this log as "messenger.console" lines.` Any thrown `ConfigError`, `DataDirError`, `SecretsError`, `LayoutError` or `BundleError` becomes one line `selfhost.boot_failed` with `{ error: message, variable? }` and exit code 1. `SIGTERM` and `SIGINT`: stop the ticker, `await server.close()`, exit 0.
- `main` prints `selfhost dev is not part of pnpm dev; run pnpm selfhost:dev` and exits 0 when `TURBO_HASH` is set: the index gives this package a `dev` script (`pnpm selfhost:dev`). Root `pnpm dev` is filtered to `@quincejam/web` and `@quincejam/doc-engine-wasm` (index section 7), so it does not reach this script; the guard covers an unfiltered `turbo run dev`, which would otherwise start a second listener on 8787 next to `wrangler dev`.
- Logging on the Node side is `createLogger({ svc: "selfhost" })`. Worker output is piped untouched: `stdio` defaults to `(out, err) => { out.pipe(process.stdout); err.pipe(process.stderr); }`, so every Worker's JSON log line (including the console messenger's magic link) reaches the container log as written.
- `apps/selfhost/server.ts` is three lines: import `main` from `./src/boot`, call it with `process.env`.
- `build.ts` uses the esbuild API. Node targets (`server.ts`, `src/migrate.ts`, `../../tools/scripts/do-export.ts`): `bundle: true, platform: "node", format: "esm", target: "node22", external: ["miniflare", "workerd", "drizzle-kit"]`, banner `import { createRequire } from "node:module"; const require = createRequire(import.meta.url);`. Worker target (`src/ai-shim.ts`): `bundle: true, format: "esm", platform: "neutral", target: "es2023"`. Entries that do not exist yet (Tasks 9 and 11) are skipped until their task lands.
- `test/global-setup.ts` gains: `assertBundles(resolveBundles({ distRoot: null, repoRoot }), { aiShim: false })` with the hint `run pnpm build`, and `await buildAiShim()`.
- `startTestServer`: reserves a free port (listen on 0, read, close), creates a temp data directory, builds the env from `inject("databaseUrl")`, `inject("s3")`, `PUBLIC_URL=http://127.0.0.1:<port>` and `QJ_SINGLE_HOST=true` (both overridable; a `:0` port in a supplied `PUBLIC_URL` is replaced by the reserved port), runs `prepareDataDir`, `loadOrCreateSecrets`, `createServer(..., { host: "127.0.0.1", stdio })`. `request` uses `node:http` so the `Host` header can be overridden (`fetch` does not reliably send a custom Host).

- [ ] **Step 1: Write the failing test**

```ts
// apps/selfhost/test/boot.test.ts
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type TestServer, startTestServer } from "./helpers";

async function until<T>(fn: () => Promise<T | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 500)); }
}

describe("single-host", () => {
  let s: TestServer;
  beforeAll(async () => { s = await startTestServer(); });
  afterAll(async () => { await s?.close(); });

  test("the web Worker is the front door and reports the self-host runtime", async () => {
    const web = await s.request("/healthz");
    expect(web.status).toBe(200);
    expect(web.json).toMatchObject({ runtime: "selfhost", version: "dev" });
    expect((await s.request("/.well-known/quincejam.json")).json).toMatchObject({
      web_url: s.base, api_url: `${s.base}/api`, rt_url: `${s.base}/rt`, runtime: "selfhost" });
    expect((await s.request("/boards/anything", { headers: { accept: "text/html", "sec-fetch-mode": "navigate" } })).status).toBe(200);   // SPA fallback
  });

  test("deep health: Postgres through Hyperdrive, S3 blobs, queues, SQLite objects", async () => {
    const api = await s.request("/api/healthz?deep=1");
    expect(api.status).toBe(200);
    expect(api.json.checks).toMatchObject({ postgres: "ok", blobs: "ok", queue: "ok" });
    const rt = await s.request("/rt/healthz?deep=1");
    expect(rt.json.checks).toMatchObject({ blobs: "ok", do: "ok" });
    expect(existsSync(join(s.dataDir, "do", "qj-rt-WorkspaceMeter"))).toBe(true);     // files under <data>/do
  });

  test("the ticker's scheduled endpoint runs the jobs crons", async () => {
    await s.server.trigger("*/5 * * * *");
    const jobs = await until(async () => { const r = await s.request("/jobs/healthz?deep=1"); return r.json?.checks?.cron === "ok" && r; });
    expect(jobs.json.checks).toMatchObject({ postgres: "ok", blobs: "ok", cron: "ok" });
    await s.server.trigger("0 3 * * *");                                              // nightly handler completes without throwing
  });

  test("capabilities report the self-host drivers", async () => {
    const caps = (await s.request("/api/v1/capabilities")).json;
    expect(caps).toMatchObject({ runtime: "selfhost", ai: { enabled: false, driver: "none" }, messenger: { driver: "console" }, api_url: `${s.base}/api` });
  });

  test("RL_AUTH is exact: 20 per 60 s per client IP", async () => {
    const hit = (ip: string) => s.request("/api/v1/share/not-a-real-token", { headers: { "CF-Connecting-IP": ip } });
    const first = [];
    for (let i = 0; i < 20; i++) first.push((await hit("203.0.113.7")).status);
    expect(first).not.toContain(429);
    const over = await hit("203.0.113.7");
    expect(over.status).toBe(429);
    expect(over.json.code).toBe("RATE_LIMITED");
    expect((await hit("203.0.113.8")).status).not.toBe(429);                          // another client is unaffected
  });

  test("worker log lines reach stdout as JSON", async () => {
    await s.request("/api/healthz");
    const parsed = s.lines.flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
    expect(parsed.some((l) => l.msg === "request" && typeof l.reqId === "string")).toBe(true);
  });

  test("the cron trigger path refuses a foreign Host", async () => {
    expect((await s.request("/cdn-cgi/handler/scheduled?cron=x", { host: "evil.example" })).status).toBe(403);
  });
});

describe("multi-host", () => {
  let s: TestServer;
  beforeAll(async () => { s = await startTestServer({ QJ_SINGLE_HOST: "false", PUBLIC_URL: "http://app.qj.test:0" }); });   // helper substitutes the real port for :0
  afterAll(async () => { await s?.close(); });

  test("hostnames select the Worker", async () => {
    const host = (name: string) => `${name}.qj.test:${s.port}`;
    expect((await s.request("/healthz?deep=1", { host: host("api") })).json.checks.postgres).toBe("ok");
    expect((await s.request("/healthz?deep=1", { host: host("rt") })).json.checks.do).toBe("ok");
    expect((await s.request("/healthz?deep=1", { host: host("app") })).json.checks.postgres).toBe("skip");
    expect((await s.request("/.well-known/quincejam.json", { host: host("app") })).json).toMatchObject({
      web_url: `http://app.qj.test:${s.port}`, api_url: `http://api.qj.test:${s.port}`, rt_url: `http://rt.qj.test:${s.port}` });
    expect((await s.request("/jobs/healthz", { host: host("app") })).status).toBe(200);
    expect((await s.request("/healthz", { host: "unknown.example" })).json.runtime).toBe("selfhost");   // falls back to web
  });
});

test("close() releases the port", async () => {
  const s = await startTestServer();
  await s.close();
  await expect(new Promise((resolve, reject) => { const c = connect(s.port, "127.0.0.1"); c.on("connect", () => resolve("open")); c.on("error", reject); }))
    .rejects.toMatchObject({ code: "ECONNREFUSED" });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm build && pnpm db:up && pnpm --filter @quincejam/selfhost exec vitest run --project int test/boot.test.ts`
Expected: FAIL, cannot resolve `./helpers` (and `../src/boot`).

- [ ] **Step 3: Implement `build.ts`, `src/boot.ts`, `server.ts`, `test/helpers.ts`** and extend `test/global-setup.ts`, by the decisions above.

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project int test/boot.test.ts`
Expected: PASS, 9 tests. A failure whose cause is inside another plan's bundle (a health check that never turns `ok`, a missing route) is reported to that plan's owner with the request and response; this plan does not patch other packages.

- [ ] **Step 5: Verify the bundle and the dev entry**

Run: `pnpm --filter @quincejam/selfhost build && ls apps/selfhost/dist apps/selfhost/dist/ai-shim`
Expected: `server.mjs` and `ai-shim/index.js` exist.

Run: `TURBO_HASH=x pnpm --filter @quincejam/selfhost dev; echo "exit=$?"`
Expected: one line containing `selfhost dev is not part of pnpm dev; run pnpm selfhost:dev`, then `exit=0`.

Run: `PUBLIC_URL=http://localhost:8787/x node apps/selfhost/dist/server.mjs; echo "exit=$?"`
Expected: one JSON line with `"msg":"selfhost.boot_failed"` and `"variable":"PUBLIC_URL"`, then `exit=1`.

- [ ] **Step 6: Commit**

```bash
git add apps/selfhost
git commit -m "feat(selfhost): miniflare server boot, bundling and integration tests"
```

---

### Task 9: Migrate one-shot

**Files:**
- Create: `apps/selfhost/src/migrate.ts`
- Test: `apps/selfhost/test/migrate.test.ts`

**Interfaces:**
- Consumes: `createDbFromUrl`, `seedPlans`, `plans` from `@quincejam/db` (index 5.2); `packages/db/drizzle.config.ts` and `packages/db/migrations` (Plan 02); `TEST_DATABASE_URL` (index 8.2, default `postgres://qj:qj@127.0.0.1:54329/postgres`).
- Produces:

```ts
// apps/selfhost/src/migrate.ts
/** Waits for Postgres, runs `drizzle-kit migrate --config=drizzle.config.ts` in dbDir, then seedPlans. Returns the number of rows in plans. */
export function runMigrate(opts: { databaseUrl: string; dbDir: string; waitMs?: number }): Promise<{ plans: number }>;
```

Decisions: the wait loop retries `select 1` every second for `waitMs` (default 60000). drizzle-kit is spawned as `process.execPath <bin>` where `<bin>` is resolved from `drizzle-kit/package.json` (`bin["drizzle-kit"]`, which is `bin.cjs` in 0.31.11), with `cwd: dbDir`, `env: { ...process.env, DATABASE_URL }`, `stdio: "inherit"`; a non-zero exit throws `Error("drizzle-kit migrate exited with <code>")`. When run as the entry (`import.meta.url` is the main module): `DATABASE_URL` is required, `dbDir` is `QJ_DB_DIR ?? "/app/packages/db"`, success logs `selfhost.migrated` with `{ plans }` and exits 0, failure logs `selfhost.migrate_failed` and exits 1. This requires `packages/db/drizzle.config.ts` to import nothing but `drizzle-kit` and to read the URL from `DATABASE_URL`; if it does not, stop and report it to Plan 02's owner.

- [ ] **Step 1: Write the failing test**

```ts
// apps/selfhost/test/migrate.test.ts
import { join } from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, expect, inject, test } from "vitest";
import { runMigrate } from "../src/migrate";

const adminUrl = process.env.TEST_DATABASE_URL ?? "postgres://qj:qj@127.0.0.1:54329/postgres";
const name = `qj_migrate_${Date.now()}`;
const url = adminUrl.replace(/\/[^/]*$/, `/${name}`);
const admin = postgres(adminUrl, { max: 1 });
beforeAll(async () => { await admin.unsafe(`create database ${name}`); });
afterAll(async () => { await admin.unsafe(`drop database if exists ${name} with (force)`); await admin.end(); });

test("migrates an empty database, seeds the four plans, and is safe to repeat", async () => {
  const dbDir = join(inject("repoRoot"), "packages/db");
  expect(await runMigrate({ databaseUrl: url, dbDir })).toEqual({ plans: 4 });
  const sql = postgres(url, { max: 1 });
  expect((await sql`select id from plans order by rank`).map((r) => r.id)).toEqual(["free", "pro", "team", "selfhost"]);
  expect((await sql`select to_regclass('public.boards') as t`)[0]!.t).toBe("boards");
  expect((await sql`select to_regclass('public.usage_events') as t`)[0]!.t).toBe("usage_events");
  await sql.end();
  expect(await runMigrate({ databaseUrl: url, dbDir })).toEqual({ plans: 4 });
});

test("gives up when Postgres never answers", async () => {
  await expect(runMigrate({ databaseUrl: "postgres://qj:qj@127.0.0.1:1/x", dbDir: ".", waitMs: 1500 })).rejects.toThrow(/not reachable/);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project int test/migrate.test.ts`
Expected: FAIL, cannot resolve `../src/migrate`.

- [ ] **Step 3: Implement `apps/selfhost/src/migrate.ts`** by the decisions above. The unreachable error text is `Postgres at <host>:<port> not reachable after <n> s`.

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project int test/migrate.test.ts && pnpm --filter @quincejam/selfhost build && ls apps/selfhost/dist/migrate.mjs`
Expected: PASS, 2 tests; `apps/selfhost/dist/migrate.mjs` exists.

- [ ] **Step 5: Commit**

```bash
git add apps/selfhost/src/migrate.ts apps/selfhost/test/migrate.test.ts
git commit -m "feat(selfhost): migrate one-shot (drizzle-kit migrate, plan seed)"
```

---

### Task 10: The Foundation flow, in process

**Files:**
- Create: `apps/selfhost/test/flow.ts`
- Test: `apps/selfhost/test/flow.test.ts`

**Interfaces:**
- Consumes: `startTestServer` (Task 8); `getBlobs` from `@quincejam/adapters` with `BLOB_DRIVER: "s3"` (Task 3); `blobKeys` (`@quincejam/db/keys`); `frame`, `decodeFrame` from `@quincejam/protocol/frames` (index 5.9); `loro-crdt` (`LoroDoc`, `doc.export({ mode: "update", from })`, `doc.import`, `doc.oplogVersion()`, index 5.10); routes of index 6.2 and 6.3 (`POST /auth/sign-in/magic-link`, `GET /auth/magic-link/verify`, `GET /v1/me`, `GET /v1/workspaces/:id/entitlements`, `POST /v1/boards`, `GET /v1/boards/:id`, `POST /v1/boards/:id/ticket`, `POST /v1/api-keys`, `GET /v1/boards`); the console messenger line `{ msg: "messenger.console", template, to, tags }` (index 5.4).
- Produces:

```ts
// apps/selfhost/test/flow.ts
export interface FlowResult {
  email: string; cookie: string; workspaceId: string; planId: string;
  boardId: string; snapshotSeq: number; snapshotKey: string; textLength: number; apiKey: string;
}
export interface FlowOptions {
  baseUrl: string;                                          // PUBLIC_URL of a single-host stack, no trailing slash
  readMagicLink(email: string): Promise<string>;            // returns tags.url of the newest messenger.console line for that address
  s3: { S3_ENDPOINT: string; S3_REGION: string; S3_BUCKET: string; S3_ACCESS_KEY_ID: string; S3_SECRET_ACCESS_KEY: string; S3_FORCE_PATH_STYLE?: string };
  log?(step: string): void;
}
/** Runs the Done criterion. Throws Error("<step>: <what was expected>, got <what came back>") at the first failed step. */
export function runFoundationFlow(opts: FlowOptions): Promise<FlowResult>;
/** Mints a ticket, opens a fresh socket, sends frame.sync(new Uint8Array()) after HELLO, imports the syncReply or snapshot frame
 *  that answers it into an empty LoroDoc, and returns the length of getText("t"). */
export function readBoardText(opts: { baseUrl: string; boardId: string; auth: { cookie: string } | { apiKey: string } }): Promise<number>;
/** Parses stdout lines and returns tags.url of the last messenger.console line whose `to` matches, or null. */
export function findMagicLink(lines: string[], email: string): string | null;
```

The steps, in order, with the value each asserts (step names are the `log` argument and the error prefix):

| Step | Request | Must hold |
|---|---|---|
| `login.request` | `POST {base}/api/auth/sign-in/magic-link`, JSON `{ email, callbackURL: base + "/" }`, email `smoke-<8 hex>@example.test` | status 200 |
| `login.link` | `readMagicLink(email)`, polled for 15 s | URL starts with `{base}/api/auth/magic-link/verify?token=` |
| `login.verify` | `GET` the link with `redirect: "manual"` | status 302; `getSetCookie()` is not empty; the flow keeps `name=value` of every cookie as its `Cookie` header |
| `me` | `GET {base}/api/v1/me` | 200; `user.email === email`; `user.is_anonymous === false`; `workspaces.length >= 1` (the personal workspace); `workspaceId = workspaces[0].id` |
| `entitlements` | `GET {base}/api/v1/workspaces/{workspaceId}/entitlements` | `plan_id === "selfhost"`; `entitlements["boards.max_per_workspace"].limit === undefined` (unlimited is omitted) |
| `board.create` | `POST {base}/api/v1/boards`, `{ workspace_id, title: "smoke" }` | 201; `room_mode === "hosted"`; `doc_codec === "loro-v1"`; `snapshot_seq === 0` |
| `ticket` | `POST {base}/api/v1/boards/{id}/ticket`, `{}`, twice | 2xx; `ws_url` starts with `ws` and contains `/rt/v1/boards/{id}/ws?ticket=`; `mode === "hosted"`; `role` is `owner` or `editor` |
| `ws.hello` | open both `ws_url` with the global `WebSocket`, `binaryType = "arraybuffer"` | first frame of each decodes to `t === "hello"` with `codec === "loro-v1"`, `mode === "hosted"`; B's `peers` contains a peer whose `cid` is A's hello `cid` |
| `ws.exchange` | A inserts `"hello from a"` into `getText("t")`, commits, sends `frame.update(doc.export({ mode: "update" }))`; B imports the `update` frame it receives; B appends `" and b"` and sends; A imports | both documents read `"hello from a and b"` |
| `snapshot` | A appends eight strings of 262144 random `[a-z0-9]` characters, one `UPDATE` frame each (each under the 1 MiB frame limit; random text so that engine compression cannot bring the total under the 1 MB snapshot threshold); poll `GET {base}/api/v1/boards/{id}` every second for 45 s | `snapshot_seq >= 1`; `size_bytes > 1_000_000` |
| `blob` | `getBlobs({ BLOB_DRIVER: "s3", ...s3 }).head(blobKeys.boardSnapshot(boardId, snapshot_seq))` | not null; `size > 1_000_000`; the key equals `boards/{boardId}/snap/{seq}.loro` |
| `late-join` | `readBoardText` with the cookie | equals `"hello from a and b".length + 8 * 262144` (the room serves full state to a client that has nothing) |
| `api-key` | `POST {base}/api/v1/api-keys`, `{ name: "smoke", scopes: ["boards:read", "boards:write"] }`; then `GET {base}/api/v1/boards` with `Authorization: Bearer <key>` | 201; `key` matches `/^qj_live_[a-z0-9]{8}_[0-9a-f]{64}$/`; the list contains `boardId` |

- [ ] **Step 1: Write the failing test**

```ts
// apps/selfhost/test/flow.test.ts
import { afterAll, beforeAll, expect, inject, test } from "vitest";
import { findMagicLink, readBoardText, runFoundationFlow } from "./flow";
import { type TestServer, startTestServer } from "./helpers";

let s: TestServer;
beforeAll(async () => { s = await startTestServer(); });
afterAll(async () => { await s?.close(); });

test("findMagicLink picks the newest console line for the address", () => {
  const line = (to: string, url: string) => JSON.stringify({ lvl: "info", msg: "messenger.console", template: "magic-link", to, tags: { url } });
  expect(findMagicLink(["not json", line("a@x.test", "u1"), line("b@x.test", "u2"), line("a@x.test", "u3")], "a@x.test")).toBe("u3");
  expect(findMagicLink([line("b@x.test", "u2")], "a@x.test")).toBeNull();
});

test("console magic-link login, board create, two-client exchange, snapshot in the S3 store", async () => {
  const steps: string[] = [];
  const r = await runFoundationFlow({
    baseUrl: s.base, s3: inject("s3"), log: (step) => steps.push(step),
    readMagicLink: async (email) => { const url = findMagicLink(s.lines, email); if (!url) throw new Error("no link yet"); return url; },
  });
  expect(steps).toEqual(["login.request", "login.link", "login.verify", "me", "entitlements", "board.create", "ticket",
    "ws.hello", "ws.exchange", "snapshot", "blob", "late-join", "api-key"]);
  expect(r.planId).toBe("selfhost");
  expect(r.snapshotSeq).toBeGreaterThanOrEqual(1);
  expect(r.snapshotKey).toBe(`boards/${r.boardId}/snap/${r.snapshotSeq}.loro`);
  expect(r.textLength).toBe(18 + 8 * 262144);
  expect(await readBoardText({ baseUrl: s.base, boardId: r.boardId, auth: { apiKey: r.apiKey } })).toBe(r.textLength);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project int test/flow.test.ts`
Expected: FAIL, cannot resolve `./flow`.

- [ ] **Step 3: Implement `apps/selfhost/test/flow.ts`** by the step table. Every HTTP request carries `Origin: <baseUrl>` (the web origin is always trusted, so Better Auth's origin check passes for cookie requests). `readMagicLink` failures are retried inside the `login.link` step for 15 s. Sockets are closed before the function returns. The flow talks to the protocol directly (frames plus `loro-crdt`), not through `@quincejam/sdk`, so it depends only on index-pinned wire facts.

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project int test/flow.test.ts`
Expected: PASS, 2 tests, in under 60 s. As in Task 8, a step that fails inside another plan's Worker is reported with the step name and the response body.

- [ ] **Step 5: Commit**

```bash
git add apps/selfhost/test/flow.ts apps/selfhost/test/flow.test.ts
git commit -m "test(selfhost): foundation flow under miniflare (login, board, sync, snapshot)"
```

---

### Task 11: `tools/scripts/do-export.ts`

**Files:**
- Create: `tools/scripts/do-export.ts` (replace the Plan 01 scaffold file if one exists)
- Test: `apps/selfhost/test/do-export.test.ts` (the tests live in this plan's package; `tools/scripts` has no test runner of its own)

**Interfaces:**
- Consumes: table names of spec 5.2 as created by `@quincejam/do-schema` (index 5.11); the on-disk layout verified above; `node:sqlite`; `startTestServer` and `runFoundationFlow` for the live-file test.
- Produces:

```ts
// tools/scripts/do-export.ts
export const DO_SCRIPT_NAME = "qj-rt";
export type DoClass = "BoardRoom" | "WorkspaceMeter" | "Signaling";
/** The id Miniflare derives for idFromName(name): sha256/HMAC chain over the unique key "<script>-<class>". */
export function objectIdFromName(className: DoClass, name: string): string;       // 64 hex
export function objectPath(dataDir: string, className: DoClass, id: string): string;   // <dataDir>/do/qj-rt-<class>/<id>.sqlite
export function listObjectIds(dataDir: string, className: DoClass): string[];     // sorted; excludes metadata.sqlite
export function exportObject(opts: { dataDir: string; className: DoClass; id: string; name?: string; write(line: string): void }): { rows: Record<string, number> };
```

CLI (run with `tsx tools/scripts/do-export.ts` in the repo, `node /app/dist/do-export.mjs` in the image): `--data <dir>` (default `QJ_DATA_DIR ?? "/data"`), `--class <BoardRoom|WorkspaceMeter|Signaling>` (required), one of `--name <idFromName name>` (a board id for BoardRoom, a workspace id for WorkspaceMeter), `--id <64 hex>`, `--all`, or `--list` (prints ids, one per line); `--out <file>` (default stdout). Exit 0 on success, 1 with a one-line message when the object file does not exist, 2 on bad arguments.

NDJSON, one JSON object per line: first `{ "type": "header", "format": "qj-do-export", "v": 1, "script": "qj-rt", "class", "id", "name"?, "exported_at", "tables": [...] }`; then one `{ "type": "row", "table", "row": { column: value } }` per row, tables in name order, rows in `rowid` order, a BLOB encoded as `{ "$b64": "<base64>" }`; last `{ "type": "footer", "rows": { table: count } }`. Tables are every `sqlite_master` table whose name does not start with `_cf_` or `sqlite_`. `exportObject` copies `<id>.sqlite`, `<id>.sqlite-wal` and `<id>.sqlite-shm` into a temp directory and opens the copy read-write (SQLite must be able to recover the copied write-ahead log), so it never locks or modifies a live object and still sees rows that are only in the write-ahead log.

- [ ] **Step 1: Write the failing test**

```ts
// apps/selfhost/test/do-export.test.ts
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, inject, test } from "vitest";
import { exportObject, listObjectIds, objectIdFromName, objectPath } from "../../../tools/scripts/do-export";
import { findMagicLink, runFoundationFlow } from "./flow";
import { startTestServer } from "./helpers";

test("object ids match Miniflare 4.20260730.0", () => {
  expect(objectIdFromName("BoardRoom", "0193e4a0-7b1c-7000-8000-000000000001")).toBe("24f3fbd25d94761b24ad8d2f9d697926f06eb70c9b88d1f7791bbcf44922af83");
  expect(objectIdFromName("WorkspaceMeter", "_health")).toBe("2437157e845a1ebc64c2c3477e81c7a1f554bf92786c9d2bc214f6d1b2e7a9c3");
  expect(objectPath("/data", "BoardRoom", "ab".repeat(32))).toBe(`/data/do/qj-rt-BoardRoom/${"ab".repeat(32)}.sqlite`);
});

test("exports spec 5.2 tables as NDJSON, including rows still in the WAL, and skips runtime tables", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "qj-export-"));
  const id = objectIdFromName("BoardRoom", "board-1");
  const file = objectPath(dataDir, "BoardRoom", id);
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);                       // left open on purpose: rows stay in the -wal file
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB);
    CREATE TABLE updates(seq INTEGER PRIMARY KEY AUTOINCREMENT, bytes BLOB, author TEXT, ts INTEGER);
    CREATE TABLE snapshot(part INTEGER PRIMARY KEY, bytes BLOB);
    CREATE TABLE _cf_KV(key TEXT PRIMARY KEY, value BLOB);`);
  db.prepare("INSERT INTO meta VALUES (?, ?)").run("board_id", new TextEncoder().encode("board-1"));
  db.prepare("INSERT INTO updates(bytes, author, ts) VALUES (?, ?, ?)").run(new Uint8Array([1, 2, 3]), "u1", 1798185600000);
  db.prepare("INSERT INTO _cf_KV VALUES (?, ?)").run("alarm", new Uint8Array([9]));

  const lines: any[] = [];
  const result = exportObject({ dataDir, className: "BoardRoom", id, name: "board-1", write: (l) => lines.push(JSON.parse(l)) });
  expect(lines[0]).toMatchObject({ type: "header", format: "qj-do-export", v: 1, script: "qj-rt", class: "BoardRoom", id, name: "board-1", tables: ["meta", "snapshot", "updates"] });
  expect(lines.slice(1, -1)).toEqual([
    { type: "row", table: "meta", row: { k: "board_id", v: { $b64: "Ym9hcmQtMQ==" } } },
    { type: "row", table: "updates", row: { seq: 1, bytes: { $b64: "AQID" }, author: "u1", ts: 1798185600000 } },
  ]);
  expect(lines.at(-1)).toEqual({ type: "footer", rows: { meta: 1, snapshot: 0, updates: 1 } });
  expect(result.rows).toEqual({ meta: 1, snapshot: 0, updates: 1 });
  expect(listObjectIds(dataDir, "BoardRoom")).toEqual([id]);
  expect(() => exportObject({ dataDir, className: "BoardRoom", id: "00".repeat(32), write: () => {} })).toThrow(/no such object/);
  db.close();
});

test("finds and exports a real BoardRoom written by workerd", async () => {
  const s = await startTestServer();
  try {
    const r = await runFoundationFlow({ baseUrl: s.base, s3: inject("s3"),
      readMagicLink: async (email) => { const u = findMagicLink(s.lines, email); if (!u) throw new Error("no link yet"); return u; } });
    const id = objectIdFromName("BoardRoom", r.boardId);
    expect(existsSync(objectPath(s.dataDir, "BoardRoom", id))).toBe(true);
    expect(listObjectIds(s.dataDir, "BoardRoom")).toContain(id);
    const lines: any[] = [];
    exportObject({ dataDir: s.dataDir, className: "BoardRoom", id, write: (l) => lines.push(JSON.parse(l)) });
    expect(lines[0].tables).toEqual(expect.arrayContaining(["meta", "snapshot", "updates"]));
    const metaKeys = lines.filter((l) => l.table === "meta").map((l) => l.row.k);
    expect(metaKeys).toEqual(expect.arrayContaining(["board_id", "workspace_id", "snapshot_seq"]));
    expect(lines.filter((l) => l.table === "snapshot").length).toBeGreaterThanOrEqual(2);   // over 1 MB of state in 900 KB chunks (spec 5.2)
  } finally { await s.close(); }
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project int test/do-export.test.ts`
Expected: FAIL, `objectIdFromName` is not exported (or the module is missing).

- [ ] **Step 3: Implement `tools/scripts/do-export.ts`** by the surface above. The id algorithm, with `uniqueKey = "qj-rt-" + className`:

```ts
const key = createHash("sha256").update(uniqueKey).digest();
const a = createHmac("sha256", key).update(name).digest().subarray(0, 16);
const b = createHmac("sha256", key).update(a).digest().subarray(0, 16);
return Buffer.concat([a, b]).toString("hex");
```

The CLI part runs only when the file is the entry module. The missing-file error text is `no such object: <path>`. Add `"../../tools/scripts/do-export.ts"` to the `include` list of `apps/selfhost/tsconfig.json` so `tsc --noEmit` checks it with this package.

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project int test/do-export.test.ts && pnpm --filter @quincejam/selfhost build && ls apps/selfhost/dist/do-export.mjs`
Expected: PASS, 3 tests; `apps/selfhost/dist/do-export.mjs` exists.

- [ ] **Step 5: Commit**

```bash
git add tools/scripts/do-export.ts apps/selfhost/test/do-export.test.ts
git commit -m "feat(scripts): do-export dumps a durable object's sqlite to ndjson"
```

---

### Task 12: `qj selfhost doctor`

**Files:**
- Modify: `crates/qj-cli/src/commands/selfhost.rs` (replace the Plan 06 stub; unit tests in the same file)
- Modify: `crates/qj-cli/tests/cli.rs` (owner Plan 06; seam named in index 1.3): delete the one test `selfhost_doctor_is_a_stub_until_plan_07`, which asserts exit code 2 and `not implemented` and can no longer pass. Nothing else in that file changes.
- Modify: `apps/selfhost/test/global-setup.ts` (build the CLI, provide `qjBin`)
- Test: `apps/selfhost/test/doctor.test.ts`

**Interfaces:**
- Consumes: the clap `Selfhost` variant and its call `commands::selfhost::run(args) -> anyhow::Result<()>` from Plan 06 (index 5.15). Keep the stub's `run` signature and argument type name exactly as Plan 06 wrote them (sync or async); only the body and the argument struct's fields change. `HealthzBody` JSON (index 5.12). `startTestServer` (Task 8).
- Produces:

```rust
// crates/qj-cli/src/commands/selfhost.rs
#[derive(clap::Subcommand)] pub enum SelfhostCommand { /// Check a running self-host stack
    Doctor(DoctorArgs) }
#[derive(clap::Args)] pub struct DoctorArgs {
    #[arg(long, env = "QJ_SELFHOST_URL", default_value = "http://localhost:8787")] pub url: String,
    #[arg(long, default_value_t = 0)] pub wait: u64,      // seconds to keep retrying until green
    #[arg(long)] pub json: bool,
}
pub struct Probe { pub worker: &'static str, pub status: Option<u16>, pub body: Option<serde_json::Value> }   // status None = unreachable
#[derive(Debug, PartialEq, serde::Serialize)] pub struct CheckLine { pub worker: String, pub check: String, pub status: String }
#[derive(Debug, PartialEq, serde::Serialize)] pub struct Report { pub ok: bool, pub checks: Vec<CheckLine> }
pub fn health_urls(base: &str) -> [(&'static str, String); 4];
pub fn evaluate(probes: &[Probe]) -> Report;
pub fn render(report: &Report) -> String;
```

Decisions:
- `health_urls` strips a trailing slash and returns, in this order, `web: <base>/healthz?deep=1`, `api: <base>/api/healthz?deep=1`, `rt: <base>/rt/healthz?deep=1`, `jobs: <base>/jobs/healthz?deep=1`. The front-door paths work in single-host and multi-host mode (Task 6 binds `API`, `RT`, `JOBS` on the web Worker in both), so the doctor needs only one reachable URL; inside the container that is the default.
- `evaluate` emits these lines in this order: `web http`, `api http`, `api postgres`, `api blobs`, `rt http`, `rt do`, `jobs http`, `jobs cron`. An `http` line is `ok` for status 200 with a JSON body, `unreachable` for `status: None`, otherwise the status code as text. A named check is the string at `body.checks.<name>` (`ok`, `fail`, `skip`), `missing` when the key is absent, `unknown` when there is no body. `Report.ok` is true only when all eight statuses are `ok`. These are the four checks of spec section 9: Postgres through the binding, a blob round trip, a writable Durable Object directory (the `do` check writes SQLite under `/data/do`), and the ticker.
- `render`: one line per check as `format!("{:<5} {:<9} {}", worker, check, status)`, then `doctor: ok` or `doctor: FAILED (<n> of 8)`. `--json` prints the `Report` as JSON instead.
- The command probes each URL with a 10 s timeout using `reqwest::Client::get(..).send()`, `.status()`, `.text()` and `serde_json::from_str` (no reqwest `json` feature needed). With `--wait N` it re-probes every 2 s until the report is ok or N seconds have passed. It prints the last report and calls `std::process::exit(1)` when not ok.

- [ ] **Step 1: Write the failing Rust unit tests** (inside `selfhost.rs`)

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ok(worker: &'static str, checks: serde_json::Value) -> Probe {
        Probe { worker, status: Some(200), body: Some(json!({ "version": "dev", "runtime": "selfhost", "checks": checks })) }
    }
    fn green() -> Vec<Probe> {
        vec![ ok("web", json!({ "postgres": "skip", "blobs": "skip", "queue": "skip" })),
              ok("api", json!({ "postgres": "ok", "blobs": "ok", "queue": "ok" })),
              ok("rt", json!({ "postgres": "skip", "blobs": "ok", "queue": "ok", "do": "ok" })),
              ok("jobs", json!({ "postgres": "ok", "blobs": "ok", "queue": "skip", "cron": "ok" })) ]
    }

    #[test] fn urls_use_the_front_door_paths() {
        let urls = health_urls("http://localhost:8787/");
        assert_eq!(urls[0], ("web", "http://localhost:8787/healthz?deep=1".to_string()));
        assert_eq!(urls[1], ("api", "http://localhost:8787/api/healthz?deep=1".to_string()));
        assert_eq!(urls[2], ("rt", "http://localhost:8787/rt/healthz?deep=1".to_string()));
        assert_eq!(urls[3], ("jobs", "http://localhost:8787/jobs/healthz?deep=1".to_string()));
    }

    #[test] fn all_green_renders_the_exact_table() {
        let report = evaluate(&green());
        assert!(report.ok);
        assert_eq!(render(&report), "web   http      ok\napi   http      ok\napi   postgres  ok\napi   blobs     ok\nrt    http      ok\nrt    do        ok\njobs  http      ok\njobs  cron      ok\ndoctor: ok\n");
    }

    #[test] fn a_stale_ticker_fails_the_doctor() {
        let mut probes = green();
        probes[3] = Probe { worker: "jobs", status: Some(503), body: Some(json!({ "checks": { "postgres": "ok", "cron": "fail" } })) };
        let report = evaluate(&probes);
        assert!(!report.ok);
        assert!(render(&report).contains("jobs  http      503\njobs  cron      fail\ndoctor: FAILED (2 of 8)\n"));
    }

    #[test] fn unreachable_and_missing_checks() {
        let mut probes = green();
        probes[1] = Probe { worker: "api", status: None, body: None };
        probes[2] = ok("rt", json!({ "blobs": "ok" }));
        let lines = evaluate(&probes).checks;
        let status = |w: &str, c: &str| lines.iter().find(|l| l.worker == w && l.check == c).unwrap().status.clone();
        assert_eq!((status("api", "http"), status("api", "postgres"), status("api", "blobs")), ("unreachable".into(), "unknown".into(), "unknown".into()));
        assert_eq!(status("rt", "do"), "missing");
    }
}
```

- [ ] **Step 2: Run them to verify they fail**

Run: `cargo test -p qj-cli selfhost`
Expected: FAIL to compile, `cannot find function health_urls` (and `evaluate`, `render`).

- [ ] **Step 3: Implement `selfhost.rs`** by the decisions above, and delete `selfhost_doctor_is_a_stub_until_plan_07` from `crates/qj-cli/tests/cli.rs` (it matches the `selfhost` test filter below and would fail against the real command). `SelfhostArgs { command: SelfhostCommand }` keeps its name and shape; only `SelfhostCommand::Doctor` changes from the stub's `Doctor { url: Option<String> }` to `Doctor(DoctorArgs)`. `serde_json` and `reqwest` are already dependencies of `qj-cli` (Plan 06 Task 13); if one is missing, add it as `workspace = true` to `crates/qj-cli/Cargo.toml` and report the edit (the file belongs to Plan 06).

- [ ] **Step 4: Run them to verify they pass**

Run: `cargo test -p qj-cli selfhost && cargo clippy -p qj-cli -- -D warnings`
Expected: `test result: ok. 4 passed`.

- [ ] **Step 5: Write the failing end-to-end test of the binary**

Extend `test/global-setup.ts`: run `cargo build --locked -p qj-cli` in the repo root and `project.provide("qjBin", join(repoRoot, "target/debug/qj"))`.

```ts
// apps/selfhost/test/doctor.test.ts
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { expect, inject, test } from "vitest";
import { startTestServer } from "./helpers";

const qj = (...args: string[]) => spawnSync(inject("qjBin"), ["selfhost", "doctor", ...args], { encoding: "utf8" });

test("green against a live stack, waiting for the first cron run", async () => {
  const s = await startTestServer();
  try {
    await s.server.trigger("*/5 * * * *");
    const run = qj("--url", s.base, "--wait", "30");
    expect(run.stdout).toBe("web   http      ok\napi   http      ok\napi   postgres  ok\napi   blobs     ok\nrt    http      ok\nrt    do        ok\njobs  http      ok\njobs  cron      ok\ndoctor: ok\n");
    expect(run.status).toBe(0);
    expect(JSON.parse(qj("--url", s.base, "--json").stdout)).toMatchObject({ ok: true, checks: expect.arrayContaining([{ worker: "rt", check: "do", status: "ok" }]) });
  } finally { await s.close(); }
});

test("red with exit code 1 when a check fails or nothing listens", async () => {
  const fake = createServer((req, res) => {
    const failing = req.url!.startsWith("/api/");
    res.writeHead(failing ? 503 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify({ version: "x", runtime: "selfhost", checks: { postgres: failing ? "fail" : "ok", blobs: "ok", queue: "ok", do: "ok", cron: "ok" } }));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => fake.once("listening", r));
  const run = qj("--url", `http://127.0.0.1:${(fake.address() as { port: number }).port}`);
  fake.close();
  expect(run.status).toBe(1);
  expect(run.stdout).toContain("api   http      503\napi   postgres  fail\n");
  expect(run.stdout).toContain("doctor: FAILED (2 of 8)\n");
  const down = qj("--url", "http://127.0.0.1:1");
  expect(down.status).toBe(1);
  expect(down.stdout).toContain("web   http      unreachable\n");
});
```

- [ ] **Step 6: Run it**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project int test/doctor.test.ts`
Expected: PASS, 2 tests (the binary already has the implementation from Step 3; if `qjBin` is not provided the test fails in `inject`, which is the failing state of this step).

- [ ] **Step 7: Commit**

```bash
git add crates/qj-cli/src/commands/selfhost.rs apps/selfhost/test/global-setup.ts apps/selfhost/test/doctor.test.ts
git commit -m "feat(cli): qj selfhost doctor"
```

---

### Task 13: Image, compose stack, Caddyfile, operator guide

**Files:**
- Create: `apps/selfhost/Dockerfile`, `apps/selfhost/Dockerfile.dockerignore`, `apps/selfhost/compose.yaml`, `apps/selfhost/Caddyfile`, `apps/selfhost/.env.example`
- Create: `docs/selfhost/README.md`
- Test: `apps/selfhost/test/deploy-files.test.ts`

**Interfaces:**
- Consumes: `OPERATOR_INPUTS` (Task 1); `dist/server.mjs`, `dist/migrate.mjs`, `dist/do-export.mjs`, `dist/ai-shim/index.js` (Tasks 8, 9, 11); `mailrelay` flags (Task 4); `qj` (Task 12); `dev/postgres/Dockerfile` (Plan 02); root scripts `selfhost:up` and `selfhost:down` (index 7).
- Produces: image layout `/app/dist/{server.mjs,migrate.mjs,do-export.mjs,ai-shim,web,api,rt,jobs}`, `/app/packages/db/{drizzle.config.ts,migrations}`, `/app/node_modules`, `/usr/local/bin/{qj,mailrelay}`; compose project name `quincejam` with services `quincejam`, `postgres`, `minio`, `migrate`, `mailrelay`, `caddy`, and `ollama` under profile `ollama`; volumes `qj-data`, `qj-postgres`, `qj-minio`, `qj-caddy-data`, `qj-caddy-config`, `qj-ollama`.

`apps/selfhost/Dockerfile`:

```dockerfile
# syntax=docker/dockerfile:1.7
FROM node:22-bookworm AS build
COPY --from=golang:1.26.12-bookworm /usr/local/go /usr/local/go
COPY --from=rust:1-bookworm /usr/local/cargo /usr/local/cargo
COPY --from=rust:1-bookworm /usr/local/rustup /usr/local/rustup
ENV CARGO_HOME=/usr/local/cargo RUSTUP_HOME=/usr/local/rustup \
    PATH=/usr/local/cargo/bin:/usr/local/go/bin:$PATH CI=1 TURBO_TELEMETRY_DISABLED=1
RUN rustup toolchain install stable --profile minimal --target wasm32-unknown-unknown && corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm turbo run build
RUN cargo build --release --locked -p qj-cli
ARG QJ_VERSION=dev
RUN cd go/mailrelay && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X main.version=${QJ_VERSION}" -o /out/bin/mailrelay .
RUN pnpm --filter @quincejam/selfhost --prod deploy --legacy /out/runtime
RUN mkdir -p /out/dist /out/db \
 && cp -R apps/selfhost/dist/. /out/dist/ \
 && cp -R apps/web/dist /out/dist/web && cp -R apps/api/dist /out/dist/api \
 && cp -R apps/rt/dist /out/dist/rt && cp -R apps/jobs/dist /out/dist/jobs \
 && cp packages/db/drizzle.config.ts /out/db/ && cp -R packages/db/migrations /out/db/migrations \
 && cp target/release/qj /out/bin/qj

FROM node:22-slim AS runtime
ARG QJ_VERSION=dev
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libssl3 tini \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /out/runtime/package.json ./package.json
COPY --from=build /out/runtime/node_modules ./node_modules
COPY --from=build /out/dist ./dist
COPY --from=build /out/db ./packages/db
COPY --from=build /out/bin/qj /out/bin/mailrelay /usr/local/bin/
ENV NODE_ENV=production QJ_VERSION=${QJ_VERSION} QJ_DIST_ROOT=/app/dist QJ_DATA_DIR=/data PORT=8787
RUN mkdir -p /data && chown node:node /data \
 && qj --version && mailrelay -version && node -e "require('miniflare'); require('workerd')" \
 && test -s /etc/ssl/certs/ca-certificates.crt
USER node
VOLUME /data
EXPOSE 8787
ENTRYPOINT ["tini", "--"]
CMD ["node", "/app/dist/server.mjs"]
```

Why each non-obvious line: `ca-certificates` because workerd reads the system trust store for outbound HTTPS (webhook deliveries, Nudge, an external S3); `libssl3` in case the CLI links native TLS; `tini` so `SIGTERM` reaches Node; the `RUN ... qj --version ...` line fails the build when a binary cannot load on the slim image; no `HEALTHCHECK` in the image because `migrate` and `mailrelay` run from the same image (health checks are per service in compose). The build is architecture-neutral (`pnpm install` picks the workerd binary of the build platform), so Plan 08 can build `linux/amd64,linux/arm64` with buildx. `Dockerfile.dockerignore`: `.git`, `**/node_modules`, `target`, `**/dist`, `**/.turbo`, `**/.wrangler`, `**/.env`, `**/.dev.vars`, `apps/selfhost/.data`.

`apps/selfhost/compose.yaml`:

```yaml
name: quincejam

x-app: &app
  image: ghcr.io/georgeipsum/quincejam:${QJ_IMAGE_TAG:-local}
  build:
    context: ../..
    dockerfile: apps/selfhost/Dockerfile
    args: { QJ_VERSION: "${QJ_IMAGE_TAG:-local}" }

x-database-url: &database-url "${DATABASE_URL:-postgres://qj:${POSTGRES_PASSWORD:-quincejam-dev-password}@postgres:5432/quincejam}"

services:
  postgres:
    image: ghcr.io/georgeipsum/quincejam-postgres:18
    build: ../../dev/postgres
    command: postgres -c shared_preload_libraries=pg_stat_statements
    environment:
      POSTGRES_USER: qj
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-quincejam-dev-password}
      POSTGRES_DB: quincejam
    volumes: ["qj-postgres:/var/lib/postgresql"]
    healthcheck: { test: ["CMD-SHELL", "pg_isready -U qj -d quincejam"], interval: 5s, timeout: 3s, retries: 20 }
    restart: unless-stopped

  minio:
    image: ${QJ_MINIO_IMAGE:-pgsty/minio:RELEASE.2026-08-04T00-00-00Z}
    command: server /data
    environment:
      MINIO_ROOT_USER: ${S3_ACCESS_KEY_ID:-quincejam}
      MINIO_ROOT_PASSWORD: ${S3_SECRET_ACCESS_KEY:-quincejam-dev-secret}
    volumes: ["qj-minio:/data"]
    restart: unless-stopped

  migrate:
    <<: *app
    command: ["node", "/app/dist/migrate.mjs"]
    environment: { DATABASE_URL: *database-url }
    depends_on: { postgres: { condition: service_healthy } }
    restart: "no"

  mailrelay:
    <<: *app
    command: ["mailrelay"]
    environment: { MAILRELAY_ADDR: ":8025", SMTP_URL: "${SMTP_URL:-}", SMTP_FROM: "${SMTP_FROM:-}" }
    healthcheck: { test: ["CMD", "mailrelay", "-healthcheck"], interval: 10s, timeout: 3s, retries: 6 }
    restart: unless-stopped

  quincejam:
    <<: *app
    environment:
      PUBLIC_URL: ${PUBLIC_URL:-http://localhost:8787}
      QJ_SINGLE_HOST: ${QJ_SINGLE_HOST:-true}
      DATABASE_URL: *database-url
      S3_ENDPOINT: ${S3_ENDPOINT:-http://minio:9000}
      S3_REGION: ${S3_REGION:-us-east-1}
      S3_BUCKET: ${S3_BUCKET:-qj-blobs}
      S3_ACCESS_KEY_ID: ${S3_ACCESS_KEY_ID:-quincejam}
      S3_SECRET_ACCESS_KEY: ${S3_SECRET_ACCESS_KEY:-quincejam-dev-secret}
      S3_PUBLIC_ENDPOINT: ${S3_PUBLIC_ENDPOINT:-}
      MESSENGER_DRIVER: ${MESSENGER_DRIVER:-}
      NUDGE_API_KEY: ${NUDGE_API_KEY:-}
      QJ_AI_DRIVER: ${QJ_AI_DRIVER:-}
      QJ_AI_BASE_URL: ${QJ_AI_BASE_URL:-}
      QJ_AI_API_KEY: ${QJ_AI_API_KEY:-}
      QJ_AI_MODEL: ${QJ_AI_MODEL:-}
      SELFHOST_PLAN: ${SELFHOST_PLAN:-}
      OTEL_EXPORTER_OTLP_ENDPOINT: ${OTEL_EXPORTER_OTLP_ENDPOINT:-}
    ports: ["127.0.0.1:${QJ_PORT:-8787}:8787"]
    volumes: ["qj-data:/data"]
    depends_on:
      migrate: { condition: service_completed_successfully }
      minio: { condition: service_started }
      mailrelay: { condition: service_started }
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
      interval: 5s
      timeout: 5s
      retries: 12
      start_period: 30s
    restart: unless-stopped

  caddy:
    image: caddy:2.11
    environment: { QJ_SITE_ADDRESS: "${QJ_SITE_ADDRESS:-:80}" }
    ports: ["${QJ_HTTP_PORT:-80}:80", "${QJ_HTTPS_PORT:-443}:443", "${QJ_HTTPS_PORT:-443}:443/udp"]
    volumes: ["./Caddyfile:/etc/caddy/Caddyfile:ro", "qj-caddy-data:/data", "qj-caddy-config:/config"]
    depends_on: [quincejam]
    restart: unless-stopped

  ollama:
    profiles: ["ollama"]
    image: ollama/ollama:0.40.26
    volumes: ["qj-ollama:/root/.ollama"]
    restart: unless-stopped

volumes: { qj-data: {}, qj-postgres: {}, qj-minio: {}, qj-caddy-data: {}, qj-caddy-config: {}, qj-ollama: {} }
```

`apps/selfhost/Caddyfile`:

```
{$QJ_SITE_ADDRESS::80} {
	encode zstd gzip

	# Miniflare's trigger endpoints must never be reachable from outside.
	@internal path /cdn-cgi/*
	respond @internal 404

	reverse_proxy quincejam:8787 {
		# Miniflare trusts this header; overwrite whatever the client sent.
		header_up CF-Connecting-IP {remote_host}
	}
}
```

`QJ_SITE_ADDRESS` is a Caddy site address list: the default `:80` serves plain HTTP with no certificate (local trial); `quince.example.com` gives single-host with ACME TLS; `app.example.com, api.example.com, rt.example.com` gives multi-host. Port 8787 is published on loopback only, so the internet reaches Miniflare through Caddy and cannot forge the client IP.

`apps/selfhost/.env.example`: every `OPERATOR_INPUTS` name plus `QJ_AI_MODEL`, `SMTP_FROM`, `POSTGRES_PASSWORD`, `QJ_SITE_ADDRESS`, `QJ_HTTP_PORT`, `QJ_HTTPS_PORT`, `QJ_PORT`, `QJ_IMAGE_TAG`, `QJ_MINIO_IMAGE`, each commented out with its default and one line of explanation, grouped as URL and mode, database, object store, mail, AI, plan, proxy.

`docs/selfhost/README.md` sections, each with the commands or values an operator types: Quick start (`docker compose -f apps/selfhost/compose.yaml up -d`, open `http://localhost:8787/login`, `docker compose logs quincejam | grep messenger.console`); What runs (the seven services, what is in the image, that it is Miniflare on workerd and not a hardened multi-tenant sandbox); Configuration (a table of every variable in `.env.example`); Single host and multi host (the URL derivation of index 4.8, the three DNS names, `QJ_SITE_ADDRESS` examples); Change these before exposing it (`POSTGRES_PASSWORD`, `S3_SECRET_ACCESS_KEY`, back up `secrets.json`); Using your own reverse proxy (forward the Host header, set `CF-Connecting-IP` from the peer address, block `/cdn-cgi/*`, keep 8787 private); Mail (`console`, `smtp-relay` with `SMTP_URL` forms `smtp://` and `smtps://`, `nudge`); AI (`none` by default, `--profile ollama` with `QJ_AI_DRIVER=ai-shim` and `QJ_AI_MODEL`, any OpenAI-compatible `QJ_AI_BASE_URL`); External Postgres and S3 (needs `pg_partman`, `vector`, `pg_stat_statements`; any S3-compatible store; MinIO image note); Doctor (`docker compose exec quincejam qj selfhost doctor`, what each line means); Limits (single process and single node, no horizontal scaling of board rooms, workerd's S3-coordinated cluster mode as a future path, the 2-second unflushed tail, queue messages and rate-limit counters live in memory and are lost on restart); Upgrading (the image pins Miniflare and workerd; within a major just pull; across a major run `node /app/dist/do-export.mjs --class BoardRoom --all --out /data/boardrooms.ndjson` on the old image first, then set `QJ_ALLOW_LAYOUT_CHANGE=1` once); Backups (link to `backup.md`).

- [ ] **Step 1: Write the failing test**

```ts
// apps/selfhost/test/deploy-files.test.ts
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, inject, test } from "vitest";
import { OPERATOR_INPUTS } from "../src/config";

const dir = join(inject("repoRoot"), "apps/selfhost");
const read = (p: string) => readFileSync(join(inject("repoRoot"), p), "utf8");
const composeConfig = (env: Record<string, string> = {}, ...args: string[]) =>
  JSON.parse(execFileSync("docker", ["compose", "--env-file", "/dev/null", "-f", join(dir, "compose.yaml"), ...args, "config", "--format", "json"],
    { encoding: "utf8", env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env } }));
const caddyAdapt = (site?: string) =>
  JSON.parse(execFileSync("docker", ["run", "--rm", "-v", `${join(dir, "Caddyfile")}:/etc/caddy/Caddyfile:ro`,
    ...(site ? ["-e", `QJ_SITE_ADDRESS=${site}`] : []), "caddy:2.11", "caddy", "adapt", "--config", "/etc/caddy/Caddyfile"], { encoding: "utf8" }));

test("compose services, ordering, volumes and defaults", () => {
  const c = composeConfig();
  expect(c.name).toBe("quincejam");
  expect(Object.keys(c.services).sort()).toEqual(["caddy", "mailrelay", "migrate", "minio", "postgres", "quincejam"]);
  expect(Object.keys(composeConfig({}, "--profile", "ollama").services)).toContain("ollama");
  const q = c.services.quincejam;
  expect(q.image).toBe("ghcr.io/georgeipsum/quincejam:local");
  expect(q.depends_on.migrate.condition).toBe("service_completed_successfully");
  expect(q.ports).toEqual([expect.objectContaining({ target: 8787, published: "8787", host_ip: "127.0.0.1" })]);
  expect(q.volumes).toEqual([expect.objectContaining({ source: "qj-data", target: "/data" })]);
  expect(q.environment).toMatchObject({ PUBLIC_URL: "http://localhost:8787", QJ_SINGLE_HOST: "true", S3_ENDPOINT: "http://minio:9000", S3_BUCKET: "qj-blobs",
    DATABASE_URL: "postgres://qj:quincejam-dev-password@postgres:5432/quincejam", MESSENGER_DRIVER: "", QJ_AI_DRIVER: "" });
  expect(c.services.migrate.command).toEqual(["node", "/app/dist/migrate.mjs"]);
  expect(c.services.migrate.depends_on.postgres.condition).toBe("service_healthy");
  expect(c.services.migrate.environment.DATABASE_URL).toBe(q.environment.DATABASE_URL);
  expect(c.services.mailrelay.command).toEqual(["mailrelay"]);
  expect(c.services.postgres.image).toBe("ghcr.io/georgeipsum/quincejam-postgres:18");
  expect(c.services.postgres.volumes).toEqual([expect.objectContaining({ source: "qj-postgres", target: "/var/lib/postgresql" })]);
  expect(c.services.postgres.command).toEqual(["postgres", "-c", "shared_preload_libraries=pg_stat_statements"]);
  expect(c.services.minio.ports).toBeUndefined();                         // the object store is not published
  expect(c.services.caddy.image).toBe("caddy:2.11");
});

test("a POSTGRES_PASSWORD from .env reaches both the database and the URL", () => {
  const c = composeConfig({ POSTGRES_PASSWORD: "s3cret" });
  expect(c.services.postgres.environment.POSTGRES_PASSWORD).toBe("s3cret");
  expect(c.services.quincejam.environment.DATABASE_URL).toBe("postgres://qj:s3cret@postgres:5432/quincejam");
});

test("Caddy proxies to Miniflare, sets the client IP, and hides /cdn-cgi", () => {
  const text = JSON.stringify(caddyAdapt());
  const server = Object.values(caddyAdapt().apps.http.servers)[0] as any;
  expect(server.listen).toEqual([":80"]);
  expect(text).toContain('"dial":"quincejam:8787"');
  expect(text).toMatch(/"cf-connecting-ip":\["\{http\.request\.remote\.host\}"\]/i);
  expect(text).toMatch(/"path":\["\/cdn-cgi\/\*"\]/);
  expect(text).toContain('"handler":"static_response"');
  expect(text).toContain('"status_code":404');
  const multi = JSON.stringify(caddyAdapt("app.example.com, api.example.com, rt.example.com"));
  for (const host of ["app.example.com", "api.example.com", "rt.example.com"]) expect(multi).toContain(`"${host}"`);
  expect((Object.values(caddyAdapt("quince.example.com").apps.http.servers)[0] as any).listen).toEqual([":443"]);
});

test("the image is node:22-slim, unprivileged, and pins the runtime through the catalog", () => {
  const dockerfile = read("apps/selfhost/Dockerfile");
  expect(dockerfile).toMatch(/^FROM node:22-slim AS runtime$/m);
  expect(dockerfile).toMatch(/^USER node$/m);
  expect(dockerfile).toContain("pnpm turbo run build");
  expect(dockerfile).toContain("golang:1.26.12-bookworm");
  for (const app of ["web", "api", "rt", "jobs"]) expect(dockerfile).toContain(`cp -R apps/${app}/dist /out/dist/${app}`);   // bundles are copied, never rebuilt
  const pkg = JSON.parse(read("apps/selfhost/package.json"));
  expect(pkg.dependencies).toMatchObject({ miniflare: "catalog:", workerd: "catalog:" });
  expect(Object.keys(pkg.dependencies).sort()).toEqual(["drizzle-kit", "drizzle-orm", "miniflare", "postgres", "workerd"]);
  const catalog = read("pnpm-workspace.yaml");
  expect(catalog).toMatch(/^\s+miniflare: 4\.20260730\.0$/m);
  expect(catalog).toMatch(/^\s+workerd: 1\.20260730\.1$/m);
});

test("every operator input is documented", () => {
  const example = read("apps/selfhost/.env.example");
  const guide = read("docs/selfhost/README.md");
  for (const name of [...OPERATOR_INPUTS, "QJ_AI_MODEL", "SMTP_FROM", "POSTGRES_PASSWORD", "QJ_SITE_ADDRESS"]) {
    expect(example, `.env.example lacks ${name}`).toMatch(new RegExp(`^#? ?${name}=`, "m"));
    expect(guide, `README lacks ${name}`).toContain(`\`${name}\``);
  }
  for (const phrase of ["single process", "QJ_ALLOW_LAYOUT_CHANGE", "do-export", "CF-Connecting-IP", "/cdn-cgi/", "lost on restart", "secrets.json"]) {
    expect(guide).toContain(phrase);
  }
  expect(guide).not.toContain("\u2014");
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project int test/deploy-files.test.ts`
Expected: FAIL, `compose.yaml` not found.

- [ ] **Step 3: Write the five deployment files and `docs/selfhost/README.md`** exactly as given above.

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project int test/deploy-files.test.ts`
Expected: PASS, 5 tests.

- [ ] **Step 5: Build the image**

Run: `docker compose -f apps/selfhost/compose.yaml build quincejam postgres`
Expected: exit 0; the runtime stage log shows `qj <version>` and `mailrelay local`.

Run: `docker run --rm ghcr.io/georgeipsum/quincejam:local sh -c 'id -un; node --version; ls /app/dist; ls /app/packages/db; node -p "require(\"miniflare/package.json\").version + \" \" + require(\"workerd/package.json\").version"'`
Expected: `node`, a `v22.` version, a listing with `ai-shim api do-export.mjs jobs migrate.mjs rt server.mjs web`, a listing with `drizzle.config.ts migrations`, and `4.20260730.0 1.20260730.1`.

- [ ] **Step 6: Commit**

```bash
git add apps/selfhost/Dockerfile apps/selfhost/Dockerfile.dockerignore apps/selfhost/compose.yaml apps/selfhost/Caddyfile apps/selfhost/.env.example apps/selfhost/test/deploy-files.test.ts docs/selfhost/README.md
git commit -m "feat(selfhost): image, compose stack, caddyfile and operator guide"
```

---

### Task 14: Backup and restore

**Files:**
- Create: `apps/selfhost/scripts/backup.sh`
- Create: `docs/selfhost/backup.md`
- Test: `apps/selfhost/test/backup.test.ts`

**Interfaces:**
- Consumes: the compose project of Task 13 (project name `quincejam`, volume `qj-data`, services `postgres`, `minio`, `quincejam`).
- Produces: `apps/selfhost/scripts/backup.sh <output-dir>`, which writes `<output-dir>/postgres.dump` (`pg_dump -Fc`), `<output-dir>/blobs/` (a mirror of the bucket) and `<output-dir>/data.tar.gz` (the `/data` volume: `secrets.json`, `runtime.json`, `do/`).

The script, in this order (the order is the consistency argument: snapshot objects are immutable and keyed by sequence, so a database dump taken first never points at an object the later bucket mirror lacks):

```bash
#!/usr/bin/env bash
set -euo pipefail
out="${1:?usage: backup.sh <output-dir>}"
compose=(docker compose -f "$(dirname "$0")/../compose.yaml")
mkdir -p "$out/blobs"
out="$(cd "$out" && pwd)"
"${compose[@]}" exec -T postgres pg_dump -U qj -Fc quincejam > "$out/postgres.dump"
docker run --rm --network quincejam_default -v "$out/blobs:/backup" \
  -e RCLONE_S3_PROVIDER=Minio -e RCLONE_S3_ENDPOINT="${S3_ENDPOINT:-http://minio:9000}" \
  -e RCLONE_S3_ACCESS_KEY_ID="${S3_ACCESS_KEY_ID:-quincejam}" -e RCLONE_S3_SECRET_ACCESS_KEY="${S3_SECRET_ACCESS_KEY:-quincejam-dev-secret}" \
  rclone/rclone:1 sync ":s3:${S3_BUCKET:-qj-blobs}" /backup
"${compose[@]}" stop quincejam
docker run --rm -v quincejam_qj-data:/data:ro -v "$out:/backup" alpine:3 tar czf /backup/data.tar.gz -C /data .
"${compose[@]}" start quincejam
echo "backup written to $out"
```

`quincejam` is stopped for the tar (seconds of downtime) because SQLite files copied while workerd writes them can be torn. `docs/selfhost/backup.md` sections: What to back up and why (Postgres is the system of record for metadata; the bucket holds snapshots; `/data` holds the latest board state, the strict counters and `secrets.json`, without which every session and ticket is invalid); Run a backup (the script, the three artifacts, a cron example); Restore (with the stack down: `docker compose up -d postgres minio`; `pg_restore -U qj -d quincejam --clean --if-exists < postgres.dump` through `docker compose exec -T postgres`; `rclone sync /backup ":s3:qj-blobs"` with the same variables; untar `data.tar.gz` into the `quincejam_qj-data` volume with an `alpine:3` container; `docker compose up -d`; `qj selfhost doctor`); What is lost (edits after the backup; if `/data` is lost but Postgres and the bucket survive, each board reloads from its last snapshot object and users sign in again with new secrets); Exporting one object (`do-export`); External Postgres or S3 (use the provider's backups for those parts).

- [ ] **Step 1: Write the failing test**

```ts
// apps/selfhost/test/backup.test.ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, inject, test } from "vitest";

const read = (p: string) => readFileSync(join(inject("repoRoot"), p), "utf8");

test("the backup script covers the three stores in the consistent order", () => {
  const sh = read("apps/selfhost/scripts/backup.sh");
  const order = ["pg_dump -U qj -Fc quincejam", "rclone/rclone:1 sync", "stop quincejam", "tar czf /backup/data.tar.gz -C /data .", "start quincejam"].map((s) => sh.indexOf(s));
  expect(order.every((i) => i >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  expect(sh).toContain("set -euo pipefail");
  expect(sh).toContain("quincejam_qj-data:/data:ro");
});

test("the guide documents backup and restore for each store", () => {
  const doc = read("docs/selfhost/backup.md");
  for (const phrase of ["pg_dump", "pg_restore", "rclone", "data.tar.gz", "secrets.json", "do-export", "qj selfhost doctor", "last snapshot"]) expect(doc).toContain(phrase);
  expect(doc).not.toContain("\u2014");
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project int test/backup.test.ts`
Expected: FAIL, `backup.sh` not found.

- [ ] **Step 3: Write `backup.sh` (mode 0755) and `docs/selfhost/backup.md`** as specified above.

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm --filter @quincejam/selfhost exec vitest run --project int test/backup.test.ts && bash -n apps/selfhost/scripts/backup.sh`
Expected: PASS, 2 tests; `bash -n` prints nothing. The script is exercised against a live stack in Task 15.

- [ ] **Step 5: Commit**

```bash
git add apps/selfhost/scripts/backup.sh apps/selfhost/test/backup.test.ts docs/selfhost/backup.md
git commit -m "docs(selfhost): backup and restore"
```

---

### Task 15: End-to-end verification of the Done criterion

**Files:**
- Create: `apps/selfhost/test/smoke.ts`, `apps/selfhost/test/compose.smoke.yaml`

**Interfaces:**
- Consumes: `runFoundationFlow`, `readBoardText`, `findMagicLink` (Task 10); the compose stack (Task 13); `qj` in the image (Task 12); `backup.sh` (Task 14).
- Produces: `pnpm --filter @quincejam/selfhost smoke` (first run) and `pnpm --filter @quincejam/selfhost smoke --resume` (after a restart), which Plan 08's `selfhost-image.yml` calls.

`test/compose.smoke.yaml` adds one thing to the stack: `services: { minio: { ports: ["127.0.0.1:59001:9000"] } }`, so the smoke can look into the bucket from the host.

`test/smoke.ts` (prints `smoke: <step> ok` per step and `smoke: PASS` at the end; any failure prints `smoke: FAIL <step>: <reason>` and exits 1). Environment: `QJ_SMOKE_URL` (default `http://localhost:8787`), S3 variables default to the compose defaults with endpoint `http://127.0.0.1:59001`. The compose command it shells out to is `docker compose -f apps/selfhost/compose.yaml -f apps/selfhost/test/compose.smoke.yaml`.
- First run: `runFoundationFlow` with `readMagicLink` reading `<compose> logs --no-color --no-log-prefix quincejam` through `findMagicLink`; then `<compose> exec -T -e QJ_API_URL=http://localhost:8787/api -e QJ_TOKEN=<apiKey> quincejam qj boards list` must exit 0 and print the title `smoke` (step `cli`); then it writes `apps/selfhost/.data/smoke-state.json` with `{ boardId, apiKey, textLength, snapshotSeq, secretsCreatedAt }`, where `secretsCreatedAt` is `created_at` from `<compose> exec -T quincejam cat /data/secrets.json`.
- `--resume`: reads the state file; `GET /api/v1/boards/<boardId>` with the API key is 200 with `snapshot_seq >= snapshotSeq` (step `board`); `readBoardText` equals `textLength` (step `state`); `created_at` in `/data/secrets.json` equals `secretsCreatedAt` (step `secrets`).

- [ ] **Step 1: Write `test/smoke.ts` and `test/compose.smoke.yaml`** as specified, then check the failing state:

Run: `QJ_SMOKE_URL=http://127.0.0.1:1 pnpm --filter @quincejam/selfhost smoke; echo "exit=$?"`
Expected: `smoke: FAIL login.request: ...` and `exit=1`.

- [ ] **Step 2: Run the whole test suite**

Run: `pnpm db:up && pnpm turbo run lint check test build --filter=@quincejam/selfhost... --filter=@quincejam/adapters && (cd go/mailrelay && go test ./...) && cargo test -p qj-cli`
Expected: every task green; `@quincejam/selfhost:test` reports both the `unit` and the `int` project passing.

- [ ] **Step 3: Start the stack from nothing**

```bash
C="docker compose -f apps/selfhost/compose.yaml -f apps/selfhost/test/compose.smoke.yaml"
$C down -v --remove-orphans
$C up --build -d --wait
$C ps -a --format '{{.Service}} {{.State}} {{.ExitCode}}' | sort
```

Expected (first-time build takes several minutes):

```
caddy running 0
mailrelay running 0
migrate exited 0
minio running 0
postgres running 0
quincejam running 0
```

- [ ] **Step 4: First boot evidence in the container log**

Run: `$C logs --no-log-prefix migrate | grep -c '"msg":"selfhost.migrated"'`
Expected: `1`

Run: `$C logs --no-log-prefix quincejam | grep -E '"msg":"selfhost\.(secrets_created|ready|hint)"' | sed -E 's/.*"msg":"([^"]+)".*/\1/'`
Expected:

```
selfhost.secrets_created
selfhost.ready
selfhost.hint
```

Run: `$C exec -T quincejam sh -c 'stat -c "%a %U" /data/secrets.json; ls /data'`
Expected: `600 node`, then a listing that contains `do`, `runtime.json`, `secrets.json`.

- [ ] **Step 5: Doctor green**

Run: `$C exec -T quincejam qj selfhost doctor --wait 120; echo "exit=$?"`
Expected:

```
web   http      ok
api   http      ok
api   postgres  ok
api   blobs     ok
rt    http      ok
rt    do        ok
jobs  http      ok
jobs  cron      ok
doctor: ok
exit=0
```

- [ ] **Step 6: Console magic-link login, board create, WS exchange, snapshot in MinIO, CLI**

Run: `pnpm --filter @quincejam/selfhost smoke`
Expected:

```
smoke: login.request ok
smoke: login.link ok
smoke: login.verify ok
smoke: me ok
smoke: entitlements ok
smoke: board.create ok
smoke: ticket ok
smoke: ws.hello ok
smoke: ws.exchange ok
smoke: snapshot ok
smoke: blob ok
smoke: late-join ok
smoke: api-key ok
smoke: cli ok
smoke: PASS
```

Run: `$C logs --no-log-prefix quincejam | grep -c '"msg":"messenger.console"'`
Expected: a count of at least `1` (the first magic link was printed to the container log).

The spec's Done sentence ends with "the generated SDKs and CLI can list boards", and it names the self-host stack. The `cli` step above covered the CLI; run the four SDK examples of Plan 06 against the same stack with the API key the smoke minted:

```bash
export QJ_API_URL=http://localhost:8787/api QJ_TOKEN=$(jq -r .apiKey apps/selfhost/.data/smoke-state.json)
BOARD=$(jq -r .boardId apps/selfhost/.data/smoke-state.json)
pnpm --silent --filter @quincejam/sdk exec tsx examples/list-boards.ts | grep -c "^$BOARD"
(cd go/sdk && go run ./examples/list-boards) | grep -c "^$BOARD"
cargo run -q -p qj-sdk --example list_boards | grep -c "^$BOARD"
uv run --directory sdks/python python examples/list_boards.py | grep -c "^$BOARD"
```

Expected: `1` four times (each SDK prints the board id, a tab and the title `smoke` for the board the smoke created). A failure here is a defect in that SDK's task in Plan 06, not in this plan.

- [ ] **Step 7: The proxy path, the blocked trigger path, and the client IP header**

Run: `curl -s -o /dev/null -w '%{http_code}\n' http://localhost/healthz; curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: jobs.qj.internal' 'http://localhost/cdn-cgi/handler/scheduled?cron=x'; curl -s http://localhost/.well-known/quincejam.json`
Expected: `200`, then `404`, then JSON with `"runtime":"selfhost"` and `"api_url":"http://localhost:8787/api"`.

- [ ] **Step 8: State survives a restart, and shutdown is clean**

```bash
$C stop quincejam
docker inspect -f '{{.State.ExitCode}}' "$($C ps -aq quincejam)"
$C start quincejam
$C exec -T quincejam qj selfhost doctor --wait 120 > /dev/null && pnpm --filter @quincejam/selfhost smoke --resume
```

Expected: `0` (SIGTERM handled, not killed), then:

```
smoke: board ok
smoke: state ok
smoke: secrets ok
smoke: PASS
```

- [ ] **Step 9: Backup produces the three artifacts**

Run: `bash apps/selfhost/scripts/backup.sh /tmp/qj-backup && ls /tmp/qj-backup && tar tzf /tmp/qj-backup/data.tar.gz | grep -c -E '^\./(secrets\.json|runtime\.json)$' && find /tmp/qj-backup/blobs -name '*.loro' | grep -c 'snap/'`
Expected: `backup written to /tmp/qj-backup`; a listing with `blobs`, `data.tar.gz`, `postgres.dump`; `2`; a count of at least `1`.

Run: `$C exec -T postgres pg_restore --list < /tmp/qj-backup/postgres.dump | grep -c 'TABLE DATA public boards'`
Expected: `1`

- [ ] **Step 10: Tear down and commit**

```bash
$C down -v
rm -rf /tmp/qj-backup apps/selfhost/.data
git add apps/selfhost/test/smoke.ts apps/selfhost/test/compose.smoke.yaml
git commit -m "test(selfhost): compose smoke for the foundation done criterion"
```

Done for Plan 07 means Steps 3 to 9 produced the expected output on a machine that had none of the images or volumes before Step 3.
