# Foundation 08: CI/CD and Observability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A push to `main` migrates and deploys staging and a smoke suite (healthz, loadgen, Playwright magic-link login) proves it; a `v*` tag releases production and the self-host image; Sentry, OTLP, metrics and request-id propagation are wired and verified; the five open items of spec section 17 are closed with recorded probe results.

**Architecture:** Five GitHub workflows share one composite setup action. Anything with logic (lifecycle rule, size gate, seed, rollout, smoke, probes) is a typed script with unit tests, so YAML only sequences commands; the workflows themselves are tested by parsing the YAML and asserting the spec's exact values. The three spec-named scripts live in `tools/scripts`; everything else operational lives in one new workspace member, `tools/ops` (`@quincejam/ops`). Observability work is two files in `@quincejam/log` (`sentry.ts`, `otel.ts`) plus verification of call sites that Plans 03 to 05 already wrote.

**Tech Stack:** GitHub Actions, wrangler 4.116.0, `cloudflare/wrangler-action@v4`, Turborepo 2.11.17 with the self-hosted remote cache, Neon branch actions, vitest 4.1.12, `@cloudflare/vitest-pool-workers` 0.19.1, `@playwright/test` 1.66.1, `@sentry/cloudflare` 11.29.0, `loro-crdt` 1.17.1, Docker buildx, Go 1.26.12 (`go/loadgen`), Rust stable (`qj` release binaries).

**Spec:** `/Users/g1n/lib/QuinceJam/docs/superpowers/specs/2026-10-31-foundation-design.md` (sections 11, 12, 15, 17, and the `docs/adr` line of section 3) and the shared contract `/Users/g1n/lib/QuinceJam/docs/superpowers/plans/2026-12-25-foundation-00-index.md` (binding; called "the contract" below).

## Plan order and stubs

Plans 01 to 07 land first (contract 1.1). Per contract 1.2 this plan stubs nothing: it consumes `go/loadgen` flags (06), `/internal/outbox` and `/healthz?deep=1` (03, 04, 05), `metric()` call sites (03, 04, 05), `tools/gen/check-drift.sh` (06), and the compose stack with its own smoke command `pnpm --filter @quincejam/selfhost smoke` (07; this plan sequences that command in `selfhost-image.yml` and does not reimplement the self-host flow). Every workflow is written in full and each step that needs a secret is skipped while that secret is empty, so the workflows are green before the Cloudflare and Neon accounts are provisioned.

One exception to the order, allowed and recommended: Tasks 1 to 5 (the section 17 probes) import nothing from Plans 03 to 07. They need only Plan 01 (workspace, catalog) and a Postgres on `127.0.0.1:54329` (`pnpm db:up` from Plan 02, or `docker run -p 54329:5432 -e POSTGRES_USER=qj -e POSTGRES_PASSWORD=qj postgres:18`). Run them as soon as Plan 01 merges, because a failed probe changes Plan 03 (TURN route, Nudge driver), Plan 04 (Hyperdrive in the meter flush) or Plan 07 (Miniflare `hyperdrives`). Tasks 6 onward need Plans 01 to 07.

Plan 01 wrote a minimal `ci.yml`; Task 16 replaces it.

## Global Constraints

- Toolchain: Node 22.24.0 (`.node-version`), pnpm 10.34.10 (`packageManager`), Go 1.26.12 (`go.work`; index D25), Rust stable with target `wasm32-unknown-unknown`, Turborepo 2.11.17, wrangler 4.116.0 (spec floor: at or above 4.107, the first release with `exports`).
- No dependency version is typed by hand. Every npm dependency is `"catalog:"`; this plan appends exactly one catalog entry, `jsonc-parser: 3.3.1`.
- File ownership (contract 1.3): this plan owns `.github/workflows/**`, `tools/scripts/{check-do-lifecycle,size-report,seed-plans}.ts`, `docs/adr/**`, `docs/runbooks/**`. It may extend `packages/log/src/sentry.ts` and add `packages/log/src/otel.ts`. It never edits another plan's file except at the seams named in Part B's preamble and in Tasks 10, 11, 12 and 21, each of which is a one-line or one-block addition.
- `qj-rt` is always deployed with plain `wrangler deploy`. It never uses `wrangler versions upload` or a percentage split. That is this plan's rule, not a hard platform limit (wrangler 4.116.0 source, checked 2026-12-25): declarative DO `exports` are reconciled only when a version is deployed, so an uploaded version whose binding names a class that is not provisioned yet is rejected ("A Durable Object binding references a class declared in `exports` but not yet provisioned"), and every version in a percentage-split deployment must declare identical `exports`; a version that changes them has to go out at 100% first. `qj-api` and `qj-web` use versions.
- `migrations` arrays are never used. Renames use `state: "renamed"`; `deleted` tombstones destroy data and are gated by CI plus production approval.
- Migrations run with `drizzle-kit migrate` against a direct Neon URL in `DATABASE_URL`, never through Hyperdrive.
- Resource names, verbatim: Hyperdrive `qj-pg-production`, `qj-pg-production-nocache`, `qj-pg-staging`, `qj-pg-staging-nocache`; R2 `qj-blobs`, `qj-blobs-staging`, `qj-turbo-cache`; Queues `qj-events`, `qj-webhooks`, `qj-dlq` plus `-staging`; Analytics Engine `qj_metrics`, `qj_metrics_staging`; hosts `quincejam.com`, `api.quincejam.com`, `rt.quincejam.com`, `cache.quincejam.com`, `staging.quincejam.com`, `api.staging.quincejam.com`, `rt.staging.quincejam.com`; image `ghcr.io/georgeipsum/quincejam:<tag>`.
- Secrets per env via `wrangler secret put`: `BETTER_AUTH_SECRET`, `TICKET_SECRET`, `TICKET_SECRET_PREV`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_SECRET`, `NUDGE_API_KEY`, `TURN_API_TOKEN`, `SENTRY_DSN` (optional). `INTERNAL_TOKEN` and `QJ_OUTBOX` exist on staging and development only and are never set in production.
- Remote cache: `TURBO_API=https://cache.quincejam.com`, `TURBO_TEAM=quincejam`, `TURBO_TOKEN`.
- No secret, connection string or API key is ever echoed to a log or written into a PR comment.
- Observability `head_sampling_rate` is 1 on staging and 0.1 on production. Request id header is `X-QJ-Request-Id`.
- Conventional Commits with the package as scope. No em dashes in docs or comments. ESM, TypeScript strict, Biome formatting (contract 2.3).
- Workflow security baseline, added on 2026-12-25 after this plan was written. Where the tasks below differ from it, the baseline wins. The `ci.yml` that Task 16 writes extends the hardened one and keeps all of it: top-level `permissions: { contents: read }`, with a wider scope only on the job that needs it and with the reason as a comment; `persist-credentials: false` on every checkout; on every job a `name:` equal to its id and a `timeout-minutes`; the jobs `deps`, `workflows` and `secrets` with their steps, next to `verify` (the four names are status checks); no `${{ }}` expression inside a `run:` block; every downloaded tool at a pinned version with a SHA-256 check; every service or container image pinned by digest. Every `uses:` in every workflow is a full release tag (`actions/checkout@v7.0.1`), not the major tags, `@stable` or `@release/v1` that the action list of this plan names, and is locked in `.github/workflows/actions.lock` by running `gh actions-lock`, never by hand. A local composite action (`./.github/actions/setup`) is not covered by the lockfile unless it is referenced in the `$/` form (see `--migrate-local-actions` and `--ignore-local-actions` in `gh actions-lock --help`): settle that in Task 16 before writing it. Every workflow this plan adds passes `actionlint`, `zizmor --persona pedantic` and `gh actions-lock --verify --fail-on-warning`; an ignore in `.github/zizmor.yml` carries its reason. `packages/config/test/ci.test.ts` pins these properties: extend it, do not delete it. See "Dependencies and supply chain" in `CONTRIBUTING.md`.
- Secrets in workflows, part of the same baseline (added on 2026-12-25 by the security review). It overrides the shared rules and Task 16 below wherever they differ:
  - No secret at workflow level in any workflow, and none at job level. A secret is mapped into the `env` of the one step that uses it, so that no third-party action, install script or other step of the job can read it. `ci.yml` holds no `secrets.` reference outside such a step, and `ci.test.ts` is narrowed from "no `secrets.` anywhere" to exactly that, not deleted.
  - A step that holds a secret runs no code from a pull request: no `pnpm install`, build or test of the checked-out tree in that step.
  - `TURBO_TOKEN`: workflow-level `env` holds `TURBO_API` and `TURBO_TEAM` only. The token is step-level, and jobs that run on `pull_request` get no token that can write to the remote cache (a read-only token if `qj-cache` issues one, otherwise none), because the deploy workflows later read that cache. Only runs on `main` write to it.
  - The empty-secret guard is not a job-level `env`. A first step maps the secret into its own `env`, writes `present=true` or `present=false` to `$GITHUB_OUTPUT`, and the dependent steps test `steps.<id>.outputs.present == 'true'`.
  - `permissions`: the top level stays `contents: read`. The `preview` job is the one job of `ci.yml` that may widen it, to `contents: read` plus `pull-requests: write`, each with its reason as a comment. `ci.test.ts` asserts today that no job sets `permissions`; narrow that assertion to name this job and exactly these two scopes, and keep it for every other job.
  - `github.event.number`, `github.sha`, `github.base_ref`, `github.event.before` and every other expression reach a script through the step's `env` (`PR_NUMBER: ${{ github.event.number }}`, then `"$PR_NUMBER"` in the script). The `run:` commands in the Task 16 table are written with inline expressions; write them this way instead.
  - Every job of `ci.yml` is a required status check and every third-party action needs an allowlist pattern. `docs/repository-settings.md` (items B1 and B2) lists both and `packages/config/test/policy.test.ts` fails until that file names the new jobs and actions. Update it in the same change, and tell the owner to repeat the two write commands before the workflows are merged.
  - Toolchains come from the files that pin them: `go-version-file: go.work` (Go 1.26.12, index D25), and `rustup toolchain install` with no argument, which reads the exact release in `rust-toolchain.toml`. `dtolnay/rust-toolchain@stable` would install another compiler than the one the repository pins; do not use it.
  - The `verify` job keeps the three wasm tool steps (`wasm-pack`, `wasm-bindgen`, `wasm-opt`, each a release archive with a SHA-256) and the step that fails when `wasm-pack` downloaded a tool. `pnpm install` no longer provides `wasm-pack`. A composite action that sets up the toolchains must include them, and every other workflow that builds `packages/doc-engine-wasm` (deploy, release, the image) needs the same steps.
  - The `deps` job keeps `pnpm audit --audit-level high` (all dependencies), `pnpm dedupe --check`, the Go loops that stop on a failing `go list`, `cargo deny --locked check advisories sources`, and `if: ${{ !cancelled() }}` on every check.
  - Every image in a Dockerfile or compose file carries a tag and a sha256 digest (`policy.test.ts`).
  - When `pnpm gen:check` joins the `verify` job, shorten the generators item of `.github/PULL_REQUEST_TEMPLATE.md`, which says today that CI does not check generated files.
  - Workflows that deploy or publish (the deploy, release, image and SDK workflows of this plan), in addition to everything above:
    - Top-level `permissions: {}`. Each job lists its own scopes, and each write scope has its reason as a trailing comment.
    - Every job that deploys or publishes names an `environment`, and the environment exists with its protection before the workflow is merged (`docs/repository-settings.md`, gate C).
    - A job that a tag starts checks out with `fetch-depth: 0` and runs `git merge-base --is-ancestor "$GITHUB_SHA" origin/main` before any login, deploy or publish, so that a tag on a commit outside `main` publishes nothing. `main` accepts signed commits only.
    - No cache in a job that publishes an artifact: `package-manager-cache: false` on `actions/setup-node`, no `Swatinem/rust-cache`, no `cache-from` or `cache-to` on the image build, no remote Turborepo cache. A cache that a pull request can write to must not feed a release (zizmor reports it as `cache-poisoning`).
    - npm and PyPI are published with trusted publishing (OIDC, `id-token: write` on that job only), not with `NPM_TOKEN` or a PyPI token: no long-lived publish credential is stored, and zizmor's `use-trusted-publishing` audit fails on the token form. Drop `NPM_TOKEN` from the secrets list of this plan.
    - The image build sets `provenance: mode=max` and `sbom: true`, and a build provenance attestation is stored for the pushed digest (`actions/attest`, with `attestations: write` and `id-token: write`). The `latest` tag moves only for a tag without a pre-release suffix.
    - `concurrency` per ref with `cancel-in-progress: false`: a release is never cancelled half way.

## Review Focus

Inputs and conditions the spec implies but does not spell out, most likely first. Each has a pinning test in the task named.

1. A pull request from a fork, or a repository where secrets are not provisioned yet: preview, Neon and deploy steps must skip, not fail. Pinned in Tasks 16, 17, 18 (`workflows.test.ts` asserts the fork guard and the empty-secret guard on every secret-dependent step).
2. Two pushes to `main` seconds apart: staging deploys must queue, never interleave or cancel a half-finished migration. Pinned in Task 18 (concurrency group `deploy-staging`, `cancel-in-progress: false`).
3. The magic-link message is not in the outbox yet when the smoke reads it (the write trails the HTTP response): the reader must poll, not fail on the first 404. Pinned in Task 13 (`readMagicLink` returns after two 404s and a 200).
4. `size-report` runs when an affected-only build skipped the web or wasm build: a missing artefact must fail loudly, never report 0 bytes as a pass. Pinned in Task 7.
5. Lines on stdout that are not JSON (workerd warnings, stack traces, wrangler banners) reach the OTLP sink and the log parser: they must be ignored without throwing or stalling the batch. Pinned in Tasks 11 and 13.

## File map

```
.github/
  actions/setup/action.yml            composite: pnpm, Node, Rust+wasm32, rust-cache, Go, uv, install
  compose.ci.yaml                     compose override that pins the locally built images in CI
  workflows/ci.yml  neon-preview.yml  deploy-staging.yml  deploy-prod.yml  selfhost-image.yml
tools/scripts/
  check-do-lifecycle.ts (+ .test.ts)  DO exports rule
  size-report.ts (+ .test.ts)  size-baseline.json
  seed-plans.ts (+ .test.ts)
tools/ops/                            new workspace member @quincejam/ops
  src/target.ts session.ts healthz.ts snapshot.ts metrics.ts logs.ts
      migrations.ts rollout.ts provisioning.ts cli.ts
  test/helpers.ts  *.test.ts          unit tests, workflow contract tests, docs tests, wiring tests
  integration/stack.ts request-id.test.ts
  e2e/login.ts magic-link-login.spec.ts wasm-delivery.spec.ts  playwright.config.ts
  probes/miniflare/**                 open item 5 (runs in `pnpm test`)
  probes/worker/**                    qj-probe Worker for open items 1, 2, 4
  probes/hyperdrive-cold.ts advisory.ts turn.ts (+ tests)
packages/log/src/sentry.ts (replace bodies)  otel.ts (new)
docs/adr/0001-sync-model-crdt-vs-alternatives.md  0002-postgres-over-d1.md  0003-miniflare-as-selfhost-runtime.md  README.md
docs/runbooks/cloudflare-provisioning.md  deploy-and-rollback.md  observability-and-cost.md  open-items.md
```

Conventions used by every task below:

- `pnpm --filter @quincejam/ops run smoke <command>` runs `tsx src/cli.ts <command>` in `tools/ops`. Every command prints one line `ok <command> <detail>` and exits 0, or `FAIL <command>: <message>` and exits 1.
- Test files in `tools/ops/test` import `{ repoRoot, read, loadYaml, loadJsonc, steps, runs }` from `./helpers` (Task 1).
- Open item ids: OI-1 Hyperdrive against Neon scale-to-zero, OI-2 `pg_advisory_xact_lock` through Hyperdrive, OI-3 Cloudflare TURN API, OI-4 nudge.js in a Worker, OI-5 Miniflare `hyperdrives` with two configs.

---

## Part A: section 17 open items

### Task 1: `tools/ops` scaffold and OI-5, Miniflare `hyperdrives` with two configs on one database

**Files:**
- Create: `tools/ops/package.json`, `tools/ops/tsconfig.json`, `tools/ops/turbo.json`, `tools/ops/vitest.config.ts`, `tools/ops/test/helpers.ts`, `tools/ops/test/open-items.test.ts`
- Create: `tools/ops/probes/miniflare/vitest.config.ts`, `wrangler.jsonc`, `worker.ts`, `hyperdrives.test.ts`
- Create: `docs/runbooks/open-items.md`
- Modify: `pnpm-workspace.yaml` (append `jsonc-parser: 3.3.1` to `catalog`)

**Interfaces:**
- Consumes: `nodeProject(overrides?)` from `@quincejam/config/vitest/node`; `cloudflareTest` from `@cloudflare/vitest-pool-workers` (contract 8.1); Postgres at `PROBE_DATABASE_URL`, default `postgres://qj:qj@127.0.0.1:54329/postgres`.
- Produces:
  - Package `@quincejam/ops` (private, `"type": "module"`), scripts `lint` (`biome check .`), `check` (`tsc --noEmit`), `test` (`vitest run && vitest run --config probes/miniflare/vitest.config.ts`), `test:integration` (`vitest run --config vitest.integration.config.ts`), `smoke` (`tsx src/cli.ts`), `smoke:e2e` (`playwright test`). devDependencies, all `catalog:` or `workspace:*`: `@quincejam/config`, `@quincejam/log`, `@quincejam/protocol`, `@quincejam/db`, `vitest`, `@cloudflare/vitest-pool-workers`, `@cloudflare/workers-types`, `wrangler`, `postgres`, `tsx`, `typescript`, `@types/node`, `yaml`, `jsonc-parser`, `@playwright/test`, `loro-crdt`, `uuidv7`, `@tilli.dev/nudge.js`.
  - `tools/ops/turbo.json`: `{ "extends": ["//"], "tasks": { "test": { "inputs": ["$TURBO_DEFAULT$", "$TURBO_ROOT$/.github/**", "$TURBO_ROOT$/apps/*/wrangler.jsonc", "$TURBO_ROOT$/apps/*/src/**", "$TURBO_ROOT$/docs/adr/**", "$TURBO_ROOT$/docs/runbooks/**", "$TURBO_ROOT$/pnpm-workspace.yaml"] } } }` (the contract tests read those files, so they must be in the task hash).
  - `test/helpers.ts`: `repoRoot: string`; `read(rel: string): string`; `loadYaml(rel: string): any` (`yaml` package, YAML 1.2, so the workflow trigger key is the string `"on"`); `loadJsonc(rel: string): any` (`jsonc-parser` `parse` with `allowTrailingComma: true`); `steps(wf: any, job: string): Step[]` where `Step = { name?: string; uses?: string; run?: string; if?: string; with?: Record<string, string>; env?: Record<string, string>; "working-directory"?: string }`; `runs(wf: any, job: string): string[]` (the `run` strings of a job, in order).
  - `docs/runbooks/open-items.md`: one table with header `| Id | Item | Probe | Pass criterion | Result | Date | Evidence | Consequence |` and five rows `OI-1` to `OI-5`, `Result` starting as `pending`. Later tasks change only their own row.

- [ ] **Step 1: Write the failing tests**

`tools/ops/test/open-items.test.ts`:

```ts
import { expect, it } from "vitest";
import { read } from "./helpers";

const rows = () =>
  read("docs/runbooks/open-items.md").split("\n").filter((l) => /^\| OI-[1-5] \|/.test(l));

it("tracks the five open items of spec section 17", () => {
  expect(rows().map((r) => r.split("|")[1]!.trim())).toEqual(["OI-1", "OI-2", "OI-3", "OI-4", "OI-5"]);
  for (const r of rows()) expect(r.split("|")[5]!.trim()).toMatch(/^(pending|pass|fail)$/);
});
```

`tools/ops/probes/miniflare/hyperdrives.test.ts` (runs inside workerd):

```ts
import { env } from "cloudflare:workers";
import postgres from "postgres";
import { expect, it } from "vitest";

const e = env as unknown as { HYPERDRIVE: Hyperdrive; HYPERDRIVE_NOCACHE: Hyperdrive };
const open = (h: Hyperdrive) => postgres(h.connectionString, { max: 1, fetch_types: false });

it("binds both names from the miniflare hyperdrives option", () => {
  expect(e.HYPERDRIVE.connectionString).toMatch(/^postgres(ql)?:\/\//);
  expect(e.HYPERDRIVE_NOCACHE.connectionString).toMatch(/^postgres(ql)?:\/\//);
});

it("both configs reach the same database on separate connections", async () => {
  const a = open(e.HYPERDRIVE), b = open(e.HYPERDRIVE_NOCACHE);
  const [ra] = await a`select current_database() as db, pg_backend_pid() as pid`;
  const [rb] = await b`select current_database() as db, pg_backend_pid() as pid`;
  expect(ra!.db).toBe(rb!.db);
  expect(ra!.pid).not.toBe(rb!.pid);
  await a.end(); await b.end();
});

it("a row committed through one binding is visible through the other", async () => {
  const a = open(e.HYPERDRIVE), b = open(e.HYPERDRIVE_NOCACHE);
  await a`create table if not exists _qj_probe_hd (id text primary key)`;
  await a`insert into _qj_probe_hd values ('x') on conflict do nothing`;
  expect(await b`select id from _qj_probe_hd where id = 'x'`).toHaveLength(1);
  await b`drop table _qj_probe_hd`;
  await a.end(); await b.end();
});

it("both bindings hold a transaction open at the same time", async () => {
  const a = open(e.HYPERDRIVE), b = open(e.HYPERDRIVE_NOCACHE);
  const t0 = Date.now();
  await Promise.all([a.begin((tx) => tx`select pg_sleep(0.5)`), b.begin((tx) => tx`select pg_sleep(0.5)`)]);
  expect(Date.now() - t0).toBeLessThan(950); // parallel, not serialized
  await a.end(); await b.end();
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/ops test`
Expected: FAIL, "No projects matched the filters" (the package does not exist yet).

- [ ] **Step 3: Create the package, helpers, runbook table and probe project**

Package files and `open-items.md` as given under Produces. `vitest.config.ts` is `export default nodeProject({ test: { include: ["test/**/*.test.ts", "probes/*.test.ts"] } })`. `probes/miniflare/worker.ts` is `export default { fetch: () => new Response("ok") }`; `probes/miniflare/wrangler.jsonc` is `{ "name": "qj-probe-miniflare", "main": "./worker.ts", "compatibility_date": "2026-07-30", "compatibility_flags": ["nodejs_compat"] }` with no `hyperdrive` entry, because the option under test is Miniflare's own:

```ts
// tools/ops/probes/miniflare/vitest.config.ts
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

const url = process.env.PROBE_DATABASE_URL ?? "postgres://qj:qj@127.0.0.1:54329/postgres";
export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: { hyperdrives: { HYPERDRIVE: url, HYPERDRIVE_NOCACHE: url } },
    }),
  ],
  test: { include: ["*.test.ts"] },
});
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm install && pnpm --filter @quincejam/ops test`
Expected: PASS, 1 test in `open-items.test.ts` and 4 tests in `hyperdrives.test.ts`, with `miniflare 4.20260730.0` in `pnpm ls miniflare --filter @quincejam/ops --depth 3`.

- [ ] **Step 5: Record OI-5**

Pass criterion: the four `hyperdrives.test.ts` tests pass on miniflare 4.20260730.0. Set the OI-5 row to `pass` with the date and "tools/ops/probes/miniflare, 4 of 4" as evidence. If any test fails: set `fail`, and write the consequence "self-host and tests bind `HYPERDRIVE` only; `createDb(env, "nocache")` already falls back to `HYPERDRIVE` when `HYPERDRIVE_NOCACHE` is absent (contract 5.2)", then tell the owners of Plans 01 (`workersProject`) and 07 (`server.ts`).

- [ ] **Step 6: Commit**

```bash
git add pnpm-workspace.yaml pnpm-lock.yaml tools/ops docs/runbooks/open-items.md
git commit -m "test(ops): scaffold ops package and probe miniflare hyperdrives with two configs"
```

### Task 2: OI-1, Hyperdrive warm pool against Neon scale-to-zero

**Files:**
- Create: `tools/ops/probes/worker/wrangler.jsonc`, `tools/ops/probes/worker/src/index.ts`
- Create: `tools/ops/probes/hyperdrive-cold.ts`, `tools/ops/probes/hyperdrive-cold.test.ts`
- Create: `tools/ops/.gitignore` (`probes/worker/wrangler.local.jsonc`, `playwright-report/`, `test-results/`)
- Modify: `docs/runbooks/open-items.md` (row OI-1)

**Interfaces:**
- Produces:
  - Worker `qj-probe` (`workers_dev: true`, compatibility date `2026-07-30`, flag `nodejs_compat`, one `hyperdrive` binding `HYPERDRIVE` whose committed `id` is the placeholder `00000000000000000000000000000000`). Every route requires header `X-QJ-Probe-Token` equal to secret `PROBE_TOKEN`, else 401. Route added here: `GET /hyperdrive/select1` returns `{ "ok": true, "ms": number }`, where `ms` covers creating the postgres.js client from `env.HYPERDRIVE.connectionString`, `select 1`, and `end()`; on error `{ "ok": false, "error": string }` with status 500.
  - `hyperdrive-cold.ts`:
    ```ts
    export const IDLE_TIMEOUT_MS = 420_000;   // Neon default suspend 300 s (Free cannot change it) plus 120 s slack
    export const COLD_MAX_MS = 3_000;
    export const WARM_P95_MAX_MS = 150;
    export interface ColdDeps {
      probe(): Promise<{ ok: boolean; ms: number }>;
      endpointState(): Promise<"init" | "active" | "idle">;
      sleep(ms: number): Promise<void>;
    }
    export interface ColdCycle { reachedIdle: boolean; idleAfterMs: number | null; coldOk: boolean; coldMs: number | null; warmMs: number[] }
    export interface ColdReport { cycles: ColdCycle[]; keepsAwake: boolean; coldFailures: number; coldMaxMs: number | null; warmP95Ms: number | null }
    export function measureCold(deps: ColdDeps, opts: { cycles: number; idleTimeoutMs: number; pollMs: number; warmSamples: number }): Promise<ColdReport>;
    export function evaluateCold(r: ColdReport): { pass: boolean; reasons: string[] };
    ```
    One cycle: call `probe()` once (wake), then poll `endpointState()` every `pollMs` until `idle` or `idleTimeoutMs`; if idle, the next `probe()` is the cold sample, followed by `warmSamples` probes one second apart. `keepsAwake` is true when any cycle never reached idle. The CLI entry (`tsx probes/hyperdrive-cold.ts --cycles 5`) reads `PROBE_URL`, `PROBE_TOKEN`, `NEON_API_KEY`, `NEON_PROJECT_ID`, `NEON_ENDPOINT_ID`; `endpointState` is `GET https://console.neon.tech/api/v2/projects/{project}/endpoints/{endpoint}` with `Authorization: Bearer`, field `endpoint.current_state`.

- [ ] **Step 1: Write the failing test** (`probes/hyperdrive-cold.test.ts`)

```ts
const base: ColdReport = { cycles: [], keepsAwake: false, coldFailures: 0, coldMaxMs: 3000, warmP95Ms: 150 };

it("passes exactly at the thresholds", () => {
  expect(evaluateCold(base)).toEqual({ pass: true, reasons: [] });
});
it("names each breached threshold", () => {
  expect(evaluateCold({ ...base, coldMaxMs: 3001 }).reasons).toEqual(["cold query max 3001ms exceeds 3000ms"]);
  expect(evaluateCold({ ...base, warmP95Ms: 151 }).reasons).toEqual(["warm p95 151ms exceeds 150ms"]);
  expect(evaluateCold({ ...base, coldFailures: 2 }).reasons).toEqual(["2 cold queries failed"]);
  expect(evaluateCold({ ...base, keepsAwake: true }).reasons).toEqual(["compute did not reach idle within 420s of the last query"]);
});
it("measures a cycle: wake, wait for idle, one cold sample, ten warm samples", async () => {
  const states = ["active", "active", "idle"] as const;
  let poll = 0, n = 0;
  const report = await measureCold(
    { probe: async () => ({ ok: true, ms: n++ === 1 ? 800 : 20 }), endpointState: async () => states[Math.min(poll++, 2)]!, sleep: async () => {} },
    { cycles: 1, idleTimeoutMs: IDLE_TIMEOUT_MS, pollMs: 15_000, warmSamples: 10 },
  );
  expect(report.cycles[0]).toMatchObject({ reachedIdle: true, idleAfterMs: 30_000, coldOk: true, coldMs: 800 });
  expect(report.cycles[0]!.warmMs).toHaveLength(10);
  expect(report).toMatchObject({ keepsAwake: false, coldFailures: 0, coldMaxMs: 800, warmP95Ms: 20 });
});
it("reports keepsAwake when the endpoint never idles", async () => {
  const report = await measureCold(
    { probe: async () => ({ ok: true, ms: 20 }), endpointState: async () => "active", sleep: async () => {} },
    { cycles: 1, idleTimeoutMs: IDLE_TIMEOUT_MS, pollMs: 15_000, warmSamples: 10 },
  );
  expect(report.keepsAwake).toBe(true);
  expect(report.cycles[0]).toMatchObject({ reachedIdle: false, coldMs: null });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/ops exec vitest run probes/hyperdrive-cold.test.ts`
Expected: FAIL, cannot resolve `./hyperdrive-cold`.

- [ ] **Step 3: Implement `measureCold`, `evaluateCold`, the CLI entry and the probe Worker** by the signatures above. `idleAfterMs` is elapsed fake time (`polls * pollMs`), so the function never reads the clock. p95 is nearest-rank over all warm samples.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/ops exec vitest run probes/hyperdrive-cold.test.ts`
Expected: PASS, 4 tests.

- [ ] **Step 5: Run the probe against Neon**

In the Neon console create branch `probe-hyperdrive` from `staging` (or from the default branch if `staging` does not exist yet), leave scale-to-zero at its default, and copy the direct (pooling unchecked) connection string and the endpoint id (`ep-...`). Then:

```bash
cd tools/ops
HD_ID=$(pnpm exec wrangler hyperdrive create qj-pg-probe --connection-string="$PROBE_DIRECT_URL" --caching-disabled | grep -oE '[0-9a-f]{32}' | head -1)
sed "s/00000000000000000000000000000000/$HD_ID/" probes/worker/wrangler.jsonc > probes/worker/wrangler.local.jsonc   # gitignored
pnpm exec wrangler deploy -c probes/worker/wrangler.local.jsonc
openssl rand -hex 16 | tee /tmp/probe-token | pnpm exec wrangler secret put PROBE_TOKEN -c probes/worker/wrangler.local.jsonc
PROBE_URL=https://qj-probe.<account-subdomain>.workers.dev PROBE_TOKEN=$(cat /tmp/probe-token) \
  NEON_API_KEY=... NEON_PROJECT_ID=... NEON_ENDPOINT_ID=ep-... pnpm exec tsx probes/hyperdrive-cold.ts --cycles 5
```

Expected output shape (about 35 minutes):

```
cycle 1: idle after 315s, cold 640ms ok, warm p95 18ms
...
keepsAwake=false coldFailures=0 coldMax=880ms warmP95=21ms
PASS
```

Pass criterion: `PASS`, that is: in all 5 cycles the compute reaches `idle` within 420 s of the last query (the Hyperdrive pool does not hold it awake), all 5 cold queries succeed without a client retry, the slowest cold query is at most 3000 ms, and warm p95 is at most 150 ms.

- [ ] **Step 6: Record OI-1**

Write the five cycle lines and the summary line into the Evidence cell and set `pass` or `fail`. Consequences to record, by outcome: `keepsAwake=true`: "an idle Hyperdrive pool keeps Neon compute billed; staging stays on Neon Free only if weekly CU-hours stay under budget, see observability-and-cost.md". `coldMax > 3000` or a cold failure: "production runs with scale-to-zero disabled (spec section 15 already plans Launch with it disabled); staging keeps the 30 s healthz retry of Task 13". In every outcome add the line "qj-jobs runs a cron every 5 minutes and Neon suspends after 300 s, so deployed staging compute is expected to stay awake regardless of this result". Keep `qj-probe` deployed for Tasks 3 and 5.

- [ ] **Step 7: Commit**

```bash
git add tools/ops/probes docs/runbooks/open-items.md
git commit -m "test(ops): benchmark hyperdrive against neon scale-to-zero (OI-1)"
```

### Task 3: OI-2, `pg_advisory_xact_lock` through Hyperdrive

Context the executor needs: the spec expects Hyperdrive to reject advisory locks. The current Hyperdrive documentation says transaction-level advisory locks are supported inside an explicit transaction, and session-level ones are not rejected but can stay held by a pooled connection. So the probe's question is the spec's real concern, "never silently wrong": two holders must never overlap.

**Files:**
- Modify: `tools/ops/probes/worker/src/index.ts` (route), `docs/runbooks/open-items.md` (row OI-2)
- Create: `tools/ops/probes/advisory.ts`, `tools/ops/probes/advisory.test.ts`

**Interfaces:**
- Consumes: `qj-probe` and its token gate (Task 2).
- Produces:
  - Route `POST /hyperdrive/advisory?mode=xact|session&key=<int>&hold_ms=<int>` returning `HoldResult`. `xact`: inside `sql.begin`, `select pg_advisory_xact_lock(key)`, read `clock_timestamp()` as epoch ms into `acquired_at`, `pg_sleep(hold_ms / 1000)`, read `released_at`, commit. `session`: `select pg_try_advisory_lock(key)` outside a transaction, no unlock, `acquired_at` and `released_at` both the current timestamp, `got` the boolean result. Any thrown error becomes `{ ok: false, error }` with status 200.
  - `advisory.ts`:
    ```ts
    export interface HoldResult { ok: boolean; acquired_at?: number; released_at?: number; got?: boolean; error?: string }
    export type PairOutcome = "exclusive" | "rejected" | "overlap";
    export function classifyPair(a: HoldResult, b: HoldResult): PairOutcome;
    export function summarize(outcomes: PairOutcome[]): { pass: boolean; verdict: "exclusive" | "rejected" | "mixed" | "overlap" };
    ```
    `rejected` when either result has `ok: false`; `overlap` when `a.acquired_at < b.released_at && b.acquired_at < a.released_at`; otherwise `exclusive`. `summarize` passes unless any outcome is `overlap`. CLI: `tsx probes/advisory.ts --pairs 10` fires each pair concurrently with `key=4242&hold_ms=1500`, then calls `mode=session&key=4243` twice from separate requests and prints whether the second `got` is false (`session lock leaked across requests: true|false`).

- [ ] **Step 1: Write the failing test** (`probes/advisory.test.ts`)

```ts
it("classifies a pair", () => {
  expect(classifyPair({ ok: true, acquired_at: 0, released_at: 1500 }, { ok: true, acquired_at: 1500, released_at: 3000 })).toBe("exclusive");
  expect(classifyPair({ ok: true, acquired_at: 0, released_at: 1500 }, { ok: true, acquired_at: 700, released_at: 2200 })).toBe("overlap");
  expect(classifyPair({ ok: false, error: "unsupported" }, { ok: true, acquired_at: 0, released_at: 1500 })).toBe("rejected");
});
it("fails only on overlap", () => {
  expect(summarize(Array(10).fill("exclusive"))).toEqual({ pass: true, verdict: "exclusive" });
  expect(summarize(Array(10).fill("rejected"))).toEqual({ pass: true, verdict: "rejected" });
  expect(summarize(["exclusive", "rejected"])).toEqual({ pass: true, verdict: "mixed" });
  expect(summarize([...Array(9).fill("exclusive"), "overlap"])).toEqual({ pass: false, verdict: "overlap" });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/ops exec vitest run probes/advisory.test.ts`
Expected: FAIL, cannot resolve `./advisory`.

- [ ] **Step 3: Implement `classifyPair`, `summarize`, the CLI entry and the Worker route** by the signatures above.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/ops exec vitest run probes/advisory.test.ts`
Expected: PASS, 2 tests.

- [ ] **Step 5: Run the probe**

```bash
cd tools/ops && pnpm exec wrangler deploy -c probes/worker/wrangler.local.jsonc
PROBE_URL=... PROBE_TOKEN=$(cat /tmp/probe-token) pnpm exec tsx probes/advisory.ts --pairs 10
```

Expected output: `xact: 10/10 exclusive, 0 rejected, 0 overlap` (or `10/10 rejected`), a `session lock leaked across requests:` line, then `PASS`.

Pass criterion: 0 of 10 concurrent pairs overlap. Both `exclusive` and `rejected` pass; `overlap` is the "silently wrong" case and fails.

- [ ] **Step 6: Record OI-2**

Record the verdict and the session-leak line. Consequence, in every outcome: "the design still uses atomic `UPDATE ... RETURNING` for quotas; CI forbids every `pg_advisory` call in `apps/` and `packages/` (Task 16 guard), because session-level variants are accepted by Hyperdrive and can strand a lock on a pooled connection". If the verdict is `overlap`, also notify the Plan 02 owner.

- [ ] **Step 7: Commit**

```bash
git add tools/ops/probes docs/runbooks/open-items.md
git commit -m "test(ops): probe advisory locks through hyperdrive (OI-2)"
```

### Task 4: OI-3, Cloudflare TURN credential API shape and quota

**Files:**
- Create: `tools/ops/probes/turn.ts`, `tools/ops/probes/turn.test.ts`
- Modify: `docs/runbooks/open-items.md` (row OI-3)

**Interfaces:**
- Produces:
  ```ts
  export const TURN_ENDPOINT = "https://rtc.live.cloudflare.com/v1/turn/keys/{keyId}/credentials/generate-ice-servers";
  export function validateIceServers(body: unknown): { ok: boolean; reasons: string[] };
  export function runTurnProbe(opts: { keyId: string; apiToken: string; calls: number; ttl: number; fetch?: typeof fetch }):
    Promise<{ statuses: number[]; firstBody: unknown; rateHeaders: Record<string, string>; pass: boolean; reasons: string[] }>;
  ```
  `validateIceServers` requires: `body.iceServers` is an array; at least one entry whose `urls` (array of strings) contains a URL starting `stun:`; at least one entry whose `urls` contains a URL starting `turn:` or `turns:` and that has non-empty string `username` and `credential`. `runTurnProbe` POSTs `{ "ttl": ttl }` with `Authorization: Bearer` sequentially `calls` times, collects statuses and any response header whose name contains `ratelimit` or equals `retry-after`; `pass` when every status is 2xx and the first body validates. CLI: `tsx probes/turn.ts --calls 50 --ttl 3600` reads `TURN_KEY_ID`, `TURN_API_TOKEN`.

- [ ] **Step 1: Write the failing test** (`probes/turn.test.ts`)

```ts
const documented = {
  iceServers: [
    { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:443"] },
    { urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"], username: "u", credential: "c" },
  ],
};
it("accepts the documented 201 body", () => {
  expect(validateIceServers(documented)).toEqual({ ok: true, reasons: [] });
});
it("rejects the legacy single-object shape and missing credentials", () => {
  expect(validateIceServers({ iceServers: documented.iceServers[1] }).reasons).toEqual(["iceServers is not an array"]);
  expect(validateIceServers({ iceServers: [documented.iceServers[0], { urls: ["turn:t:3478"] }] }).reasons)
    .toEqual(["no turn entry with username and credential"]);
});
it("sends ttl 3600 with a bearer token and fails on a 429", async () => {
  const seen: Request[] = [];
  let n = 0;
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(new Request(input, init));
    return ++n === 3
      ? new Response("{}", { status: 429, headers: { "retry-after": "10" } })
      : Response.json(documented, { status: 201 });
  }) as typeof fetch;
  const r = await runTurnProbe({ keyId: "k1", apiToken: "t1", calls: 3, ttl: 3600, fetch: fakeFetch });
  expect(seen[0]!.url).toBe("https://rtc.live.cloudflare.com/v1/turn/keys/k1/credentials/generate-ice-servers");
  expect(seen[0]!.headers.get("authorization")).toBe("Bearer t1");
  expect(await seen[0]!.json()).toEqual({ ttl: 3600 });
  expect(r.statuses).toEqual([201, 201, 429]);
  expect(r.rateHeaders).toEqual({ "retry-after": "10" });
  expect(r.pass).toBe(false);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/ops exec vitest run probes/turn.test.ts`
Expected: FAIL, cannot resolve `./turn`.

- [ ] **Step 3: Implement `validateIceServers`, `runTurnProbe` and the CLI entry** by the signatures above.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/ops exec vitest run probes/turn.test.ts`
Expected: PASS, 3 tests.

- [ ] **Step 5: Run the probe**

Create a TURN key in the Cloudflare dashboard (Realtime, TURN), then:

```bash
TURN_KEY_ID=... TURN_API_TOKEN=... pnpm --filter @quincejam/ops exec tsx probes/turn.ts --calls 50 --ttl 3600
```

Expected output: `50/50 status 201, body valid, rate headers: {}` then `PASS`.

Pass criterion: 50 sequential calls inside 60 seconds all return 2xx (documented: 201), and the body is `{ iceServers: [...] }` with a STUN entry and a TURN entry carrying `username` and `credential`. That is the shape `POST /v1/turn/credentials` maps to `TurnCredentials { ice_servers, ttl }` (contract 6.3).

- [ ] **Step 6: Record OI-3**

Record status, shape verdict, any rate headers, and the billing facts from the Realtime docs (first 1,000 GB per month free and shared with SFU, then $0.05 per GB; credential generation itself is not metered). If a 429 appeared, record at which call and write the consequence "api caches one credential set per user for half the ttl"; notify the Plan 03 owner. If the shape differs, notify the Plan 03 owner with the captured body.

- [ ] **Step 7: Commit**

```bash
git add tools/ops/probes docs/runbooks/open-items.md
git commit -m "test(ops): probe cloudflare turn credential api (OI-3)"
```

### Task 5: OI-4, nudge.js in the Workers runtime end to end

**Files:**
- Modify: `tools/ops/probes/worker/src/index.ts` (route), `docs/runbooks/open-items.md` (row OI-4)
- Create: `tools/ops/probes/nudge-static.test.ts`

**Interfaces:**
- Consumes: `createNudgeClient({ apiKey, baseUrl? }).sendByTemplate({ externalRef, channel, to: { email }, mergeTags, idempotencyKey })` returning `{ accepted: true, notificationLogId: string | null }` (`@tilli.dev/nudge.js` 0.2.0, checked in the package types).
- Produces: route `POST /nudge/send` on `qj-probe`, body `{ "to": string, "idempotency_key": string }`, sends template `magic-link` on channel `email` with merge tags `{ url: "https://staging.quincejam.com/probe", app_name: "QuinceJam" }` using secret `NUDGE_API_KEY`; responds `{ "accepted": boolean, "notification_log_id": string | null }`, or `{ "accepted": false, "error": string }` with status 502.

- [ ] **Step 1: Write the static probe test** (`probes/nudge-static.test.ts`). This tests a third-party package, not code written here, so there is no red phase: a failure is the finding.

```ts
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

it("nudge.js ships no Node-only imports", () => {
  const dist = dirname(createRequire(import.meta.url).resolve("@tilli.dev/nudge.js"));
  const js = readdirSync(dist).filter((f) => f.endsWith(".js"));
  expect(js.length).toBeGreaterThan(0);
  for (const f of js) {
    const src = readFileSync(join(dist, f), "utf8");
    expect(src, f).not.toMatch(/from\s+["']node:|require\(|from\s+["'](fs|http|https|crypto|stream|buffer)["']/);
  }
});
```

- [ ] **Step 2: Run it**

Run: `pnpm --filter @quincejam/ops exec vitest run probes/nudge-static.test.ts`
Expected: PASS, 1 test. A FAIL names the file that imports a Node module; record it under OI-4 and stop at Step 5 with `fail`.

- [ ] **Step 3: Add the Worker route** by the interface above.

- [ ] **Step 4: Run the live probe**

Precondition: the Nudge account has a template with external ref `magic-link` for channel `email` (provisioning runbook, Task 21).

```bash
cd tools/ops && pnpm exec wrangler deploy -c probes/worker/wrangler.local.jsonc
printf %s "$NUDGE_API_KEY" | pnpm exec wrangler secret put NUDGE_API_KEY -c probes/worker/wrangler.local.jsonc
K=probe-$(date +%s)
curl -s -X POST "$PROBE_URL/nudge/send" -H "X-QJ-Probe-Token: $(cat /tmp/probe-token)" -d "{\"to\":\"<owner inbox>\",\"idempotency_key\":\"$K\"}"
curl -s -X POST "$PROBE_URL/nudge/send" -H "X-QJ-Probe-Token: $(cat /tmp/probe-token)" -d "{\"to\":\"<owner inbox>\",\"idempotency_key\":\"$K\"}"
```

Expected: both calls print `{"accepted":true,"notification_log_id":...}`.

Pass criterion: both responses have `accepted: true`; exactly one message arrives in the inbox within 60 seconds with the `url` merge tag rendered as `https://staging.quincejam.com/probe`; the second call (same idempotency key) produces no second message within a further 60 seconds.

- [ ] **Step 5: Record OI-4 and tear the probe down**

Record the two response bodies and the inbox observation. On fail, write the consequence "staging and production run `MESSENGER_DRIVER=console` until the Nudge driver is fixed" and notify the Plan 03 owner. Then:

```bash
pnpm exec wrangler delete -c probes/worker/wrangler.local.jsonc
pnpm exec wrangler hyperdrive delete "$HD_ID"
```

and delete the Neon branch `probe-hyperdrive` in the console.

- [ ] **Step 6: Commit**

```bash
git add tools/ops/probes docs/runbooks/open-items.md
git commit -m "test(ops): probe nudge.js live send from a worker (OI-4)"
```

---

## Part B: scripts

All three files in `tools/scripts` export pure functions plus a `main(argv, env)` that returns the exit code; the file ends with `if (import.meta.url === pathToFileURL(process.argv[1]!).href) process.exit(await main(process.argv.slice(2), process.env))`, so tests import them without running them. Before Task 6, make sure `tools/scripts/package.json` (scaffolded by Plan 01, shared with Plan 07's `do-export.ts`) has script `test: "vitest run"` and devDependencies `vitest`, `tsx`, `jsonc-parser`, `@quincejam/config`, `@quincejam/db`, `@quincejam/entitlements` (`catalog:` or `workspace:*`), and that `tools/scripts/vitest.config.ts` is `export default dbProject()` from `@quincejam/config/vitest/db`. Add only what is missing.

### Task 6: `check-do-lifecycle.ts`

**Files:**
- Create: `tools/scripts/check-do-lifecycle.ts`, `tools/scripts/check-do-lifecycle.test.ts`

**Interfaces:**
- Consumes: `apps/rt/wrangler.jsonc` (Plan 01). The `exports` entry schema, checked in wrangler 4.116.0: live `{ "type": "durable-object", "storage": "sqlite" }` (state `created` is the default), tombstones `{ "type": "durable-object", "state": "deleted" }` and `{ "type": "durable-object", "state": "renamed", "renamed_to": "<live class>" }`.
- Produces:
  ```ts
  export interface DoExport { type: string; state?: "created" | "renamed" | "deleted"; storage?: string; renamed_to?: string }
  export type ExportsMap = Record<string, DoExport>;
  export type ExportsByScope = Record<string, ExportsMap>;            // keys: "top", "env.staging", "env.production"
  export interface LifecycleChange { scope: string; className: string; kind: "added" | "removed" | "renamed" | "deleted" | "storage-changed" | "tombstone-cleared" }
  export const LIFECYCLE_ALLOWED_PATHS: readonly string[];
  export function parseConfig(jsoncText: string): { exports: ExportsByScope; migrationsScopes: string[] };
  export function diffExports(base: ExportsByScope, head: ExportsByScope): LifecycleChange[];
  export function evaluate(input: { baseConfig: string | null; headConfig: string; changedFiles: string[]; allowDelete: boolean }):
    { ok: boolean; changes: LifecycleChange[]; errors: string[] };
  export function main(argv: string[], env: Record<string, string | undefined>): Promise<number>;
  ```
  `LIFECYCLE_ALLOWED_PATHS = ["apps/rt/", "packages/do-schema/", "packages/protocol/src/rpc.ts", "packages/protocol/src/testing.ts", "apps/api/wrangler.jsonc", "apps/jobs/wrangler.jsonc", "apps/selfhost/server.ts", "docs/"]`; an entry ending in `/` is a prefix, any other entry is an exact path.

  Rules of `evaluate`, each producing one error string:
  1. Any scope of the head config has a `migrations` key: `migrations arrays are forbidden in apps/rt/wrangler.jsonc (<scope>)`.
  2. A live head entry whose `storage` is not `"sqlite"`: `<Class>: storage must be "sqlite"`.
  3. `removed` (a live base entry is absent from head): `<Class>: remove a class with a { "state": "deleted" } tombstone, not by dropping the key`.
  4. `storage-changed`: `<Class>: storage cannot change`.
  5. `deleted` while `allowDelete` is false: `<Class>: a deleted tombstone destroys data; label the PR do-delete-approved`.
  6. `renamed` whose `renamed_to` is not a live head entry in the same scope: `<Class>: renamed_to "<X>" is not a live class`.
  7. `changes` is non-empty and some changed file is outside `LIFECYCLE_ALLOWED_PATHS`: `exports changes must ship alone; unrelated files: <comma list>`.

  `baseConfig === null` (the file is new) yields `{ ok: true, changes: [] }` apart from rules 1 and 2. A base tombstone that is absent from head is `tombstone-cleared` (the last deploy of a rename or delete) and is allowed. `main`: flags `--base <ref>` (required) and `--head <ref>` (default `HEAD`); reads the configs with `git show <ref>:apps/rt/wrangler.jsonc`, the changed files with `git diff --name-only <base>...<head>`; `allowDelete = env.QJ_ALLOW_DO_DELETE === "1"`; prints each error as `::error file=apps/rt/wrangler.jsonc::<message>` and returns 1, else prints `ok check-do-lifecycle <n> changes` and returns 0.

- [ ] **Step 1: Write the failing test**

```ts
const live = { type: "durable-object", storage: "sqlite" };
const cfg = (exportsMap: object, extra: object = {}) => `{
  // comment and trailing commas must parse
  "name": "qj-rt", "exports": ${JSON.stringify(exportsMap)}, ${JSON.stringify(extra).slice(1, -1) || '"x": 1'},
}`;
const three = { BoardRoom: live, WorkspaceMeter: live, Signaling: live };
const run = (head: string, changedFiles: string[], allowDelete = false, base = cfg(three)) =>
  evaluate({ baseConfig: base, headConfig: head, changedFiles, allowDelete });

it("passes when exports are unchanged, whatever else changed", () => {
  expect(run(cfg(three), ["apps/api/src/app.ts", "apps/rt/wrangler.jsonc"])).toEqual({ ok: true, changes: [], errors: [] });
});
it("allows a new class that ships with rt code only", () => {
  const r = run(cfg({ ...three, Presence: live }), ["apps/rt/wrangler.jsonc", "apps/rt/src/presence.ts", "packages/do-schema/src/index.ts"]);
  expect(r.ok).toBe(true);
  expect(r.changes).toEqual([{ scope: "top", className: "Presence", kind: "added" }]);
});
it("fails a new class that ships with unrelated code", () => {
  const r = run(cfg({ ...three, Presence: live }), ["apps/rt/wrangler.jsonc", "apps/api/src/routes/boards.ts", "apps/web/src/app/main.tsx"]);
  expect(r.errors).toEqual(["exports changes must ship alone; unrelated files: apps/api/src/routes/boards.ts, apps/web/src/app/main.tsx"]);
});
it("fails dropping a key and gates the tombstone", () => {
  const { Signaling, ...two } = three;
  expect(run(cfg(two), ["apps/rt/wrangler.jsonc"]).errors[0]).toMatch(/^Signaling: remove a class with a \{ "state": "deleted" \} tombstone/);
  const tomb = cfg({ ...two, Signaling: { type: "durable-object", state: "deleted" } });
  expect(run(tomb, ["apps/rt/wrangler.jsonc"]).errors).toEqual(["Signaling: a deleted tombstone destroys data; label the PR do-delete-approved"]);
  expect(run(tomb, ["apps/rt/wrangler.jsonc"], true).ok).toBe(true);
});
it("checks the rename target", () => {
  const { Signaling, ...two } = three;
  const renamed = (to: string) => cfg({ ...two, Signaling: { type: "durable-object", state: "renamed", renamed_to: to }, Signal: live });
  expect(run(renamed("Signal"), ["apps/rt/wrangler.jsonc", "apps/rt/src/index.ts"]).ok).toBe(true);
  expect(run(renamed("Nope"), ["apps/rt/wrangler.jsonc"]).errors).toEqual(['Signaling: renamed_to "Nope" is not a live class']);
});
it("rejects non-sqlite storage, storage changes and migrations arrays", () => {
  const kv = cfg({ ...three, BoardRoom: { type: "durable-object", storage: "legacy-kv" } });
  expect(run(kv, ["apps/rt/wrangler.jsonc"]).errors).toEqual(['BoardRoom: storage must be "sqlite"', "BoardRoom: storage cannot change"]);
  expect(run(cfg(three, { migrations: [{ tag: "v1" }] }), []).errors).toEqual(["migrations arrays are forbidden in apps/rt/wrangler.jsonc (top)"]);
});
it("sees exports declared under env blocks", () => {
  const withEnv = (m: object) => cfg(three, { env: { production: { exports: m } } });
  expect(run(withEnv({ ...three, Presence: live }), ["apps/rt/wrangler.jsonc"], false, withEnv(three)).changes)
    .toEqual([{ scope: "env.production", className: "Presence", kind: "added" }]);
});
it("treats a new config file as no change, and clearing a tombstone as allowed", () => {
  expect(evaluate({ baseConfig: null, headConfig: cfg(three), changedFiles: ["apps/web/x.ts"], allowDelete: false }).ok).toBe(true);
  const base = cfg({ ...three, Old: { type: "durable-object", state: "deleted" } });
  expect(run(cfg(three), ["apps/rt/wrangler.jsonc"], false, base).changes).toEqual([{ scope: "top", className: "Old", kind: "tombstone-cleared" }]);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm db:up && pnpm --filter @quincejam/scripts exec vitest run check-do-lifecycle.test.ts`
Expected: FAIL, cannot resolve `./check-do-lifecycle`.

- [ ] **Step 3: Implement the exports above.** Parse with `jsonc-parser` `parse(text, errors, { allowTrailingComma: true })`; a non-empty `errors` array is a thrown `Error("apps/rt/wrangler.jsonc is not valid JSONC")`.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/scripts exec vitest run check-do-lifecycle.test.ts`
Expected: PASS, 8 tests. Then `pnpm exec tsx tools/scripts/check-do-lifecycle.ts --base HEAD` prints `ok check-do-lifecycle 0 changes`.

- [ ] **Step 5: Commit**

```bash
git add tools/scripts/check-do-lifecycle.ts tools/scripts/check-do-lifecycle.test.ts tools/scripts/package.json tools/scripts/vitest.config.ts pnpm-lock.yaml
git commit -m "feat(scripts): add durable object lifecycle rule for CI"
```

### Task 7: `size-report.ts`

**Files:**
- Create: `tools/scripts/size-report.ts`, `tools/scripts/size-report.test.ts`, `tools/scripts/size-baseline.json`

**Interfaces:**
- Consumes: build outputs (contract section 7): `packages/doc-engine-wasm/pkg/*.wasm`, `apps/web/dist/client/**`, `apps/web/dist/worker/index.js`, `apps/{api,rt,jobs}/dist/index.js`. Root script `size` is already `tsx tools/scripts/size-report.ts`.
- Produces:
  ```ts
  export const WASM_GZIP_LIMIT_BYTES = 1_300_000;          // spec: 1.3 MB gzipped; Loro's build is about 1.17 MB
  export const WEB_GROWTH_PERCENT = 10;
  export interface SizeEntry { name: string; files: number; rawBytes: number; gzipBytes: number }
  export interface SizeBaseline { web_gzip_bytes: number }
  export function collect(root: string): SizeEntry[];     // always seven entries, in this order:
  // "doc-engine-wasm", "web", "web-wasm", "web-worker", "api", "rt", "jobs"; a missing target has files: 0
  export function evaluate(entries: SizeEntry[], baseline: SizeBaseline): { ok: boolean; failures: string[] };
  export function renderMarkdown(entries: SizeEntry[], baseline: SizeBaseline, failures: string[]): string;
  export function main(argv: string[], env: Record<string, string | undefined>): Promise<number>;
  ```
  Sizes: `gzipBytes` is the sum over files of `gzipSync(buf, { level: 9 }).length`. `web` counts files under `apps/web/dist/client` with extension `.js`, `.css` or `.html`; `web-wasm` counts `.wasm` there; `.map` files are never counted. Gates: `doc-engine-wasm` fails when `gzipBytes > 1_300_000`; `web` fails when `gzipBytes * 100 > baseline.web_gzip_bytes * (100 + WEB_GROWTH_PERCENT)` (integer arithmetic, so exactly 10 percent passes); either gated entry with `files: 0` fails as missing. The other five entries are reported only. `main`: `--json` prints the entries; `--update-baseline` rewrites `tools/scripts/size-baseline.json` with the current `web` size and returns 0; otherwise prints the markdown table, appends it to the file named by `env.GITHUB_STEP_SUMMARY` when set, and returns 1 on any failure. A deliberate growth of the web bundle is shipped by running `pnpm size --update-baseline` and committing the file, which makes the growth visible in review ("grows unexpectedly" in the spec).

- [ ] **Step 1: Write the failing test**

```ts
import { randomBytes } from "node:crypto";
// tree(files) writes { relPath: bytes } under a fresh mkdtemp directory and returns its path
const web = (gz: number): SizeEntry => ({ name: "web", files: 1, rawBytes: gz, gzipBytes: gz });
const wasm = (gz: number): SizeEntry => ({ name: "doc-engine-wasm", files: 1, rawBytes: gz, gzipBytes: gz });

it("fails doc-engine-wasm above 1.3 MB gzipped and passes at Loro's current size", () => {
  expect(WASM_GZIP_LIMIT_BYTES).toBe(1_300_000);
  expect(evaluate([wasm(1_300_000), web(1)], { web_gzip_bytes: 1 }).ok).toBe(true);
  expect(evaluate([wasm(1_170_000), web(1)], { web_gzip_bytes: 1 }).ok).toBe(true);
  expect(evaluate([wasm(1_300_001), web(1)], { web_gzip_bytes: 1 }).failures)
    .toEqual(["doc-engine-wasm: 1300001 bytes gzipped exceeds 1300000"]);
});
it("fails web growth above 10 percent of the baseline and passes at exactly 10 percent", () => {
  expect(evaluate([wasm(1), web(110_000)], { web_gzip_bytes: 100_000 }).ok).toBe(true);
  expect(evaluate([wasm(1), web(110_001)], { web_gzip_bytes: 100_000 }).failures)
    .toEqual(["web: 110001 bytes gzipped exceeds baseline 100000 by more than 10%"]);
});
it("measures real files: gzip per file, maps ignored, wasm counted apart", () => {
  const root = tree({
    "packages/doc-engine-wasm/pkg/qj_doc_bg.wasm": randomBytes(50_000),
    "apps/web/dist/client/index.html": Buffer.from("<html></html>"),
    "apps/web/dist/client/assets/app.js": Buffer.from("a".repeat(10_000)),
    "apps/web/dist/client/assets/app.js.map": randomBytes(90_000),
    "apps/web/dist/client/assets/qj_doc_bg.wasm": randomBytes(50_000),
    "apps/api/dist/index.js": Buffer.from("export default {}"),
  });
  const e = Object.fromEntries(collect(root).map((x) => [x.name, x]));
  expect(Object.keys(e)).toEqual(["doc-engine-wasm", "web", "web-wasm", "web-worker", "api", "rt", "jobs"]);
  expect(e["doc-engine-wasm"]!.gzipBytes).toBeGreaterThan(50_000);     // random bytes do not compress
  expect(e.web).toMatchObject({ files: 2, rawBytes: 10_013 });
  expect(e.web!.gzipBytes).toBeLessThan(200);
  expect(e["web-wasm"]!.files).toBe(1);
  expect(e.rt!.files).toBe(0);
});
it("fails loudly when a gated artefact was not built", () => {
  expect(evaluate(collect(tree({})), { web_gzip_bytes: 1 }).failures).toEqual([
    "doc-engine-wasm: build output missing (packages/doc-engine-wasm/pkg/*.wasm); run pnpm turbo run build",
    "web: build output missing (apps/web/dist/client); run pnpm turbo run build",
  ]);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/scripts exec vitest run size-report.test.ts`
Expected: FAIL, cannot resolve `./size-report`.

- [ ] **Step 3: Implement the exports above** with `node:zlib` `gzipSync` and `node:fs` recursive `readdirSync`.

- [ ] **Step 4: Run to verify pass, then create the baseline from a real build**

Run: `pnpm --filter @quincejam/scripts exec vitest run size-report.test.ts`
Expected: PASS, 4 tests.

Run: `pnpm turbo run build && pnpm size --update-baseline && pnpm size`
Expected: `tools/scripts/size-baseline.json` holds `{ "web_gzip_bytes": <n> }`, and `pnpm size` prints a seven-row table with `doc-engine-wasm` under 1300000 and exits 0.

- [ ] **Step 5: Commit**

```bash
git add tools/scripts/size-report.ts tools/scripts/size-report.test.ts tools/scripts/size-baseline.json
git commit -m "feat(scripts): add bundle size gate with wasm limit and web baseline"
```

### Task 8: `seed-plans.ts`

**Files:**
- Create: `tools/scripts/seed-plans.ts`, `tools/scripts/seed-plans.test.ts`

**Interfaces:**
- Consumes: `createDbFromUrl(url, { max })`, `seedPlans(db)`, tables `plans`, `planFeatures` from `@quincejam/db`; `PLAN_IDS`, `FEATURE_KEYS`, `PLAN_DEFAULTS` from `@quincejam/entitlements`; `inject("databaseUrl")` from the `dbProject` global setup (contract 8.2, the test database is already migrated).
- Produces:
  ```ts
  export function runSeedPlans(opts: { databaseUrl: string; check?: boolean }): Promise<{ plans: number; features: number; drift: string[] }>;
  export function main(argv: string[], env: Record<string, string | undefined>): Promise<number>;
  ```
  Without `check`: calls `seedPlans`, then counts rows; `drift` is `[]`. With `check: true`: writes nothing and returns in `drift` every `"<plan>/<feature>"` (sorted) whose row is missing or whose `value` differs from `PLAN_DEFAULTS`. `main`: flag `--check`; requires `env.DATABASE_URL`, else prints `DATABASE_URL is required (a direct URL, never Hyperdrive)` to stderr and returns 1; prints `seeded 4 plans, 60 plan_features` (or `drift: <list>` and returns 1 in check mode). Used by `neon-preview.yml`, `deploy-staging.yml` and `deploy-prod.yml` right after `pnpm db:migrate`.

- [ ] **Step 1: Write the failing test**

```ts
const url = inject("databaseUrl");
const client = () => createDbFromUrl(url, { max: 1 });
const freeBoards = and(eq(planFeatures.planId, "free"), eq(planFeatures.featureKey, "boards.max_per_workspace"));

it("seeds 4 plans and 60 plan_features from empty, idempotently", async () => {
  const { db, close } = client();
  await db.delete(planFeatures); await db.delete(plans);
  expect(PLAN_IDS.length * FEATURE_KEYS.length).toBe(60);
  expect(await runSeedPlans({ databaseUrl: url })).toEqual({ plans: 4, features: 60, drift: [] });
  expect(await runSeedPlans({ databaseUrl: url })).toEqual({ plans: 4, features: 60, drift: [] });
  expect((await db.select().from(plans)).map((p) => p.id).sort()).toEqual(["free", "pro", "selfhost", "team"]);
  expect((await db.select().from(planFeatures).where(freeBoards))[0]!.value).toEqual({ kind: "limit", value: 3 });
  await close();
});
it("check mode reports drift and writes nothing", async () => {
  const { db, close } = client();
  await db.update(planFeatures).set({ value: { kind: "limit", value: 99 } }).where(freeBoards);
  expect(await runSeedPlans({ databaseUrl: url, check: true }))
    .toEqual({ plans: 4, features: 60, drift: ["free/boards.max_per_workspace"] });
  expect((await db.select().from(planFeatures).where(freeBoards))[0]!.value).toEqual({ kind: "limit", value: 99 });
  await runSeedPlans({ databaseUrl: url });
  await close();
});
it("refuses to run without DATABASE_URL", async () => {
  expect(await main([], {})).toBe(1);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/scripts exec vitest run seed-plans.test.ts`
Expected: FAIL, cannot resolve `./seed-plans`.

- [ ] **Step 3: Implement `runSeedPlans` and `main`** by the signatures above; always `close()` the client in a `finally`.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/scripts exec vitest run seed-plans.test.ts`
Expected: PASS, 3 tests. Then `DATABASE_URL=postgres://qj:qj@127.0.0.1:54329/quincejam pnpm exec tsx tools/scripts/seed-plans.ts` prints `seeded 4 plans, 60 plan_features`.

- [ ] **Step 5: Commit**

```bash
git add tools/scripts/seed-plans.ts tools/scripts/seed-plans.test.ts
git commit -m "feat(scripts): add seed-plans with drift check"
```

### Task 9: Expand-then-contract migration gate

The spec asks for "expand-then-contract migrations" in production without naming a mechanism. Decision: migrations always run before the code deploys, so every migration must be safe for the code that is already live. A migration file that contains a destructive statement must start with the marker line `-- qj:contract after=<tag>`, where `<tag>` is an already released `v*` tag (the release that stopped using the thing being removed). CI and the production gate enforce it.

**Files:**
- Create: `tools/ops/src/migrations.ts`, `tools/ops/test/migrations.test.ts`, `tools/ops/src/cli.ts` (first command)

**Interfaces:**
- Produces:
  ```ts
  export const DESTRUCTIVE_PATTERNS: readonly RegExp[];
  export function findDestructive(sql: string): { line: number; statement: string }[];
  export function parseContractMarker(sql: string): { after: string } | null;      // first line only
  export function checkMigrations(input: { files: { path: string; sql: string }[]; releasedTags: string[] }): { ok: boolean; errors: string[] };
  ```
  `DESTRUCTIVE_PATTERNS` (case-insensitive, matched per statement after stripping `--` comment lines and splitting on `;`): `drop table`, `drop column`, `drop type`, `truncate`, `rename column`, `rename to`, `alter column ... type`, `alter column ... set not null`. `checkMigrations` returns ok with no errors when `releasedTags` is empty (nothing is live yet).
  - CLI command `smoke check-migrations --base <ref>`: files are `git diff --name-only --diff-filter=A <base>...HEAD -- packages/db/migrations` ending in `.sql`; `releasedTags` is `git tag -l "v*" --merged <base>`; prints `ok check-migrations <n> files` or one `FAIL check-migrations: <error>` line per error. `cli.ts` is a `switch` on `process.argv[2]` that later tasks extend; unknown commands print `FAIL <command>: unknown command` and exit 1.

- [ ] **Step 1: Write the failing test**

```ts
const file = (sql: string) => [{ path: "packages/db/migrations/0007_drop.sql", sql }];

it("finds destructive statements and ignores comments", () => {
  const sql = "-- DROP TABLE nope\nALTER TABLE boards ADD COLUMN x int;\n--> statement-breakpoint\nalter table boards drop column y;\nDROP TABLE old_things;";
  expect(findDestructive(sql)).toEqual([
    { line: 4, statement: "alter table boards drop column y" },
    { line: 5, statement: "DROP TABLE old_things" },
  ]);
});
it.each([
  "DROP TYPE board_role", "TRUNCATE audit_events", "ALTER TABLE a RENAME COLUMN b TO c", "ALTER TABLE a RENAME TO b",
  "ALTER TABLE a ALTER COLUMN b SET DATA TYPE bigint", "ALTER TABLE a ALTER COLUMN b SET NOT NULL",
])("treats %s as destructive", (stmt) => expect(findDestructive(`${stmt};`)).toHaveLength(1));
it.each(["CREATE TABLE t (id uuid)", "ALTER TABLE a ADD COLUMN b int", "CREATE INDEX i ON a (b)", "DROP INDEX i", "ALTER TABLE a ALTER COLUMN b DROP NOT NULL"])
  ("treats %s as an expand step", (stmt) => expect(findDestructive(`${stmt};`)).toEqual([]));
it("requires a contract marker that names a released tag", () => {
  expect(checkMigrations({ files: file("DROP TABLE t;"), releasedTags: ["v0.1.0"] }).errors).toEqual([
    "packages/db/migrations/0007_drop.sql:1 destructive statement without a `-- qj:contract after=<released tag>` first line: DROP TABLE t",
  ]);
  expect(checkMigrations({ files: file("-- qj:contract after=v0.1.0\nDROP TABLE t;"), releasedTags: ["v0.1.0"] })).toEqual({ ok: true, errors: [] });
  expect(checkMigrations({ files: file("-- qj:contract after=v0.2.0\nDROP TABLE t;"), releasedTags: ["v0.1.0"] }).errors)
    .toEqual(["packages/db/migrations/0007_drop.sql: contract marker names v0.2.0, which is not a released tag"]);
});
it("passes everything before the first release", () => {
  expect(checkMigrations({ files: file("DROP TABLE t;"), releasedTags: [] })).toEqual({ ok: true, errors: [] });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/ops exec vitest run test/migrations.test.ts`
Expected: FAIL, cannot resolve `../src/migrations`.

- [ ] **Step 3: Implement the exports and the CLI command** by the signatures above.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/ops exec vitest run test/migrations.test.ts`
Expected: PASS, 14 tests. Then `pnpm --filter @quincejam/ops run smoke check-migrations --base HEAD` prints `ok check-migrations 0 files`.

- [ ] **Step 5: Commit**

```bash
git add tools/ops/src/migrations.ts tools/ops/src/cli.ts tools/ops/test/migrations.test.ts
git commit -m "feat(ops): gate destructive migrations behind a contract marker"
```

---

## Part C: observability and the smoke suite

### Task 10: Sentry wiring in `@quincejam/log`

Plan 01 shipped `withSentry` and `sentryDurableObject` as pass-throughs, and Plans 01 and 03 to 05 already call them at every default export and DO class (contract 5.12). This task replaces the two bodies only. `@sentry/cloudflare` reads `SENTRY_DSN` from `env` by itself and stays disabled without a DSN, but it still wraps every invocation; the spec says "a no-op without `SENTRY_DSN`", so the wrapper here does not enter Sentry at all when the DSN is absent.

**Files:**
- Modify: `packages/log/src/sentry.ts`, `packages/log/package.json` (add `"@sentry/cloudflare": "catalog:"` to `dependencies` if absent)
- Create: `packages/log/src/sentry.test.ts`

**Interfaces:**
- Consumes: `Sentry.withSentry(optionsCallback, handler)` and `Sentry.instrumentDurableObjectWithSentry(optionsCallback, cls)` from `@sentry/cloudflare` 11.29.0 (both take `(env) => options` first).
- Produces (the first two signatures are the contract's and do not change):
  ```ts
  export function withSentry<E extends { SENTRY_DSN?: string }, H extends ExportedHandler<E>>(handler: H): H;
  export function sentryDurableObject<C extends abstract new (...args: never[]) => object>(cls: C): C;
  export function sentryOptions(env: { SENTRY_DSN?: string; QJ_ENV?: string; QJ_VERSION?: string; VERSION?: { id: string } }):
    { dsn: string | undefined; environment: string; release: string; tracesSampleRate: number; sendDefaultPii: false };
  ```
  `sentryOptions`: `environment = QJ_ENV ?? "development"`; `release = VERSION?.id || QJ_VERSION || "dev"` (the contract's version string, 5.12: `||`, not `??`, because local development binds `VERSION` with an empty `id`); `tracesSampleRate` 0.1 when `QJ_ENV === "production"`, otherwise 1 (the same split as `head_sampling_rate`). `withSentry` returns an object with exactly the function-valued keys of `handler`; each calls the original when `env.SENTRY_DSN` is empty, otherwise the same method of `Sentry.withSentry(sentryOptions, handler)`, built once on first use.

- [ ] **Step 1: Write the failing test**

```ts
vi.mock("@sentry/cloudflare", () => ({
  withSentry: vi.fn((_o: unknown, h: object) => ({ ...h, fetch: async () => new Response("wrapped") })),
  instrumentDurableObjectWithSentry: vi.fn((_o: unknown, cls: new (...a: unknown[]) => object) => class extends cls { wrapped = true }),
}));
import * as Sentry from "@sentry/cloudflare";
const DSN = "https://k@o1.ingest.sentry.io/1";
const ctx = {} as ExecutionContext;
const req = new Request("https://x.test/");

it("is a pass-through without SENTRY_DSN and never enters the SDK", async () => {
  const h = withSentry({ fetch: async () => new Response("plain") });
  expect(await (await h.fetch!(req, {}, ctx)).text()).toBe("plain");
  expect(Sentry.withSentry).not.toHaveBeenCalled();
});
it("propagates a handler error unchanged without SENTRY_DSN", async () => {
  const boom = new Error("boom");
  await expect(withSentry({ fetch: async () => { throw boom; } }).fetch!(req, {}, ctx)).rejects.toBe(boom);
});
it("routes through the SDK when SENTRY_DSN is set, building the wrapper once", async () => {
  const h = withSentry({ fetch: async () => new Response("plain") });
  expect(await (await h.fetch!(req, { SENTRY_DSN: DSN }, ctx)).text()).toBe("wrapped");
  await h.fetch!(req, { SENTRY_DSN: DSN }, ctx);
  expect(Sentry.withSentry).toHaveBeenCalledTimes(1);
});
it("adds no handler the Worker did not declare", () => {
  const h = withSentry({ fetch: async () => new Response("") }) as Record<string, unknown>;
  expect(Object.keys(h)).toEqual(["fetch"]);
});
it("derives options from the environment", () => {
  expect(sentryOptions({ SENTRY_DSN: DSN, QJ_ENV: "production", VERSION: { id: "v-1" } }))
    .toEqual({ dsn: DSN, environment: "production", release: "v-1", tracesSampleRate: 0.1, sendDefaultPii: false });
  expect(sentryOptions({ QJ_ENV: "staging", QJ_VERSION: "1.2.3" }))
    .toEqual({ dsn: undefined, environment: "staging", release: "1.2.3", tracesSampleRate: 1, sendDefaultPii: false });
  expect(sentryOptions({}).release).toBe("dev");
});
it("instruments a Durable Object only when the DSN is set", () => {
  class Base { constructor(public state: unknown, public env: unknown) {} }
  const Wrapped = sentryDurableObject(Base);
  expect((new Wrapped({}, {}) as { wrapped?: boolean }).wrapped).toBeUndefined();
  const withDsn = new Wrapped({}, { SENTRY_DSN: DSN }) as Base & { wrapped?: boolean };
  expect(withDsn.wrapped).toBe(true);
  expect(withDsn).toBeInstanceOf(Base);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/log exec vitest run src/sentry.test.ts`
Expected: FAIL, `sentryOptions` is not exported, and the DSN test gets "plain".

- [ ] **Step 3: Implement.** `withSentry` and `sentryOptions` follow from the interface. `sentryDurableObject` is the one body the signature does not determine:

```ts
export function sentryDurableObject<C extends abstract new (...args: never[]) => object>(cls: C): C {
  let instrumented: C | undefined;
  return new Proxy(cls, {
    construct(target, args, newTarget) {
      const env = args[1] as { SENTRY_DSN?: string } | undefined;
      if (!env?.SENTRY_DSN) return Reflect.construct(target, args, newTarget);
      instrumented ??= Sentry.instrumentDurableObjectWithSentry(sentryOptions, target as never) as unknown as C;
      return Reflect.construct(instrumented, args);
    },
  });
}
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/log test && pnpm turbo run check build --filter=@quincejam/api --filter=@quincejam/rt --filter=@quincejam/jobs --filter=@quincejam/web`
Expected: PASS, 6 new tests; all four Worker dry-run builds succeed with `@sentry/cloudflare` bundled.

- [ ] **Step 5: Commit**

```bash
git add packages/log/src/sentry.ts packages/log/src/sentry.test.ts packages/log/package.json pnpm-lock.yaml
git commit -m "feat(log): wire @sentry/cloudflare behind SENTRY_DSN"
```

### Task 11: OTLP log exporter for self-host

**Files:**
- Create: `packages/log/src/otel.ts`, `packages/log/src/otel.test.ts`
- Modify: `packages/log/src/index.ts` (append the single line `export * from "./otel";`)
- Modify (seam, Plan 07's file): `apps/selfhost/server.ts`

**Interfaces:**
- Consumes: the log line format of contract 5.12, one JSON object per line with `lvl`, `msg`, `ts`, `svc` and optional `reqId`, `wid`, `bid`, `uid`, `ms`. `ts` is epoch milliseconds (`Date.now()`, contract 5.12) and `svc` is the short Worker name (`web`, `api`, `rt`, `jobs`); the parser still accepts an ISO string for `ts`, so a line from a tool outside the contract does not break it.
- Produces:
  ```ts
  export interface OtlpLogRecord {
    timeUnixNano: string; severityNumber: number; severityText: string;
    body: { stringValue: string };
    attributes: { key: string; value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean } }[];
  }
  export function lineToLogRecord(line: string): OtlpLogRecord | null;      // null unless the line is a JSON object with string lvl and msg
  export interface OtlpSinkOptions { endpoint: string; serviceName?: string; headers?: Record<string, string>; fetch?: typeof fetch; maxBatch?: number; flushIntervalMs?: number }
  export interface OtlpSink { sink(line: string): void; flush(): Promise<void>; close(): Promise<void>; readonly dropped: number }
  export function createOtlpSink(opts: OtlpSinkOptions): OtlpSink;
  export function pipeLines(stream: AsyncIterable<Uint8Array | string>, onLine: (line: string) => void): Promise<void>;
  ```
  Values: POST to `<endpoint without trailing slash>/v1/logs` with `Content-Type: application/json` plus `headers`; body `{ resourceLogs: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: serviceName ?? "quincejam" } }] }, scopeLogs: [{ scope: { name: "@quincejam/log" }, logRecords }] }] }`. Severity: `debug` 5, `info` 9, `warn` 13, `error` 17; `severityText` is the upper-cased level. `timeUnixNano` is the millisecond timestamp times 1,000,000 as a decimal string. Every field other than `lvl`, `msg`, `ts` becomes an attribute under its own key: strings as `stringValue`, integers as `intValue` (string), other numbers as `doubleValue`, booleans as `boolValue`, objects as `stringValue` of their JSON. Batching: flush when `maxBatch` (default 100) records are queued or every `flushIntervalMs` (default 2000); a failed or non-2xx export adds the batch size to `dropped` and never throws. `pipeLines` splits on `\n` across chunk boundaries and emits the trailing partial line at end of stream.
  - Seam in `apps/selfhost/server.ts`: when `process.env.OTEL_EXPORTER_OTLP_ENDPOINT` is set, every line the runtime writes to stdout also goes to `sink`. Miniflare 4.20260730.0 exposes the stream as option `handleRuntimeStdio(stdout: Readable, stderr: Readable)`; a handler given there replaces Miniflare's default printing, so it must also write each line to `process.stdout` (or `process.stderr`) unchanged. If Plan 07 already installed such a handler, add only the `sink(line)` call to it; do not add a second handler. Call `close()` on shutdown.

- [ ] **Step 1: Write the failing test**

```ts
const line = JSON.stringify({ lvl: "warn", msg: "flush slow", ts: 1767225600000, svc: "rt", reqId: "r1", ms: 2150, ok: false, ratio: 0.5, meta: { a: 1 } });

it("maps a log line to an OTLP record", () => {
  expect(lineToLogRecord(line)).toEqual({
    timeUnixNano: "1767225600000000000", severityNumber: 13, severityText: "WARN", body: { stringValue: "flush slow" },
    attributes: [
      { key: "svc", value: { stringValue: "rt" } }, { key: "reqId", value: { stringValue: "r1" } },
      { key: "ms", value: { intValue: "2150" } }, { key: "ok", value: { boolValue: false } },
      { key: "ratio", value: { doubleValue: 0.5 } }, { key: "meta", value: { stringValue: '{"a":1}' } },
    ],
  });
});
it("maps every level and accepts an ISO ts", () => {
  const sev = (lvl: string) => lineToLogRecord(JSON.stringify({ lvl, msg: "m", ts: "2026-01-01T00:00:00.000Z" }))!;
  expect(["debug", "info", "warn", "error"].map((l) => sev(l).severityNumber)).toEqual([5, 9, 13, 17]);
  expect(sev("info").timeUnixNano).toBe("1767225600000000000");
});
it("ignores lines that are not log objects", () => {
  for (const junk of ["", "workerd/server: warning", "{not json", "[1,2]", '{"msg":"no level"}']) expect(lineToLogRecord(junk)).toBeNull();
});
it("posts one batch to /v1/logs and flushes at maxBatch", async () => {
  const calls: { url: string; body: any; headers: Headers }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(init.body as string), headers: new Headers(init.headers) });
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  const s = createOtlpSink({ endpoint: "http://otel:4318/", serviceName: "qj", headers: { "x-k": "v" }, fetch: fakeFetch, maxBatch: 2, flushIntervalMs: 60_000 });
  s.sink(line); s.sink("not json"); s.sink(line);
  await s.close();
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("http://otel:4318/v1/logs");
  expect(calls[0]!.headers.get("content-type")).toBe("application/json");
  expect(calls[0]!.headers.get("x-k")).toBe("v");
  expect(calls[0]!.body.resourceLogs[0].resource.attributes).toEqual([{ key: "service.name", value: { stringValue: "qj" } }]);
  expect(calls[0]!.body.resourceLogs[0].scopeLogs[0].scope).toEqual({ name: "@quincejam/log" });
  expect(calls[0]!.body.resourceLogs[0].scopeLogs[0].logRecords).toHaveLength(2);
});
it("counts a failed export as dropped and does not throw", async () => {
  const s = createOtlpSink({ endpoint: "http://otel:4318", fetch: (async () => { throw new Error("down"); }) as unknown as typeof fetch });
  s.sink(line);
  await expect(s.flush()).resolves.toBeUndefined();
  expect(s.dropped).toBe(1);
  await s.close();
});
it("splits lines across chunks", async () => {
  const out: string[] = [];
  await pipeLines((async function* () { yield "a\nb"; yield "c\n"; yield "d"; })(), (l) => out.push(l));
  expect(out).toEqual(["a", "bc", "d"]);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/log exec vitest run src/otel.test.ts`
Expected: FAIL, cannot resolve `./otel`.

- [ ] **Step 3: Implement `otel.ts` by the interface, add the re-export line, and wire the seam in `apps/selfhost/server.ts`.** `otel.ts` uses only `fetch`, `setInterval` and `TextDecoder`, so it runs in Node and in workerd.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/log test && pnpm turbo run check --filter=@quincejam/selfhost`
Expected: PASS, 6 new tests; the self-host package type-checks.

- [ ] **Step 5: Commit**

```bash
git add packages/log/src/otel.ts packages/log/src/otel.test.ts packages/log/src/index.ts apps/selfhost/server.ts
git commit -m "feat(log): add OTLP log exporter behind OTEL_EXPORTER_OTLP_ENDPOINT"
```

### Task 12: Verify emission points and Worker observability config; Analytics Engine query helper

The contract moved the `metric()` helper to Plan 01 and its call sites to Plans 03, 04 and 05; this plan verifies them. A failing assertion here is a defect in the owning plan's file: fix it at the place contract 5.12 names, in a separate commit, and say so in the PR description.

**Files:**
- Create: `tools/ops/test/wiring.test.ts`, `tools/ops/src/metrics.ts`, `tools/ops/test/metrics.test.ts`
- Modify (seam, Plan 01's files): `apps/api/wrangler.jsonc`, `apps/web/wrangler.jsonc` (add `"preview_urls": true` inside `env.staging` only; with custom-domain routes `workers_dev` defaults to false and preview URLs follow it, so PR preview versions would have no URL)

**Interfaces:**
- Consumes: `metric(env, name, value, dims?)` writes `{ indexes: [name], blobs: [name, wid, bid, ok], doubles: [value] }` (contract 5.12), so `blob1` is the metric name. Analytics Engine SQL API: `POST https://api.cloudflare.com/client/v4/accounts/{account_id}/analytics_engine/sql`, `Authorization: Bearer <token with Account Analytics Read>`, SQL text as the body, JSON response with a `data` array.
- Produces:
  ```ts
  export const METRIC_NAMES = ["ws_connect", "update_bytes", "flush_ms", "snapshot_ms", "meter_check", "hyperdrive_ms"] as const;
  export function metricsSql(dataset: string, minutes: number): string;          // throws Error("invalid dataset") unless /^[a-z_]+$/
  export function queryMetricCounts(opts: { accountId: string; apiToken: string; dataset: string; minutes: number; fetch?: typeof fetch }): Promise<Record<string, number>>;
  export function missingMetrics(counts: Record<string, number>, required: readonly string[]): string[];
  ```
  The CLI command `smoke metrics` that uses these is registered in Task 13, because it needs the smoke target.

- [ ] **Step 1: Write the failing tests**

`test/wiring.test.ts` (`src(app)` is the concatenated text of every `.ts` file under `apps/<app>/src`):

```ts
const APPS = ["web", "api", "rt", "jobs"] as const;

it.each([["ws_connect", "rt"], ["update_bytes", "rt"], ["flush_ms", "rt"], ["snapshot_ms", "rt"], ["meter_check", "rt"], ["hyperdrive_ms", "api"]])
  ("metric %s is emitted in apps/%s", (name, app) => {
    expect(src(app)).toMatch(new RegExp(`metric\\(\\s*[\\w.]+\\s*,\\s*"${name}"`));
  });
it("binds METRICS to qj_metrics and qj_metrics_staging on api and rt", () => {
  for (const app of ["api", "rt"]) {
    const c = loadJsonc(`apps/${app}/wrangler.jsonc`);
    expect(c.analytics_engine_datasets).toEqual([{ binding: "METRICS", dataset: "qj_metrics" }]);
    expect(c.env.production.analytics_engine_datasets).toEqual([{ binding: "METRICS", dataset: "qj_metrics" }]);
    expect(c.env.staging.analytics_engine_datasets).toEqual([{ binding: "METRICS", dataset: "qj_metrics_staging" }]);
  }
});
it("enables observability on every Worker, sampling 1 on staging and 0.1 on production", () => {
  for (const app of [...APPS, "cache"]) expect(loadJsonc(`apps/${app}/wrangler.jsonc`).observability.enabled).toBe(true);
  for (const app of APPS) {
    const c = loadJsonc(`apps/${app}/wrangler.jsonc`);
    expect(c.env.staging.observability?.head_sampling_rate ?? c.observability.head_sampling_rate).toBe(1);
    expect(c.env.production.observability.head_sampling_rate).toBe(0.1);
  }
});
it("wraps every default export and all three DO classes with the Sentry helpers", () => {
  for (const app of APPS) expect(src(app)).toMatch(/export default withSentry\(/);
  expect((src("rt").match(/sentryDurableObject\(/g) ?? []).length).toBeGreaterThanOrEqual(3);
});
it("pins wrangler at or above 4.107, the first release with exports", () => {
  const [major, minor] = String(loadYaml("pnpm-workspace.yaml").catalog.wrangler).split(".").map(Number);
  expect(major).toBe(4);
  expect(minor).toBeGreaterThanOrEqual(107);
});
it("turns preview URLs on for the staging api and web", () => {
  for (const app of ["api", "web"]) expect(loadJsonc(`apps/${app}/wrangler.jsonc`).env.staging.preview_urls).toBe(true);
});
it("keeps test-only switches out of production", () => {
  for (const app of APPS) expect(JSON.stringify(loadJsonc(`apps/${app}/wrangler.jsonc`).env.production)).not.toMatch(/QJ_OUTBOX|INTERNAL_TOKEN/);
});
```

`test/metrics.test.ts`:

```ts
it("builds the dataset query and rejects unsafe names", () => {
  expect(metricsSql("qj_metrics_staging", 15)).toBe(
    "SELECT blob1 AS name, SUM(_sample_interval) AS n FROM qj_metrics_staging WHERE timestamp > NOW() - INTERVAL '15' MINUTE GROUP BY name");
  expect(() => metricsSql("qj_metrics; DROP", 15)).toThrow("invalid dataset");
});
it("posts the SQL with a bearer token and parses counts", async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  const fakeFetch = (async (url: string, init: RequestInit) => {
    seen = { url, init };
    return Response.json({ data: [{ name: "ws_connect", n: "10" }, { name: "flush_ms", n: 4 }] });
  }) as unknown as typeof fetch;
  const counts = await queryMetricCounts({ accountId: "acc1", apiToken: "tok", dataset: "qj_metrics", minutes: 15, fetch: fakeFetch });
  expect(seen!.url).toBe("https://api.cloudflare.com/client/v4/accounts/acc1/analytics_engine/sql");
  expect(seen!.init.method).toBe("POST");
  expect(new Headers(seen!.init.headers).get("authorization")).toBe("Bearer tok");
  expect(seen!.init.body).toBe(metricsSql("qj_metrics", 15));
  expect(counts).toEqual({ ws_connect: 10, flush_ms: 4 });
});
it("names the six spec metrics and lists the missing ones", () => {
  expect(METRIC_NAMES).toEqual(["ws_connect", "update_bytes", "flush_ms", "snapshot_ms", "meter_check", "hyperdrive_ms"]);
  expect(missingMetrics({ ws_connect: 3, flush_ms: 0 }, ["ws_connect", "flush_ms", "meter_check"])).toEqual(["flush_ms", "meter_check"]);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/ops exec vitest run test/wiring.test.ts test/metrics.test.ts`
Expected: FAIL: `metrics.test.ts` cannot resolve `../src/metrics`; in `wiring.test.ts` the `preview_urls` test fails (Plan 01 does not write that key; contract 1.3 names it as this plan's seam in `env.staging` of `apps/api` and `apps/web`). Any other wiring failure is a defect to fix as described above.

- [ ] **Step 3: Implement `metrics.ts`; add `preview_urls` to the two staging blocks.**

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/ops exec vitest run test/wiring.test.ts test/metrics.test.ts`
Expected: PASS, 12 tests in `wiring.test.ts` and 3 in `metrics.test.ts`.

- [ ] **Step 5: Commit**

```bash
git add tools/ops/src/metrics.ts tools/ops/test/wiring.test.ts tools/ops/test/metrics.test.ts apps/api/wrangler.jsonc apps/web/wrangler.jsonc
git commit -m "test(ops): verify metric emission points and worker observability config"
```

### Task 13: Smoke library (targets, magic-link session, healthz, snapshot)

**Files:**
- Create: `tools/ops/src/target.ts`, `session.ts`, `healthz.ts`, `snapshot.ts`, `logs.ts`
- Create: `tools/ops/test/target.test.ts`, `session.test.ts`, `healthz.test.ts`, `snapshot.test.ts`, `logs.test.ts`
- Modify: `tools/ops/src/cli.ts` (commands `healthz`, `mint-key`, `snapshot`, `evict`, `metrics`)

**Interfaces:**
- Consumes: `/internal/outbox?to=` with `X-QJ-Internal-Token` returning the stored `MessengerSendInput` or 404 (contract 6.3, D14); Better Auth `POST /auth/sign-in/magic-link` and `GET /auth/magic-link/verify?token=` (without `callbackURL` it answers with the session instead of redirecting; the bearer plugin adds the `set-auth-token` response header); REST routes and DTOs of contract 6.3; `HealthzBody` and the per-Worker check names of contract 5.12; `frame`, `frameType`, `FRAME` from `@quincejam/protocol/frames`; `LoroDoc` from `loro-crdt`; rt's `POST /internal/evict` with body `{ kind: "board", id }` and `X-QJ-Internal-Token`, registered on staging and development only (Plan 04 Task 12, spec 8.5). The self-host stack is not a target of this library: Plan 07 Task 15 owns that flow (`apps/selfhost/test/smoke.ts`), and Task 20 below calls it.
- Produces:
  ```ts
  // target.ts
  export interface SmokeTarget {
    name: "staging" | "local";
    webUrl: string; apiUrl: string; rtUrl: string; jobsUrl: string | null;
    internalToken: string;
    metricsDataset: string | null;
  }
  export function resolveTarget(env: Record<string, string | undefined>): SmokeTarget;   // reads SMOKE_TARGET, SMOKE_WEB_URL, SMOKE_INTERNAL_TOKEN
  // logs.ts
  export function parseLogLines(text: string): Record<string, unknown>[];   // per line: JSON.parse from the first "{"; lines that fail are skipped
  export function svcsForRequestId(lines: Record<string, unknown>[], reqId: string): string[];   // distinct svc values, in first-seen order
  // session.ts
  export interface Session { email: string; headers: Record<string, string>; userId: string; workspaceId: string }
  export interface SessionDeps { fetch?: typeof fetch; timeoutMs?: number; intervalMs?: number }
  export function smokeEmail(runId: string, purpose: string): string;     // `qj-smoke+${purpose}-${runId}@smoke.quincejam.com`
  export function requestMagicLink(t: SmokeTarget, email: string, deps?: SessionDeps): Promise<void>;
  export function readMagicLink(t: SmokeTarget, email: string, deps?: SessionDeps): Promise<string>;   // tags.url of the newest magic-link message
  export function signIn(t: SmokeTarget, email: string, deps?: SessionDeps): Promise<Session>;
  export function createApiKey(t: SmokeTarget, s: Session, scopes: string[], deps?: SessionDeps): Promise<{ id: string; key: string }>;
  export function revokeApiKey(t: SmokeTarget, s: Session, id: string, deps?: SessionDeps): Promise<void>;
  // healthz.ts
  export interface HealthExpectation { worker: "web" | "api" | "rt" | "jobs"; url: string; required: Record<string, "ok" | "skip">; timeoutMs: number }
  export function healthPlan(t: SmokeTarget): HealthExpectation[];
  export function checkHealthz(t: SmokeTarget, deps?: { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> }): Promise<void>;
  // snapshot.ts
  export function resolveWsUrl(t: SmokeTarget, wsUrl: string): string;
  export function pushUntilSnapshot(t: SmokeTarget, s: Session, opts?: { reqId?: string; timeoutMs?: number; fetch?: typeof fetch }):
    Promise<{ boardId: string; snapshotSeq: number; sizeBytes: number; reqId: string }>;
  export function readBoardBytes(t: SmokeTarget, s: Session, boardId: string, opts?: { timeoutMs?: number; fetch?: typeof fetch }): Promise<{ text: string; frames: number }>;
  export function postEvict(t: SmokeTarget, boardId: string, deps?: { fetch?: typeof fetch }): Promise<void>;
  export function evictAndReload(t: SmokeTarget, s: Session, opts?: { timeoutMs?: number; fetch?: typeof fetch }): Promise<{ boardId: string; textLength: number }>;
  ```

  Decisions the signatures do not carry:

  | Target | `webUrl` | `apiUrl` / `rtUrl` / `jobsUrl` | internal token | dataset |
  |---|---|---|---|---|
  | `staging` | `https://staging.quincejam.com` | `https://api.staging.quincejam.com` / `https://rt.staging.quincejam.com` / `null` | `SMOKE_INTERNAL_TOKEN`, required | `qj_metrics_staging` |
  | `local` | `SMOKE_WEB_URL` or `http://localhost:5173` | `<web>/api`, `<web>/rt`, `<web>/jobs` | `dev-internal-token` | `null` |

  `resolveTarget` throws `SMOKE_TARGET must be staging or local` for anything else, including `production` (no outbox and no internal token exist there) and `selfhost` (that stack has no outbox; its smoke is Plan 07's).

  - `requestMagicLink`: `POST {api}/auth/sign-in/magic-link` with JSON `{ email, callbackURL: "/" }` (a relative path is always a trusted callback; `signIn` never follows it), expects 200.
  - `readMagicLink`: polls every `intervalMs` (default 500) for at most `timeoutMs` (default 15000): `GET {api}/internal/outbox?to=<email>` with `X-QJ-Internal-Token`; 404 means "not yet"; a 200 body whose `template` is not `magic-link` throws. Timeout throws `no magic link for <email> after 15000ms`.
  - `signIn`: request, read, then call `GET {api}/auth/magic-link/verify?token=<token>` where `token` is taken from the query of `tags.url` (so the API-level sign-in does not depend on which origin the link was built for; the Playwright test in Task 15 opens the link as given). The session token is the `set-auth-token` response header, else the JSON body's `token`; neither present throws `sign-in returned no session token`. `headers` is `{ Authorization: "Bearer <token>" }`. Then `GET {api}/v1/me`: `userId = user.id`, `workspaceId = workspaces[0].id` (the personal workspace).
  - `createApiKey`: `POST {api}/v1/api-keys` with `{ workspace_id, name: "smoke", scopes, mode: "live" }`, expects 201 and a `key` matching `/^qj_live_[a-z0-9]{8}_[0-9a-f]{64}$/`.
  - `healthPlan`: web `{web}/healthz` requires `postgres`, `blobs`, `queue` all `skip`; api `{api}/healthz?deep=1` requires `postgres`, `blobs`, `queue` all `ok`; rt `{rt}/healthz?deep=1` requires `postgres: "skip"`, `blobs: "ok"`, `queue: "ok"`, `do: "ok"`; jobs (only when `jobsUrl` is set) `{jobs}/healthz?deep=1` requires `postgres: "ok"`, `blobs: "ok"`, `queue: "skip"`, `cron: "ok"`. `timeoutMs` is 30000 (absorbs a Neon cold start) except jobs, 360000 (the first five-minute cron must have run).
  - `checkHealthz`: for each expectation, retry every 2 s until the deadline; pass needs HTTP 200, `runtime === "cloudflare"`, a non-empty `version` that is not `"dev"` on `staging` (a deployed Worker always has `VERSION.id`), every required check equal, and, for api and rt, the response header `X-QJ-Request-Id` equal to the id sent on that request (contract 5.12: only the Hono `requestId` middleware echoes the header, and api and rt use it; the web and jobs health handlers are plain `fetch` handlers and need not echo it). Failure throws `<worker> healthz: <reason>`, for example `api healthz: postgres=fail`.
  - `resolveWsUrl`: `staging` returns `wsUrl` unchanged (the smoke must exercise the URL the API hands out). `local` rebases the part from `/v1/` onward onto `rtUrl` with `ws:` or `wss:`, because a test stack may listen on a port other than the one in `PUBLIC_RT_URL`.
  - `pushUntilSnapshot`: `POST {api}/v1/boards` `{ workspace_id, title: "smoke <reqId>" }` (201), `POST {api}/v1/boards/:id/ticket` `{}` (201: the api answers 201 for the POSTs that mint something, contract 6.1), all with `X-QJ-Request-Id: reqId` (default: a new UUIDv7); open a WebSocket to `resolveWsUrl(...) + "&rid=" + reqId`; wait for a frame whose `frameType` is `FRAME.HELLO` (0x01); then with one `LoroDoc`, four times: insert 400,000 random characters from a 64-character alphabet into text container `smoke`, `commit()`, and send `frame.update(doc.export({ mode: "update", from: versionBeforeTheInsert }))`. That is at least 1.2 MB after any compression, above the BoardRoom snapshot threshold of 1 MB, with each frame under the 1 MiB frame limit and the total under the free plan's 10,485,760 byte board limit. Then poll `GET {api}/v1/boards/:id` every 2 s, sending one 1-character update every 5 s to keep the room active (the 60 s activity trigger is the fallback), until `snapshot_seq >= 1`; default `timeoutMs` 90000. An `ERROR` frame (0x7f) at any point throws with its `code`. Returns the board's `snapshot_seq` and `size_bytes`. Finally `GET {api}/v1/admin/boards/:id/stats` must be 200 with `snapshot_seq >= 1` and `GET {api}/v1/admin/workspaces/:workspaceId/meter` must be 200 (the smoke user owns its personal workspace).
  - `readBoardBytes`: `POST {api}/v1/boards/:id/ticket` `{}`, open a new WebSocket to `resolveWsUrl(...)`, wait for `FRAME.HELLO`, send `frame.sync(new Uint8Array())` (an empty version vector asks for everything), import every `syncReply` or `snapshot` frame that arrives within 2 s of the first one into an empty `LoroDoc`, close the socket, and return `getText("smoke").toString()` with the number of frames imported. Default `timeoutMs` 20000; no reply in that time throws `no sync reply for board <id>`.
  - `evictAndReload` (spec 8.5: forced eviction on staging proves the reload path): create a board (`title: "smoke evict <runId>"`), mint a ticket, connect, and send one `frame.update` that inserts the 64-character marker `evict-<runId>` padded with `x` into text container `smoke`; wait 3 s (longer than the 2 s flush window, so the update is in the room's SQLite and not only in memory); close the socket; `postEvict` (`POST {rt}/internal/evict` with JSON `{ kind: "board", id: boardId }` and `X-QJ-Internal-Token`; a 404 throws `evict route not registered on <target>`, any other non-2xx throws `evict failed: <status>`); then `readBoardBytes` must return exactly the marker. The evicted room has no in-memory document, so the only source for the reply is what it reloads from storage. A mismatch throws `state lost across eviction: expected 64 characters, got <n>`. The board is deleted (204) before returning.
  - CLI: `healthz` runs `checkHealthz`. `mint-key` signs in as `smokeEmail(SMOKE_RUN_ID, "loadgen")`, creates a key with scopes `boards:read`, `boards:write`, then, when `GITHUB_ENV` is set, prints `::add-mask::<key>` and appends `QJ_API_KEY=<key>` to that file; otherwise prints the key on a line of its own before the success line. `snapshot` signs in as `smokeEmail(SMOKE_RUN_ID, "snapshot")`, runs `pushUntilSnapshot`, then deletes the board (204). `evict` signs in as `smokeEmail(SMOKE_RUN_ID, "evict")` and runs `evictAndReload`. `metrics [--minutes 15] [--require a,b,c]` queries `target.metricsDataset` (a target without one fails with `metrics needs a cloud target`) through `queryMetricCounts` (Task 12) with `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_ANALYTICS_TOKEN`, polling every 20 s for at most 300 s until `missingMetrics` is empty; default `--require` is all six `METRIC_NAMES`; it prints `ok metrics ws_connect=10 update_bytes=...`. `SMOKE_RUN_ID` defaults to 8 random hex characters. Success lines: `ok healthz web api rt` (plus `jobs` when checked), `ok mint-key <the 8-character prefix>`, `ok snapshot board=<uuid> seq=<n>`, `ok evict board=<uuid> reloaded=64`.

- [ ] **Step 1: Write the failing tests** (a `router` helper in each file maps `"<METHOD> <path>"` to a response and records requests)

```ts
// target.test.ts
it("resolves staging and local", () => {
  expect(resolveTarget({ SMOKE_TARGET: "staging", SMOKE_INTERNAL_TOKEN: "t" })).toEqual({
    name: "staging", webUrl: "https://staging.quincejam.com", apiUrl: "https://api.staging.quincejam.com", rtUrl: "https://rt.staging.quincejam.com",
    jobsUrl: null, internalToken: "t", metricsDataset: "qj_metrics_staging" });
  expect(resolveTarget({ SMOKE_TARGET: "local" })).toMatchObject({ webUrl: "http://localhost:5173", apiUrl: "http://localhost:5173/api",
    rtUrl: "http://localhost:5173/rt", jobsUrl: "http://localhost:5173/jobs", internalToken: "dev-internal-token", metricsDataset: null });
});
it("refuses production, selfhost and a staging run without the internal token", () => {
  expect(() => resolveTarget({ SMOKE_TARGET: "production" })).toThrow("SMOKE_TARGET must be staging or local");
  expect(() => resolveTarget({ SMOKE_TARGET: "selfhost" })).toThrow("SMOKE_TARGET must be staging or local");
  expect(() => resolveTarget({ SMOKE_TARGET: "staging" })).toThrow("SMOKE_INTERNAL_TOKEN is required for staging");
});

// logs.test.ts
it("parses JSON lines and skips everything else", () => {
  const text = ['[wrangler:info] GET /healthz 200', '{"lvl":"info","msg":"request","svc":"api","reqId":"r1"}', 'rt | {"lvl":"info","msg":"x","svc":"rt","reqId":"r1"}', "{broken", ""].join("\n");
  expect(parseLogLines(text)).toHaveLength(2);
  expect(svcsForRequestId(parseLogLines(text), "r1")).toEqual(["api", "rt"]);
});

// session.test.ts
const staging = resolveTarget({ SMOKE_TARGET: "staging", SMOKE_INTERNAL_TOKEN: "tok" });
it("polls the outbox until the message lands", async () => {
  let n = 0;
  const r = router({ "GET /internal/outbox": () => (++n < 3 ? new Response(null, { status: 404 })
    : Response.json({ template: "magic-link", channel: "email", to: "a@b.c", tags: { url: "https://x.test/auth/magic-link/verify?token=abc" }, idempotencyKey: "k" })) });
  expect(await readMagicLink(staging, "a@b.c", { fetch: r.fetch, intervalMs: 1 })).toBe("https://x.test/auth/magic-link/verify?token=abc");
  expect(n).toBe(3);
  expect(r.requests[0]!.headers.get("X-QJ-Internal-Token")).toBe("tok");
  expect(new URL(r.requests[0]!.url).searchParams.get("to")).toBe("a@b.c");
});
it("times out with the address in the message, and rejects another template", async () => {
  const none = router({ "GET /internal/outbox": () => new Response(null, { status: 404 }) });
  await expect(readMagicLink(staging, "a@b.c", { fetch: none.fetch, intervalMs: 1, timeoutMs: 5 })).rejects.toThrow("no magic link for a@b.c after 5ms");
  const otp = router({ "GET /internal/outbox": () => Response.json({ template: "email-otp", tags: {} }) });
  await expect(readMagicLink(staging, "a@b.c", { fetch: otp.fetch })).rejects.toThrow("expected template magic-link, got email-otp");
});
it("signs in by token against the target API, whatever origin the link names", async () => {
  const r = router({
    "POST /auth/sign-in/magic-link": () => Response.json({ status: true }),
    "GET /internal/outbox": () => Response.json({ template: "magic-link", tags: { url: "http://elsewhere:5173/api/auth/magic-link/verify?token=abc&callbackURL=%2F" } }),
    "GET /auth/magic-link/verify": () => Response.json({ token: "sess_body" }, { headers: { "set-auth-token": "sess_header" } }),
    "GET /v1/me": () => Response.json({ user: { id: "u1" }, workspaces: [{ id: "w1" }] }),
    "POST /v1/api-keys": () => Response.json({ id: "k1", key: `qj_live_abcd1234_${"0".repeat(64)}` }, { status: 201 }),
  });
  const s = await signIn(staging, "a@b.c", { fetch: r.fetch });
  expect(await r.byRoute["POST /auth/sign-in/magic-link"]![0]!.json()).toEqual({ email: "a@b.c", callbackURL: "/" });
  expect(r.byRoute["GET /auth/magic-link/verify"]![0]!.url).toBe("https://api.staging.quincejam.com/auth/magic-link/verify?token=abc");
  expect(s).toEqual({ email: "a@b.c", headers: { Authorization: "Bearer sess_header" }, userId: "u1", workspaceId: "w1" });
  const k = await createApiKey(staging, s, ["boards:read", "boards:write"], { fetch: r.fetch });
  expect(await r.byRoute["POST /v1/api-keys"]![0]!.json()).toEqual({ workspace_id: "w1", name: "smoke", scopes: ["boards:read", "boards:write"], mode: "live" });
  expect(k.key).toMatch(/^qj_live_[a-z0-9]{8}_[0-9a-f]{64}$/);
});
it("builds throwaway addresses", () => {
  expect(smokeEmail("123-1", "login")).toBe("qj-smoke+login-123-1@smoke.quincejam.com");
});

// healthz.test.ts
it("plans the checks per Worker", () => {
  expect(healthPlan(staging)).toEqual([
    { worker: "web", url: "https://staging.quincejam.com/healthz", required: { postgres: "skip", blobs: "skip", queue: "skip" }, timeoutMs: 30_000 },
    { worker: "api", url: "https://api.staging.quincejam.com/healthz?deep=1", required: { postgres: "ok", blobs: "ok", queue: "ok" }, timeoutMs: 30_000 },
    { worker: "rt", url: "https://rt.staging.quincejam.com/healthz?deep=1", required: { postgres: "skip", blobs: "ok", queue: "ok", do: "ok" }, timeoutMs: 30_000 },
  ]);
  expect(healthPlan(resolveTarget({ SMOKE_TARGET: "local" }))[3]).toEqual(
    { worker: "jobs", url: "http://localhost:5173/jobs/healthz?deep=1", required: { postgres: "ok", blobs: "ok", queue: "skip", cron: "ok" }, timeoutMs: 360_000 });
});
it("fails with the Worker and the failing check, and rejects a dev version or a lost request id", async () => {
  const body = (checks: object, version = "v1") => ({ version, runtime: "cloudflare", checks });
  const ok = { postgres: "ok", blobs: "ok", queue: "ok", do: "ok" };
  const answering = (api: object, echo = true) => (async (url: string, init: RequestInit) => {
    const id = new Headers(init.headers).get("X-QJ-Request-Id")!;
    const b = url.includes("api.") ? api : url.includes("rt.") ? body({ ...ok, postgres: "skip" }) : body({ postgres: "skip", blobs: "skip", queue: "skip" });
    return Response.json(b, { status: (b as any).checks.postgres === "fail" ? 503 : 200, headers: echo ? { "X-QJ-Request-Id": id } : {} });
  }) as unknown as typeof fetch;
  const noSleep = async () => {};
  await expect(checkHealthz(staging, { fetch: answering(body(ok)), sleep: noSleep })).resolves.toBeUndefined();
  await expect(checkHealthz(staging, { fetch: answering(body({ ...ok, postgres: "fail" })), sleep: noSleep })).rejects.toThrow("api healthz: postgres=fail");
  await expect(checkHealthz(staging, { fetch: answering(body(ok, "dev")), sleep: noSleep })).rejects.toThrow("api healthz: version=dev");
  await expect(checkHealthz(staging, { fetch: answering(body(ok), false), sleep: noSleep })).rejects.toThrow("api healthz: X-QJ-Request-Id not echoed");
});

// snapshot.test.ts
it("uses ws_url as given on staging and rebases it on local", () => {
  const given = "wss://rt.staging.quincejam.com/v1/boards/b1/ws?ticket=t";
  expect(resolveWsUrl(staging, given)).toBe(given);
  expect(resolveWsUrl(resolveTarget({ SMOKE_TARGET: "local", SMOKE_WEB_URL: "http://localhost:8791" }), "ws://localhost:5173/rt/v1/boards/b1/ws?ticket=t"))
    .toBe("ws://localhost:8791/rt/v1/boards/b1/ws?ticket=t");
});
it("evicts a board room on rt with the internal token, and fails loudly where the route is not registered", async () => {
  const ok = router({ "POST /internal/evict": () => Response.json({ evicted: true }, { status: 202 }) });
  await expect(postEvict(staging, "b1", { fetch: ok.fetch })).resolves.toBeUndefined();
  const sent = ok.byRoute["POST /internal/evict"]![0]!;
  expect(new URL(sent.url).origin).toBe("https://rt.staging.quincejam.com");
  expect(sent.headers.get("X-QJ-Internal-Token")).toBe("tok");
  expect(await sent.json()).toEqual({ kind: "board", id: "b1" });
  const missing = router({ "POST /internal/evict": () => new Response(null, { status: 404 }) });
  await expect(postEvict(staging, "b1", { fetch: missing.fetch })).rejects.toThrow("evict route not registered on staging");
});
```

`pushUntilSnapshot`, `readBoardBytes` and `evictAndReload` talk to a real stack and are exercised by Task 14 (local) and Task 18 (staging).

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/ops exec vitest run test/target.test.ts test/logs.test.ts test/session.test.ts test/healthz.test.ts test/snapshot.test.ts`
Expected: FAIL, cannot resolve `../src/target` (and the other four modules).

- [ ] **Step 3: Implement the five modules and the five CLI commands** by the interfaces and the decisions above. With a fake `sleep`, `checkHealthz` counts elapsed time as the sum of sleeps so the deadline still ends the loop.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/ops exec vitest run test/target.test.ts test/logs.test.ts test/session.test.ts test/healthz.test.ts test/snapshot.test.ts`
Expected: PASS, 11 tests.

- [ ] **Step 5: Commit**

```bash
git add tools/ops/src tools/ops/test
git commit -m "feat(ops): add smoke library for healthz, magic-link sessions and snapshots"
```

### Task 14: `X-QJ-Request-Id` propagation test across web, api, rt and jobs

**Files:**
- Create: `tools/ops/vitest.integration.config.ts`, `tools/ops/integration/stack.ts`, `tools/ops/integration/request-id.test.ts`

**Interfaces:**
- Consumes: Task 13 (`resolveTarget`, `signIn`, `smokeEmail`, `pushUntilSnapshot`, `parseLogLines`, `svcsForRequestId`); the multi-config `wrangler dev` command of contract 4.9; the propagation rules of contract 5.12 (api echoes and logs the header; rt takes the id from the upgrade header or query `rid` and stamps it on `board.snapshotted`; jobs logs with the message's `reqId`). Preconditions, also run by CI: `pnpm db:up && pnpm db:migrate && pnpm db:seed && pnpm turbo run build`, and `apps/api/.dev.vars` and `apps/rt/.dev.vars` copied from their `.dev.vars.example` (the only two Workers that have one).
- Produces:
  ```ts
  // integration/stack.ts
  export function startStack(opts?: { port?: number }): Promise<{ target: SmokeTarget; logText(): string; stop(): Promise<void> }>;
  ```
  Spawns, from the repo root with piped stdio, `pnpm exec wrangler dev -c apps/web/wrangler.jsonc -c apps/api/wrangler.jsonc -c apps/rt/wrangler.jsonc -c apps/jobs/wrangler.jsonc --persist-to <fresh temp dir> --port 8791`; collects stdout and stderr into one buffer; resolves when `GET http://localhost:8791/healthz` answers 200 (deadline 60 s); `target` is `resolveTarget({ SMOKE_TARGET: "local", SMOKE_WEB_URL: "http://localhost:8791" })`; `stop()` sends SIGTERM and removes the temp dir. `vitest.integration.config.ts` is `nodeProject({ test: { include: ["integration/**/*.test.ts"], testTimeout: 180_000, hookTimeout: 90_000, fileParallelism: false } })`. The `svc` values are the short Worker names `api`, `rt` and `jobs` (contract 5.12), and the test matches them exactly.

- [ ] **Step 1: Write the failing test**

```ts
let stack: Awaited<ReturnType<typeof startStack>>;
beforeAll(async () => { stack = await startStack(); });
afterAll(async () => { await stack?.stop(); });

const svcIs = (name: string) => (s: string) => s === name;   // contract 5.12: svc is the short Worker name

it("echoes the caller's id through the front door and generates one when absent", async () => {
  const id = uuidv7();
  for (const path of ["/api/healthz", "/rt/healthz"]) {            // through the web front door, so web forwards the header unchanged
    const res = await fetch(stack.target.webUrl + path, { headers: { "X-QJ-Request-Id": id } });
    expect(res.headers.get("X-QJ-Request-Id"), path).toBe(id);
  }
  const bare = await fetch(`${stack.target.webUrl}/api/healthz`);
  expect(bare.headers.get("X-QJ-Request-Id")).toMatch(/^[\w-]{16,}$/);          // generated when the caller sends none
});

it("carries one id from the API call to the realtime room to the jobs consumer", async () => {
  const reqId = uuidv7();
  const session = await signIn(stack.target, smokeEmail(reqId.slice(-8), "reqid"));
  const snap = await pushUntilSnapshot(stack.target, session, { reqId });
  expect(snap.snapshotSeq).toBeGreaterThanOrEqual(1);          // jobs consumed board.snapshotted and updated the boards row

  await expect.poll(() => svcsForRequestId(parseLogLines(stack.logText()), reqId).some(svcIs("jobs")), { timeout: 30_000 }).toBe(true);
  const lines = parseLogLines(stack.logText()).filter((l) => l.reqId === reqId);
  const svcs = svcsForRequestId(lines, reqId);
  expect(svcs.some(svcIs("api"))).toBe(true);
  expect(svcs.some(svcIs("rt"))).toBe(true);
  expect(svcs.some(svcIs("jobs"))).toBe(true);

  const apiRequest = lines.find((l) => svcIs("api")(String(l.svc)) && l.msg === "request")!;
  expect(apiRequest).toMatchObject({ lvl: "info", msg: "request", reqId });      // the spec's line shape { lvl, msg, reqId, wid, bid, uid, ms }
  expect(typeof apiRequest.ms).toBe("number");
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/ops run test:integration`
Expected: FAIL, cannot resolve `./stack`.

- [ ] **Step 3: Implement `startStack` and the integration config** as specified.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm db:up && pnpm db:migrate && pnpm db:seed && pnpm turbo run build && pnpm --filter @quincejam/ops run test:integration`
Expected: PASS, 2 tests, in under 3 minutes. A missing `rt` or `jobs` service in the second test is a propagation defect in Plan 04 or 05 (contract 5.12); fix it there in a separate commit.

- [ ] **Step 5: Commit**

```bash
git add tools/ops/vitest.integration.config.ts tools/ops/integration
git commit -m "test(ops): prove X-QJ-Request-Id propagation from api through rt to jobs"
```

### Task 15: Playwright smoke (magic-link login, wasm delivery)

**Files:**
- Create: `tools/ops/playwright.config.ts`, `tools/ops/e2e/login.ts`, `tools/ops/e2e/magic-link-login.spec.ts`, `tools/ops/e2e/wasm-delivery.spec.ts`

**Interfaces:**
- Consumes: `resolveTarget`, `smokeEmail`, `readMagicLink` (Task 13); SPA test ids of contract 8.4: `/login` has `login-email`, `login-magic-link-submit`, `login-sent`; `/` has `user-menu`; `/debug/sync/:boardId` has `sync-status` (text `connected` once both engines run). Plan 06 Task 17 loads `qj_doc_bg.wasm` and the Loro wasm by URL on that page, never inlined. `GET /v1/me`, `POST /v1/boards`, `DELETE /v1/boards/:id` (contract 6.3) with the session cookie.
- Produces: `pnpm --filter @quincejam/ops run smoke:e2e`, driven by `SMOKE_TARGET`. `playwright.config.ts`: `testDir: "./e2e"`, `timeout: 60_000`, `retries: process.env.CI ? 1 : 0`, `reporter: [["list"], ["html", { open: "never" }]]`, `use: { baseURL: resolveTarget(process.env).webUrl, trace: "retain-on-failure" }`, one project `chromium` (`devices["Desktop Chrome"]`).

  `e2e/login.ts` exports `login(page: Page, target: SmokeTarget, email: string): Promise<void>`, the four steps both specs share: fill the form, wait for `login-sent`, open the link from the outbox, wait for `user-menu`.

  `wasm-delivery.spec.ts` covers spec 16.8 ("brotli and streaming compile are required on the web Worker"), which no other test reaches on a deployed stack. Streaming compile needs the `application/wasm` content type; when it is missing, the wasm-bindgen loader of both engines logs a console warning that names `instantiateStreaming` and falls back to a buffered compile, so the test fails on any such warning. Brotli is asserted on `staging` only (the Cloudflare edge compresses; `wrangler dev` and Vite do not), by fetching each wasm URL the page loaded with `Accept-Encoding: br` alone, so the answer does not depend on which encodings the browser prefers. If the brotli assertion fails on staging, stop and raise it with the owner: it is a delivery property of the `qj-web-staging` assets, not something this plan can change.

- [ ] **Step 1: Write the tests** (`e2e/login.ts`, `e2e/magic-link-login.spec.ts`, `e2e/wasm-delivery.spec.ts`)

```ts
// e2e/login.ts
import { type Page, expect } from "@playwright/test";

export async function login(page: Page, target: SmokeTarget, email: string): Promise<void> {
  await page.goto("/login");
  await page.getByTestId("login-email").fill(email);
  await page.getByTestId("login-magic-link-submit").click();
  await expect(page.getByTestId("login-sent")).toBeVisible();
  await page.goto(await readMagicLink(target, email));          // the link exactly as the user would receive it
  await expect(page.getByTestId("user-menu")).toBeVisible({ timeout: 15_000 });
}

// e2e/magic-link-login.spec.ts
import { expect, test } from "@playwright/test";

test("a new user signs in with a magic link and lands on the workspace home", async ({ page }) => {
  const target = resolveTarget(process.env);
  await login(page, target, smokeEmail(process.env.SMOKE_RUN_ID ?? Date.now().toString(36), "login"));
  expect(new URL(page.url()).origin).toBe(new URL(target.webUrl).origin);
});

// e2e/wasm-delivery.spec.ts
import { expect, test } from "@playwright/test";

test("the engine wasm is compiled by streaming and, on staging, served with brotli", async ({ page, request }) => {
  const target = resolveTarget(process.env);
  const wasm = new Set<string>();
  const fallbacks: string[] = [];
  page.on("response", (r) => { if (r.headers()["content-type"]?.includes("application/wasm")) wasm.add(r.url()); });
  page.on("console", (m) => { if (m.text().includes("instantiateStreaming")) fallbacks.push(m.text()); });

  await login(page, target, smokeEmail(process.env.SMOKE_RUN_ID ?? Date.now().toString(36), "wasm"));
  const origin = { Origin: target.webUrl };                     // page.request sends the session cookie of this browser context
  const me = await (await page.request.get(`${target.apiUrl}/v1/me`, { headers: origin })).json();
  const created = await page.request.post(`${target.apiUrl}/v1/boards`, { headers: origin, data: { workspace_id: me.workspaces[0].id, title: "smoke wasm" } });
  expect(created.status()).toBe(201);
  const boardId = (await created.json()).id as string;

  await page.goto(`/debug/sync/${boardId}`);
  await expect(page.getByTestId("sync-status")).toHaveText("connected", { timeout: 30_000 });
  expect([...wasm].some((u) => u.includes("qj_doc_bg"))).toBe(true);
  expect(wasm.size).toBeGreaterThanOrEqual(2);                  // qj-doc and loro-crdt, each fetched by URL
  expect(fallbacks).toEqual([]);                                // no fallback from WebAssembly.instantiateStreaming

  if (target.name === "staging") {
    for (const url of wasm) {
      const res = await request.get(url, { headers: { "Accept-Encoding": "br" } });
      expect(res.headers()["content-type"], url).toContain("application/wasm");
      expect(res.headers()["content-encoding"], url).toBe("br");
    }
  }
  expect((await page.request.delete(`${target.apiUrl}/v1/boards/${boardId}`, { headers: origin })).status()).toBe(204);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/ops exec playwright install chromium && SMOKE_TARGET=local pnpm --filter @quincejam/ops run smoke:e2e` with nothing listening on port 5173.
Expected: FAIL, `page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:5173/login`.

- [ ] **Step 3: Run to verify pass**

In one terminal `pnpm db:up && pnpm db:migrate && pnpm db:seed && pnpm dev`; in another `SMOKE_TARGET=local pnpm --filter @quincejam/ops run smoke:e2e`.
Expected: `2 passed` (on `local` the brotli block is not entered; it first runs in Task 18's `smoke` job against staging).

- [ ] **Step 4: Commit**

```bash
git add tools/ops/playwright.config.ts tools/ops/e2e
git commit -m "test(ops): add playwright smoke for magic-link login and wasm delivery"
```

---

## Part D: workflows

Shared rules for all five workflows (asserted in `tools/ops/test/workflows.test.ts`):

- Action versions, checked against their latest releases on 2026-12-25: `actions/checkout@v7`, `pnpm/action-setup@v6`, `actions/setup-node@v7`, `actions/setup-go@v7`, `actions/setup-python@v7`, `astral-sh/setup-uv@v10.4.2` (a full tag: that action has published no floating major tag since v8), `dtolnay/rust-toolchain@stable`, `Swatinem/rust-cache@v2`, `actions/github-script@v9`, `actions/upload-artifact@v7`, `actions/download-artifact@v8`, `cloudflare/wrangler-action@v4`, `neondatabase/create-branch-action@v6`, `neondatabase/delete-branch-action@v3`, `docker/setup-buildx-action@v4`, `docker/login-action@v4`, `docker/build-push-action@v7`, `pypa/gh-action-pypi-publish@release/v1`.
- Every job starts with `actions/checkout@v7` then `./.github/actions/setup`.
- Workflow-level `env`: `TURBO_API: https://cache.quincejam.com`, `TURBO_TEAM: quincejam`. `TURBO_TOKEN` is not there: it is mapped into the `env` of the step that runs turbo, and pull request jobs get no token that can write (superseded on 2026-12-25 by the secrets baseline in Global Constraints; the first version of this line put `TURBO_TOKEN: ${{ secrets.TURBO_TOKEN }}` at workflow level).
- Empty-secret guard: the `secrets` context cannot be used in `if`. A first step maps the secret into its own `env` and writes `present=true` or `present=false` to `$GITHUB_OUTPUT`; each dependent step carries `if: steps.<id>.outputs.present == 'true'` and maps the secret into its own `env` (superseded on 2026-12-25; the first version mapped the secret into job-level `env`).
- `wrangler-action` steps set `packageManager: pnpm` and never set `wranglerVersion`: without it the action uses the wrangler already installed from the catalog (4.116.0).
- GitHub configuration names (created in Task 21): repository secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `TURBO_TOKEN`, `NEON_API_KEY`, `NEON_STAGING_DIRECT_URL`, `STAGING_INTERNAL_TOKEN`, `CLOUDFLARE_ANALYTICS_TOKEN`, `NPM_TOKEN`; repository variables `NEON_PROJECT_ID`, `PYPI_PUBLISH`; environment `production` (required reviewer: the owner) with secret `NEON_PRODUCTION_DIRECT_URL`.

### Task 16: Composite setup action and the full `ci.yml`

**Files:**
- Create: `.github/actions/setup/action.yml`, `tools/ops/test/workflows.test.ts`
- Modify: `.github/workflows/ci.yml` (replace Plan 01's minimal file)

**Interfaces:**
- Consumes: root scripts `db:up`, `db:migrate`, `db:seed`, `gen:check`, `size`, `test:e2e` (contract section 7); `check-do-lifecycle.ts` (Task 6); `smoke check-migrations` (Task 9); `test:integration` (Task 14).
- Produces:
  - Composite action, steps in order: `pnpm/action-setup@v6` (no version input; it reads `packageManager`), `actions/setup-node@v7` (`node-version-file: .node-version`, `cache: pnpm`), `dtolnay/rust-toolchain@stable` (`targets: wasm32-unknown-unknown`, `components: clippy, rustfmt`), `Swatinem/rust-cache@v2`, `actions/setup-go@v7` (`go-version-file: go.work`, which names the exact patch release, and `cache-dependency-path: go/*/go.sum`), `astral-sh/setup-uv@v10.4.2` (no inputs; `uv` downloads the interpreter that `sdks/python/pyproject.toml` asks for), `run: pnpm install --frozen-lockfile` (`shell: bash`). `uv` is part of the shared setup because Plan 06's `pnpm gen` exits 3 with `gen-sdks: missing tool: uv` without it (the Python SDK is generated through `uvx`), and `@quincejam/gen#test` runs the Python SDK tests with `uv run`; without it the drift check and the test task of the `verify` job cannot pass on a clean runner.
  - `ci.yml`: `on: { pull_request: {}, push: { branches: [main] } }`; `concurrency: { group: ci-${{ github.ref }}, cancel-in-progress: ${{ github.event_name == 'pull_request' }} }`; `permissions: { contents: read }`; four jobs:

  | Job | `if` | Steps after checkout and setup |
  |---|---|---|
  | `verify` (checkout with `fetch-depth: 0`, which `--affected` needs) | none | `pnpm db:up`; `pnpm turbo run lint check test build gen --affected`; `pnpm gen:check`; `cargo test --workspace --locked`; `for m in go/sdk go/loadgen go/mailrelay; do (cd "$m" && go test ./...); done`; `pnpm turbo run build --filter=@quincejam/web --filter=@quincejam/api --filter=@quincejam/rt --filter=@quincejam/jobs --filter=@quincejam/cache` (each is `wrangler deploy --dry-run --outdir dist`; cached when the affected run already built it); `pnpm size`; `pnpm --filter @quincejam/ops test && pnpm --filter @quincejam/scripts test` (always, because a change under `.github/` alone does not mark a package as affected); `! grep -rnE "pg_(try_)?advisory" apps packages --include="*.ts" --include="*.sql"`; `pnpm --filter @quincejam/ops run smoke check-migrations --base "$BASE"` with `BASE` = `origin/${{ github.base_ref }}` on pull requests and `${{ github.event.before }}` on pushes |
  | `lifecycle` (`fetch-depth: 0`) | `github.event_name == 'pull_request'` | `pnpm exec tsx tools/scripts/check-do-lifecycle.ts --base "origin/${{ github.base_ref }}"` with job env `QJ_ALLOW_DO_DELETE: ${{ contains(github.event.pull_request.labels.*.name, 'do-delete-approved') && '1' || '0' }}` |
  | `integration` | none | `pnpm db:up && pnpm db:migrate && pnpm db:seed`; `pnpm turbo run build`; `for a in api rt; do cp -n "apps/$a/.dev.vars.example" "apps/$a/.dev.vars"; done` (Plan 01 commits a `.dev.vars.example` for api and rt only; web and jobs hold no secret); `pnpm --filter @quincejam/web exec playwright install --with-deps chromium`; `pnpm test:e2e`; `pnpm --filter @quincejam/ops run test:integration` |
  | `preview` (`permissions: { contents: read, pull-requests: write }`; job env maps `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`) | `github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository` | `pnpm turbo run build --filter=@quincejam/api --filter=@quincejam/web`; then, each guarded by `if: env.CLOUDFLARE_API_TOKEN != ''`: in `apps/api` and then in `apps/web`, `pnpm exec wrangler versions upload --env staging --preview-alias pr-${{ github.event.number }} --tag pr-${{ github.event.number }} --message "PR #${{ github.event.number }} ${{ github.sha }}"` with step env `WRANGLER_OUTPUT_FILE_PATH: ${{ runner.temp }}/<app>.ndjson`; then `actions/github-script@v9` that reads both files, takes the line whose `type` is `version-upload`, uses `preview_alias_url ?? preview_url`, and creates or updates the one comment that starts with `<!-- qj-preview -->` |

  The preview comment lists `qj-api-staging` and `qj-web-staging` URLs and two fixed notes: "The web preview talks to the staging API" and "The API preview runs this branch against the staging database; this PR's Neon branch is not attached to it".

- [ ] **Step 1: Write the failing test** (`tools/ops/test/workflows.test.ts`; later tasks append one `describe` each)

```ts
const inOrder = (haystack: string[], needles: string[]) => {
  const at = needles.map((n) => haystack.findIndex((x) => x.includes(n)));
  expect(at.every((i) => i >= 0), `missing: ${needles.filter((_, i) => at[i]! < 0).join(" | ")}`).toBe(true);
  expect(at).toEqual([...at].sort((a, b) => a - b));
};

describe("setup action", () => {
  it("installs pnpm 10, Node 22, Rust stable with wasm32, the Go of go.work, uv and the frozen lockfile", () => {
    const s = loadYaml(".github/actions/setup/action.yml").runs.steps as Step[];
    expect(s.map((x) => x.uses ?? x.run)).toEqual(["pnpm/action-setup@v6", "actions/setup-node@v7", "dtolnay/rust-toolchain@stable", "Swatinem/rust-cache@v2", "actions/setup-go@v7", "astral-sh/setup-uv@v10.4.2", "pnpm install --frozen-lockfile"]);
    expect(s[1]!.with).toMatchObject({ "node-version-file": ".node-version", cache: "pnpm" });
    expect(s[2]!.with).toMatchObject({ targets: "wasm32-unknown-unknown" });
    expect(s[4]!.with).toMatchObject({ "go-version-file": "go.work" });
    expect(read(".node-version").trim()).toMatch(/^22\./);
    expect(JSON.parse(read("package.json")).packageManager).toMatch(/^pnpm@10\./);
  });
});

describe("ci.yml", () => {
  const ci = loadYaml(".github/workflows/ci.yml");
  it("runs on pull requests and on main with the self-hosted remote cache", () => {
    expect(Object.keys(ci.on).sort()).toEqual(["pull_request", "push"]);
    expect(ci.on.push.branches).toEqual(["main"]);
    // The token is step-level, never here (secrets baseline in Global Constraints).
    expect(ci.env).toEqual({ TURBO_API: "https://cache.quincejam.com", TURBO_TEAM: "quincejam" });
  });
  it("every job checks out and installs all toolchains", () => {
    expect(Object.keys(ci.jobs)).toEqual(["verify", "lifecycle", "integration", "preview"]);
    for (const job of Object.keys(ci.jobs)) expect(steps(ci, job).slice(0, 2).map((s) => s.uses), job).toEqual(["actions/checkout@v7", "./.github/actions/setup"]);
    expect(steps(ci, "verify")[0]!.with).toMatchObject({ "fetch-depth": 0 });
  });
  it("verify runs the spec's commands in order", () => {
    inOrder(runs(ci, "verify"), [
      "pnpm db:up",
      "pnpm turbo run lint check test build gen --affected",
      "pnpm gen:check",
      "cargo test --workspace --locked",
      "go test ./...",
      "pnpm turbo run build --filter=@quincejam/web --filter=@quincejam/api --filter=@quincejam/rt --filter=@quincejam/jobs --filter=@quincejam/cache",
      "pnpm size",
      "pnpm --filter @quincejam/ops test && pnpm --filter @quincejam/scripts test",
      '! grep -rnE "pg_(try_)?advisory" apps packages',
      "smoke check-migrations --base",
    ]);
  });
  it("Worker builds are wrangler dry runs into dist", () => {
    for (const app of ["api", "rt", "jobs"]) expect(JSON.parse(read(`apps/${app}/package.json`)).scripts.build).toContain("wrangler deploy --dry-run --outdir dist");
    expect(JSON.parse(read("apps/web/package.json")).scripts.build).toContain("wrangler deploy --dry-run");
  });
  it("lifecycle runs on pull requests and passes the delete approval label", () => {
    expect(ci.jobs.lifecycle.if).toBe("github.event_name == 'pull_request'");
    expect(ci.jobs.lifecycle.env.QJ_ALLOW_DO_DELETE).toBe("${{ contains(github.event.pull_request.labels.*.name, 'do-delete-approved') && '1' || '0' }}");
    expect(runs(ci, "lifecycle").join("\n")).toContain('tsx tools/scripts/check-do-lifecycle.ts --base "origin/${{ github.base_ref }}"');
  });
  it("integration runs the e2e suite and the propagation test", () => {
    inOrder(runs(ci, "integration"), ["pnpm db:migrate", "pnpm turbo run build", "for a in api rt; do cp -n", "playwright install --with-deps chromium", "pnpm test:e2e", "pnpm --filter @quincejam/ops run test:integration"]);
  });
  it("preview uploads api and web versions to staging, never rt, and skips forks and missing secrets", () => {
    const p = ci.jobs.preview;
    expect(p.if).toBe("github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository");
    expect(p.permissions).toEqual({ contents: "read", "pull-requests": "write" });
    const uploads = steps(ci, "preview").filter((s) => s.run?.includes("wrangler versions upload"));
    expect(uploads.map((s) => s["working-directory"])).toEqual(["apps/api", "apps/web"]);
    for (const s of uploads) {
      expect(s.run).toContain("wrangler versions upload --env staging --preview-alias pr-${{ github.event.number }}");
      expect(s.if).toBe("env.CLOUDFLARE_API_TOKEN != ''");
    }
    expect(JSON.stringify(p)).not.toContain("apps/rt");
    expect(JSON.stringify(p)).toContain("<!-- qj-preview -->");
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/ops exec vitest run test/workflows.test.ts`
Expected: FAIL, `ENOENT .github/actions/setup/action.yml`, and the `ci.yml` tests fail on the job list of Plan 01's minimal workflow.

- [ ] **Step 3: Write the composite action and `ci.yml`** exactly as the Produces block and the table describe.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/ops exec vitest run test/workflows.test.ts`
Expected: PASS, 8 tests. Then open a draft pull request: `verify`, `lifecycle` and `integration` are green; `preview` is green and, once `CLOUDFLARE_API_TOKEN` exists, posts one comment with two `https://pr-<n>-qj-...-staging.<subdomain>.workers.dev` URLs.

- [ ] **Step 5: Commit**

```bash
git add .github/actions/setup/action.yml .github/workflows/ci.yml tools/ops/test/workflows.test.ts
git commit -m "ci: full ci workflow with affected runs, remote cache, gates and PR previews"
```

### Task 17: `neon-preview.yml`

**Files:**
- Create: `.github/workflows/neon-preview.yml`
- Modify: `tools/ops/test/workflows.test.ts`

**Interfaces:**
- Consumes: `neondatabase/create-branch-action@v6` inputs `project_id`, `branch_name`, `parent_branch`, `database`, `role`, `api_key`, `expires_at` and outputs `db_url` (direct), `db_url_pooled`, `branch_id`, `created` (read from the action's `action.yml`); `neondatabase/delete-branch-action@v3` inputs `project_id`, `branch`, `api_key`; `pnpm db:migrate`; `seed-plans.ts` (Task 8). Neon database `quincejam`, role `qj_owner` (Task 21).
- Produces: workflow `on: pull_request: types: [opened, reopened, synchronize, closed]`, `concurrency: { group: neon-preview-${{ github.event.number }}, cancel-in-progress: false }`, two jobs, both with `if` requiring `github.event.pull_request.head.repo.full_name == github.repository` and job env `NEON_API_KEY: ${{ secrets.NEON_API_KEY }}`, every Neon step guarded by `if: env.NEON_API_KEY != ''`:
  - `create` (`github.event.action != 'closed'`, `permissions: { contents: read, pull-requests: write }`): compute `expires` with `date -u -d "+14 days" +%Y-%m-%dT%H:%M:%SZ`; create branch `pr-${{ github.event.number }}` with `parent_branch: staging` (never `main`: production data must not be copied into PR branches) and `expires_at`; `pnpm db:migrate` with `DATABASE_URL: ${{ steps.branch.outputs.db_url }}`; `pnpm exec tsx tools/scripts/seed-plans.ts` with the same env; then `actions/github-script@v9` upserts the comment that starts with `<!-- qj-neon-preview -->` and contains the branch name, `https://console.neon.tech/app/projects/${{ vars.NEON_PROJECT_ID }}/branches/${{ steps.branch.outputs.branch_id }}`, and whether the branch was created or reused (same `if` guard as the Neon steps).
  - `delete` (`github.event.action == 'closed'`): delete branch `pr-${{ github.event.number }}`.

  The spec says "comment the URL". A Neon connection URL carries the role password, so the comment links the Neon console page of the branch and never contains a connection string.

- [ ] **Step 1: Write the failing test** (append)

```ts
describe("neon-preview.yml", () => {
  const wf = loadYaml(".github/workflows/neon-preview.yml");
  const sameRepo = "github.event.pull_request.head.repo.full_name == github.repository";
  it("creates pr-<n> from staging on open and deletes it on close", () => {
    expect(wf.on.pull_request.types).toEqual(["opened", "reopened", "synchronize", "closed"]);
    expect(wf.jobs.create.if).toBe(`github.event.action != 'closed' && ${sameRepo}`);
    expect(wf.jobs.delete.if).toBe(`github.event.action == 'closed' && ${sameRepo}`);
    const create = steps(wf, "create").find((s) => s.uses === "neondatabase/create-branch-action@v6")!;
    expect(create.with).toMatchObject({ project_id: "${{ vars.NEON_PROJECT_ID }}", branch_name: "pr-${{ github.event.number }}", parent_branch: "staging",
      database: "quincejam", role: "qj_owner", api_key: "${{ secrets.NEON_API_KEY }}", expires_at: "${{ steps.expiry.outputs.expires }}" });
    const del = steps(wf, "delete").find((s) => s.uses === "neondatabase/delete-branch-action@v3")!;
    expect(del.with).toMatchObject({ project_id: "${{ vars.NEON_PROJECT_ID }}", branch: "pr-${{ github.event.number }}" });
  });
  it("migrates and seeds through the direct URL and never prints it", () => {
    const s = steps(wf, "create");
    expect(s.find((x) => x.run === "pnpm db:migrate")!.env).toEqual({ DATABASE_URL: "${{ steps.branch.outputs.db_url }}" });
    expect(s.some((x) => x.run === "pnpm exec tsx tools/scripts/seed-plans.ts")).toBe(true);
    const comment = s.find((x) => x.uses === "actions/github-script@v9")!;
    expect(comment.with!.script).toContain("<!-- qj-neon-preview -->");
    expect(JSON.stringify(comment)).not.toMatch(/db_url|password|db_host/);
    for (const x of s.filter((y) => y.uses?.startsWith("neondatabase/") || y.env?.DATABASE_URL)) expect(x.if).toBe("env.NEON_API_KEY != ''");
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/ops exec vitest run test/workflows.test.ts -t neon-preview`
Expected: FAIL, `ENOENT .github/workflows/neon-preview.yml`.

- [ ] **Step 3: Write `neon-preview.yml`** as described; the create step has `id: branch`, the date step `id: expiry`.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/ops exec vitest run test/workflows.test.ts -t neon-preview`
Expected: PASS, 2 tests. After Task 21 provisions Neon: opening a pull request adds one comment with the console link, and closing it removes branch `pr-<n>` (`Branches` page in the Neon console).

- [ ] **Step 5: Commit**

```bash
git add .github/workflows/neon-preview.yml tools/ops/test/workflows.test.ts
git commit -m "ci: neon branch per pull request with migrations and plan seed"
```

### Task 18: `deploy-staging.yml`

**Files:**
- Create: `.github/workflows/deploy-staging.yml`
- Modify: `tools/ops/test/workflows.test.ts`

**Interfaces:**
- Consumes: `smoke healthz`, `smoke mint-key`, `smoke snapshot`, `smoke evict`, `smoke metrics`, `smoke:e2e` (Tasks 12, 13, 15); `go/loadgen` flags `--api`, `--api-key`, `--boards`, `--clients`, `--seconds` (contract 5.15; it exits non-zero on any failed client or a p99 above 2000 ms); `seed-plans.ts`.
- Produces: workflow `on: { push: { branches: [main] }, workflow_dispatch: {} }`, `concurrency: { group: deploy-staging, cancel-in-progress: false }`, `permissions: { contents: read }`, three jobs chained by `needs`:

  | Job | Job env | Steps after checkout and setup |
  |---|---|---|
  | `migrate` | `NEON_STAGING_DIRECT_URL` | `pnpm db:migrate` with `DATABASE_URL: ${{ secrets.NEON_STAGING_DIRECT_URL }}`; `pnpm exec tsx tools/scripts/seed-plans.ts` (same env); both guarded on `env.NEON_STAGING_DIRECT_URL != ''` |
  | `deploy` (needs `migrate`) | `CLOUDFLARE_API_TOKEN` | `pnpm turbo run build`; then four `cloudflare/wrangler-action@v4` steps, in this order, `workingDirectory` `apps/rt`, `apps/jobs`, `apps/api`, `apps/web`, each `command: deploy --env staging`, `apiToken`, `accountId`, `packageManager: pnpm`, guarded on `env.CLOUDFLARE_API_TOKEN != ''` |
  | `smoke` (needs `deploy`) | `SMOKE_TARGET: staging`, `SMOKE_INTERNAL_TOKEN: ${{ secrets.STAGING_INTERNAL_TOKEN }}`, `SMOKE_RUN_ID: ${{ github.run_id }}-${{ github.run_attempt }}`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ANALYTICS_TOKEN` | `pnpm --filter @quincejam/ops run smoke healthz`; `pnpm --filter @quincejam/ops run smoke mint-key`; `go run ./go/loadgen --api https://api.staging.quincejam.com --api-key "$QJ_API_KEY" --boards 2 --clients 10 --seconds 20`; `pnpm --filter @quincejam/ops exec playwright install --with-deps chromium`; `pnpm --filter @quincejam/ops run smoke:e2e`; `pnpm --filter @quincejam/ops run smoke snapshot`; `pnpm --filter @quincejam/ops run smoke evict`; `pnpm --filter @quincejam/ops run smoke metrics` (guard: `env.CLOUDFLARE_ANALYTICS_TOKEN != ''`); on failure upload `tools/ops/playwright-report` with `actions/upload-artifact@v7`. Every smoke step is guarded on `env.SMOKE_INTERNAL_TOKEN != ''` |

  Order rationale, to keep when editing: `rt` first because api and jobs bind its Durable Object classes by `script_name`; `jobs` before `api` so consumers understand a new message shape before a producer sends it; `web` last. The spec's section 11 smoke is healthz, loadgen and the Playwright login; `snapshot` and `metrics` are added because they are the only staging checks of the queue-to-jobs path (jobs has no route) and of the Analytics Engine emission points, and `evict` is the forced-eviction check that spec 8.5 places on staging (`/internal/evict` followed by a reload from storage).

- [ ] **Step 1: Write the failing test** (append)

```ts
describe("deploy-staging.yml", () => {
  const wf = loadYaml(".github/workflows/deploy-staging.yml");
  it("deploys on push to main, one run at a time, never cancelled midway", () => {
    expect(wf.on.push.branches).toEqual(["main"]);
    expect(wf.concurrency).toEqual({ group: "deploy-staging", "cancel-in-progress": false });
    expect([wf.jobs.deploy.needs, wf.jobs.smoke.needs]).toEqual(["migrate", "deploy"]);
  });
  it("migrates the staging branch through its direct URL, then seeds plans", () => {
    const s = steps(wf, "migrate");
    expect(s.find((x) => x.run === "pnpm db:migrate")!.env).toEqual({ DATABASE_URL: "${{ secrets.NEON_STAGING_DIRECT_URL }}" });
    inOrder(runs(wf, "migrate"), ["pnpm db:migrate", "pnpm exec tsx tools/scripts/seed-plans.ts"]);
  });
  it("deploys rt, then jobs, api, web, each with a plain wrangler deploy", () => {
    const d = steps(wf, "deploy").filter((x) => x.uses === "cloudflare/wrangler-action@v4");
    expect(d.map((x) => x.with!.workingDirectory)).toEqual(["apps/rt", "apps/jobs", "apps/api", "apps/web"]);
    for (const x of d) {
      expect(x.with).toMatchObject({ command: "deploy --env staging", packageManager: "pnpm",
        apiToken: "${{ secrets.CLOUDFLARE_API_TOKEN }}", accountId: "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}" });
      expect(x.with!.wranglerVersion).toBeUndefined();
      expect(x.if).toBe("env.CLOUDFLARE_API_TOKEN != ''");
    }
    expect(JSON.stringify(wf)).not.toContain("versions upload");
  });
  it("smokes healthz, loadgen and the Playwright login, in that order, then snapshot, forced eviction and metrics", () => {
    expect(wf.jobs.smoke.env).toMatchObject({ SMOKE_TARGET: "staging", SMOKE_INTERNAL_TOKEN: "${{ secrets.STAGING_INTERNAL_TOKEN }}" });
    inOrder(runs(wf, "smoke"), [
      "smoke healthz", "smoke mint-key",
      'go run ./go/loadgen --api https://api.staging.quincejam.com --api-key "$QJ_API_KEY" --boards 2 --clients 10 --seconds 20',
      "run smoke:e2e", "smoke snapshot", "smoke evict", "smoke metrics",
    ]);
    for (const x of steps(wf, "smoke").filter((y) => y.run?.includes("smoke") || y.run?.includes("loadgen"))) expect(x.if).toContain("env.SMOKE_INTERNAL_TOKEN != ''");
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/ops exec vitest run test/workflows.test.ts -t deploy-staging`
Expected: FAIL, `ENOENT .github/workflows/deploy-staging.yml`.

- [ ] **Step 3: Write `deploy-staging.yml`** from the table.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/ops exec vitest run test/workflows.test.ts -t deploy-staging`
Expected: PASS, 4 tests. The live run is verified in Task 23.

- [ ] **Step 5: Commit**

```bash
git add .github/workflows/deploy-staging.yml tools/ops/test/workflows.test.ts
git commit -m "ci: deploy staging on push to main with migrate, ordered deploy and smoke"
```

### Task 19: Gradual rollout helper and `deploy-prod.yml`

**Files:**
- Create: `tools/ops/src/rollout.ts`, `tools/ops/test/rollout.test.ts`, `.github/workflows/deploy-prod.yml`
- Modify: `tools/ops/src/cli.ts` (command `rollout`), `tools/ops/test/workflows.test.ts`

**Interfaces:**
- Consumes (wrangler 4.116.0, checked in the package and the docs): `wrangler deployments status --json` prints the latest deployment with `versions: [{ version_id, percentage }]`; `wrangler versions upload --tag <t> --message <m>` writes an ND-JSON line `{ "type": "version-upload", "version_id": ..., "preview_url": ... }` to the file named by `WRANGLER_OUTPUT_FILE_PATH`; `wrangler versions deploy <id>@<n>% [<id>@<m>%] -y` is the non-interactive form; request header `Cloudflare-Workers-Version-Overrides: <worker-name>="<version-id>"` pins a request to a version that is in the current deployment; `/healthz` reports `version` as `env.VERSION.id`.
- Produces:
  ```ts
  export const ROLLOUT = { firstPercent: 10, soakMs: 600_000, pollMs: 30_000, maxConsecutiveFailures: 2 } as const;
  export interface RolloutDeps {
    wrangler(args: string[]): Promise<string>;                          // runs `pnpm exec wrangler ...` in apps/<app>, resolves stdout
    uploadVersion(args: string[]): Promise<{ versionId: string }>;      // same, with WRANGLER_OUTPUT_FILE_PATH set, reads the version-upload line
    health(url: string, headers: Record<string, string>): Promise<{ status: number; version: string | null }>;
    sleep(ms: number): Promise<void>;
  }
  export function gradualRollout(
    opts: { app: "api" | "web"; env: "production"; tag: string; workerName: string; healthUrl: string },
    deps: RolloutDeps,
  ): Promise<{ versionId: string; previousVersionId: string | null }>;
  ```
  Sequence: read the previous version (the `versions` entry with the highest percentage; `null` when the command fails because the Worker has no deployments); upload; if there is no previous version deploy `new@100%` and return; otherwise deploy `new@10% previous@90%`, poll `health` every 30 s for 600 s (20 polls) with the override header, counting a poll as failed unless status is 200 and `version` equals the new id; two consecutive failures deploy `previous@100%` and throw `rollout of <app> <tag> rolled back: <reason>`; after a clean soak deploy `new@100%`. `app` other than `api` or `web` throws `qj-rt and qj-jobs deploy with plain wrangler deploy`. CLI: `smoke rollout --app api|web --tag <tag>` with `workerName` `qj-api` or `qj-web` and `healthUrl` `https://api.quincejam.com/healthz?deep=1` or `https://quincejam.com/healthz`.
  - `deploy-prod.yml`: `on: push: tags: ["v*"]`, `concurrency: { group: deploy-production, cancel-in-progress: false }`, five jobs:

  | Job | Needs, environment | Steps after checkout (`fetch-depth: 0`) and setup |
  |---|---|---|
  | `gate` | none, no environment | `git merge-base --is-ancestor "$GITHUB_SHA" origin/main` (a release tag must be on main); `PREV=$(git describe --tags --abbrev=0 --match 'v*' "$GITHUB_SHA^" 2>/dev/null \|\| true)`; when `PREV` is non-empty: `pnpm --filter @quincejam/ops run smoke check-migrations --base "$PREV"` and `pnpm exec tsx tools/scripts/check-do-lifecycle.ts --base "$PREV" --report >> "$GITHUB_STEP_SUMMARY"`, so the reviewer sees every lifecycle change before approving |
  | `migrate` | `gate`, `production` | `pnpm db:migrate` with `DATABASE_URL: ${{ secrets.NEON_PRODUCTION_DIRECT_URL }}`; `pnpm exec tsx tools/scripts/seed-plans.ts` |
  | `deploy` | `migrate`, `production` | `pnpm turbo run build`; `wrangler-action@v4` in `apps/rt` with `command: deploy --env production`; the same in `apps/jobs`; `pnpm --filter @quincejam/ops run smoke rollout --app api --tag "$GITHUB_REF_NAME"`; `pnpm --filter @quincejam/ops run smoke rollout --app web --tag "$GITHUB_REF_NAME"` |
  | `cli` | `gate`, none; matrix `include`: `{ name: darwin-arm64, target: aarch64-apple-darwin, runner: macos-latest }`, `{ name: darwin-amd64, target: x86_64-apple-darwin, runner: macos-latest }`, `{ name: linux-arm64, target: aarch64-unknown-linux-gnu, runner: ubuntu-24.04-arm }`, `{ name: linux-amd64, target: x86_64-unknown-linux-gnu, runner: ubuntu-24.04 }` | `rustup target add ${{ matrix.target }}`; `cargo build --release --locked -p qj-cli --target ${{ matrix.target }}`; `tar -czf qj-$GITHUB_REF_NAME-${{ matrix.name }}.tar.gz -C target/${{ matrix.target }}/release qj`; `actions/upload-artifact@v7` |
  | `release` | `[deploy, cli]`, `production`; `permissions: { contents: write, id-token: write }` | `actions/download-artifact@v8` (`merge-multiple: true`, into `dist`); `(cd dist && sha256sum qj-* > SHA256SUMS)`; `gh release create "$GITHUB_REF_NAME" dist/* --generate-notes --verify-tag`; in `sdks/ts`: `npm pkg set version="${GITHUB_REF_NAME#v}"`, then `pnpm --filter @quincejam/sdk build` and `pnpm --filter @quincejam/sdk publish --access public --no-git-checks` (guard: `env.NPM_TOKEN != ''`; `NODE_AUTH_TOKEN` from the same secret); `actions/setup-python@v7`, `sed -i -E "s/^version = \".*\"/version = \"${GITHUB_REF_NAME#v}\"/" sdks/python/pyproject.toml`, `python -m pip install build && python -m build sdks/python`, `pypa/gh-action-pypi-publish@release/v1` with `packages-dir: sdks/python/dist` (guard: `vars.PYPI_PUBLISH == 'true'`; PyPI trusted publishing, no token); `git tag "go/sdk/$GITHUB_REF_NAME" "$GITHUB_SHA" && git push origin "go/sdk/$GITHUB_REF_NAME"` (Go resolves a module in a subdirectory by a tag with that directory prefix; the tag does not match `v*`, so it does not start another run) |

  `rt` deploys with plain `wrangler deploy`: Durable Object lifecycle changes are atomic, not gradual and not rollback-safe, which is why the `gate` summary exists.

- [ ] **Step 1: Write the failing tests**

`test/rollout.test.ts`:

```ts
const opts = { app: "api", env: "production", tag: "v1.2.3", workerName: "qj-api", healthUrl: "https://api.quincejam.com/healthz?deep=1" } as const;
const fake = (over: Partial<RolloutDeps> = {}) => {
  const calls: string[][] = [];
  const deps: RolloutDeps = {
    wrangler: async (a) => { calls.push(a); return a[0] === "deployments" ? JSON.stringify({ versions: [{ version_id: "old", percentage: 100 }] }) : ""; },
    uploadVersion: async (a) => { calls.push(a); return { versionId: "new" }; },
    health: async () => ({ status: 200, version: "new" }),
    sleep: async () => {},
    ...over,
  };
  return { calls, deps };
};

it("uploads, shifts 10 percent, soaks on the pinned version for 600 s, then shifts 100 percent", async () => {
  let polls = 0;
  const { calls, deps } = fake({ health: async (url, headers) => {
    polls++;
    expect(url).toBe("https://api.quincejam.com/healthz?deep=1");
    expect(headers).toEqual({ "Cloudflare-Workers-Version-Overrides": 'qj-api="new"' });
    return { status: 200, version: "new" };
  } });
  expect(await gradualRollout(opts, deps)).toEqual({ versionId: "new", previousVersionId: "old" });
  expect(calls).toEqual([
    ["deployments", "status", "--env", "production", "--json"],
    ["versions", "upload", "--env", "production", "--tag", "v1.2.3", "--message", "release v1.2.3"],
    ["versions", "deploy", "new@10%", "old@90%", "-y", "--env", "production", "--message", "v1.2.3 10%"],
    ["versions", "deploy", "new@100%", "-y", "--env", "production", "--message", "v1.2.3 100%"],
  ]);
  expect(ROLLOUT).toEqual({ firstPercent: 10, soakMs: 600_000, pollMs: 30_000, maxConsecutiveFailures: 2 });
  expect(polls).toBe(20);
});
it("rolls back to the previous version after two consecutive failed polls", async () => {
  const { calls, deps } = fake({ health: async () => ({ status: 503, version: null }) });
  await expect(gradualRollout(opts, deps)).rejects.toThrow("rollout of api v1.2.3 rolled back: healthz status 503");
  expect(calls.at(-1)).toEqual(["versions", "deploy", "old@100%", "-y", "--env", "production", "--message", "v1.2.3 rollback"]);
});
it("treats an answer from the wrong version as a failure, and one blip as tolerable", async () => {
  await expect(gradualRollout(opts, fake({ health: async () => ({ status: 200, version: "old" }) }).deps)).rejects.toThrow("healthz answered from version old");
  let n = 0;
  await expect(gradualRollout(opts, fake({ health: async () => (++n === 3 ? { status: 503, version: null } : { status: 200, version: "new" }) }).deps)).resolves.toBeDefined();
});
it("goes straight to 100 percent on a first deploy", async () => {
  const { calls, deps } = fake({ wrangler: async (a) => { calls.push(a); if (a[0] === "deployments") throw new Error("The Worker qj-api has no deployments."); return ""; } });
  expect(await gradualRollout(opts, deps)).toEqual({ versionId: "new", previousVersionId: null });
  expect(calls.at(-1)).toEqual(["versions", "deploy", "new@100%", "-y", "--env", "production", "--message", "v1.2.3 100%"]);
});
it("refuses Workers that cannot use versions", async () => {
  await expect(gradualRollout({ ...opts, app: "rt" as never }, fake().deps)).rejects.toThrow("qj-rt and qj-jobs deploy with plain wrangler deploy");
});
```

Append to `test/workflows.test.ts`:

```ts
describe("deploy-prod.yml", () => {
  const wf = loadYaml(".github/workflows/deploy-prod.yml");
  it("runs on v* tags behind the production environment", () => {
    expect(wf.on.push.tags).toEqual(["v*"]);
    expect(wf.concurrency).toEqual({ group: "deploy-production", "cancel-in-progress": false });
    for (const j of ["migrate", "deploy", "release"]) expect(wf.jobs[j].environment, j).toBe("production");
    expect(wf.jobs.gate.environment).toBeUndefined();
    expect([wf.jobs.migrate.needs, wf.jobs.deploy.needs, wf.jobs.cli.needs, wf.jobs.release.needs]).toEqual(["gate", "migrate", "gate", ["deploy", "cli"]]);
  });
  it("gate refuses tags that are not on main and reports migrations and lifecycle changes", () => {
    const r = runs(wf, "gate").join("\n");
    expect(r).toContain('git merge-base --is-ancestor "$GITHUB_SHA" origin/main');
    expect(r).toContain('smoke check-migrations --base "$PREV"');
    expect(r).toContain('tsx tools/scripts/check-do-lifecycle.ts --base "$PREV" --report');
  });
  it("migrates before deploying, through the production direct URL", () => {
    expect(steps(wf, "migrate").find((x) => x.run === "pnpm db:migrate")!.env).toEqual({ DATABASE_URL: "${{ secrets.NEON_PRODUCTION_DIRECT_URL }}" });
  });
  it("deploys rt and jobs plainly, then api and web by gradual rollout", () => {
    const d = steps(wf, "deploy").filter((s) => s.uses === "cloudflare/wrangler-action@v4" || s.run?.includes("smoke rollout"));
    expect(d.map((s) => s.with?.workingDirectory ?? s.run)).toEqual([
      "apps/rt", "apps/jobs",
      'pnpm --filter @quincejam/ops run smoke rollout --app api --tag "$GITHUB_REF_NAME"',
      'pnpm --filter @quincejam/ops run smoke rollout --app web --tag "$GITHUB_REF_NAME"',
    ]);
    expect([d[0]!.with!.command, d[1]!.with!.command]).toEqual(["deploy --env production", "deploy --env production"]);
  });
  it("releases the CLI for four targets, both SDKs and the Go module tag", () => {
    expect(wf.jobs.cli.strategy.matrix.include.map((m: { name: string }) => m.name)).toEqual(["darwin-arm64", "darwin-amd64", "linux-arm64", "linux-amd64"]);
    const r = runs(wf, "release").join("\n");
    expect(r).toContain('gh release create "$GITHUB_REF_NAME"');
    expect(r).toContain("pnpm --filter @quincejam/sdk publish --access public --no-git-checks");
    expect(r).toContain('git tag "go/sdk/$GITHUB_REF_NAME"');
    expect(steps(wf, "release").some((s) => s.uses === "pypa/gh-action-pypi-publish@release/v1")).toBe(true);
    expect(wf.jobs.release.permissions).toEqual({ contents: "write", "id-token": "write" });
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/ops exec vitest run test/rollout.test.ts test/workflows.test.ts`
Expected: FAIL, `rollout.test.ts` cannot resolve `../src/rollout`, and `workflows.test.ts` fails at collection with `ENOENT .github/workflows/deploy-prod.yml`.

- [ ] **Step 3: Implement `gradualRollout`, the `rollout` CLI command, the `--report` flag and `deploy-prod.yml`.** `--report` is an addition to Task 6's `main`: it prints one line per change (`<scope> <Class> <kind>`, or `no durable object lifecycle changes`) and returns 0, skipping rules 5 and 7, which only make sense for a single pull request.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/ops exec vitest run test/rollout.test.ts test/workflows.test.ts`
Expected: PASS, 5 tests in `rollout.test.ts`, and `workflows.test.ts` now has 19 tests. A live production deploy is outside this milestone's Done criterion; the first `v*` tag exercises it under the owner's approval.

- [ ] **Step 5: Commit**

```bash
git add tools/ops/src/rollout.ts tools/ops/src/cli.ts tools/ops/test/rollout.test.ts tools/ops/test/workflows.test.ts tools/scripts/check-do-lifecycle.ts .github/workflows/deploy-prod.yml
git commit -m "ci: production deploy with gate, gradual api and web rollout, and release publishing"
```

### Task 20: `selfhost-image.yml`

**Files:**
- Create: `.github/workflows/selfhost-image.yml`, `.github/compose.ci.yaml`
- Modify: `tools/ops/test/workflows.test.ts`

**Interfaces:**
- Consumes (Plan 07): `apps/selfhost/Dockerfile` built from the repo root; `apps/selfhost/compose.yaml` with services `quincejam` (port 8787 published on the host), `postgres`, `minio`, `migrate`; `apps/selfhost/.env.example`; the `qj` binary inside the image; `dev/postgres/Dockerfile` (Plan 02); `apps/selfhost/test/compose.smoke.yaml` (publishes MinIO on `127.0.0.1:59001`) and `pnpm --filter @quincejam/selfhost smoke` (Plan 07 Task 15), which performs the console magic-link login, creates a board, exchanges updates between two WebSocket clients, checks the snapshot object in MinIO and lists boards with `qj` inside the container, printing `smoke: PASS`; `qj selfhost doctor --wait <seconds>` (Plan 07 Task 12). This task only sequences those commands: the self-host flow has one implementation, in Plan 07.
- Produces:
  - `.github/compose.ci.yaml`: `services.quincejam: { image: ghcr.io/georgeipsum/quincejam:ci, pull_policy: never }`, `services.postgres: { image: quincejam-postgres:18, pull_policy: never }`. Nothing else: the MinIO port the smoke reads is published by Plan 07's `compose.smoke.yaml`. Below, `<compose>` stands for `docker compose -f apps/selfhost/compose.yaml -f apps/selfhost/test/compose.smoke.yaml -f .github/compose.ci.yaml`.
  - Workflow `on: { push: { tags: ["v*"] }, workflow_dispatch: {} }`, `permissions: { contents: read, packages: write }`, two jobs.
  - `image`, matrix `include: [{ arch: amd64, runner: ubuntu-24.04 }, { arch: arm64, runner: ubuntu-24.04-arm }]` (native runners instead of QEMU: the build stage compiles Rust, wasm and Go), steps after checkout and setup: `docker/setup-buildx-action@v4`; `docker/login-action@v4` (`registry: ghcr.io`, `username: ${{ github.actor }}`, `password: ${{ secrets.GITHUB_TOKEN }}`); `docker/build-push-action@v7` with `context: dev/postgres`, `load: true`, `tags: quincejam-postgres:18`; `docker/build-push-action@v7` with `context: .`, `file: apps/selfhost/Dockerfile`, `load: true`, `push: false`, `tags: ghcr.io/georgeipsum/quincejam:ci`, `cache-from: type=gha,scope=selfhost-${{ matrix.arch }}`, `cache-to: type=gha,mode=max,scope=selfhost-${{ matrix.arch }}`; `cp apps/selfhost/.env.example apps/selfhost/.env`; `<compose> up -d --no-build --wait quincejam`; `<compose> exec -T quincejam qj selfhost doctor --wait 120` (the spec's "doctor green"; it also holds the smoke back until every Worker answers); `pnpm --filter @quincejam/selfhost smoke`; on failure `<compose> logs --no-color | tail -n 400`; then, only `if: startsWith(github.ref, 'refs/tags/v')`: `docker tag` and `docker push` of `ghcr.io/georgeipsum/quincejam:${{ github.ref_name }}-${{ matrix.arch }}` and `ghcr.io/georgeipsum/quincejam-postgres:18-${{ matrix.arch }}`.
  - `manifest` (needs `image`, same tag guard): login, then `docker buildx imagetools create -t ghcr.io/georgeipsum/quincejam:${{ github.ref_name }} -t ghcr.io/georgeipsum/quincejam:latest ghcr.io/georgeipsum/quincejam:${{ github.ref_name }}-amd64 ghcr.io/georgeipsum/quincejam:${{ github.ref_name }}-arm64`, and the same for `ghcr.io/georgeipsum/quincejam-postgres:18` from its two `18-<arch>` tags.

- [ ] **Step 1: Write the failing test** (append)

```ts
describe("selfhost-image.yml", () => {
  const wf = loadYaml(".github/workflows/selfhost-image.yml");
  const compose = "docker compose -f apps/selfhost/compose.yaml -f apps/selfhost/test/compose.smoke.yaml -f .github/compose.ci.yaml";
  it("builds per architecture, smokes the compose stack, and pushes only after the smoke", () => {
    expect(wf.on.push.tags).toEqual(["v*"]);
    expect(wf.permissions).toEqual({ contents: "read", packages: "write" });
    expect(wf.jobs.image.strategy.matrix.include).toEqual([{ arch: "amd64", runner: "ubuntu-24.04" }, { arch: "arm64", runner: "ubuntu-24.04-arm" }]);
    const s = steps(wf, "image");
    const build = s.find((x) => x.uses === "docker/build-push-action@v7" && x.with!.file === "apps/selfhost/Dockerfile")!;
    expect(build.with).toMatchObject({ context: ".", load: true, push: false, tags: "ghcr.io/georgeipsum/quincejam:ci" });
    inOrder(s.map((x) => x.run ?? `${x.uses} ${x.with?.file ?? x.with?.context ?? ""}`), [
      "docker/build-push-action@v7 apps/selfhost/Dockerfile",
      `${compose} up -d --no-build --wait quincejam`,
      `${compose} exec -T quincejam qj selfhost doctor --wait 120`,
      "pnpm --filter @quincejam/selfhost smoke",
      "docker push",
    ]);
    expect(JSON.stringify(wf)).not.toContain("@quincejam/ops run smoke");          // the self-host flow lives in Plan 07's smoke only
    expect(s.find((x) => x.run?.includes("docker push"))!.if).toBe("startsWith(github.ref, 'refs/tags/v')");
  });
  it("merges the per-architecture images into one multi-arch tag", () => {
    expect(wf.jobs.manifest.needs).toBe("image");
    const r = runs(wf, "manifest").join("\n");
    expect(r).toContain("docker buildx imagetools create -t ghcr.io/georgeipsum/quincejam:${{ github.ref_name }} -t ghcr.io/georgeipsum/quincejam:latest");
    expect(r).toContain("ghcr.io/georgeipsum/quincejam-postgres:18");
  });
  it("the CI compose override only pins the locally built images", () => {
    const c = loadYaml(".github/compose.ci.yaml");
    expect(c.services).toEqual({
      quincejam: { image: "ghcr.io/georgeipsum/quincejam:ci", pull_policy: "never" },
      postgres: { image: "quincejam-postgres:18", pull_policy: "never" },
    });
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/ops exec vitest run test/workflows.test.ts -t selfhost-image`
Expected: FAIL, `ENOENT .github/workflows/selfhost-image.yml`.

- [ ] **Step 3: Write the workflow and the compose override** as described.

- [ ] **Step 4: Run to verify pass, then run the same sequence locally**

Run: `pnpm --filter @quincejam/ops exec vitest run test/workflows.test.ts -t selfhost-image`
Expected: PASS, 3 tests.

Run, on a machine with Docker:

```bash
docker build -t quincejam-postgres:18 dev/postgres
docker build -t ghcr.io/georgeipsum/quincejam:ci -f apps/selfhost/Dockerfile .
cp -n apps/selfhost/.env.example apps/selfhost/.env
C="docker compose -f apps/selfhost/compose.yaml -f apps/selfhost/test/compose.smoke.yaml -f .github/compose.ci.yaml"
$C up -d --no-build --wait quincejam
$C exec -T quincejam qj selfhost doctor --wait 120
pnpm --filter @quincejam/selfhost smoke
$C down -v
```

Expected: the eight doctor lines ending in `doctor: ok`, then the fourteen `smoke: <step> ok` lines of Plan 07 Task 15 Step 6 ending in `smoke: PASS`. Then `gh workflow run selfhost-image.yml` on the branch: both `image` jobs are green and nothing is pushed.

- [ ] **Step 5: Commit**

```bash
git add .github/workflows/selfhost-image.yml .github/compose.ci.yaml tools/ops/test/workflows.test.ts
git commit -m "ci: build, smoke and publish the multi-arch self-host image"
```

---

## Part E: provisioning, runbooks, ADRs and the Done check

### Task 21: Cloudflare, Neon and GitHub provisioning, with runbooks and a verifier

This task creates real resources. It needs the owner's Cloudflare API token (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`), the Neon console and admin rights on the GitHub repository. If any of these is missing in the session, write the code and the runbooks (Steps 1 to 4), then stop and hand Step 5 to the owner; never invent a resource id.

**Files:**
- Create: `tools/ops/src/provisioning.ts`, `tools/ops/test/provisioning.test.ts`, `tools/ops/test/docs.test.ts`
- Create: `docs/runbooks/cloudflare-provisioning.md`, `docs/runbooks/deploy-and-rollback.md`, `docs/runbooks/observability-and-cost.md`
- Modify: `tools/ops/src/cli.ts` (command `provisioning`)
- Modify (seam, Plan 01's files): `apps/api/wrangler.jsonc`, `apps/rt/wrangler.jsonc`, `apps/jobs/wrangler.jsonc` (only the `id` of each `hyperdrive` entry under `env.staging` and `env.production`)

**Interfaces:**
- Consumes (wrangler 4.116.0): `wrangler hyperdrive create <name> --connection-string=<url> [--caching-disabled]`, `wrangler hyperdrive list`, `wrangler r2 bucket create <name>`, `wrangler r2 bucket list`, `wrangler queues create <name>`, `wrangler queues list`, `wrangler secret put <NAME> --env <env>` (deploys a new version at once; on a Worker that does not exist yet wrangler offers to create it, answer yes), `wrangler secret list --env <env>` (prints JSON `[{ "name", "type" }]`).
- Produces:
  ```ts
  export type CfEnv = "staging" | "production";
  export type CfApp = "web" | "api" | "rt" | "jobs";
  export const RESOURCES: Record<CfEnv, { hyperdrive: string[]; r2: string[]; queues: string[]; hosts: { web: string; api: string; rt: string } }>;
  export function requiredSecrets(app: CfApp, env: CfEnv): { required: string[]; optional: string[]; forbidden: string[] };
  export function hasName(listOutput: string, name: string): boolean;     // whole-name match: "qj-pg-staging" is not found in a line that only has "qj-pg-staging-nocache"
  export interface ProvisioningDeps { wrangler(args: string[], cwd: string): Promise<string> }
  export function verifyProvisioning(env: CfEnv, deps: ProvisioningDeps): Promise<{ ok: boolean; problems: string[] }>;
  ```
  Secret matrix (contract 4.6):

  | Secret | Workers | staging | production |
  |---|---|---|---|
  | `BETTER_AUTH_SECRET` | api | required | required |
  | `TICKET_SECRET` | api, rt (identical value) | required | required |
  | `TICKET_SECRET_PREV` | api, rt | optional (rotation only) | optional (rotation only) |
  | `INTERNAL_TOKEN` | api, rt | required | forbidden |
  | `NUDGE_API_KEY` | api | forbidden | required |
  | `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_SECRET`, `TURN_API_TOKEN` | api | optional | optional |
  | `GOOGLE_CLIENT_ID`, `GITHUB_CLIENT_ID`, `TURN_KEY_ID` | api | optional | optional |
  | `SENTRY_DSN` | web, api, rt, jobs | optional | optional |

  Two decisions in that table. `NUDGE_API_KEY` is forbidden on staging so the messenger resolves to `console` (contract 5.4) and the smoke addresses at `smoke.quincejam.com` never receive real mail; the live Nudge path is proved by OI-4. The three `*_ID` values are plain identifiers, but they are stored with `wrangler secret put` so that no per-environment id is committed and no `vars` block of Plan 01's files changes (a secret and a var both arrive as a string on `env`).

  `verifyProvisioning` runs `hyperdrive list`, `r2 bucket list` and `queues list` once (cwd `apps/api`) and `secret list --env <env>` in each of the four app directories. Problem strings: `missing hyperdrive <name>`, `missing r2 bucket <name>`, `missing queue <name>`, `<app>: missing secret <NAME>`, `<app>: forbidden secret <NAME> is set`. CLI: `smoke provisioning --env staging|production` prints `ok provisioning <env> <n> resources <m> secrets` or one `FAIL provisioning: <problem>` line per problem.

  Runbook contents, each section a numbered list of exact commands:
  - `cloudflare-provisioning.md`:
    1. Accounts: Workers Paid on the account; zone `quincejam.com` active on the same account; Analytics Engine enabled once in the dashboard (the first deploy with an `analytics_engine_datasets` binding fails with a link until it is); datasets `qj_metrics` and `qj_metrics_staging` are created by the first write.
    2. Neon: project `quincejam`, Postgres 18, database `quincejam`, role `qj_owner`; branch `main` is production; create branch `staging` from `main`; copy both direct connection strings (host without `-pooler`). Staging keeps scale-to-zero on; before public launch production moves to Launch with scale-to-zero disabled (spec 15).
    3. Hyperdrive, per env: `pnpm exec wrangler hyperdrive create qj-pg-<env> --connection-string="$URL"` and `pnpm exec wrangler hyperdrive create qj-pg-<env>-nocache --connection-string="$URL" --caching-disabled`; paste the four printed ids into `wrangler.jsonc`: api gets both; rt and jobs bind `HYPERDRIVE` to the `-nocache` id (contract 4.5, 4.6).
    4. R2: `pnpm exec wrangler r2 bucket create` for `qj-blobs`, `qj-blobs-staging`, `qj-turbo-cache`.
    5. Queues: `pnpm exec wrangler queues create` for `qj-dlq`, `qj-events`, `qj-webhooks`, `qj-dlq-staging`, `qj-events-staging`, `qj-webhooks-staging` (dead-letter queues first).
    6. Secrets, per env, from the matrix: `openssl rand -hex 32 | pnpm exec wrangler secret put <NAME> --env <env>` for generated values (one value piped to both api and rt for `TICKET_SECRET` and for `INTERNAL_TOKEN`); prompts for the rest.
    7. Remote cache, once: in `apps/cache`, `pnpm exec wrangler deploy` and `pnpm exec wrangler secret put TURBO_TOKEN`.
    8. TURN: create a TURN key in the dashboard (Realtime, TURN); `TURN_KEY_ID` and `TURN_API_TOKEN` on api.
    9. Custom domains: none to create by hand; `custom_domain: true` routes create the DNS records and certificates for the seven hosts on the first deploy.
    10. GitHub: `gh secret set` for `CLOUDFLARE_API_TOKEN` (token permissions: Workers Scripts Edit, Workers R2 Storage Edit, Queues Edit, Hyperdrive Edit, Workers Routes Edit on the zone), `CLOUDFLARE_ACCOUNT_ID`, `TURBO_TOKEN`, `NEON_API_KEY`, `NEON_STAGING_DIRECT_URL`, `STAGING_INTERNAL_TOKEN` (the staging `INTERNAL_TOKEN` value), `CLOUDFLARE_ANALYTICS_TOKEN` (a second token with only Account Analytics Read), `NPM_TOKEN`; `gh variable set NEON_PROJECT_ID`, `gh variable set PYPI_PUBLISH --body false`; environment `production` with the owner as required reviewer and `gh secret set NEON_PRODUCTION_DIRECT_URL --env production`.
    11. Verify: `pnpm --filter @quincejam/ops run smoke provisioning --env staging`.
  - `deploy-and-rollback.md`: the staging and production flows (job order of Tasks 18 and 19); rollback of api or web with `pnpm exec wrangler versions deploy <previous-id>@100% -y --env production` (ids from `wrangler deployments status`); rt and jobs roll forward only, and an rt deploy that carried a lifecycle change is atomic, not gradual and not rollback-safe; the migration rule of Task 9 (`-- qj:contract after=<tag>`) with a worked expand, release, contract example; the `do-delete-approved` label; ticket secret rotation, in this order because `wrangler secret put` goes live at once and tickets live `TICKET_TTL_SECONDS` = 60 s: put the old value as `TICKET_SECRET_PREV` on rt and api, put the new `TICKET_SECRET` on rt, then on api, wait 2 minutes, `wrangler secret delete TICKET_SECRET_PREV` on both.
  - `observability-and-cost.md`: where to look (Workers Logs with `head_sampling_rate` 1 on staging and 0.1 on production; filter by `reqId`; Sentry when `SENTRY_DSN` is set; self-host stdout JSON and `OTEL_EXPORTER_OTLP_ENDPOINT`); the six metrics with their emission points and the query of Task 12; `/healthz?deep=1` per Worker; the two owner-only admin routes; and the spec 15 budget as a table: Workers Paid $5/month including 10M requests, 30 s CPU, Durable Objects 10 GB per object and 50M row writes, 1M Queue operations; Neon Free through dogfood (100 CU-hours per month), then Launch at about $19/month with scale-to-zero disabled on production; R2 within the free 10 GB; expected total $10 to $30 per month; first overage candidates DO row writes and Queue operations. It ends with a "Measured" section that Task 23 fills in, and a note carried over from OI-1: the five-minute jobs cron is shorter than Neon's 300 s suspend timeout, so the staging compute may never suspend; compare the measured CU-hours with the 100 CU-hour allowance.

- [ ] **Step 1: Write the failing tests**

`test/provisioning.test.ts`:

```ts
it("names every resource of the contract", () => {
  expect(RESOURCES.staging).toEqual({
    hyperdrive: ["qj-pg-staging", "qj-pg-staging-nocache"], r2: ["qj-blobs-staging"],
    queues: ["qj-events-staging", "qj-webhooks-staging", "qj-dlq-staging"],
    hosts: { web: "staging.quincejam.com", api: "api.staging.quincejam.com", rt: "rt.staging.quincejam.com" } });
  expect(RESOURCES.production).toEqual({
    hyperdrive: ["qj-pg-production", "qj-pg-production-nocache"], r2: ["qj-blobs", "qj-turbo-cache"],
    queues: ["qj-events", "qj-webhooks", "qj-dlq"],
    hosts: { web: "quincejam.com", api: "api.quincejam.com", rt: "rt.quincejam.com" } });
});
it("requires the test-only token on staging and forbids it in production", () => {
  expect(requiredSecrets("api", "staging").required).toEqual(["BETTER_AUTH_SECRET", "TICKET_SECRET", "INTERNAL_TOKEN"]);
  expect(requiredSecrets("api", "staging").forbidden).toEqual(["NUDGE_API_KEY"]);
  expect(requiredSecrets("api", "production").required).toEqual(["BETTER_AUTH_SECRET", "TICKET_SECRET", "NUDGE_API_KEY"]);
  expect(requiredSecrets("api", "production").forbidden).toEqual(["INTERNAL_TOKEN"]);
  expect(requiredSecrets("rt", "staging")).toEqual({ required: ["TICKET_SECRET", "INTERNAL_TOKEN"], optional: ["TICKET_SECRET_PREV", "SENTRY_DSN"], forbidden: [] });
  expect(requiredSecrets("rt", "production")).toEqual({ required: ["TICKET_SECRET"], optional: ["TICKET_SECRET_PREV", "SENTRY_DSN"], forbidden: ["INTERNAL_TOKEN"] });
  for (const app of ["web", "jobs"] as const) expect(requiredSecrets(app, "production")).toEqual({ required: [], optional: ["SENTRY_DSN"], forbidden: [] });
});
it("matches whole resource names only", () => {
  const out = "│ 0123abcd │ qj-pg-staging-nocache │ qj_owner │\nname: qj-blobs-staging\n";
  expect(hasName(out, "qj-pg-staging-nocache")).toBe(true);
  expect(hasName(out, "qj-pg-staging")).toBe(false);
  expect(hasName(out, "qj-blobs-staging")).toBe(true);
  expect(hasName(out, "qj-blobs")).toBe(false);
});
it("reports every missing resource, missing secret and forbidden secret", async () => {
  const secrets: Record<string, string[]> = { "apps/api": ["BETTER_AUTH_SECRET", "TICKET_SECRET", "NUDGE_API_KEY", "INTERNAL_TOKEN"], "apps/rt": [], "apps/web": [], "apps/jobs": [] };
  const deps: ProvisioningDeps = { wrangler: async (args, cwd) => {
    if (args[0] === "secret") { expect(args).toEqual(["secret", "list", "--env", "production"]); return JSON.stringify(secrets[cwd]!.map((name) => ({ name, type: "secret_text" }))); }
    if (args[0] === "hyperdrive") return "qj-pg-production\n";
    if (args[0] === "r2") return "name: qj-blobs\nname: qj-turbo-cache\n";
    return "qj-events\nqj-webhooks\nqj-dlq\n";
  } };
  expect(await verifyProvisioning("production", deps)).toEqual({ ok: false, problems: [
    "missing hyperdrive qj-pg-production-nocache", "api: forbidden secret INTERNAL_TOKEN is set", "rt: missing secret TICKET_SECRET" ] });
});
```

`test/docs.test.ts` (Task 22 appends the ADR tests):

```ts
const prov = read("docs/runbooks/cloudflare-provisioning.md");
const deploy = read("docs/runbooks/deploy-and-rollback.md");
const cost = read("docs/runbooks/observability-and-cost.md");

it("the provisioning runbook names every resource, host, secret and GitHub setting", () => {
  for (const env of ["staging", "production"] as const) {
    for (const name of [...RESOURCES[env].hyperdrive, ...RESOURCES[env].r2, ...RESOURCES[env].queues, ...Object.values(RESOURCES[env].hosts)]) expect(prov, name).toContain(name);
    for (const app of ["web", "api", "rt", "jobs"] as const) for (const s of [...requiredSecrets(app, env).required, ...requiredSecrets(app, env).optional]) expect(prov, s).toContain(s);
  }
  for (const s of ["cache.quincejam.com", "--caching-disabled", "wrangler secret put", "TURBO_TOKEN", "NEON_STAGING_DIRECT_URL", "NEON_PRODUCTION_DIRECT_URL",
    "STAGING_INTERNAL_TOKEN", "CLOUDFLARE_ANALYTICS_TOKEN", "NEON_PROJECT_ID", "NEON_API_KEY", "NPM_TOKEN", "PYPI_PUBLISH", "qj_owner", "smoke provisioning --env staging"]) expect(prov, s).toContain(s);
  expect(prov).not.toMatch(/postgres(ql)?:\/\/[^$<\s]+:[^$<\s]+@/);      // no literal connection string
});
it("the deploy runbook covers rollback, lifecycle, migrations and ticket rotation", () => {
  for (const s of ["wrangler versions deploy", "@100%", "not rollback-safe", "do-delete-approved", "-- qj:contract after=", "TICKET_SECRET_PREV", "60 s"]) expect(deploy, s).toContain(s);
  expect(deploy.indexOf("new `TICKET_SECRET` on rt")).toBeLessThan(deploy.indexOf("then on api"));
});
it("the cost runbook carries the spec's numbers", () => {
  for (const s of ["$5/month", "10M requests", "30 s CPU", "10 GB per object", "50M", "1M Queue operations", "Neon Free", "about $19/month",
    "scale-to-zero disabled", "free 10 GB", "$10 to $30", "DO row writes", "Queue operations", "100 CU-hours"]) expect(cost, s).toContain(s);
  for (const m of METRIC_NAMES) expect(cost, m).toContain(m);
  for (const s of ["OTEL_EXPORTER_OTLP_ENDPOINT", "SENTRY_DSN", "X-QJ-Request-Id", "/v1/admin/boards/:id/stats", "/v1/admin/workspaces/:id/meter", "## Measured"]) expect(cost, s).toContain(s);
});
it("no document owned by this plan has an em dash or a placeholder", () => {
  for (const f of ["docs/runbooks/cloudflare-provisioning.md", "docs/runbooks/deploy-and-rollback.md", "docs/runbooks/observability-and-cost.md", "docs/runbooks/open-items.md"])
    expect(read(f), f).not.toMatch(/\u2014|\bT(BD|ODO)\b/);
});
it("staging and production Hyperdrive bindings carry four distinct real ids", () => {
  const id = (app: string, env: string, binding: string) =>
    loadJsonc(`apps/${app}/wrangler.jsonc`).env[env].hyperdrive.find((h: { binding: string }) => h.binding === binding).id as string;
  const ids = ["staging", "production"].flatMap((e) => [id("api", e, "HYPERDRIVE"), id("api", e, "HYPERDRIVE_NOCACHE")]);
  for (const x of ids) expect(x).toMatch(/^[0-9a-f]{32}$/);
  expect(new Set(ids).size).toBe(4);
  for (const e of ["staging", "production"]) for (const app of ["rt", "jobs"]) expect(id(app, e, "HYPERDRIVE")).toBe(id("api", e, "HYPERDRIVE_NOCACHE"));
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/ops exec vitest run test/provisioning.test.ts test/docs.test.ts`
Expected: FAIL, cannot resolve `../src/provisioning`; `ENOENT docs/runbooks/cloudflare-provisioning.md`.

- [ ] **Step 3: Implement `provisioning.ts` and the CLI command.**

- [ ] **Step 4: Write the three runbooks** with the contents listed under Produces.

- [ ] **Step 5: Provision** by following `cloudflare-provisioning.md` sections 1 to 10 for staging, then production (production secrets may wait for the first `v*` tag; its Hyperdrive configs, bucket and queues are created now so the ids can be committed).

- [ ] **Step 6: Run to verify pass**

Run: `pnpm --filter @quincejam/ops exec vitest run test/provisioning.test.ts test/docs.test.ts && pnpm --filter @quincejam/ops run smoke provisioning --env staging`
Expected: PASS, 4 and 5 tests; then `ok provisioning staging 6 resources 5 secrets` (or more secrets when optional ones are set).

- [ ] **Step 7: Commit**

```bash
git add tools/ops/src/provisioning.ts tools/ops/src/cli.ts tools/ops/test/provisioning.test.ts tools/ops/test/docs.test.ts docs/runbooks apps/api/wrangler.jsonc apps/rt/wrangler.jsonc apps/jobs/wrangler.jsonc
git commit -m "docs(runbooks): provisioning, deploy and cost runbooks with a provisioning verifier"
```

### Task 22: ADRs 0001 to 0003

**Files:**
- Create: `docs/adr/README.md`, `docs/adr/0001-sync-model-crdt-vs-alternatives.md`, `docs/adr/0002-postgres-over-d1.md`, `docs/adr/0003-miniflare-as-selfhost-runtime.md`
- Modify: `tools/ops/test/docs.test.ts`

**Interfaces:**
- Consumes: the spec (sections 4, 6, 8, 10, 16) and `docs/research/2026-10-31-foundation-architecture-panel.md` (sections 2.4, 2.7, 2.8, 3) as the sources of every claim; `docs/runbooks/open-items.md` for measured facts.
- Produces: four documents. Each ADR has exactly these second-level headings in this order: `## Status`, `## Context`, `## Decision`, `## Alternatives considered`, `## Consequences`, `## Revisit when`. `## Status` is `Accepted, 2026-10-31` (the date of the design). `README.md` is an index table (`| ADR | Title | Status |`) plus the rule that a new ADR takes the next number and that an accepted ADR is superseded, never rewritten. Target length 60 to 120 lines each; state decisions and reasons, do not restate the spec.

  Facts each ADR must carry (the tests check the marked strings):
  - **0001, sync model.** Decision: a CRDT (`loro-crdt` in the Worker, `loro` in `crates/qj-doc`, same minor) behind the `SyncEngine` seam, one `BoardRoom` Durable Object per board as the single ordering point; the server treats updates as opaque bytes. Alternatives: server-ordered last-writer-wins per object property (Figma style, `ServerLwwEngine`), and a rebase engine (tldraw or Zero style). Reason: a CRDT is the only family that gives offline merge and git-like history without extra machinery; last-writer-wins is cheaper and is what FigJam uses. Consequences: the wasm size budget of 1.3 MB gzipped, `boards.doc_codec` records the engine and mixed-mode boards are unsupported, only the four JavaScript export modes are used. Revisit when: `go/loadgen` shows p99 above 2000 ms at target load, or the wasm budget is exceeded.
  - **0002, Postgres over D1.** Decision: Postgres 18 on Neon through Hyperdrive with `postgres.js` and Drizzle; two Hyperdrive configs per environment (cached and caching-disabled) because Hyperdrive has no write invalidation; only `qj-api`, `qj-jobs` and the `WorkspaceMeter` flush connect. Alternatives: D1 (no self-host path outside Miniflare's simulator; Better Auth's D1 dialect runs multi-step auth writes non-atomically; cross-tenant billing and admin queries want one relational store) and a Workspace Durable Object as the store (dual-write drift). Consequences: no session-level state (`SET`, `LISTEN/NOTIFY`, session advisory locks), quota checks are atomic `UPDATE ... RETURNING`, migrations use a direct URL, Neon cold starts are part of the latency budget. Cite the recorded results of OI-1 and OI-2 by id.
  - **0003, Miniflare as the self-host runtime.** Decision: one Docker image, `node:22-slim` with a pinned Miniflare 4 and the `workerd` version pinned through the catalog, running the same Worker bundles as the cloud. Alternatives: bare workerd (its R2, Queue, Analytics Engine and Hyperdrive bindings are only designators to a service the operator must supply, and it has no AI or ratelimit binding) and a separate Node server (two codebases). Consequences: Miniflare is a local-development runtime, not a hardened multi-tenant sandbox, acceptable because only first-party code runs; single node; state under `/data`; a Miniflare upgrade is a deliberate catalog bump covered by the self-host smoke of Task 20. Cite the recorded result of OI-5.

- [ ] **Step 1: Write the failing test** (append to `test/docs.test.ts`)

```ts
const ADRS: [string, string[]][] = [
  ["0001-sync-model-crdt-vs-alternatives.md", ["SyncEngine", "loro-crdt", "last-writer-wins", "rebase", "offline", "doc_codec", "1.3 MB", "go/loadgen"]],
  ["0002-postgres-over-d1.md", ["Neon", "Hyperdrive", "D1", "Better Auth", "non-atomically", "caching-disabled", "UPDATE ... RETURNING", "OI-1", "OI-2"]],
  ["0003-miniflare-as-selfhost-runtime.md", ["Miniflare", "workerd", "node:22-slim", "designators", "not a hardened multi-tenant sandbox", "/data", "OI-5"]],
];
it.each(ADRS)("ADR %s has the fixed sections and its facts", (file, facts) => {
  const text = read(`docs/adr/${file}`);
  expect(text.split("\n").filter((l) => l.startsWith("## "))).toEqual(
    ["## Status", "## Context", "## Decision", "## Alternatives considered", "## Consequences", "## Revisit when"]);
  expect(text).toMatch(/## Status\n\nAccepted, 2026-10-31/);
  for (const f of facts) expect(text, f).toContain(f);
  expect(text).not.toMatch(/\u2014|\bT(BD|ODO)\b/);
  expect(read("docs/adr/README.md")).toContain(file);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/ops exec vitest run test/docs.test.ts -t ADR`
Expected: FAIL, `ENOENT docs/adr/0001-sync-model-crdt-vs-alternatives.md`.

- [ ] **Step 3: Write the README and the three ADRs** from the facts above and the two source documents. Where an open-item result contradicts a claim of the spec (OI-2: Hyperdrive accepts transaction-level advisory locks; the design still does not use them), the ADR states the measured fact and cites the row.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/ops exec vitest run test/docs.test.ts`
Expected: PASS, 8 tests.

- [ ] **Step 5: Commit**

```bash
git add docs/adr tools/ops/test/docs.test.ts
git commit -m "docs(adr): record sync model, postgres over d1 and miniflare self-host decisions"
```

### Task 23: End-to-end verification of Done

Done for this plan: a push to `main` deploys staging and the smoke suite (healthz, loadgen, Playwright magic-link login) passes. This task changes no code except the "Measured" section of one runbook; every command below must produce the stated output. A failure is fixed in the task that owns the failing piece, then this task restarts from Step 1.

**Files:**
- Modify: `docs/runbooks/observability-and-cost.md` (section `## Measured`)

**Interfaces:**
- Consumes: everything above.
- Produces: a green `deploy-staging` run on `main` and its recorded numbers.

- [ ] **Step 1: Local gates**

Run: `pnpm install --frozen-lockfile && pnpm db:up && pnpm turbo run lint check test build gen && pnpm gen:check && pnpm size && pnpm --filter @quincejam/ops test && pnpm --filter @quincejam/scripts test`
Expected: exit 0; turbo ends with `Tasks: <n> successful, <n> total`; `pnpm size` prints the seven-row table with no failure line.

Run: `pnpm exec tsx tools/scripts/check-do-lifecycle.ts --base origin/main && pnpm --filter @quincejam/ops run smoke check-migrations --base origin/main && ! grep -rn $'\xe2\x80\x94' docs/adr docs/runbooks .github tools/ops tools/scripts --include='*.md' --include='*.yml' --include='*.yaml' --include='*.ts'`
Expected: `ok check-do-lifecycle 0 changes`, `ok check-migrations <n> files`, and no grep output.

- [ ] **Step 2: Open items are closed**

Run: `grep -c "| pending |" docs/runbooks/open-items.md; grep -E "^\| OI-[1-5] " docs/runbooks/open-items.md | cut -d'|' -f2,6`
Expected: `0`, then five lines each ending in `pass` or `fail`. A `fail` row must name, in its Consequence column, the commit or issue that handled it.

- [ ] **Step 3: Provisioning is complete**

Run: `pnpm --filter @quincejam/ops run smoke provisioning --env staging && gh secret list | cut -f1 | sort | tr '\n' ' '`
Expected: `ok provisioning staging ...`, and the secret list contains `CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_ANALYTICS_TOKEN CLOUDFLARE_API_TOKEN NEON_API_KEY NEON_STAGING_DIRECT_URL STAGING_INTERNAL_TOKEN TURBO_TOKEN`.

- [ ] **Step 4: Pull request checks**

Push the branch and open the pull request. Run: `gh pr checks --watch`
Expected: `verify`, `lifecycle`, `integration`, `preview` and the `neon-preview` `create` job all pass; the pull request has one comment starting with the preview marker (two `workers.dev` URLs) and one with the Neon console link. Run: `curl -s -o /dev/null -w '%{http_code}\n' "$(gh pr view --json comments -q '.comments[].body' | grep -o 'https://pr-[0-9]*-qj-api-staging[^ )]*' | head -1)/healthz"`
Expected: `200`.

- [ ] **Step 5: Push to main deploys staging and the smoke passes**

Merge the pull request (the owner merges; agents do not). Then run:

```bash
RUN=$(gh run list --workflow deploy-staging.yml --branch main --limit 1 --json databaseId -q '.[0].databaseId')
gh run watch "$RUN" --exit-status
gh run view "$RUN" --json jobs -q '.jobs[] | "\(.name) \(.conclusion)"'
gh run view "$RUN" --log | grep -E "ok (healthz|mint-key|snapshot|evict|metrics)|p99|2 passed"
```

Expected: `gh run watch` exits 0; the jobs print `migrate success`, `deploy success`, `smoke success`; the log shows `ok healthz web api rt`, `ok mint-key`, a loadgen summary line with 10 clients, 0 failed and a p99 below 2000 ms, `2 passed` from Playwright (the magic-link login, and the wasm delivery check with its brotli assertion), `ok snapshot board=<uuid> seq=1`, `ok evict board=<uuid> reloaded=64` (the room was aborted through `/internal/evict` and served its state again from storage), and `ok metrics` listing all six metric names with counts above 0. No smoke step may be reported as skipped: `gh run view "$RUN" --json jobs -q '.jobs[] | select(.name=="smoke") | .steps[] | select(.conclusion=="skipped") | .name'` prints nothing.

- [ ] **Step 6: Check staging from outside CI**

Run:

```bash
curl -s "https://api.staging.quincejam.com/healthz?deep=1" | jq -c '{runtime, checks}'
curl -s "https://rt.staging.quincejam.com/healthz?deep=1" | jq -c '{runtime, checks}'
curl -s -o /dev/null -w '%{http_code}\n' https://staging.quincejam.com/login
curl -s -o /dev/null -w '%{http_code}\n' "https://api.staging.quincejam.com/internal/outbox?to=nobody@smoke.quincejam.com"
curl -s -o /dev/null -w '%{http_code}\n' "https://api.quincejam.com/internal/outbox?to=nobody@smoke.quincejam.com" || true
```

Expected: `{"runtime":"cloudflare","checks":{"postgres":"ok","blobs":"ok","queue":"ok"}}`; the same for rt with `"postgres":"skip"` and `"do":"ok"`; `200`; a 4xx other than `404` (the staging outbox is registered and refuses a request without the internal token); and, once production exists, `404` (the route is not registered there).

- [ ] **Step 7: The rest of the spec's Done sentence, against staging**

The `smoke` job proved sign-up, a board, a ticketed WebSocket, the update exchange (loadgen) and the snapshot. Two clauses of spec section 1 remain for staging: "hit an entitlement limit and get the standard error" and "the generated SDKs and CLI can list boards". Run them from a checkout of the deployed commit (the smoke user is new, on the free plan, with a limit of 3 boards):

```bash
export SMOKE_TARGET=staging SMOKE_INTERNAL_TOKEN="<the staging INTERNAL_TOKEN>" SMOKE_RUN_ID="done-$(date +%s)"
export QJ_API_URL=https://api.staging.quincejam.com
export QJ_TOKEN=$(pnpm --silent --filter @quincejam/ops run smoke mint-key | grep -m1 '^qj_live_')
OUT=$(mktemp)
for i in 1 2 3 4; do
  curl -s -o "$OUT" -w '%{http_code}\n' -X POST "$QJ_API_URL/v1/boards" -H "authorization: Bearer $QJ_TOKEN" \
    -H 'content-type: application/json' -d "{\"title\":\"done $i\"}"
done
jq -c '{code, feature_key, current, limit}' "$OUT"
cargo run -q -p qj-cli -- boards list | tail -n +2 | wc -l
pnpm --silent --filter @quincejam/sdk exec tsx examples/list-boards.ts | wc -l
(cd go/sdk && go run ./examples/list-boards) | wc -l
cargo run -q -p qj-sdk --example list_boards | wc -l
uv run --directory sdks/python python examples/list_boards.py | wc -l
```

Expected: `201`, `201`, `201`, `429`; then `{"code":"ENTITLEMENT_EXCEEDED","feature_key":"boards.max_per_workspace","current":3,"limit":3}`; then the number `3` five times (the CLI and the TypeScript, Go, Rust and Python SDKs each list the three boards). A different count from one client is a defect in that client's task in Plan 06.

- [ ] **Step 8: Queueing of concurrent pushes**

Run: `gh workflow run deploy-staging.yml --ref main && gh workflow run deploy-staging.yml --ref main && sleep 20 && gh run list --workflow deploy-staging.yml --limit 2 --json status -q '.[].status'`
Expected: one `in_progress` and one `pending` or `queued`, never two `in_progress`. Both finish with `success`.

- [ ] **Step 9: Record the measurements and commit**

In `docs/runbooks/observability-and-cost.md` under `## Measured`, record with the date and the run URL: the loadgen p50 and p99, the duration of the `smoke` job, the cold and warm latencies from OI-1, and the Neon staging compute hours of the last 24 hours (Neon console, Monitoring) extrapolated to a month against 100 CU-hours.

```bash
git add docs/runbooks/observability-and-cost.md
git commit -m "docs(runbooks): record first staging deploy measurements"
```
