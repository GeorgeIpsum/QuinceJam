# Foundation Plan 01: Monorepo Tooling and Skeletons Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stand up the QuinceJam monorepo so that `pnpm turbo run lint check test build` is green across TypeScript, Rust and Go and `pnpm dev` serves `/healthz` on every Worker, with every workspace member, binding and root script that later plans rely on already in place.

**Architecture:** One pnpm workspace driven by Turborepo 2.11 with native Cargo and Go workspace support. Five Workers (`qj-web` as the development front door, `qj-api`, `qj-rt`, `qj-jobs`, `qj-cache`) ship as skeletons whose `wrangler.jsonc` files are complete from day one; a Node test suite in `packages/config` pins every root file and every `wrangler.jsonc` value so later plans cannot drift from the contract. `crates/qj-doc` wraps Loro and compiles to wasm for `packages/doc-engine-wasm`.

**Tech Stack:** pnpm 10.34.10, Node 22.24.0, Turborepo 2.11.17, TypeScript 5.9.3, Biome 2.6.12, lefthook 2.3.3, wrangler 4.116.0, miniflare 4.20260730.0, vitest 4.1.12 with `@cloudflare/vitest-pool-workers` 0.19.1, Hono 4.13.28, Rust stable (rustup) with `wasm32-unknown-unknown`, loro 1.17.1, wasm-pack 0.15.2, Go 1.25.

**Spec:** `/Users/g1n/lib/QuinceJam/docs/superpowers/specs/2026-10-31-foundation-design.md` (sections 3, 4, 12, 13) and the binding shared contract `/Users/g1n/lib/QuinceJam/docs/superpowers/plans/2026-12-25-foundation-00-index.md` (called "the index" below). Read both before starting. Where this plan says "index 4.4" it means that section of the contract; copy names from there exactly.

**Plan order:** Plan 01 lands first and depends on no other plan. It consumes nothing, so it stubs nothing it needs. It does leave placeholders that their owners replace without changing names:

| Placeholder written here | Replaced by |
|---|---|
| Scaffolds of `packages/{db,entitlements,auth,adapters,protocol,do-schema}`, `sdks/ts`, `tools/{gen,scripts}`, `apps/selfhost` (Task 10) | 02, 03, 04, 06, 07, 08 |
| `apps/api/src/index.ts`, `apps/api/test/entry.ts` (three empty fake Durable Object classes) | 03 |
| `apps/rt/src/index.ts` (three empty Durable Object classes) | 04 |
| `apps/jobs/src/index.ts` (queue handler that retries, cron handler that logs), `apps/jobs/test/entry.ts` | 05 |
| `apps/web/index.html`, `apps/web/vite.config.ts` (static placeholder page and the dev proxy) | 06 |
| `crates/qj-doc`, `crates/qj-sdk`, `crates/qj-cli`, `go/sdk`, `go/loadgen`, `packages/doc-engine-wasm` skeleton content | 06 |
| `go/mailrelay` skeleton | 07 |
| `.github/workflows/ci.yml` (minimal) | 08 |
| Hyperdrive `id` placeholders in `apps/{api,rt,jobs}/wrangler.jsonc` | 08 (provisioning runbook writes the real ids) |

## Global Constraints

- Package manager pnpm 10, pinned as `packageManager: "pnpm@10.34.10"`. Node `22.24.0` in `.node-version`, `engines.node` is `>=22.18.0 <23`.
- Turborepo `2.11.17` exact (no caret) with `futureFlags: { experimentalCargoWorkspaces, experimentalGoWorkspaces, experimentalTaskCommand }` all `true`.
- Root virtual Cargo workspace: `members = ["crates/*"]`, `resolver = "3"`, `[workspace.metadata] name = "qj-cargo"`. `rust-toolchain.toml`: `channel = "stable"`, target `wasm32-unknown-unknown`. Root `go.work` with `go 1.25`; every `go.mod` says `go 1.25`.
- No npm version is written by hand: every dependency is `"catalog:"` (catalog in index 3.4) or `"workspace:*"`.
- Compatibility date `2026-07-30` and `compatibility_flags: ["nodejs_compat"]` on every Worker (index D1 supersedes the spec's `2026-10-01`).
- Not used anywhere: D1, KV, Pages, Workflows, Vectorize, Browser Rendering, Email Service. `migrations` arrays are never used.
- Environments: `env.staging` and `env.production` per product Worker; non-inheritable bindings redefined per env with `-staging` suffixes; routes are `{ "pattern": "<host>", "custom_domain": true }`; `head_sampling_rate` 1 on staging, 0.1 on production.
- Turborepo rules from the spec: library crate builds set `cache: true` explicitly (`qj-doc` and `qj-sdk`; `qj-cli` is a binary). In Turborepo 2.11 terms (its Rust guide) only `qj-sdk` is a library crate, whose build defaults to `cache: false`; `qj-doc` has a `cdylib` target, which makes it an entrypoint crate whose build is cached by default, so its `cache: true` is redundant but harmless and keeps the spec rule literal. The `qj-sdk#build` key is load-bearing beyond caching (checked with a 2.11.17 dry run on 2026-12-25): without a task key of its own, an unfiltered `turbo run build` schedules only the entrypoint crates (`qj-doc#build`, `qj-cli#build`) and leaves the library crate to Cargo as a dependency; with the key, `qj-sdk#build` is scheduled too, which Task 13 Step 2 expects; `cargo run` and `go run` tasks are never cached; `cargo` and `go` are on PATH for every turbo invocation. The spec's remaining rule, declaring `inputs` for cross-crate `include_str!` and `env` for build-script variables, has nothing to declare in Foundation: no crate has a build script, and every file a crate reads at compile time lives inside that crate (Plan 06 copies `openapi.v1.json` into `crates/qj-sdk` and `frames.schema.json` into `crates/qj-cli/schema`). The first change that breaks either fact adds the matching `inputs` or `env` entry to that crate's task in `turbo.json` in the same commit.
- Code conventions (index 2.3): ESM only, TypeScript `strict`, `moduleResolution: "Bundler"`, `target: "ES2023"`, `verbatimModuleSyntax`, `noUncheckedIndexedAccess`, extensionless relative imports. Biome: 2 spaces, double quotes, semicolons, trailing commas, line width 100. Internal packages are consumed as TypeScript source.
- Public JSON (`/healthz`, `/.well-known/quincejam.json`, error bodies) uses snake_case keys; log lines use the short names `lvl, msg, reqId, wid, bid, uid, ms`.
- Commit messages follow Conventional Commits with the package as scope. No em dashes in docs or comments.
- A file owned by another plan is touched only where the "Plan order" table says so.

## Review Focus

Inputs the spec implies but does not spell out. Each has a test in the task named at the end of the line.

1. A client sends an `X-QJ-Request-Id` that is oversized or carries characters outside `[A-Za-z0-9._:-]`. Expected: the value is discarded and a fresh UUIDv7 is used, so garbage never reaches logs, queue messages or response headers. (Task 2)
2. A deep health check hangs or throws because Postgres or the blob store is down. Expected: `/healthz?deep=1` answers 503 with that check `fail` within 5 seconds; it never hangs and never returns 500. (Task 2)
3. A log call receives a value JSON cannot encode (a circular object, a BigInt), or the `METRICS` binding throws. Expected: the request continues; the logger emits a fallback line and `metric()` swallows the error. (Task 2)
4. Front-door paths at the prefix boundary: `/api` with no slash, `/apix/y`, a WebSocket upgrade under `/rt/`, and a prefix whose service binding is absent (staging and production). Expected: only exact prefix segments are forwarded with query, method, body and upgrade intact; `/apix/y` goes to assets; an absent binding yields the standard 404 body, not a crash. (Task 5)
5. The remote cache receives a request when `TURBO_TOKEN` is unset or blank, or a hash or team that is not a plain token (`../`, uppercase junk, a slash). Expected: it fails closed with 401, rejects the bad name with 400, and never reads or writes R2. (Task 6)

---

## Facts verified on 2026-12-25

These were checked against the pinned versions in a scratch repository, so the steps below state them without hedging.

- turbo 2.11.17: with the Cargo and Go flags on, `turbo run dev` schedules `cargo run --package=qj-cli` and `go run .` for single-main Go modules even when `turbo.json` defines no `dev` task for them, and it schedules `dev` in every npm package that has the script. This is why the root `dev` script filters (Task 1). The graph also gains two synthetic packages, `qj-cargo` and `go-workspace`. For `lint`, `check` and `test` only the workspace-level `qj-cargo` task runs; `build` runs per crate. Go modules have no built-in `check`. Task keys for packages that do not exist yet are accepted. `with`, `$TURBO_ROOT$` inputs and `"qj-cargo#lint": { "command": [...] }` work as written in Task 1.
- wrangler 4.116.0 config schema: `ratelimits` items are `{ name, namespace_id, simple: { limit, period } }`; `hyperdrive` items require `id`; `exports`, `assets`, `observability`, `routes`, `triggers`, `main`, `name`, `workers_dev` are inherited by named environments; `vars`, `hyperdrive`, `r2_buckets`, `queues`, `durable_objects`, `services`, `ai`, `ratelimits`, `analytics_engine_datasets`, `version_metadata` are not.
- `wrangler dev -c web -c api -c rt -c jobs` serves the first Worker over HTTP and connects the others through bindings. It refuses to start when `assets.directory` does not exist.
- `@cloudflare/vitest-pool-workers` 0.19.1: `miniflare.bindings` merge over wrangler `vars`; `miniflare.durableObjects` replaces `script_name` bindings; `miniflare.serviceBindings` accepts `(request) => Response` functions; the pool starts when `assets.directory` is missing; `exports.default.fetch` is typed once `Cloudflare.GlobalProps.mainModule` is declared; `env.VERSION.id` is a random UUID locally.
- wasm-pack 0.15.2 has `--no-pack` and `--no-gitignore` and has no `--watch` flag.
- `loro = "=1.17.1"` alone resolves `loro-internal` to 1.21.3. The engine is pinned through `Cargo.lock` (Task 7). `loro-internal` 1.17.1 already enables `getrandom`'s `js` feature on `wasm32-unknown-unknown`.
- Biome 2.6.12 accepts `"extends": ["@quincejam/config/biome.json"]` in the root config when the preset sets `"root": false`.
- rustup 1.28 and later: `rustup show` no longer installs anything; `rustup toolchain install` with no argument installs what `rust-toolchain.toml` names.
- Upstream `turborepo-remote-cache` (the project the spec calls `turborepo-remote-cache-cloudflare`): binding `R2_STORE`, secret `TURBO_TOKEN`, variable `BUCKET_OBJECT_EXPIRATION_HOURS`. It is no longer an installable Worker package (see the decisions table).

Not run on the authoring machine, which has no wasm32 target: the `wasm-pack build` of Task 8. Its flags come from `wasm-pack build --help` on 0.15.2; the generated file names and the `init({ module_or_path })` form come from wasm-bindgen's documented `--target web` output. Task 8 Step 3 is the first real run.

## Decisions this plan adds to the contract

| Decision | Why |
|---|---|
| Root `dev` is `turbo run dev --filter=@quincejam/web --filter=@quincejam/doc-engine-wasm` | Unfiltered, turbo also starts `cargo run` for `qj-cli`, `go run` for `loadgen` and `mailrelay`, and `@quincejam/selfhost#dev`. |
| `@quincejam/web` has two scripts: `dev` (Vite on 5173) and `dev:workers` (the multi-config `wrangler dev` of index 4.9 on 8787); turbo starts the second as a `with` sidecar | One package cannot have two `dev` tasks. Plan 06's Playwright `webServer` starts the same multi-config command itself, with `--persist-to .wrangler/e2e-state`, so a test run never reads or writes the state of the dev loop. |
| Root `gen:check` is `turbo run gen --force && bash tools/gen/check-drift.sh` | Generators write outside their package directory, so a cache hit restores nothing and a drift check on cached runs would always pass. |
| `CommonVars` (index 4.2) is exported from `@quincejam/log` | It needs one home importable by all four Workers; `log` is the only package all of them may import. |
| Skeleton `env.ts` files type queues as `Queue<unknown>` | `EventsMessage` and `WebhooksMessage` arrive with Plan 03, which narrows them. |
| Hyperdrive ids: `local-dev-only` at top level; the config name (`qj-pg-staging`, ...) as placeholder in env blocks | Real ids exist only after provisioning. The conformance test accepts the placeholder or a 32-hex id. |
| `COOKIE_DOMAIN` is `.staging.quincejam.com` on staging | A staging cookie on `.quincejam.com` would be sent to production. |
| `qj-cache` is first-party code implementing Turborepo's `/v8/artifacts` API with the upstream names `R2_STORE`, `TURBO_TOKEN`, `BUCKET_OBJECT_EXPIRATION_HOURS`; no env blocks | Upstream is now a Nitro monorepo that needs Node 24 and provisions a D1 database; D1 is forbidden and there is one cache bucket. |
| The wasm watcher is a Node `fs.watch` script | `wasm-pack --watch` does not exist in 0.15.2. |
| Generated TypeScript is excluded from Biome when named `*.gen.ts` or placed under a `generated/` directory; any other generated file must be emitted Biome-clean | Root `biome.json` cannot be edited by later plans. |
| Logger: `ts` is milliseconds since epoch, default level `info`, default sink `console.log`; inbound request ids must match `^[A-Za-z0-9._:-]{1,128}$`; each health check times out after 5000 ms; an empty `VERSION.id` falls through to `QJ_VERSION` | The index leaves these open. |
| Repository conformance tests (root files, every `wrangler.jsonc`, workspace membership, lockfile pins, `ci.yml`, the devcontainer and `CONTRIBUTING.md`) live in `packages/config/test/` | They test files, not a source module, so they have no source file to sit next to. A later plan that needs a new pinned value adds an assertion there. |
| `sdks/ts` stays `private: true` in the scaffold | Plan 06 removes it when it sets up publishing. |

## File Structure

```
package.json  pnpm-workspace.yaml  turbo.json  biome.json  lefthook.yml  .npmrc  .node-version  .gitignore
Cargo.toml  Cargo.lock  rust-toolchain.toml  go.work
.github/workflows/ci.yml
.devcontainer/devcontainer.json  CONTRIBUTING.md     the devcontainer and the dev-loop guide of spec section 13
packages/config/        tsconfig presets, Biome preset, vitest presets, repo conformance tests (test/*.test.ts)
packages/log/           logger, request id, metric, sentry pass-throughs, healthz, CommonVars
apps/web/               wrangler.jsonc, src/worker.ts (front door), src/env.ts, placeholder index.html and vite.config.ts
apps/api/  apps/rt/  apps/jobs/   wrangler.jsonc, src/env.ts, src/index.ts (/healthz skeleton), test/
apps/cache/             wrangler.jsonc, src/index.ts (remote cache), test/
crates/qj-doc/          BoardDoc over loro, wasm feature, tests/skeleton.rs
crates/qj-sdk/  crates/qj-cli/    empty lib; bin "qj" that exits 2
packages/doc-engine-wasm/         wasm-pack build of qj-doc, scripts/watch.mjs, committed pkg/*.d.ts
go/sdk/  go/loadgen/  go/mailrelay/   go.mod plus one .go file each
packages/{db,entitlements,auth,adapters,protocol,do-schema}/  sdks/ts/  tools/{gen,scripts}/  apps/selfhost/   scaffolds
```

---

### Task 1: Workspace root and `@quincejam/config`

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `.npmrc`, `.node-version`, `.gitignore`, `turbo.json`, `biome.json`, `lefthook.yml`
- Create: `packages/config/package.json`, `packages/config/tsconfig.json`, `packages/config/vitest.config.ts`, `packages/config/tsconfig.base.json`, `packages/config/tsconfig.worker.json`, `packages/config/tsconfig.web.json`, `packages/config/biome.json`, `packages/config/src/vitest/node.ts`, `packages/config/src/vitest/db.ts`, `packages/config/src/vitest/workers.ts`
- Test: `packages/config/test/helpers.ts`, `packages/config/test/root-files.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `@quincejam/config/vitest/node`: `nodeProject(overrides?: ViteUserConfig): ViteUserConfig` (environment `node`, include `src/**/*.test.ts` and `test/**/*.test.ts`). Merge rule (index 8.1): `overrides` is merged key by key, except that a given `overrides.test.include` replaces the default include instead of being appended to it. Plans 05 and 08 rely on that to point a second config at one directory only.
  - `@quincejam/config/vitest/db`: `dbProject(overrides?: ViteUserConfig): ViteUserConfig` (`nodeProject` plus `test.globalSetup: ["@quincejam/db/testing/global-setup"]`); the file also declares `declare module "vitest" { interface ProvidedContext { databaseUrl: string } }`.
  - `@quincejam/config/vitest/workers`: `workersProject(opts: { wranglerConfigPath: string; main?: string; database?: boolean; miniflare?: Record<string, unknown> })`, body copied verbatim from index 8.1.
  - `@quincejam/config/tsconfig.base.json`, `/tsconfig.worker.json`, `/tsconfig.web.json`, `/biome.json`.
  - Test helpers for later tasks of this plan, `packages/config/test/helpers.ts`: `repoRoot: string`, `exists(rel: string): boolean`, `readText(rel: string): string`, `readJson(rel: string): any`, `readJsonc(rel: string): any`, `readYaml(rel: string): any`. All paths are relative to the repository root.
  - Root scripts and turbo tasks of index section 7.

- [ ] **Step 1: Preflight the toolchain**

Run: `node -v && corepack enable && which cargo && rustup --version && go version`
Expected: `v22.x` (at least 22.18.0; `.node-version` pins 22.24.0 for fnm, nodenv, asdf, mise and `actions/setup-node`), a `cargo` path that is a rustup shim (`~/.cargo/bin/cargo`), `rustup 1.28` or newer, `go1.25` or newer. A Homebrew `rust` formula does not qualify: it ignores `rust-toolchain.toml` and has no wasm32 standard library. Install rustup and put it first on PATH before continuing. corepack selects pnpm 10.34.10 once the root `package.json` of Step 2 exists; `pnpm -v` must print `10.34.10` from then on.

- [ ] **Step 2: Create the files needed to run a test**

`.node-version`: `22.24.0`. `.npmrc`: `engine-strict=true`.

`pnpm-workspace.yaml`: `packages: ["apps/*", "packages/*", "sdks/ts", "tools/*"]` followed by the `catalog:` block of index 3.4 copied verbatim (40 entries, comments included).

`.gitignore`: `node_modules/`, `dist/`, `.turbo/`, `.wrangler/`, `target/`, `coverage/`, `playwright-report/`, `test-results/`, `*.tsbuildinfo`, `.dev.vars`, `.env`, `.env.*`, `!.env.example`, `packages/doc-engine-wasm/pkg/*`, `!packages/doc-engine-wasm/pkg/*.d.ts`, `go/loadgen/loadgen`, `go/mailrelay/mailrelay` (turbo's Go build writes the binary into the module directory).

Root `package.json` for now: `name: "quincejam"`, `private: true`, `type: "module"`, `packageManager`, `engines`, and `devDependencies` `{ "@quincejam/config": "workspace:*", "@biomejs/biome": "catalog:", "@types/node": "catalog:", "lefthook": "catalog:", "tsx": "catalog:", "turbo": "catalog:", "typescript": "catalog:" }`.

`packages/config/package.json`: `name: "@quincejam/config"`, `private: true`, `type: "module"`, scripts `lint: "biome check ."`, `check: "tsc --noEmit"`, `test: "vitest run"`; `dependencies` `vitest` and `@cloudflare/vitest-pool-workers`; `devDependencies` `typescript`, `yaml`, `@types/node`; `exports`:

```json
{
  "./tsconfig.base.json": "./tsconfig.base.json",
  "./tsconfig.worker.json": "./tsconfig.worker.json",
  "./tsconfig.web.json": "./tsconfig.web.json",
  "./biome.json": "./biome.json",
  "./vitest/node": "./src/vitest/node.ts",
  "./vitest/workers": "./src/vitest/workers.ts",
  "./vitest/db": "./src/vitest/db.ts"
}
```

`packages/config/tsconfig.base.json`:

```json
{
  "$schema": "https://json.schemastore.org/tsconfig",
  "compilerOptions": {
    "target": "ES2023",
    "lib": ["ES2023"],
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "verbatimModuleSyntax": true,
    "noUncheckedIndexedAccess": true,
    "isolatedModules": true,
    "resolveJsonModule": true,
    "skipLibCheck": true,
    "noEmit": true,
    "types": []
  }
}
```

`tsconfig.worker.json` extends `./tsconfig.base.json` and sets `"types": ["@cloudflare/workers-types"]`. `tsconfig.web.json` extends the base and sets `"lib": ["ES2023", "DOM", "DOM.Iterable"]`, `"jsx": "react-jsx"`, `"types": ["vite/client"]`. `packages/config/tsconfig.json` extends the base with `"types": ["node"]` and `"include": ["src", "test"]`.

The three vitest presets by the signatures above. `nodeProject` is `mergeConfig(defaults, overrides ?? {})` from `vitest/config` followed by `if (overrides?.test?.include) merged.test.include = overrides.test.include`, because `mergeConfig` concatenates arrays and a caller that names its own `include` must not also collect `src/**` and `test/**`; `dbProject` passes its overrides through `nodeProject`, so the same rule holds. Write them with erasable TypeScript only (no enums, no parameter properties) because Node loads them as source. `packages/config/vitest.config.ts` is `export default nodeProject();` imported by relative path.

`packages/config/test/helpers.ts` by the signatures above: `repoRoot` from `import.meta.url` (three levels up), `readJsonc` through `ts.parseConfigFileTextToJson` (throw on `error`), `readYaml` through `yaml`'s `parse`.

Run: `pnpm install`
Expected: exit 0, `pnpm-lock.yaml` created.

- [ ] **Step 3: Write the failing test `packages/config/test/root-files.test.ts`**

```ts
import { describe, expect, it } from "vitest";
import { readJson, readText, readYaml } from "./helpers";

describe("root package.json", () => {
  const pkg = readJson("package.json");

  it("pins the package manager and the Node line", () => {
    expect(pkg.packageManager).toBe("pnpm@10.34.10");
    expect(pkg.engines.node).toBe(">=22.18.0 <23");
    expect(pkg.type).toBe("module");
    expect(readText(".node-version").trim()).toBe("22.24.0");
  });

  it("defines every root script of index section 7", () => {
    expect(pkg.scripts).toEqual({
      dev: "turbo run dev --filter=@quincejam/web --filter=@quincejam/doc-engine-wasm",
      build: "turbo run build",
      lint: "turbo run lint",
      check: "turbo run check",
      test: "turbo run test",
      "test:e2e": "pnpm --filter @quincejam/web test:e2e",
      format: "biome format --write . && cargo fmt --all && gofmt -w go",
      gen: "turbo run gen",
      "gen:check": "turbo run gen --force && bash tools/gen/check-drift.sh",
      "db:up": "docker compose -f dev/compose.yml up -d --wait postgres",
      "db:down": "docker compose -f dev/compose.yml down",
      "db:generate": "pnpm --filter @quincejam/db db:generate",
      "db:migrate": "pnpm --filter @quincejam/db db:migrate",
      "db:seed": "pnpm --filter @quincejam/db db:seed",
      "db:studio": "pnpm --filter @quincejam/db db:studio",
      "selfhost:dev": "pnpm --filter @quincejam/selfhost dev",
      "selfhost:up": "docker compose -f apps/selfhost/compose.yaml up --build -d",
      "selfhost:down": "docker compose -f apps/selfhost/compose.yaml down",
      size: "tsx tools/scripts/size-report.ts",
    });
  });

  it("forces the workerd pair and allows exactly four install scripts", () => {
    expect(pkg.pnpm.overrides).toEqual({ workerd: "1.20260730.1", miniflare: "4.20260730.0" });
    expect(pkg.pnpm.onlyBuiltDependencies).toEqual(["esbuild", "workerd", "lefthook", "wasm-pack"]);
  });

  it("takes every version from the catalog", () => {
    for (const v of Object.values({ ...pkg.dependencies, ...pkg.devDependencies })) {
      expect(v).toMatch(/^(catalog:|workspace:\*)$/);
    }
  });
});

describe("pnpm-workspace.yaml", () => {
  const ws = readYaml("pnpm-workspace.yaml");

  it("lists the workspace globs of index 3.1", () => {
    expect(ws.packages).toEqual(["apps/*", "packages/*", "sdks/ts", "tools/*"]);
  });

  it("pins exact catalog versions", () => {
    expect(ws.catalog).toMatchObject({
      turbo: "2.11.17",
      typescript: "5.9.3",
      "@biomejs/biome": "2.6.12",
      lefthook: "2.3.3",
      "wasm-pack": "0.15.2",
      wrangler: "4.116.0",
      miniflare: "4.20260730.0",
      workerd: "1.20260730.1",
      "@cloudflare/workers-types": "5.20260730.1",
      "@cloudflare/vitest-pool-workers": "0.19.1",
      vitest: "4.1.12",
      hono: "4.13.28",
      zod: "4.6.7",
      "better-auth": "1.7.32",
      "loro-crdt": "1.17.1",
      uuidv7: "1.2.1",
    });
    expect(Object.keys(ws.catalog).length).toBeGreaterThanOrEqual(40);
    for (const v of Object.values(ws.catalog)) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe("turbo.json", () => {
  const turbo = readJson("turbo.json");

  it("enables the three future flags", () => {
    expect(turbo.futureFlags).toEqual({
      experimentalCargoWorkspaces: true,
      experimentalGoWorkspaces: true,
      experimentalTaskCommand: true,
    });
  });

  it("defines the tasks of index section 7", () => {
    const t = turbo.tasks;
    expect(t.build.dependsOn).toEqual(["^build"]);
    expect(t.dev).toEqual({ cache: false, persistent: true });
    expect(t.lint).toBeDefined();
    expect(t.check.dependsOn).toEqual(["^build"]);
    expect(t.test.dependsOn).toEqual(["^build"]);
    expect(t["test:e2e"]).toEqual({ cache: false });
    expect(t.gen.dependsOn).toEqual(["^gen"]);
    expect(t.gen.inputs).toEqual(
      expect.arrayContaining(["$TURBO_ROOT$/spec/openapi.json", "$TURBO_ROOT$/spec/features.yaml"]),
    );
    expect(t["qj-doc#build"]).toEqual({ cache: true });
    expect(t["qj-sdk#build"]).toEqual({ cache: true });          // every library crate, spec section 4
    expect(t["@quincejam/api#gen"].dependsOn).toEqual(["^gen"]);
    expect(t["@quincejam/gen#gen"].dependsOn).toEqual(["@quincejam/api#gen", "@quincejam/protocol#gen"]);
  });

  it("runs the dev loop as web plus two sidecars and never caches it", () => {
    const t = turbo.tasks;
    expect(t["@quincejam/web#dev"]).toEqual({ cache: false, persistent: true, with: ["@quincejam/web#dev:workers"] });
    expect(t["@quincejam/web#dev:workers"]).toEqual({
      cache: false,
      persistent: true,
      dependsOn: ["@quincejam/web#build"],
    });
    expect(t["@quincejam/doc-engine-wasm#dev"]).toEqual({ cache: false, persistent: true, dependsOn: ["build"] });
  });
});

describe("biome", () => {
  it("formats with 2 spaces, double quotes, semicolons, trailing commas, width 100", () => {
    const preset = readJson("packages/config/biome.json");
    expect(preset.formatter).toMatchObject({ indentStyle: "space", indentWidth: 2, lineWidth: 100 });
    expect(preset.javascript.formatter).toMatchObject({
      quoteStyle: "double",
      semicolons: "always",
      trailingCommas: "all",
    });
    expect(readJson("biome.json").extends).toEqual(["@quincejam/config/biome.json"]);
  });
});

describe("lefthook.yml", () => {
  it("runs biome, cargo fmt --check, go vet and the affected type check before a commit", () => {
    const runs: string[] = readYaml("lefthook.yml")["pre-commit"].jobs.map((j: { run: string }) => j.run);
    expect(runs.some((r) => r.includes("biome check"))).toBe(true);
    expect(runs).toContain("cargo fmt --all --check");
    expect(runs.some((r) => r.startsWith("go vet "))).toBe(true);
    expect(runs).toContain("pnpm exec turbo run check --affected");
  });
});
```

- [ ] **Step 4: Run it and see it fail**

Run: `pnpm --filter @quincejam/config test`
Expected: FAIL. `root package.json` fails on `pkg.scripts` (undefined); `turbo.json`, `biome` and `lefthook.yml` fail with `ENOENT`.

- [ ] **Step 5: Complete the root files**

Root `package.json`: add the `scripts` object exactly as asserted and

```json
"pnpm": {
  "overrides": { "workerd": "1.20260730.1", "miniflare": "4.20260730.0" },
  "onlyBuiltDependencies": ["esbuild", "workerd", "lefthook", "wasm-pack"]
}
```

There is no `prepare` script: lefthook's own install script (allowed above) installs the git hooks and skips itself in CI.

`turbo.json`:

```json
{
  "$schema": "https://turborepo.dev/schema.json",
  "futureFlags": {
    "experimentalCargoWorkspaces": true,
    "experimentalGoWorkspaces": true,
    "experimentalTaskCommand": true
  },
  "tasks": {
    "build": { "dependsOn": ["^build"], "outputs": ["dist/**"] },
    "dev": { "cache": false, "persistent": true },
    "lint": {
      "inputs": ["$TURBO_DEFAULT$", "$TURBO_ROOT$/biome.json", "$TURBO_ROOT$/packages/config/biome.json"]
    },
    "check": { "dependsOn": ["^build"] },
    "test": { "dependsOn": ["^build"] },
    "test:e2e": { "cache": false },
    "gen": {
      "dependsOn": ["^gen"],
      "inputs": [
        "$TURBO_DEFAULT$",
        "$TURBO_ROOT$/spec/openapi.json",
        "$TURBO_ROOT$/spec/features.yaml",
        "$TURBO_ROOT$/tools/gen/**"
      ]
    },
    "@quincejam/api#gen": {
      "dependsOn": ["^gen"],
      "inputs": ["$TURBO_DEFAULT$", "$TURBO_ROOT$/spec/features.yaml", "$TURBO_ROOT$/tools/gen/**"]
    },
    "@quincejam/gen#gen": {
      "dependsOn": ["@quincejam/api#gen", "@quincejam/protocol#gen"],
      "inputs": ["$TURBO_DEFAULT$", "$TURBO_ROOT$/spec/openapi.json", "$TURBO_ROOT$/packages/protocol/json-schema/**"]
    },
    "qj-doc#build": { "cache": true },
    "qj-sdk#build": { "cache": true },
    "qj-cargo#lint": {
      "command": ["cargo", "clippy", "--workspace", "--all-targets", "--locked", "--", "-D", "warnings"]
    },
    "@quincejam/doc-engine-wasm#build": {
      "inputs": [
        "$TURBO_DEFAULT$",
        "$TURBO_ROOT$/crates/qj-doc/**",
        "$TURBO_ROOT$/Cargo.toml",
        "$TURBO_ROOT$/Cargo.lock",
        "$TURBO_ROOT$/rust-toolchain.toml"
      ],
      "outputs": ["pkg/**"]
    },
    "@quincejam/doc-engine-wasm#test": {
      "dependsOn": ["build"],
      "inputs": ["$TURBO_DEFAULT$", "$TURBO_ROOT$/crates/qj-doc/**", "$TURBO_ROOT$/Cargo.lock"]
    },
    "@quincejam/doc-engine-wasm#dev": { "cache": false, "persistent": true, "dependsOn": ["build"] },
    "@quincejam/web#dev": { "cache": false, "persistent": true, "with": ["@quincejam/web#dev:workers"] },
    "@quincejam/web#dev:workers": {
      "cache": false,
      "persistent": true,
      "dependsOn": ["@quincejam/web#build"]
    },
    "@quincejam/config#test": {
      "inputs": [
        "$TURBO_DEFAULT$",
        "$TURBO_ROOT$/package.json",
        "$TURBO_ROOT$/pnpm-workspace.yaml",
        "$TURBO_ROOT$/turbo.json",
        "$TURBO_ROOT$/biome.json",
        "$TURBO_ROOT$/lefthook.yml",
        "$TURBO_ROOT$/.node-version",
        "$TURBO_ROOT$/Cargo.toml",
        "$TURBO_ROOT$/Cargo.lock",
        "$TURBO_ROOT$/rust-toolchain.toml",
        "$TURBO_ROOT$/go.work",
        "$TURBO_ROOT$/.github/workflows/ci.yml",
        "$TURBO_ROOT$/.devcontainer/devcontainer.json",
        "$TURBO_ROOT$/CONTRIBUTING.md",
        "$TURBO_ROOT$/apps/*/wrangler.jsonc",
        "$TURBO_ROOT$/apps/*/.dev.vars.example",
        "$TURBO_ROOT$/apps/*/package.json",
        "$TURBO_ROOT$/packages/*/package.json",
        "$TURBO_ROOT$/sdks/ts/package.json",
        "$TURBO_ROOT$/tools/*/package.json",
        "$TURBO_ROOT$/crates/*/Cargo.toml",
        "$TURBO_ROOT$/go/*/go.mod"
      ]
    }
  }
}
```

`packages/config/biome.json`:

```json
{
  "$schema": "https://biomejs.dev/schemas/2.6.12/schema.json",
  "root": false,
  "formatter": { "enabled": true, "indentStyle": "space", "indentWidth": 2, "lineWidth": 100 },
  "javascript": { "formatter": { "quoteStyle": "double", "semicolons": "always", "trailingCommas": "all" } },
  "json": { "formatter": { "trailingCommas": "none" } },
  "linter": { "enabled": true, "rules": { "recommended": true } },
  "assist": { "enabled": true, "actions": { "source": { "organizeImports": "on" } } }
}
```

Root `biome.json`: `$schema` as above, `"extends": ["@quincejam/config/biome.json"]`, `"vcs": { "enabled": true, "clientKind": "git", "useIgnoreFile": true }`, `"files": { "includes": ["**", "!**/pkg", "!**/*.gen.ts", "!**/generated", "!spec/openapi.json", "!packages/protocol/json-schema", "!sdks/python", "!docs"] }`.

`lefthook.yml`:

```yaml
pre-commit:
  parallel: true
  jobs:
    - name: biome
      glob: "*.{ts,tsx,js,jsx,mjs,cjs,json,jsonc,css}"
      run: pnpm exec biome check --write --no-errors-on-unmatched --files-ignore-unknown=true {staged_files}
      stage_fixed: true
    - name: cargo-fmt
      glob: "*.rs"
      run: cargo fmt --all --check
    - name: go-vet
      glob: "*.go"
      run: go vet ./go/sdk/... ./go/loadgen/... ./go/mailrelay/...
    - name: check
      run: pnpm exec turbo run check --affected
```

- [ ] **Step 6: Run the test and the package's own gates**

Run: `pnpm install && pnpm exec biome check --write . && pnpm --filter @quincejam/config test && pnpm --filter @quincejam/config check && pnpm --filter @quincejam/config lint`
Expected: all exit 0; vitest reports `root-files.test.ts` with every test passed.

- [ ] **Step 7: Commit**

```bash
git add package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc .node-version .gitignore turbo.json biome.json lefthook.yml packages/config
git commit -m "chore(config): workspace root, turbo tasks and shared presets"
```

---

### Task 2: `@quincejam/log`

**Files:**
- Create: `packages/log/package.json`, `packages/log/tsconfig.json`, `packages/log/vitest.config.ts`
- Create: `packages/log/src/index.ts` (re-exports only), `src/logger.ts`, `src/request-id.ts`, `src/metric.ts`, `src/sentry.ts`, `src/healthz.ts`, `src/env.ts`
- Test: `packages/log/src/logger.test.ts`, `src/request-id.test.ts`, `src/metric.test.ts`, `src/healthz.test.ts`

**Interfaces:**
- Consumes: `nodeProject` and `tsconfig.worker.json` from Task 1.
- Produces: every declaration of index 5.12, exported from `@quincejam/log` with exactly those signatures: `LogLevel`, `LogFields`, `Logger`, `createLogger`, `REQUEST_ID_HEADER`, `getRequestId`, `requestHeaders`, `requestId`, `MetricName`, `metric`, `withSentry`, `sentryDurableObject`, `HealthStatus`, `HealthzBody`, `healthz`. Plus `CommonVars` (the interface of index 4.2, copied verbatim into `src/env.ts`).

`package.json`: `name: "@quincejam/log"`, `exports: { ".": "./src/index.ts" }`, scripts `lint`, `check`, `test` as in Task 1; `dependencies` `hono`, `uuidv7`; `devDependencies` `@quincejam/config` (`workspace:*`), `@cloudflare/workers-types`, `typescript`, `vitest`. `tsconfig.json` extends `@quincejam/config/tsconfig.worker.json`, `include: ["src"]`. `vitest.config.ts` is `export default nodeProject();`.

- [ ] **Step 1: Write the failing tests**

`packages/log/src/logger.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { createLogger, type LogLevel } from "./index";

function capture(level?: LogLevel) {
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({ svc: "api" }, { level, sink: (line) => lines.push(JSON.parse(line)) });
  return { log, lines };
}

describe("createLogger", () => {
  it("writes one JSON line per call with lvl, msg, ts, svc and the spec fields", () => {
    const { log, lines } = capture();
    log.info("request", { reqId: "r1", wid: "w1", bid: "b1", uid: "u1", ms: 12, route: "/v1/boards" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      lvl: "info", msg: "request", svc: "api",
      reqId: "r1", wid: "w1", bid: "b1", uid: "u1", ms: 12, route: "/v1/boards",
    });
    expect(Object.keys(lines[0] ?? {}).slice(0, 4)).toEqual(["lvl", "msg", "ts", "svc"]);
    expect(lines[0]?.ts).toBeTypeOf("number");
  });

  it("defaults to level info and honours an explicit level", () => {
    const a = capture();
    a.log.debug("hidden");
    a.log.warn("shown");
    expect(a.lines.map((l) => l.msg)).toEqual(["shown"]);
    const b = capture("debug");
    b.log.debug("d");
    expect(b.lines.map((l) => l.lvl)).toEqual(["debug"]);
    const c = capture("error");
    c.log.warn("w");
    c.log.error("e");
    expect(c.lines.map((l) => l.lvl)).toEqual(["error"]);
  });

  it("child loggers add fields and call fields win", () => {
    const { log, lines } = capture();
    log.child({ reqId: "r1", wid: "w1" }).info("m", { wid: "w2" });
    expect(lines[0]).toMatchObject({ svc: "api", reqId: "r1", wid: "w2" });
  });

  it("serializes err as name, message and stack", () => {
    const { log, lines } = capture();
    log.error("failed", { err: new TypeError("bad") });
    log.error("failed", { err: "plain" });
    expect(lines[0]?.err).toMatchObject({
      name: "TypeError", message: "bad", stack: expect.stringContaining("TypeError: bad"),
    });
    expect(lines[1]?.err).toEqual({ message: "plain" });
  });

  it("never throws on fields JSON cannot encode", () => {
    const { log, lines } = capture();
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(() => log.info("circular", { loop })).not.toThrow();
    expect(() => log.info("bigint", { n: 10n })).not.toThrow();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ lvl: "info", msg: "circular", svc: "api", logErr: "unserializable" });
  });
});
```

`packages/log/src/request-id.test.ts`:

```ts
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getRequestId, type Logger, REQUEST_ID_HEADER, requestHeaders, requestId } from "./index";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const req = (id?: string) =>
  new Request("https://x/ok", { headers: id === undefined ? {} : { [REQUEST_ID_HEADER]: id } });

describe("request id", () => {
  it("uses the header name of the spec", () => {
    expect(REQUEST_ID_HEADER).toBe("X-QJ-Request-Id");
    expect(requestHeaders("r1")).toEqual({ "X-QJ-Request-Id": "r1" });
  });

  it("keeps a well-formed inbound id and mints a UUIDv7 otherwise", () => {
    expect(getRequestId(req("abc-123_X.y:z"))).toBe("abc-123_X.y:z");
    expect(getRequestId(req("a".repeat(128)))).toBe("a".repeat(128));
    expect(getRequestId(req())).toMatch(UUID_V7);
    expect(getRequestId(req())).not.toBe(getRequestId(req()));
  });

  it.each([["a".repeat(129)], ["has space"], ["<script>"], [""]])("replaces the hostile id %j", (bad) => {
    expect(getRequestId(req(bad))).toMatch(UUID_V7);
  });
});

describe("requestId middleware", () => {
  afterEach(() => vi.restoreAllMocks());

  function app() {
    const a = new Hono<{ Variables: { reqId: string; log: Logger } }>();
    a.use(requestId("api"));
    a.get("/ok", (c) => {
      c.var.log.info("inside");
      return c.json({ reqId: c.var.reqId });
    });
    a.get("/boom", () => {
      throw new Error("boom");
    });
    return a;
  }
  const spyLog = () => vi.spyOn(console, "log").mockImplementation(() => {});
  const lines = (spy: ReturnType<typeof spyLog>) => spy.mock.calls.map(([line]) => JSON.parse(String(line)));

  it("sets c.var, echoes the header and logs one request line with ms", async () => {
    const spy = spyLog();
    const res = await app().request("/ok?x=1", { headers: { [REQUEST_ID_HEADER]: "r-1" } });
    expect(res.headers.get(REQUEST_ID_HEADER)).toBe("r-1");
    expect(await res.json()).toEqual({ reqId: "r-1" });
    const out = lines(spy);
    expect(out.map((l) => l.msg)).toEqual(["inside", "request"]);
    expect(out[0]).toMatchObject({ svc: "api", reqId: "r-1" });
    expect(out[1]).toMatchObject({ lvl: "info", svc: "api", reqId: "r-1", method: "GET", path: "/ok", status: 200 });
    expect(out[1].ms).toBeTypeOf("number");
  });

  it("still echoes the header and logs status 500 when the handler throws", async () => {
    const spy = spyLog();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await app().request("/boom");
    expect(res.status).toBe(500);
    expect(res.headers.get(REQUEST_ID_HEADER)).toMatch(UUID_V7);
    expect(lines(spy).at(-1)).toMatchObject({ msg: "request", status: 500, path: "/boom" });
  });
});
```

`packages/log/src/metric.test.ts`:

```ts
import { describe, expect, it, vi } from "vitest";
import { type MetricName, metric, sentryDurableObject, withSentry } from "./index";

describe("metric", () => {
  it("is a no-op without the binding", () => {
    expect(() => metric({}, "ws_connect", 1)).not.toThrow();
  });

  it("writes one data point in the contract layout", () => {
    const writeDataPoint = vi.fn();
    metric({ METRICS: { writeDataPoint } }, "update_bytes", 512, { wid: "w1", bid: "b1" });
    metric({ METRICS: { writeDataPoint } }, "meter_check", 1, { wid: "w1", ok: false });
    expect(writeDataPoint.mock.calls).toEqual([
      [{ indexes: ["update_bytes"], blobs: ["update_bytes", "w1", "b1", "1"], doubles: [512] }],
      [{ indexes: ["meter_check"], blobs: ["meter_check", "w1", "", "0"], doubles: [1] }],
    ]);
  });

  it("accepts the six metric names of the spec and swallows a throwing binding", () => {
    const names: MetricName[] = [
      "ws_connect", "update_bytes", "flush_ms", "snapshot_ms", "meter_check", "hyperdrive_ms",
    ];
    const METRICS = {
      writeDataPoint: () => {
        throw new Error("analytics down");
      },
    };
    for (const name of names) expect(() => metric({ METRICS }, name, 1)).not.toThrow();
    // @ts-expect-error unknown metric names do not compile
    metric({}, "not_a_metric", 1);
  });
});

describe("sentry pass-throughs", () => {
  it("return their argument unchanged", () => {
    const handler = { fetch: async () => new Response("ok") };
    class Room {}
    expect(withSentry(handler)).toBe(handler);
    expect(sentryDurableObject(Room)).toBe(Room);
  });
});
```

`packages/log/src/healthz.test.ts`:

```ts
import { afterEach, describe, expect, it, vi } from "vitest";
import { type HealthzBody, healthz } from "./index";

const env = { QJ_RUNTIME: "cloudflare", QJ_VERSION: "1.2.3" };
const shallow = () => new Request("https://x/healthz");
const deep = () => new Request("https://x/healthz?deep=1");
const body = (res: Response) => res.json() as Promise<HealthzBody>;

describe("healthz", () => {
  afterEach(() => vi.useRealTimers());

  it("is shallow by default: nothing runs and the three standard names are present", async () => {
    const check = vi.fn(async () => true);
    const res = await healthz(shallow(), env, { postgres: check, do: check });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await body(res)).toEqual({
      version: "1.2.3",
      runtime: "cloudflare",
      checks: { postgres: "skip", blobs: "skip", queue: "skip", do: "skip" },
    });
    expect(check).not.toHaveBeenCalled();
  });

  it("deep=1 runs the checks: true is ok, false and a throw are fail, any fail is 503", async () => {
    const ok = await healthz(deep(), env, { postgres: async () => true });
    expect(ok.status).toBe(200);
    expect((await body(ok)).checks).toEqual({ postgres: "ok", blobs: "skip", queue: "skip" });

    const bad = await healthz(deep(), env, {
      postgres: async () => true,
      blobs: async () => false,
      queue: async () => {
        throw new Error("queue down");
      },
    });
    expect(bad.status).toBe(503);
    expect((await body(bad)).checks).toEqual({ postgres: "ok", blobs: "fail", queue: "fail" });
  });

  it("resolves the version as VERSION.id, then QJ_VERSION, then dev", async () => {
    const version = async (e: Parameters<typeof healthz>[1]) => (await body(await healthz(shallow(), e))).version;
    expect(await version({ QJ_RUNTIME: "cloudflare", VERSION: { id: "v-abc" }, QJ_VERSION: "1.2.3" })).toBe("v-abc");
    expect(await version({ QJ_RUNTIME: "cloudflare", VERSION: { id: "" }, QJ_VERSION: "1.2.3" })).toBe("1.2.3");
    expect(await version({ QJ_RUNTIME: "selfhost" })).toBe("dev");
  });

  it("reports a check that never settles as fail after 5000 ms", async () => {
    vi.useFakeTimers();
    const pending = healthz(deep(), env, { postgres: () => new Promise<boolean>(() => {}) });
    await vi.advanceTimersByTimeAsync(5000);
    const res = await pending;
    expect(res.status).toBe(503);
    expect((await body(res)).checks.postgres).toBe("fail");
  });
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm install && pnpm --filter @quincejam/log test`
Expected: FAIL, every file with `Failed to resolve import "./index"`.

- [ ] **Step 3: Implement the package by the signatures of index 5.12**

Decisions the signatures do not fix:

- `createLogger`: key order is `lvl, msg, ts, svc`, then base fields, child fields, call fields (later wins). `ts` is `Date.now()`. Default `level` is `"info"`; default `sink` is `(line) => console.log(line)` for every level. `err` becomes `{ name, message, stack }` for an `Error` and `{ message: String(err) }` otherwise. If `JSON.stringify` throws, emit `{ lvl, msg, ts, svc, logErr: "unserializable" }` instead. No method ever throws.
- `getRequestId`: return the header when it matches `/^[A-Za-z0-9._:-]{1,128}$/`, otherwise `uuidv7()`.
- `requestId(svc)`: built with `createMiddleware` from `hono/factory`; `c.set("reqId", ...)`, `c.set("log", createLogger({ svc, reqId }))`, `await next()`, then `c.header(REQUEST_ID_HEADER, reqId)` and one `log.info("request", { method, path, status, ms })` where `path` is the URL pathname without the query.
- `metric`: wrap `writeDataPoint` in `try/catch`; the argument layout is the one in the index comment.
- `withSentry` and `sentryDurableObject`: identity functions (Plan 08 wires `@sentry/cloudflare`).
- `healthz`: `version` is `env.VERSION?.id || env.QJ_VERSION || "dev"`. Check names are `postgres`, `blobs`, `queue` followed by any extra keys of `checks`. Without `deep=1` every check is `"skip"` and none is called. With `deep=1` the provided checks run concurrently, each raced against a 5000 ms timer; `true` is `"ok"`, anything else is `"fail"`; names without a function stay `"skip"`. Status 200 unless a check is `"fail"`, then 503. Headers `content-type: application/json` and `cache-control: no-store`.
- `src/env.ts`: `export interface CommonVars` copied verbatim from index 4.2.

- [ ] **Step 4: Run the tests and gates**

Run: `pnpm --filter @quincejam/log test && pnpm --filter @quincejam/log check && pnpm --filter @quincejam/log lint`
Expected: PASS, 4 files, 0 failed; `tsc` and Biome exit 0.

- [ ] **Step 5: Commit**

```bash
git add packages/log pnpm-lock.yaml
git commit -m "feat(log): structured logger, request id middleware, metric and healthz helpers"
```

---

### Task 3: Worker configuration for web, api, rt and jobs

**Files:**
- Create: `apps/web/wrangler.jsonc`, `apps/api/wrangler.jsonc`, `apps/rt/wrangler.jsonc`, `apps/jobs/wrangler.jsonc`
- Create: `apps/api/.dev.vars.example`, `apps/rt/.dev.vars.example`
- Test: `packages/config/test/wrangler.test.ts`

**Interfaces:**
- Consumes: `readJsonc`, `readText`, `readJson`, `exists` from Task 1.
- Produces: the binding names of index 4.3 to 4.6 in all three blocks (top level is development) of each file. Later plans read these files and never edit them, except Plan 08 replacing Hyperdrive `id` placeholders with real 32-hex ids.

- [ ] **Step 1: Write the failing test `packages/config/test/wrangler.test.ts`**

```ts
import { describe, expect, it } from "vitest";
import { exists, readJson, readJsonc, readText } from "./helpers";

type Block = Record<string, any>;
const APPS = ["web", "api", "rt", "jobs"] as const;
const ENVS = {
  development: { sfx: "", rl: "100", web: "http://localhost:5173", api: "http://localhost:5173/api", rt: "http://localhost:5173/rt" },
  staging: { sfx: "-staging", rl: "200", web: "https://staging.quincejam.com", api: "https://api.staging.quincejam.com", rt: "https://rt.staging.quincejam.com" },
  production: { sfx: "", rl: "100", web: "https://quincejam.com", api: "https://api.quincejam.com", rt: "https://rt.quincejam.com" },
} as const;
type EnvName = keyof typeof ENVS;

const cfg = (app: string): Block => readJsonc(`apps/${app}/wrangler.jsonc`);
const blocks = (app: string) =>
  (Object.keys(ENVS) as EnvName[]).map((e) => ({ e, x: ENVS[e], b: e === "development" ? cfg(app) : cfg(app).env[e] }));

function expectHyperdrive(b: Block, binding: string, e: EnvName, nocache: boolean) {
  const h = b.hyperdrive.find((it: Block) => it.binding === binding);
  if (e === "development") {
    expect(h).toEqual({ binding, id: "local-dev-only", localConnectionString: "postgres://qj:qj@127.0.0.1:54329/quincejam" });
  } else {
    expect(h.id).toMatch(new RegExp(`^(qj-pg-${e}${nocache ? "-nocache" : ""}|[0-9a-f]{32})$`));
    expect(h.localConnectionString).toBeUndefined();
  }
}
const blobs = (sfx: string) => [{ binding: "BLOBS", bucket_name: `qj-blobs${sfx}` }];
const metrics = (e: EnvName) => [{ binding: "METRICS", dataset: e === "staging" ? "qj_metrics_staging" : "qj_metrics" }];

describe.each(APPS)("apps/%s/wrangler.jsonc", (app) => {
  it("has the common shape of index 4.1", () => {
    const c = cfg(app);
    expect(c.name).toBe(`qj-${app}`);
    expect(c.env.production.name).toBe(`qj-${app}`);
    expect(c.env.staging.name).toBe(`qj-${app}-staging`);
    expect(c.compatibility_date).toBe("2026-07-30");
    expect(c.compatibility_flags).toEqual(["nodejs_compat"]);
    expect(c.upload_source_maps).toBe(true);
    expect(c.observability).toEqual({ enabled: true, head_sampling_rate: 1 });
    expect(c.env.staging.observability).toEqual({ enabled: true, head_sampling_rate: 1 });
    expect(c.env.production.observability).toEqual({ enabled: true, head_sampling_rate: 0.1 });
    expect(c.routes).toBeUndefined();
  });

  it("redefines the version binding and the public URLs in every block", () => {
    for (const { e, x, b } of blocks(app)) {
      expect(b.version_metadata).toEqual({ binding: "VERSION" });
      expect(b.vars).toMatchObject({
        QJ_RUNTIME: "cloudflare", QJ_ENV: e,
        PUBLIC_WEB_URL: x.web, PUBLIC_API_URL: x.api, PUBLIC_RT_URL: x.rt,
      });
    }
  });

  it("uses no forbidden service and no migrations array", () => {
    const text = readText(`apps/${app}/wrangler.jsonc`);
    for (const key of ["d1_databases", "kv_namespaces", "workflows", "vectorize", "browser", "send_email", "pages_build_output_dir", "migrations"]) {
      expect(text).not.toContain(`"${key}"`);
    }
  });

  it("has no script that deploys without naming an environment", () => {
    if (!exists(`apps/${app}/package.json`)) return;
    for (const script of Object.values<string>(readJson(`apps/${app}/package.json`).scripts ?? {})) {
      if (script.includes("wrangler deploy")) expect(script).toMatch(/--dry-run|--env /);
    }
  });
});

it.each([
  ["web", "quincejam.com", "staging.quincejam.com"],
  ["api", "api.quincejam.com", "api.staging.quincejam.com"],
  ["rt", "rt.quincejam.com", "rt.staging.quincejam.com"],
])("%s is routed on custom domains", (app, production, staging) => {
  expect(cfg(app).env.production.routes).toEqual([{ pattern: production, custom_domain: true }]);
  expect(cfg(app).env.staging.routes).toEqual([{ pattern: staging, custom_domain: true }]);
});

it("web serves the SPA everywhere and is the front door only in development", () => {
  const c = cfg("web");
  expect(c.main).toBe("src/worker.ts");
  expect(c.assets).toEqual({
    directory: "./dist/client",
    binding: "ASSETS",
    not_found_handling: "single-page-application",
    run_worker_first: ["/healthz", "/.well-known/*", "/api/*", "/rt/*", "/jobs/*"],
  });
  expect(c.services).toEqual([
    { binding: "API", service: "qj-api" },
    { binding: "RT", service: "qj-rt" },
    { binding: "JOBS", service: "qj-jobs" },
  ]);
  for (const e of ["staging", "production"]) {
    expect(c.env[e].services).toBeUndefined();
    expect(c.env[e].hyperdrive).toBeUndefined();
    expect(c.env[e].r2_buckets).toBeUndefined();
  }
});

it("api declares every binding of index 4.4 in every block", () => {
  for (const { e, x, b } of blocks("api")) {
    expect(b.hyperdrive).toHaveLength(2);
    expectHyperdrive(b, "HYPERDRIVE", e, false);
    expectHyperdrive(b, "HYPERDRIVE_NOCACHE", e, true);
    expect(b.r2_buckets).toEqual(blobs(x.sfx));
    expect(b.queues).toEqual({
      producers: [
        { binding: "EVENTS", queue: `qj-events${x.sfx}` },
        { binding: "WEBHOOKS", queue: `qj-webhooks${x.sfx}` },
      ],
    });
    expect(b.durable_objects.bindings).toEqual([
      { name: "BOARD_ROOM", class_name: "BoardRoom", script_name: `qj-rt${x.sfx}` },
      { name: "WORKSPACE_METER", class_name: "WorkspaceMeter", script_name: `qj-rt${x.sfx}` },
      { name: "SIGNALING", class_name: "Signaling", script_name: `qj-rt${x.sfx}` },
    ]);
    expect(b.ai).toEqual(e === "development" ? undefined : { binding: "AI" });
    expect(b.ratelimits).toEqual([
      { name: "RL_AUTH", namespace_id: `${x.rl}1`, simple: { limit: 20, period: 60 } },
      { name: "RL_API_FREE", namespace_id: `${x.rl}2`, simple: { limit: 300, period: 60 } },
      { name: "RL_API_PRO", namespace_id: `${x.rl}3`, simple: { limit: 3000, period: 60 } },
    ]);
    expect(b.analytics_engine_datasets).toEqual(metrics(e));
  }
  const c = cfg("api");
  expect(c.vars).toMatchObject({ MESSENGER_DRIVER: "console", QJ_AI_DRIVER: "none", QJ_OUTBOX: "1" });
  expect(c.vars.COOKIE_DOMAIN).toBeUndefined();
  expect(c.env.staging.vars).toMatchObject({ COOKIE_DOMAIN: ".staging.quincejam.com", QJ_OUTBOX: "1" });
  expect(c.env.production.vars.COOKIE_DOMAIN).toBe(".quincejam.com");
  expect(c.env.production.vars.QJ_OUTBOX).toBeUndefined();
});

it("rt owns the three SQLite Durable Object classes and never a second Hyperdrive", () => {
  const c = cfg("rt");
  const sqlite = { type: "durable-object", storage: "sqlite" };
  expect(c.exports).toEqual({ BoardRoom: sqlite, WorkspaceMeter: sqlite, Signaling: sqlite });
  for (const { e, x, b } of blocks("rt")) {
    if (e !== "development") expect(b.exports).toBeUndefined(); // inherited from the top level
    expect(b.durable_objects.bindings).toEqual([
      { name: "BOARD_ROOM", class_name: "BoardRoom" },
      { name: "WORKSPACE_METER", class_name: "WorkspaceMeter" },
      { name: "SIGNALING", class_name: "Signaling" },
    ]);
    expect(b.hyperdrive).toHaveLength(1);
    expectHyperdrive(b, "HYPERDRIVE", e, true);
    expect(b.r2_buckets).toEqual(blobs(x.sfx));
    expect(b.queues).toEqual({ producers: [{ binding: "EVENTS", queue: `qj-events${x.sfx}` }] });
    expect(b.analytics_engine_datasets).toEqual(metrics(e));
  }
});

it("jobs consumes the three queues with the spec's batch and retry values and runs two crons", () => {
  const c = cfg("jobs");
  expect(c.workers_dev).toBe(false);
  expect(c.triggers).toEqual({ crons: ["*/5 * * * *", "0 3 * * *"] });
  for (const { e, x, b } of blocks("jobs")) {
    expect(b.routes).toBeUndefined();
    expect(b.hyperdrive).toHaveLength(1);
    expectHyperdrive(b, "HYPERDRIVE", e, true);
    expect(b.r2_buckets).toEqual(blobs(x.sfx));
    expect(b.ai).toEqual(e === "development" ? undefined : { binding: "AI" });
    expect(b.durable_objects.bindings).toEqual([
      { name: "BOARD_ROOM", class_name: "BoardRoom", script_name: `qj-rt${x.sfx}` },
      { name: "WORKSPACE_METER", class_name: "WorkspaceMeter", script_name: `qj-rt${x.sfx}` },
    ]);
    expect(b.queues.producers).toEqual([{ binding: "WEBHOOKS", queue: `qj-webhooks${x.sfx}` }]);
    expect(b.queues.consumers).toEqual([
      { queue: `qj-events${x.sfx}`, max_batch_size: 100, max_batch_timeout: 5, max_retries: 5, dead_letter_queue: `qj-dlq${x.sfx}` },
      { queue: `qj-webhooks${x.sfx}`, max_batch_size: 10, max_retries: 8, retry_delay: 30, dead_letter_queue: `qj-dlq${x.sfx}` },
      { queue: `qj-dlq${x.sfx}`, max_batch_size: 100, max_batch_timeout: 30, max_retries: 3 },
    ]);
  }
  expect(c.vars.QJ_AI_DRIVER).toBe("none");
});

it("ships the fixed development secrets of index 4.8", () => {
  const ticket = "TICKET_SECRET=dev-ticket-secret-0123456789abcdef0123456789abcd\n";
  const internal = "INTERNAL_TOKEN=dev-internal-token\n";
  expect(readText("apps/api/.dev.vars.example")).toBe(
    `BETTER_AUTH_SECRET=dev-better-auth-secret-0123456789abcdef0123456789\n${ticket}${internal}`,
  );
  expect(readText("apps/rt/.dev.vars.example")).toBe(`${ticket}${internal}`);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/config test`
Expected: FAIL in `wrangler.test.ts` with `ENOENT ... apps/web/wrangler.jsonc`; `root-files.test.ts` still passes.

- [ ] **Step 3: Write the four `wrangler.jsonc` files and the two `.dev.vars.example` files**

Rules for all four: no trailing commas (Biome formats them); `"$schema": "./node_modules/wrangler/config-schema.json"`; inheritable keys (`main`, `compatibility_date`, `compatibility_flags`, `upload_source_maps`, `assets`, `exports`, `triggers`, `workers_dev`) appear once at the top level; every binding and `vars` appears in all three blocks; `routes` only inside `env.*`. `apps/api/wrangler.jsonc` is the pattern (the `production` block mirrors `staging` with the values the test asserts):

```jsonc
{
  "$schema": "./node_modules/wrangler/config-schema.json",
  "name": "qj-api",
  "main": "src/index.ts",
  "compatibility_date": "2026-07-30",
  "compatibility_flags": ["nodejs_compat"],
  "upload_source_maps": true,
  "observability": { "enabled": true, "head_sampling_rate": 1 },
  // Top level is local development. Every deploy names an environment.
  "version_metadata": { "binding": "VERSION" },
  "vars": {
    "QJ_RUNTIME": "cloudflare",
    "QJ_ENV": "development",
    "PUBLIC_WEB_URL": "http://localhost:5173",
    "PUBLIC_API_URL": "http://localhost:5173/api",
    "PUBLIC_RT_URL": "http://localhost:5173/rt",
    "MESSENGER_DRIVER": "console",
    "QJ_AI_DRIVER": "none",
    "QJ_OUTBOX": "1"
  },
  "hyperdrive": [
    { "binding": "HYPERDRIVE", "id": "local-dev-only", "localConnectionString": "postgres://qj:qj@127.0.0.1:54329/quincejam" },
    { "binding": "HYPERDRIVE_NOCACHE", "id": "local-dev-only", "localConnectionString": "postgres://qj:qj@127.0.0.1:54329/quincejam" }
  ],
  "r2_buckets": [{ "binding": "BLOBS", "bucket_name": "qj-blobs" }],
  "queues": {
    "producers": [
      { "binding": "EVENTS", "queue": "qj-events" },
      { "binding": "WEBHOOKS", "queue": "qj-webhooks" }
    ]
  },
  "durable_objects": {
    "bindings": [
      { "name": "BOARD_ROOM", "class_name": "BoardRoom", "script_name": "qj-rt" },
      { "name": "WORKSPACE_METER", "class_name": "WorkspaceMeter", "script_name": "qj-rt" },
      { "name": "SIGNALING", "class_name": "Signaling", "script_name": "qj-rt" }
    ]
  },
  "ratelimits": [
    { "name": "RL_AUTH", "namespace_id": "1001", "simple": { "limit": 20, "period": 60 } },
    { "name": "RL_API_FREE", "namespace_id": "1002", "simple": { "limit": 300, "period": 60 } },
    { "name": "RL_API_PRO", "namespace_id": "1003", "simple": { "limit": 3000, "period": 60 } }
  ],
  "analytics_engine_datasets": [{ "binding": "METRICS", "dataset": "qj_metrics" }],
  "env": {
    "staging": {
      "name": "qj-api-staging",
      "routes": [{ "pattern": "api.staging.quincejam.com", "custom_domain": true }],
      "observability": { "enabled": true, "head_sampling_rate": 1 },
      "version_metadata": { "binding": "VERSION" },
      "vars": {
        "QJ_RUNTIME": "cloudflare",
        "QJ_ENV": "staging",
        "PUBLIC_WEB_URL": "https://staging.quincejam.com",
        "PUBLIC_API_URL": "https://api.staging.quincejam.com",
        "PUBLIC_RT_URL": "https://rt.staging.quincejam.com",
        "COOKIE_DOMAIN": ".staging.quincejam.com",
        "QJ_OUTBOX": "1"
      },
      // Hyperdrive ids are placeholders named after the config; Plan 08 writes the real ids.
      "hyperdrive": [
        { "binding": "HYPERDRIVE", "id": "qj-pg-staging" },
        { "binding": "HYPERDRIVE_NOCACHE", "id": "qj-pg-staging-nocache" }
      ],
      "r2_buckets": [{ "binding": "BLOBS", "bucket_name": "qj-blobs-staging" }],
      "queues": {
        "producers": [
          { "binding": "EVENTS", "queue": "qj-events-staging" },
          { "binding": "WEBHOOKS", "queue": "qj-webhooks-staging" }
        ]
      },
      "durable_objects": {
        "bindings": [
          { "name": "BOARD_ROOM", "class_name": "BoardRoom", "script_name": "qj-rt-staging" },
          { "name": "WORKSPACE_METER", "class_name": "WorkspaceMeter", "script_name": "qj-rt-staging" },
          { "name": "SIGNALING", "class_name": "Signaling", "script_name": "qj-rt-staging" }
        ]
      },
      "ai": { "binding": "AI" },
      "ratelimits": [
        { "name": "RL_AUTH", "namespace_id": "2001", "simple": { "limit": 20, "period": 60 } },
        { "name": "RL_API_FREE", "namespace_id": "2002", "simple": { "limit": 300, "period": 60 } },
        { "name": "RL_API_PRO", "namespace_id": "2003", "simple": { "limit": 3000, "period": 60 } }
      ],
      "analytics_engine_datasets": [{ "binding": "METRICS", "dataset": "qj_metrics_staging" }]
    }
  }
}
```

The other three follow the same shape with the bindings of index 4.3 (web: `assets`, top-level `services` only, `main: "src/worker.ts"`), 4.5 (rt: top-level `exports` exactly as in spec section 4, self bindings without `script_name`, one Hyperdrive on the nocache config, `EVENTS` producer only) and 4.6 (jobs: `workers_dev: false`, `triggers`, three consumers, `WEBHOOKS` producer, no `routes`, no `METRICS`). Web has no `hyperdrive`, `r2_buckets`, `queues` or `durable_objects` in any block. The two `.dev.vars.example` files hold exactly the lines the test asserts.

- [ ] **Step 4: Run the test**

Run: `pnpm exec biome check --write apps && pnpm --filter @quincejam/config test`
Expected: PASS, `wrangler.test.ts` and `root-files.test.ts` with 0 failed.

- [ ] **Step 5: Commit**

```bash
git add apps/web/wrangler.jsonc apps/api apps/rt apps/jobs/wrangler.jsonc packages/config/test/wrangler.test.ts
git commit -m "feat(config): wrangler configuration for web, api, rt and jobs with conformance tests"
```

---

### Task 4: Skeleton Workers `qj-api`, `qj-rt`, `qj-jobs`

**Files:**
- Create for each of `api`, `rt`, `jobs`: `apps/<app>/package.json`, `tsconfig.json`, `vitest.config.ts`, `src/env.ts`, `src/index.ts`, `test/env.d.ts`
- Create: `apps/api/test/entry.ts`, `apps/jobs/test/entry.ts`
- Test: `apps/api/test/healthz.test.ts`, `apps/rt/test/healthz.test.ts`, `apps/jobs/test/skeleton.test.ts`

**Interfaces:**
- Consumes: `requestId`, `healthz`, `withSentry`, `createLogger`, `CommonVars`, `Logger`, `HealthzBody` from `@quincejam/log`; `workersProject` from `@quincejam/config/vitest/workers`; the three `wrangler.jsonc` files of Task 3.
- Produces:
  - `apps/api/src/env.ts`: `export interface ApiEnv extends CommonVars` (index 4.4). `apps/rt/src/env.ts`: `RtEnv` (index 4.5). `apps/jobs/src/env.ts`: `JobsEnv` (index 4.6). Copy each interface verbatim, with `Queue<unknown>` where the index writes `Queue<EventsMessage>` or `Queue<WebhooksMessage>`.
  - `apps/rt/src/index.ts` has the named exports `BoardRoom`, `WorkspaceMeter`, `Signaling`, each an empty class that `extends DurableObject<RtEnv>` and is exported through `sentryDurableObject` (`export const BoardRoom = sentryDurableObject(class BoardRoom extends DurableObject<RtEnv> {});`), and a default handler.
  - Every skeleton answers `GET /healthz` with a `HealthzBody` and any other path with status 404 and body `{ "code": "NOT_FOUND", "message": "Not found" }`.
  - `apps/api/test/entry.ts` re-exports the api default export and defines empty classes `FakeBoardRoom`, `FakeWorkspaceMeter`, `FakeSignaling` (`extends DurableObject`). `apps/jobs/test/entry.ts` does the same with the first two. Plans 03 and 05 swap the local classes for the ones in `@quincejam/protocol/testing`.

Package files. `package.json`: `name` `@quincejam/<app>`, `private: true`, `type: "module"`, scripts `build: "wrangler deploy --dry-run --outdir dist"`, `lint: "biome check ."`, `check: "tsc --noEmit"`, `test: "vitest run"`; api adds `gen: "pnpm run gen:openapi"` and `gen:openapi: "tsx ../../tools/gen/gen-openapi.ts"` (the generator lands with Plan 03). `dependencies`: `@quincejam/log` (`workspace:*`), `hono`. `devDependencies`: `@quincejam/config` (`workspace:*`), `@cloudflare/vitest-pool-workers`, `@cloudflare/workers-types`, `typescript`, `vitest`, `wrangler`, and `tsx` for api. `tsconfig.json`: extends `@quincejam/config/tsconfig.worker.json`, `"types": ["@cloudflare/workers-types", "@cloudflare/vitest-pool-workers/types"]`, `"include": ["src", "test"]`.

`vitest.config.ts`:

| App | `workersProject` options |
|---|---|
| api | `{ wranglerConfigPath: "./wrangler.jsonc", main: "./test/entry.ts", miniflare: { durableObjects: { BOARD_ROOM: "FakeBoardRoom", WORKSPACE_METER: "FakeWorkspaceMeter", SIGNALING: "FakeSignaling" } } }` |
| rt | `{ wranglerConfigPath: "./wrangler.jsonc" }` |
| jobs | `{ wranglerConfigPath: "./wrangler.jsonc", main: "./test/entry.ts", miniflare: { durableObjects: { BOARD_ROOM: "FakeBoardRoom", WORKSPACE_METER: "FakeWorkspaceMeter" } } }` |

`test/env.d.ts` (api shown; rt uses `RtEnv` and `typeof import("../src/index")`, jobs uses `JobsEnv` and `./entry`):

```ts
import type { ApiEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends ApiEnv {}
    interface GlobalProps {
      mainModule: typeof import("./entry");
    }
  }
}
```

- [ ] **Step 1: Write the failing tests**

`apps/api/test/healthz.test.ts`:

```ts
import { env, exports } from "cloudflare:workers";
import type { HealthzBody } from "@quincejam/log";
import { describe, expect, it } from "vitest";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("qj-api skeleton", () => {
  it("GET /healthz is shallow and reports the runtime and a version", async () => {
    const res = await exports.default.fetch("https://api.test/healthz");
    expect(res.status).toBe(200);
    const body = await res.json<HealthzBody>();
    expect(body.runtime).toBe("cloudflare");
    expect(body.version).toMatch(/\S/);
    expect(body.checks).toEqual({ postgres: "skip", blobs: "skip", queue: "skip" });
    expect(res.headers.get("X-QJ-Request-Id")).toMatch(UUID_V7);
  });

  it("answers any other path with the standard 404 body", async () => {
    const res = await exports.default.fetch("https://api.test/v1/nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: "NOT_FOUND", message: "Not found" });
  });

  it("is bound to everything index 4.4 names for development", () => {
    expect(Object.keys(env)).toEqual(
      expect.arrayContaining([
        "HYPERDRIVE", "HYPERDRIVE_NOCACHE", "BLOBS", "EVENTS", "WEBHOOKS",
        "BOARD_ROOM", "WORKSPACE_METER", "SIGNALING",
        "RL_AUTH", "RL_API_FREE", "RL_API_PRO", "METRICS", "VERSION",
      ]),
    );
    expect(env.QJ_ENV).toBe("test");
    expect(env.QJ_RUNTIME).toBe("cloudflare");
  });
});
```

`apps/rt/test/healthz.test.ts`: the first two tests above with host `rt.test`, plus:

```ts
import { DurableObject } from "cloudflare:workers";
import * as mod from "../src/index";

it("exports the three Durable Object classes that wrangler.jsonc declares", () => {
  for (const cls of [mod.BoardRoom, mod.WorkspaceMeter, mod.Signaling]) {
    expect(cls.prototype).toBeInstanceOf(DurableObject);
  }
  for (const ns of [env.BOARD_ROOM, env.WORKSPACE_METER, env.SIGNALING]) {
    expect(ns.idFromName("x").toString()).toMatch(/^[0-9a-f]{64}$/);
  }
});
```

`apps/jobs/test/skeleton.test.ts`: the first two tests with host `jobs.test`, plus:

```ts
import { createExecutionContext, createMessageBatch, createScheduledController, getQueueResult, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, vi } from "vitest";
import worker from "../src/index";

afterEach(() => vi.restoreAllMocks());
const logged = (spy: ReturnType<typeof vi.spyOn>) => spy.mock.calls.map(([line]) => JSON.parse(String(line)));

it("retries a batch it cannot handle yet instead of dropping it", async () => {
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  const batch = createMessageBatch("qj-events", [
    { id: "m1", timestamp: new Date(), attempts: 1, body: { type: "health.ping" } },
  ]);
  const ctx = createExecutionContext();
  await worker.queue?.(batch, env, ctx);
  const result = await getQueueResult(batch, ctx);
  expect(result.retryBatch.retry).toBe(true);
  expect(result.ackAll).toBe(false);
  expect(result.explicitAcks).toEqual([]);
  expect(logged(spy)).toContainEqual(
    expect.objectContaining({ lvl: "warn", svc: "jobs", msg: "jobs.queue.unhandled", queue: "qj-events", size: 1 }),
  );
});

it("logs each cron it does not handle yet", async () => {
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  const ctx = createExecutionContext();
  await worker.scheduled?.(createScheduledController({ cron: "*/5 * * * *", scheduledTime: Date.now() }), env, ctx);
  await waitOnExecutionContext(ctx);
  expect(logged(spy)).toContainEqual(
    expect.objectContaining({ lvl: "warn", svc: "jobs", msg: "jobs.cron.unhandled", cron: "*/5 * * * *" }),
  );
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm install && pnpm --filter @quincejam/api --filter @quincejam/rt --filter @quincejam/jobs test`
Expected: FAIL in all three: the pool cannot load `src/index.ts` (api and jobs through `test/entry.ts`).

- [ ] **Step 3: Implement the three skeletons**

Each `src/index.ts` builds `new Hono<{ Bindings: <Env>; Variables: { reqId: string; log: Logger } }>()`, registers `requestId("<api|rt|jobs>")`, `app.get("/healthz", (c) => healthz(c.req.raw, c.env))` and `app.notFound` returning the 404 body, and ends with `export default withSentry<Env, ExportedHandler<Env>>({ fetch: app.fetch, ... })`.

- rt adds the three named exports in the form given under Interfaces.
- jobs adds `queue(batch)`: `createLogger({ svc: "jobs" }).warn("jobs.queue.unhandled", { queue: batch.queue, size: batch.messages.length })` then `batch.retryAll()`; and `scheduled(controller)`: `warn("jobs.cron.unhandled", { cron: controller.cron })`.

- [ ] **Step 4: Run tests, type check, lint and the dry-run build**

Run: `pnpm turbo run test check lint build --filter=@quincejam/api --filter=@quincejam/rt --filter=@quincejam/jobs`
Expected: all tasks successful; each build prints `--dry-run: exiting now.` and leaves `apps/<app>/dist/index.js`.

- [ ] **Step 5: Commit**

```bash
git add apps/api apps/rt apps/jobs pnpm-lock.yaml
git commit -m "feat(api,rt,jobs): skeleton Workers with /healthz"
```

---

### Task 5: `qj-web` front door

**Files:**
- Create: `apps/web/package.json`, `apps/web/tsconfig.json`, `apps/web/vitest.config.ts`, `apps/web/src/env.ts`, `apps/web/src/worker.ts`, `apps/web/test/env.d.ts`
- Create (placeholders owned by Plan 06): `apps/web/index.html`, `apps/web/vite.config.ts`
- Test: `apps/web/test/worker.test.ts`

**Interfaces:**
- Consumes: `healthz`, `getRequestId`, `REQUEST_ID_HEADER`, `withSentry`, `CommonVars` from `@quincejam/log`; `workersProject`; `apps/web/wrangler.jsonc` from Task 3.
- Produces:
  - `apps/web/src/env.ts`: `export interface WebEnv extends CommonVars` (index 4.3 verbatim).
  - `apps/web/src/worker.ts`: default export `withSentry<WebEnv, ExportedHandler<WebEnv>>({ fetch })` implementing index 4.9.
  - Scripts on `@quincejam/web`: `dev` (`vite`), `dev:workers` (`wrangler dev -c wrangler.jsonc -c ../api/wrangler.jsonc -c ../rt/wrangler.jsonc -c ../jobs/wrangler.jsonc --persist-to ../../.wrangler/state --port 8787`), `build` (`vite build && wrangler deploy --dry-run --outdir dist/worker`), `lint`, `check`, `test`, `test:e2e` (`playwright test`; the suite lands with Plan 06).
  - Development URLs: `http://localhost:8787/healthz`, `/api/healthz`, `/rt/healthz`, `/jobs/healthz`, `/.well-known/quincejam.json`; the same paths through Vite on `http://localhost:5173`.

Package files. `dependencies`: `@quincejam/log`. `devDependencies`: `@quincejam/config`, `@cloudflare/vitest-pool-workers`, `@cloudflare/workers-types`, `@playwright/test`, `miniflare`, `typescript`, `vite`, `vitest`, `wrangler`. `tsconfig.json` as in Task 4 with `"include": ["src/worker.ts", "src/env.ts", "test"]` (Plan 06 adds the app's own tsconfig). `test/env.d.ts` as in Task 4 with `WebEnv` and `typeof import("../src/worker")`.

`vitest.config.ts`: `workersProject({ wranglerConfigPath: "./wrangler.jsonc", miniflare: { serviceBindings: { API: echo("api"), RT: echo("rt"), JOBS: echo("jobs") } } })`, where `echo(svc)` returns a Miniflare service-binding function (`Request` and `Response` types from `miniflare`) answering `Response.json({ svc, path: url.pathname, search: url.search, method: request.method, body: await request.text(), reqId: request.headers.get("X-QJ-Request-Id") })`.

- [ ] **Step 1: Write the failing test `apps/web/test/worker.test.ts`**

```ts
import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { WebEnv } from "../src/env";
import worker from "../src/worker";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ORIGIN = "http://localhost:8787";
const spa = { fetch: async () => new Response("spa", { headers: { "content-type": "text/html" } }) } as unknown as Fetcher;
const direct = (path: string, over: Partial<WebEnv>, init?: RequestInit) =>
  worker.fetch?.(new Request(`${ORIGIN}${path}`, init), { ...env, ...over }, createExecutionContext()) as Promise<Response>;

describe("qj-web front door", () => {
  it("answers /healthz itself with every check skipped", async () => {
    const res = await exports.default.fetch(`${ORIGIN}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      runtime: "cloudflare",
      checks: { postgres: "skip", blobs: "skip", queue: "skip" },
    });
  });

  it("serves runtime configuration at /.well-known/quincejam.json", async () => {
    const res = await exports.default.fetch(`${ORIGIN}/.well-known/quincejam.json`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      api_url: "http://localhost:5173/api",
      rt_url: "http://localhost:5173/rt",
      web_url: "http://localhost:5173",
      version: expect.stringMatching(/\S/),
      runtime: "cloudflare",
    });
  });

  it("forwards /api, /rt and /jobs with the prefix stripped and the request intact", async () => {
    const res = await exports.default.fetch(`${ORIGIN}/api/v1/boards?limit=2`, {
      method: "POST",
      body: "payload",
      headers: { "X-QJ-Request-Id": "r-1" },
    });
    expect(await res.json()).toEqual({
      svc: "api", path: "/v1/boards", search: "?limit=2", method: "POST", body: "payload", reqId: "r-1",
    });
    const rt = await (await exports.default.fetch(`${ORIGIN}/rt/healthz`)).json<{ svc: string; path: string; reqId: string }>();
    expect(rt).toMatchObject({ svc: "rt", path: "/healthz" });
    expect(rt.reqId).toMatch(UUID_V7); // minted at the front door when the client sent none
    const jobs = await (await exports.default.fetch(`${ORIGIN}/jobs/healthz`)).json();
    expect(jobs).toMatchObject({ svc: "jobs", path: "/healthz" });
  });

  it("treats the prefix as a whole path segment", async () => {
    const bare = await (await exports.default.fetch(`${ORIGIN}/api`)).json();
    expect(bare).toMatchObject({ svc: "api", path: "/" });
    const lookalike = await direct("/apix/y", { ASSETS: spa });
    expect(await lookalike.text()).toBe("spa");
  });

  it("returns the standard 404 body when the service binding is absent", async () => {
    for (const [path, over] of [
      ["/api/healthz", { API: undefined }],
      ["/rt/healthz", { RT: undefined }],
      ["/jobs/healthz", { JOBS: undefined }],
    ] as const) {
      const res = await direct(path, over);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ code: "NOT_FOUND", message: "Not found" });
    }
  });

  it("passes a WebSocket upgrade through unchanged", async () => {
    let upgrade: string | null = null;
    const RT = {
      fetch: async (request: Request) => {
        upgrade = request.headers.get("Upgrade");
        return new Response(null, { status: 101, webSocket: new WebSocketPair()[0] });
      },
    } as unknown as Fetcher;
    const res = await direct("/rt/v1/boards/b1/ws?ticket=t", { RT }, { headers: { Upgrade: "websocket" } });
    expect(res.status).toBe(101);
    expect(res.webSocket).not.toBeNull();
    expect(upgrade).toBe("websocket");
  });

  it("hands everything else to the asset binding", async () => {
    const res = await direct("/boards/123", { ASSETS: spa });
    expect(await res.text()).toBe("spa");
  });
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm install && pnpm --filter @quincejam/web test`
Expected: FAIL, the pool cannot load `src/worker.ts`.

- [ ] **Step 3: Implement `apps/web/src/worker.ts` and the placeholders**

`fetch(request, env)` handles, in this order: `GET /healthz` with `healthz(request, env)`; `GET /.well-known/quincejam.json` with `{ api_url: PUBLIC_API_URL, rt_url: PUBLIC_RT_URL, web_url: PUBLIC_WEB_URL, version, runtime: QJ_RUNTIME }` (version resolved as in Task 2, `cache-control: no-store`); then the prefixes `/api`, `/rt`, `/jobs` mapped to `env.API`, `env.RT`, `env.JOBS`, matching when the pathname equals the prefix or starts with the prefix plus `/`. A match with an absent binding returns 404 `{ code: "NOT_FOUND", message: "Not found" }`. Otherwise forward `new Request(target, request)` where `target` is the same URL with the prefix removed from the pathname (`/` when nothing is left) and the header `X-QJ-Request-Id` set to `getRequestId(request)`; return the binding's response as is. Everything else goes to `env.ASSETS.fetch(request)`.

`apps/web/index.html`: a minimal document with `<title>QuinceJam</title>` and `<div id="root"></div>`, no script. `apps/web/vite.config.ts`: `build.outDir: "dist/client"`, `build.emptyOutDir: true`, `server.port: 5173`, `server.strictPort: true`, and a proxy to `http://localhost:8787` with `ws: true` for `/api`, `/rt`, `/jobs`, `/healthz` and `/.well-known`.

- [ ] **Step 4: Run tests and gates**

Run: `pnpm turbo run test check lint build --filter=@quincejam/web`
Expected: all successful; `apps/web/dist/client/index.html` and `apps/web/dist/worker/index.js` exist.

- [ ] **Step 5: Commit**

```bash
git add apps/web pnpm-lock.yaml
git commit -m "feat(web): front-door Worker with healthz, runtime config and service forwarding"
```

---

### Task 6: `qj-cache` remote cache Worker

**Files:**
- Create: `apps/cache/package.json`, `tsconfig.json`, `vitest.config.ts`, `wrangler.jsonc`, `src/index.ts`, `test/env.d.ts`
- Test: `apps/cache/test/cache.test.ts`; Modify: `packages/config/test/wrangler.test.ts`

**Interfaces:**
- Consumes: `healthz`, `withSentry`, `requestId` from `@quincejam/log`; `workersProject`.
- Produces:
  - `export interface CacheEnv { R2_STORE: R2Bucket; TURBO_TOKEN?: string; BUCKET_OBJECT_EXPIRATION_HOURS?: number | string; QJ_RUNTIME: "cloudflare"; QJ_VERSION?: string; SENTRY_DSN?: string }`
  - `export function deleteExpired(env: CacheEnv, now: Date): Promise<{ deleted: number }>`
  - Default export with `fetch` and `scheduled`. HTTP surface (Turborepo remote cache API, bearer `TURBO_TOKEN` on everything except `/healthz`): `GET /v8/artifacts/status`, `HEAD|GET|PUT /v8/artifacts/:hash`, `POST /v8/artifacts/events`.
  - For Plan 08: clients set `TURBO_API=https://cache.quincejam.com`, `TURBO_TEAM=quincejam`, `TURBO_TOKEN`; the Worker is deployed with plain `wrangler deploy` from `apps/cache` and has one secret, `TURBO_TOKEN`.

Package files as in Task 4 (name `@quincejam/cache`). `vitest.config.ts`: `workersProject({ wranglerConfigPath: "./wrangler.jsonc", miniflare: { bindings: { TURBO_TOKEN: "test-turbo-token" } } })`.

- [ ] **Step 1: Write the failing tests**

Append to `packages/config/test/wrangler.test.ts`:

```ts
it("cache is one deployment bound to the turbo bucket under the upstream names", () => {
  const c = readJsonc("apps/cache/wrangler.jsonc");
  expect(c.name).toBe("qj-cache");
  expect(c.env).toBeUndefined();
  expect(c.compatibility_date).toBe("2026-07-30");
  expect(c.compatibility_flags).toEqual(["nodejs_compat"]);
  expect(c.observability).toEqual({ enabled: true, head_sampling_rate: 1 });
  expect(c.routes).toEqual([{ pattern: "cache.quincejam.com", custom_domain: true }]);
  expect(c.r2_buckets).toEqual([{ binding: "R2_STORE", bucket_name: "qj-turbo-cache" }]);
  expect(c.vars).toEqual({ QJ_RUNTIME: "cloudflare", BUCKET_OBJECT_EXPIRATION_HOURS: 720 });
  expect(c.triggers).toEqual({ crons: ["0 3 * * *"] });
});
```

`apps/cache/test/cache.test.ts`:

```ts
import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import worker, { deleteExpired } from "../src/index";

// Do not rely on the pool's storage isolation: start every test from an empty bucket.
beforeEach(async () => {
  for (const { key } of (await env.R2_STORE.list()).objects) await env.R2_STORE.delete(key);
});

const AUTH = { Authorization: "Bearer test-turbo-token" };
const HASH = "0123456789abcdef";
const at = (path: string) => `https://cache.test${path}`;
const call = (path: string, init: RequestInit = {}) =>
  exports.default.fetch(at(path), { ...init, headers: { ...AUTH, ...(init.headers as Record<string, string>) } });
const put = (hash: string, body: string, team = "quincejam") =>
  call(`/v8/artifacts/${hash}?slug=${team}`, {
    method: "PUT",
    body,
    headers: { "Content-Type": "application/octet-stream", "x-artifact-tag": "sig-1", "x-artifact-duration": "1200" },
  });
const stored = async () => (await env.R2_STORE.list()).objects.map((o) => o.key);

describe("qj-cache", () => {
  it("serves /healthz without a token", async () => {
    expect((await exports.default.fetch(at("/healthz"))).status).toBe(200);
  });

  it("reports caching as enabled to an authenticated client", async () => {
    const res = await call("/v8/artifacts/status?slug=quincejam");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "enabled" });
  });

  it.each([
    ["GET", "/v8/artifacts/status"],
    ["GET", `/v8/artifacts/${HASH}`],
    ["HEAD", `/v8/artifacts/${HASH}`],
    ["PUT", `/v8/artifacts/${HASH}`],
    ["POST", "/v8/artifacts/events"],
  ])("rejects %s %s without the right bearer token", async (method, path) => {
    for (const headers of [{}, { Authorization: "Bearer wrong" }, { Authorization: "test-turbo-token" }]) {
      const res = await exports.default.fetch(at(path), { method, headers });
      expect(res.status).toBe(401);
      if (method !== "HEAD") expect(await res.json()).toMatchObject({ code: "UNAUTHENTICATED" });
    }
    expect(await stored()).toEqual([]);
  });

  it("fails closed when TURBO_TOKEN is unset or blank", async () => {
    for (const TURBO_TOKEN of [undefined, ""]) {
      for (const Authorization of ["Bearer ", "Bearer undefined", "Bearer test-turbo-token"]) {
        const res = await worker.fetch?.(
          new Request(at("/v8/artifacts/status"), { headers: { Authorization } }),
          { ...env, TURBO_TOKEN },
          createExecutionContext(),
        );
        expect(res?.status).toBe(401);
      }
    }
  });

  it("stores an artifact per team and serves it back with its tag", async () => {
    const res = await put(HASH, "artifact-bytes");
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ urls: [`quincejam/${HASH}`] });
    expect(await stored()).toEqual([`quincejam/${HASH}`]);

    const got = await call(`/v8/artifacts/${HASH}?slug=quincejam`);
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("application/octet-stream");
    expect(got.headers.get("x-artifact-tag")).toBe("sig-1");
    expect(await got.text()).toBe("artifact-bytes");
    expect((await call(`/v8/artifacts/${HASH}?slug=quincejam`, { method: "HEAD" })).status).toBe(200);

    expect((await call(`/v8/artifacts/${HASH}?slug=other`)).status).toBe(404);
    expect((await call(`/v8/artifacts/${HASH}?slug=other`, { method: "HEAD" })).status).toBe(404);
    expect((await call("/v8/artifacts/ffffffffffffffff?slug=quincejam")).status).toBe(404);
  });

  it.each([
    ["/v8/artifacts/..%2F..%2Fsecret?slug=quincejam"],
    ["/v8/artifacts/NOT-HEX?slug=quincejam"],
    ["/v8/artifacts/abc?slug=quincejam"],
    [`/v8/artifacts/${HASH}?slug=a%2Fb`],
    [`/v8/artifacts/${HASH}?slug=`],
  ])("rejects the unsafe name in %s before touching R2", async (path) => {
    const res = await call(path, { method: "PUT", body: "x" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "BAD_REQUEST" });
    expect(await stored()).toEqual([]);
  });

  it("accepts and discards analytics events", async () => {
    const res = await call("/v8/artifacts/events?slug=quincejam", { method: "POST", body: "[]" });
    expect(res.status).toBe(200);
  });

  it("deletes artifacts older than BUCKET_OBJECT_EXPIRATION_HOURS (720)", async () => {
    await put(HASH, "old");
    expect(await deleteExpired(env, new Date())).toEqual({ deleted: 0 });
    expect(await deleteExpired(env, new Date(Date.now() + 719 * 3_600_000))).toEqual({ deleted: 0 });
    expect(await deleteExpired(env, new Date(Date.now() + 721 * 3_600_000))).toEqual({ deleted: 1 });
    expect(await stored()).toEqual([]);
  });
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm install && pnpm --filter @quincejam/cache test; pnpm --filter @quincejam/config test`
Expected: both FAIL (`src/index.ts` missing; `ENOENT ... apps/cache/wrangler.jsonc`).

- [ ] **Step 3: Implement `apps/cache`**

`wrangler.jsonc`: top level only, exactly the values the conformance test asserts plus `main: "src/index.ts"`, `upload_source_maps: true`. No `env`, no `version_metadata`.

`src/index.ts` (Hono):

- Auth middleware on `/v8/*`: accept only `Authorization: Bearer <token>` where `env.TURBO_TOKEN` is a non-empty string and the SHA-256 digests of both strings are equal under `crypto.subtle.timingSafeEqual`. Otherwise 401 `{ code: "UNAUTHENTICATED", message: "Invalid token" }`.
- Team: query `slug`, else `teamId`, else `"default"` when neither parameter is present; must match `/^[A-Za-z0-9_-]{1,64}$/`. Hash must match `/^[0-9a-f]{8,128}$/`. A violation is 400 `{ code: "BAD_REQUEST", message }` before any R2 call. R2 key: `` `${team}/${hash}` ``.
- `PUT`: `env.R2_STORE.put(key, request.body, { customMetadata: { tag, duration } })` (omit absent headers), respond 202 `{ urls: [key] }`. `GET`: 200 with the object body, `content-type: application/octet-stream`, and `x-artifact-tag` when stored; 404 otherwise. `HEAD`: 200 or 404 from `R2_STORE.head`. `GET /v8/artifacts/status`: `{ status: "enabled" }`. `POST /v8/artifacts/events`: 200 `{}`. The batch query `POST /v8/artifacts` is not implemented; turbo falls back to `HEAD`.
- `deleteExpired`: page through `R2_STORE.list()` and delete keys whose `uploaded` is more than `Number(BUCKET_OBJECT_EXPIRATION_HOURS ?? 720)` hours before `now`. `scheduled` calls it with `new Date()`.

- [ ] **Step 4: Run tests and gates**

Run: `pnpm turbo run test check lint build --filter=@quincejam/cache && pnpm --filter @quincejam/config test`
Expected: all successful.

- [ ] **Step 5: Commit**

```bash
git add apps/cache packages/config/test/wrangler.test.ts pnpm-lock.yaml
git commit -m "feat(cache): self-hosted Turborepo remote cache on R2"
```

---

### Task 7: Cargo workspace and `crates/qj-doc` skeleton

**Files:**
- Create: `Cargo.toml`, `rust-toolchain.toml`, `Cargo.lock` (generated)
- Create: `crates/qj-doc/Cargo.toml`, `crates/qj-doc/src/lib.rs`, `crates/qj-sdk/Cargo.toml`, `crates/qj-sdk/src/lib.rs`, `crates/qj-cli/Cargo.toml`, `crates/qj-cli/src/main.rs`
- Test: `crates/qj-doc/tests/skeleton.rs`, `packages/config/test/native.test.ts`

**Interfaces:**
- Consumes: `readText` from Task 1.
- Produces (Plan 06 owns the content from here on):
  - `qj_doc::SCHEMA_VERSION: u32 = 0`
  - `qj_doc::BoardDoc` with `pub fn new() -> Self`, `pub fn from_snapshot(bytes: &[u8]) -> Result<Self, loro::LoroError>`, `pub fn export_snapshot(&self) -> Vec<u8>`, `pub fn loro(&self) -> &loro::LoroDoc`, and `impl Default`.
  - Under feature `wasm`: `#[wasm_bindgen(js_name = schemaVersion)] pub fn schema_version() -> u32`.
  - Crates `qj-sdk` (empty `lib`) and `qj-cli` (binary `qj`, prints `qj: not implemented: plan 06` to stderr, exit code 2).
  - Turborepo packages `qj-doc`, `qj-sdk`, `qj-cli`, `qj-cargo`.

- [ ] **Step 1: Write the failing tests**

`packages/config/test/native.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { readText } from "./helpers";

describe("Cargo workspace", () => {
  it("is a virtual workspace named qj-cargo on resolver 3", () => {
    const toml = readText("Cargo.toml");
    expect(toml).toContain('members = ["crates/*"]');
    expect(toml).toContain('resolver = "3"');
    expect(toml).toMatch(/\[workspace\.metadata\]\nname = "qj-cargo"/);
    expect(toml).not.toMatch(/^\[package\]/m);
  });

  it("pins the shared dependency versions of index 3.2", () => {
    const toml = readText("Cargo.toml");
    for (const line of [
      'loro = "=1.17.1"', 'wasm-bindgen = "0.2.131"', 'serde = "1"', 'serde_json = "1"', 'clap = "4.6"',
      'reqwest = "0.13"', 'tokio = "1"', 'tokio-tungstenite = "0.30"', 'progenitor = "0.17.1"',
      'progenitor-client = "0.17.1"', 'rmp-serde = "1.3"', 'typify = "0.11"',
    ]) {
      expect(toml).toContain(line);
    }
  });

  it("uses stable Rust with the wasm32 target", () => {
    const toml = readText("rust-toolchain.toml");
    expect(toml).toContain('channel = "stable"');
    expect(toml).toContain('targets = ["wasm32-unknown-unknown"]');
  });

  it("locks the whole Loro engine to the line loro 1.17.1 shipped with", () => {
    const lock = readText("Cargo.lock");
    const version = (name: string) => lock.match(new RegExp(`name = "${name}"\\nversion = "([^"]+)"`))?.[1];
    expect(version("loro")).toBe("1.17.1");
    expect(version("loro-internal")).toBe("1.17.1");
    expect(version("loro-common")).toBe("1.17.0");
    expect(version("loro-kv-store")).toBe("1.17.0");
    expect(version("loro-delta")).toBe("1.13.0");
    expect(version("loro_fractional_index")).toBe("1.13.0");
  });

  it("declares the three crates with their kinds", () => {
    expect(readText("crates/qj-doc/Cargo.toml")).toContain('crate-type = ["cdylib", "rlib"]');
    expect(readText("crates/qj-doc/Cargo.toml")).toContain('wasm = ["dep:wasm-bindgen"]');
    expect(readText("crates/qj-sdk/Cargo.toml")).toContain('name = "qj-sdk"');
    expect(readText("crates/qj-cli/Cargo.toml")).toMatch(/\[\[bin\]\]\nname = "qj"/);
  });
});
```

`crates/qj-doc/tests/skeleton.rs`:

```rust
use loro::ToJson;
use qj_doc::{BoardDoc, SCHEMA_VERSION};
use serde_json::json;

#[test]
fn schema_version_is_zero() {
    assert_eq!(SCHEMA_VERSION, 0);
}

#[test]
fn snapshot_round_trips_through_loro() {
    let a = BoardDoc::new();
    a.loro().get_map("meta").insert("title", "Untitled").unwrap();
    a.loro().commit();
    let bytes = a.export_snapshot();
    let b = BoardDoc::from_snapshot(&bytes).unwrap();
    assert_eq!(
        b.loro().get_deep_value().to_json_value(),
        json!({ "meta": { "title": "Untitled" } })
    );
    assert_eq!(a.loro().oplog_vv(), b.loro().oplog_vv());
}

#[test]
fn garbage_bytes_are_an_error_not_a_panic() {
    assert!(BoardDoc::from_snapshot(&[]).is_err());
    assert!(BoardDoc::from_snapshot(b"not a loro snapshot").is_err());
}
```

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm --filter @quincejam/config test; cargo test -p qj-doc`
Expected: vitest FAIL with `ENOENT ... Cargo.toml`; cargo fails with `could not find Cargo.toml`.

- [ ] **Step 3: Write the workspace, the crates and the lockfile**

`rust-toolchain.toml`:

```toml
[toolchain]
channel = "stable"
targets = ["wasm32-unknown-unknown"]
components = ["rustfmt", "clippy"]
```

`Cargo.toml`:

```toml
[workspace]
members = ["crates/*"]
resolver = "3"

[workspace.metadata]
name = "qj-cargo"

[workspace.package]
version = "0.0.0"
edition = "2024"
publish = false

[workspace.dependencies]
loro = "=1.17.1"
wasm-bindgen = "0.2.131"
serde = "1"
serde_json = "1"
clap = "4.6"
reqwest = "0.13"
tokio = "1"
tokio-tungstenite = "0.30"
progenitor = "0.17.1"
progenitor-client = "0.17.1"
rmp-serde = "1.3"
typify = "0.11"
```

Run: `rustup toolchain install && rustup target list --installed`
Expected: the list contains `wasm32-unknown-unknown`. Since rustup 1.28 nothing installs the toolchain file's targets implicitly; `rustup toolchain install` with no argument installs what `rust-toolchain.toml` names.

`crates/qj-doc/Cargo.toml`: `name = "qj-doc"`, `version`, `edition`, `publish` as `.workspace = true`; `[lib] crate-type = ["cdylib", "rlib"]`; `[features] default = []` and `wasm = ["dep:wasm-bindgen"]`; `[dependencies] loro = { workspace = true }` and `wasm-bindgen = { workspace = true, optional = true }`; `[dev-dependencies] serde_json = { workspace = true }`.

`crates/qj-doc/src/lib.rs`: the interface above. `BoardDoc` holds one `LoroDoc`; `from_snapshot` uses `LoroDoc::from_snapshot`; `export_snapshot` uses `export(ExportMode::Snapshot)`; the `wasm` module is gated with `#[cfg(feature = "wasm")]`.

`crates/qj-sdk`: `name = "qj-sdk"`, `src/lib.rs` with a one-line crate doc comment. `crates/qj-cli`: `name = "qj-cli"`, `[[bin]] name = "qj"`, `path = "src/main.rs"`.

Generate the lockfile, then pin the engine crates. `loro` depends on them with caret ranges, so `=1.17.1` alone resolves `loro-internal` 1.21. The order matters:

```bash
cargo generate-lockfile
cargo update -p loro-internal --precise 1.17.1
cargo update -p loro-kv-store --precise 1.17.0
cargo update -p loro-delta --precise 1.13.0
cargo update -p loro_fractional_index --precise 1.13.0
cargo update -p loro-common --precise 1.17.0
```

- [ ] **Step 4: Run the tests and the Rust gates**

Run: `cargo fmt --all && cargo test --workspace --locked && cargo clippy --workspace --all-targets --locked -- -D warnings && pnpm --filter @quincejam/config test`
Expected: `test result: ok. 3 passed` for `tests/skeleton.rs`; clippy prints `Finished` with no warnings; vitest passes `native.test.ts`.

Run: `cargo run -p qj-cli --locked; echo "exit=$?"`
Expected: `qj: not implemented: plan 06` then `exit=2`.

- [ ] **Step 5: Commit**

```bash
git add Cargo.toml Cargo.lock rust-toolchain.toml crates packages/config/test/native.test.ts
git commit -m "feat(qj-doc): cargo workspace and BoardDoc skeleton over loro 1.17"
```

---

### Task 8: `@quincejam/doc-engine-wasm`

**Files:**
- Create: `packages/doc-engine-wasm/package.json`, `tsconfig.json`, `vitest.config.ts`, `scripts/watch.mjs`
- Create (generated, committed): `packages/doc-engine-wasm/pkg/qj_doc.d.ts`, `packages/doc-engine-wasm/pkg/qj_doc_bg.wasm.d.ts`
- Test: `packages/doc-engine-wasm/test/wasm.test.ts`

**Interfaces:**
- Consumes: crate `qj-doc` with feature `wasm` (Task 7); `nodeProject`.
- Produces: `@quincejam/doc-engine-wasm` with the default export `init(input?)` and `export function schemaVersion(): number` (index 5.16; the remaining functions arrive with Plan 06). The declarations are the ones wasm-bindgen generates: `init` resolves to its `InitOutput`, which callers ignore, so it is usable as the `Promise<void>` of the index. Build output `pkg/qj_doc.js`, `pkg/qj_doc_bg.wasm` (ignored by git) and the two `.d.ts` files (committed).

`package.json`: `name: "@quincejam/doc-engine-wasm"`, `private: true`, `type: "module"`, `files: ["pkg"]`, `exports: { ".": { "types": "./pkg/qj_doc.d.ts", "default": "./pkg/qj_doc.js" }, "./pkg/qj_doc_bg.wasm": "./pkg/qj_doc_bg.wasm" }` (index 3.1; the second subpath lets Plan 06 resolve the binary from another package), `devDependencies` `@quincejam/config`, `@types/node`, `typescript`, `vitest`, `wasm-pack`, and scripts:

| Script | Command |
|---|---|
| `build` | `wasm-pack build ../../crates/qj-doc --target web --release --out-dir ../../packages/doc-engine-wasm/pkg --out-name qj_doc --no-pack --no-gitignore -- --features wasm --locked` |
| `build:dev` | the same with `--dev` in place of `--release` |
| `dev` | `node scripts/watch.mjs` |
| `lint` | `biome check .` |
| `check` | `tsc --noEmit` |
| `test` | `vitest run` |

`--out-dir` is resolved against the crate directory, hence the path back into the package. `tsconfig.json` extends the base with `"types": ["node"]`, `"include": ["test"]`.

- [ ] **Step 1: Write the failing test `packages/doc-engine-wasm/test/wasm.test.ts`**

```ts
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import init, { schemaVersion } from "../pkg/qj_doc.js";

it("loads the built module and reports board schema version 0", async () => {
  await init({ module_or_path: await readFile(new URL("../pkg/qj_doc_bg.wasm", import.meta.url)) });
  expect(schemaVersion()).toBe(0); // must equal DOC_SCHEMA_VERSION in @quincejam/protocol/constants
});

it("commits the generated declarations", async () => {
  const dts = await readFile(new URL("../pkg/qj_doc.d.ts", import.meta.url), "utf8");
  expect(dts).toContain("export function schemaVersion(): number;");
  expect(dts).toContain("export default function __wbg_init");
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm install && pnpm --filter @quincejam/doc-engine-wasm exec vitest run`
Expected: FAIL with `Failed to resolve import "../pkg/qj_doc.js"`.

- [ ] **Step 3: Build, and write the watcher**

Run: `pnpm --filter @quincejam/doc-engine-wasm build`
Expected: exit 0; `packages/doc-engine-wasm/pkg/` holds `qj_doc.js`, `qj_doc.d.ts`, `qj_doc_bg.wasm`, `qj_doc_bg.wasm.d.ts` and no `.gitignore` or `package.json`. This is the first real run of the wasm build (see "Facts verified"): if wasm-bindgen names a file or the `init` option differently, correct the test and the `exports` map here, not the crate.

`scripts/watch.mjs`: run `pnpm run build:dev` once at start; watch `../../crates/qj-doc/src` recursively and `../../crates/qj-doc/Cargo.toml` with `node:fs` `watch`; debounce 200 ms; never run two builds at once (a change during a build queues exactly one rerun); log one line per build with its exit code; a failed build does not end the watcher; exit on `SIGINT` and `SIGTERM`.

- [ ] **Step 4: Run the test and gates through turbo**

Run: `pnpm turbo run build test check lint --filter=@quincejam/doc-engine-wasm`
Expected: all successful, 2 tests passed.

Run: `git status --short --untracked-files=all packages/doc-engine-wasm/pkg`
Expected: exactly `?? packages/doc-engine-wasm/pkg/qj_doc.d.ts` and `?? packages/doc-engine-wasm/pkg/qj_doc_bg.wasm.d.ts`.

- [ ] **Step 5: Commit**

```bash
git add packages/doc-engine-wasm pnpm-lock.yaml
git commit -m "feat(doc-engine-wasm): wasm-pack build of qj-doc with committed types"
```

---

### Task 9: Go workspace and module skeletons

**Files:**
- Create: `go.work`, `go/sdk/go.mod`, `go/sdk/doc.go`, `go/loadgen/go.mod`, `go/loadgen/main.go`, `go/mailrelay/go.mod`, `go/mailrelay/main.go`
- Modify: `packages/config/test/native.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: modules `github.com/GeorgeIpsum/QuinceJam/go/sdk` (package `sdk`), `.../go/loadgen` and `.../go/mailrelay` (package `main`); Turborepo packages `sdk`, `loadgen`, `mailrelay` and the synthetic `go-workspace`. `loadgen` and `mailrelay` print `<name>: not implemented: plan 06` (loadgen) or `plan 07` (mailrelay) to stderr and exit 2.

- [ ] **Step 1: Write the failing test (append to `native.test.ts`)**

```ts
describe("Go workspace", () => {
  it("uses Go 1.25 and the three modules", () => {
    const work = readText("go.work");
    expect(work).toMatch(/^go 1\.25(\.0)?$/m);   // `go get` rewrites the line to 1.25.0 once a dependency declares it (Plan 06)
    for (const dir of ["./go/sdk", "./go/loadgen", "./go/mailrelay"]) expect(work).toContain(dir);
  });

  it.each([["sdk"], ["loadgen"], ["mailrelay"]])("go/%s is a module under the repository path", (name) => {
    const mod = readText(`go/${name}/go.mod`);
    expect(mod).toContain(`module github.com/GeorgeIpsum/QuinceJam/go/${name}\n`);
    expect(mod).toMatch(/^go 1\.25(\.0)?$/m);
  });
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/config test`
Expected: FAIL with `ENOENT ... go.work`.

- [ ] **Step 3: Write `go.work` and the three modules**

`go.work`: `go 1.25` and a `use` block with `./go/sdk`, `./go/loadgen`, `./go/mailrelay`. Each `go.mod`: the module line and `go 1.25`. (The test accepts `go 1.25.0` too: checked with the Go toolchain on 2026-12-25, `go get -tool github.com/oapi-codegen/oapi-codegen/v2/cmd/oapi-codegen@v2.8.2`, which Plan 06 runs in `go/sdk`, rewrites the `go` line of `go/sdk/go.mod` and of `go.work` to `go 1.25.0`, because that release declares `go 1.25.0`.) `go/sdk/doc.go`: a package comment and `package sdk`. The two `main.go` files: `fmt.Fprintln(os.Stderr, ...)` then `os.Exit(2)`.

- [ ] **Step 4: Run the Go gates and the conformance test**

Run: `gofmt -l go && go vet ./go/sdk/... ./go/loadgen/... ./go/mailrelay/... && pnpm turbo run lint test build --filter=sdk --filter=loadgen --filter=mailrelay && pnpm --filter @quincejam/config test`
Expected: `gofmt -l` prints nothing; `go vet` exits 0; turbo reports all tasks successful; vitest passes. `git status --short go` lists no binary (the two build outputs are ignored).

- [ ] **Step 5: Commit**

```bash
git add go.work go packages/config/test/native.test.ts
git commit -m "chore(go): workspace and module skeletons for sdk, loadgen and mailrelay"
```

---

### Task 10: Scaffolds for members owned by later plans

**Files:**
- Create: `package.json`, `tsconfig.json` and the entry file for each row of the table below
- Test: `packages/config/test/workspace-members.test.ts`

**Interfaces:**
- Consumes: `readJson`, `exists` from Task 1.
- Produces: every workspace member of index 3.1 exists with its pinned name and export subpaths, so the install and the turbo graph do not change shape when later plans add content.

Every scaffold `package.json` has `version: "0.0.0"`, `private: true`, `type: "module"`, `devDependencies` `{ "@quincejam/config": "workspace:*", "typescript": "catalog:", "vitest": "catalog:" }` and no runtime dependencies. Script values: `lint` is `biome check .`, `check` is `tsc --noEmit`, `test` is `vitest run --passWithNoTests` (the owner adds `vitest.config.ts` and may drop the flag). Export subpaths map to `./src/<name>.ts` (`.` to `./src/index.ts`, `./testing/global-setup` to `./src/testing/global-setup.ts`). `tsconfig.json` extends `@quincejam/config/tsconfig.base.json` with `include: ["src"]` unless noted. The entry file contains `export {};` unless noted.

| Path | Name | Export subpaths | Scripts | Entry file |
|---|---|---|---|---|
| `packages/db` | `@quincejam/db` | `.`, `./schema`, `./keys`, `./testing`, `./testing/global-setup` | `lint`, `check`, `test` | `src/index.ts` |
| `packages/entitlements` | `@quincejam/entitlements` | `.` | `lint`, `check`, `test`, `gen: "tsx ../../tools/gen/gen-features.ts"` | `src/index.ts` |
| `packages/auth` | `@quincejam/auth` | `.`, `./ticket`, `./client`, `./testing` | `lint`, `check`, `test` | `src/index.ts` |
| `packages/adapters` | `@quincejam/adapters` | `.`, `./testing` | `lint`, `check`, `test` | `src/index.ts` |
| `packages/protocol` | `@quincejam/protocol` | `./errors`, `./constants`, `./rpc`, `./queue`, `./webhooks`, `./dto`, `./frames`, `./testing` (no `.`) | `lint`, `check`, `test`, `gen: "pnpm run gen:protocol"`, `gen:protocol: "tsx ../../tools/gen/gen-protocol.ts"` (the script name spec section 10 uses, as api does with `gen:openapi`) | `src/constants.ts`: the `constants.ts` block of index 5.5 verbatim |
| `packages/do-schema` | `@quincejam/do-schema` | `.` | `lint`, `check`, `test` | `src/index.ts` |
| `sdks/ts` | `@quincejam/sdk` | `.`, `./realtime` | `lint`, `check`, `test` | `src/index.ts` |
| `tools/gen` | `@quincejam/gen` | none | `lint`, `gen: "bash gen-sdks.sh"` | none; `tsconfig.json` with `include: ["*.ts"]` and `types: ["node"]` |
| `tools/scripts` | `@quincejam/scripts` | none | `lint` | none; `tsconfig.json` as `tools/gen` |
| `apps/selfhost` | `@quincejam/selfhost` | none | `lint`, `check`, `dev: "tsx server.ts"` | `server.ts`: `throw new Error("not implemented: plan 07");` then `export {};`; `tsconfig.json` with `include: ["*.ts"]`, `types: ["node"]`; extra devDependencies `tsx`, `@types/node` |

`tools/gen` and `tools/scripts` gain `"check": "tsc --noEmit"` with the first `.ts` file their owner adds (an empty include fails `tsc`). `pnpm gen` fails until Plans 02, 03, 04 and 06 land their generators; that is expected and it is not part of this plan's Done criterion.

- [ ] **Step 1: Write the failing test `packages/config/test/workspace-members.test.ts`**

```ts
import { describe, expect, it } from "vitest";
import { readJson } from "./helpers";

const MEMBERS: [dir: string, name: string, exportKeys: string[]][] = [
  ["apps/web", "@quincejam/web", []],
  ["apps/api", "@quincejam/api", []],
  ["apps/rt", "@quincejam/rt", []],
  ["apps/jobs", "@quincejam/jobs", []],
  ["apps/cache", "@quincejam/cache", []],
  ["apps/selfhost", "@quincejam/selfhost", []],
  ["packages/config", "@quincejam/config", ["./biome.json", "./tsconfig.base.json", "./tsconfig.web.json", "./tsconfig.worker.json", "./vitest/db", "./vitest/node", "./vitest/workers"]],
  ["packages/log", "@quincejam/log", ["."]],
  ["packages/db", "@quincejam/db", [".", "./keys", "./schema", "./testing", "./testing/global-setup"]],
  ["packages/entitlements", "@quincejam/entitlements", ["."]],
  ["packages/auth", "@quincejam/auth", [".", "./client", "./testing", "./ticket"]],
  ["packages/adapters", "@quincejam/adapters", [".", "./testing"]],
  ["packages/protocol", "@quincejam/protocol", ["./constants", "./dto", "./errors", "./frames", "./queue", "./rpc", "./testing", "./webhooks"]],
  ["packages/do-schema", "@quincejam/do-schema", ["."]],
  ["packages/doc-engine-wasm", "@quincejam/doc-engine-wasm", [".", "./pkg/qj_doc_bg.wasm"]],
  ["sdks/ts", "@quincejam/sdk", [".", "./realtime"]],
  ["tools/gen", "@quincejam/gen", []],
  ["tools/scripts", "@quincejam/scripts", []],
];

// Index 3.1, "Allowed dependency directions". @quincejam/config is a dev-time preset every member may use.
const ALLOWED: Record<string, string[]> = {
  config: [], log: [], entitlements: [], "do-schema": [], "doc-engine-wasm": [],
  db: ["entitlements"],
  protocol: ["entitlements"],
  adapters: ["protocol", "log", "db"],
  auth: ["db", "protocol", "adapters", "entitlements", "log"],
  api: ["auth", "db", "protocol", "adapters", "entitlements", "log"],
  rt: ["auth", "db", "protocol", "adapters", "entitlements", "do-schema", "log"],
  jobs: ["db", "protocol", "adapters", "entitlements", "log"],
  web: ["sdk", "auth", "protocol", "doc-engine-wasm", "log"],
  sdk: ["protocol"],
  cache: ["log"],
};

describe.each(MEMBERS)("%s", (dir, name, exportKeys) => {
  const pkg = readJson(`${dir}/package.json`);

  it(`is named ${name} and is an ES module`, () => {
    expect(pkg.name).toBe(name);
    expect(pkg.type).toBe("module");
  });

  it("exposes exactly the subpaths of index 3.1", () => {
    expect(Object.keys(pkg.exports ?? {}).sort()).toEqual(exportKeys);
  });

  it("takes every version from the catalog or the workspace", () => {
    for (const v of Object.values({ ...pkg.dependencies, ...pkg.devDependencies })) {
      expect(v).toMatch(/^(catalog:|workspace:\*)$/);
    }
  });

  it("depends only on the workspace packages it is allowed to", () => {
    const allowed = ALLOWED[name.replace("@quincejam/", "")];
    if (!allowed) return; // selfhost, gen and scripts are unconstrained
    const used = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies })
      .filter((d) => d.startsWith("@quincejam/") && d !== "@quincejam/config")
      .map((d) => d.replace("@quincejam/", ""));
    expect(allowed).toEqual(expect.arrayContaining(used));
  });
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/config test`
Expected: FAIL for the ten scaffold rows with `ENOENT ... package.json`; the eight members built in earlier tasks pass.

- [ ] **Step 3: Create the ten scaffolds from the table**

- [ ] **Step 4: Install and run the gates for the whole workspace**

Run: `pnpm install && pnpm exec biome check --write . && pnpm turbo run lint check test`
Expected: every task successful; `@quincejam/config#test` passes four files (`root-files`, `wrangler`, `native`, `workspace-members`).

- [ ] **Step 5: Commit**

```bash
git add packages/db packages/entitlements packages/auth packages/adapters packages/protocol packages/do-schema sdks/ts tools apps/selfhost packages/config/test/workspace-members.test.ts pnpm-lock.yaml
git commit -m "chore: scaffold the workspace members owned by later plans"
```

---

### Task 11: Minimal CI workflow

**Files:**
- Create: `.github/workflows/ci.yml`
- Test: `packages/config/test/ci.test.ts`

**Interfaces:**
- Consumes: `readYaml` from Task 1.
- Produces: one workflow `ci` with one job `verify` that runs the four turbo tasks. Plan 08 replaces the file.

- [ ] **Step 1: Write the failing test `packages/config/test/ci.test.ts`**

```ts
import { expect, it } from "vitest";
import { readYaml } from "./helpers";

it("ci.yml installs the three toolchains and runs lint, check, test and build", () => {
  const wf = readYaml(".github/workflows/ci.yml");
  expect(Object.keys(wf.on).sort()).toEqual(["pull_request", "push"]);
  expect(wf.on.push.branches).toEqual(["main"]);
  const steps: { uses?: string; run?: string; if?: string; with?: Record<string, string> }[] = wf.jobs.verify.steps;
  const uses = steps.map((s) => s.uses ?? "");
  for (const action of ["actions/checkout@", "pnpm/action-setup@", "actions/setup-node@", "actions/setup-go@", "Swatinem/rust-cache@"]) {
    expect(uses.some((u) => u.startsWith(action))).toBe(true);
  }
  expect(steps.find((s) => s.uses?.startsWith("actions/setup-node@"))?.with).toMatchObject({
    "node-version-file": ".node-version",
    cache: "pnpm",
  });
  expect(steps.find((s) => s.uses?.startsWith("actions/setup-go@"))?.with).toMatchObject({ "go-version-file": "go.work" });
  const runs = steps.map((s) => s.run ?? "");
  expect(runs).toContain("rustup toolchain install");
  expect(runs).toContain("pnpm install --frozen-lockfile");
  expect(runs).toContain("pnpm turbo run lint check test build");
  expect(steps.find((s) => s.run === "pnpm db:up")?.if).toBe("hashFiles('dev/compose.yml') != ''");
  expect(runs.indexOf("pnpm db:up")).toBeLessThan(runs.indexOf("pnpm turbo run lint check test build"));
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/config test`
Expected: FAIL with `ENOENT ... .github/workflows/ci.yml`.

- [ ] **Step 3: Write `.github/workflows/ci.yml`**

```yaml
name: ci
on:
  pull_request:
  push:
    branches: [main]
concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true
jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v7
      - uses: pnpm/action-setup@v6
      - uses: actions/setup-node@v7
        with:
          node-version-file: .node-version
          cache: pnpm
      - uses: actions/setup-go@v7
        with:
          go-version-file: go.work
      - run: rustup toolchain install
      - uses: Swatinem/rust-cache@v2
      - run: pnpm install --frozen-lockfile
      - if: hashFiles('dev/compose.yml') != ''
        run: pnpm db:up
      - run: pnpm turbo run lint check test build
```

Action majors are the current ones on 2026-12-25 and the same ones Plan 08 uses when it replaces this file (`actions/checkout@v7`, `pnpm/action-setup@v6`, `actions/setup-node@v7`, `actions/setup-go@v7`, `Swatinem/rust-cache@v2`); the older `checkout@v4`, `setup-node@v4` and `setup-go@v5` majors run on the retired Node 20 action runtime. `pnpm/action-setup` reads the version from `packageManager`. `rustup toolchain install` with no argument installs the toolchain, components and target named in `rust-toolchain.toml` (`rustup show` stopped doing that in rustup 1.28). The `db:up` step is inert until Plan 02 adds `dev/compose.yml`.

- [ ] **Step 4: Run the test**

Run: `pnpm --filter @quincejam/config test`
Expected: PASS, five files, 0 failed.

- [ ] **Step 5: Commit**

```bash
git add .github/workflows/ci.yml packages/config/test/ci.test.ts
git commit -m "ci: minimal workflow running lint, check, test and build"
```

---

### Task 12: Devcontainer and developer guide

Spec section 13 offers two ways to get the toolchain ("`pnpm i` once (Node 22 via corepack, pnpm 10, Rust stable plus wasm-pack, Go 1.25; or the devcontainer)") and names choices of the dev loop that no code carries: the Neon dev branch variable, the two blob stores, the messenger and AI drivers, and `cargo watch`. This task writes the devcontainer and the one document that states them, and pins both with a conformance test so they cannot drift from `package.json`, `.node-version` and `go.work`.

**Files:**
- Create: `.devcontainer/devcontainer.json`, `CONTRIBUTING.md`
- Test: `packages/config/test/devloop.test.ts`

**Interfaces:**
- Consumes: `readJson`, `readText` from Task 1; the root scripts of Task 1; the development MinIO service that Plan 02 adds to `dev/compose.yml` (named in the guide, not needed by the test); `apps/api/.dev.vars.example` and `apps/rt/.dev.vars.example` (Task 3); the Hyperdrive bindings `HYPERDRIVE` and `HYPERDRIVE_NOCACHE` with their `localConnectionString` (Task 3); `dev:workers` with `--persist-to ../../.wrangler/state` (Task 5). `turbo.json` already lists both new files as inputs of `@quincejam/config#test` (Task 1).
- Produces: a container in which `pnpm install --frozen-lockfile && pnpm turbo run lint check test build` passes with no host toolchain; `CONTRIBUTING.md`, which later plans extend only by adding lines under the headings below (Plan 02 owns nothing here; `pnpm db:*` already exist as root scripts).

- [ ] **Step 1: Write the failing test `packages/config/test/devloop.test.ts`**

```ts
import { describe, expect, it } from "vitest";
import { readJson, readText } from "./helpers";

describe("devcontainer", () => {
  const dc = readJson(".devcontainer/devcontainer.json");
  const feature = (name: string) => dc.features[`ghcr.io/devcontainers/features/${name}`];

  it("provides the toolchain of spec section 13 at the pinned versions", () => {
    expect(feature("node:1")).toEqual({
      version: readText(".node-version").trim(),
      pnpmVersion: readJson("package.json").packageManager.replace("pnpm@", ""),
    });
    expect(feature("rust:1")).toEqual({ version: "stable", profile: "minimal", targets: "wasm32-unknown-unknown" });
    expect(feature("go:1")).toEqual({ version: "1.25" });
    expect(readText("go.work")).toContain("go 1.25");
    expect(feature("docker-in-docker:2")).toEqual({});           // pnpm db:up and pnpm selfhost:up run compose
  });

  it("installs from the lockfile, honors rust-toolchain.toml and forwards the two dev ports", () => {
    for (const part of ["rustup toolchain install", "cargo install cargo-watch --locked", "pnpm install --frozen-lockfile"]) {
      expect(dc.postCreateCommand, part).toContain(part);
    }
    expect(dc.forwardPorts).toEqual([5173, 8787]);
  });
});

describe("CONTRIBUTING.md", () => {
  const doc = readText("CONTRIBUTING.md");

  it("states every dev-loop choice of spec section 13", () => {
    for (const phrase of [
      "corepack enable",
      "rustup",
      ".devcontainer/devcontainer.json",
      "--persist-to",
      "http://localhost:5173",
      ".dev.vars.example",
      "localConnectionString",
      "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=",
      "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_NOCACHE=",
      "R2 simulator",
      "BLOB_DRIVER=s3",
      "MESSENGER_DRIVER=console",
      "QJ_AI_DRIVER=none",
      "Ollama",
      "cargo watch -x 'test -p qj-doc'",
      "lefthook",
    ]) expect(doc, phrase).toContain(phrase);
  });

  it("names every root script", () => {
    for (const name of Object.keys(readJson("package.json").scripts)) expect(doc, name).toContain(`pnpm ${name}`);
  });

  it("contains no em dash", () => {
    expect(doc).not.toContain("\u2014");
  });
});
```

- [ ] **Step 2: Run the test to see it fail**

Run: `pnpm --filter @quincejam/config test`
Expected: FAIL in `devloop.test.ts` with `ENOENT ... .devcontainer/devcontainer.json`; the other five files pass.

- [ ] **Step 3: Write `.devcontainer/devcontainer.json`**

Plain JSON, no comments (Biome checks it):

```json
{
  "name": "quincejam",
  "image": "mcr.microsoft.com/devcontainers/base:ubuntu-24.04",
  "features": {
    "ghcr.io/devcontainers/features/node:1": { "version": "22.24.0", "pnpmVersion": "10.34.10" },
    "ghcr.io/devcontainers/features/rust:1": {
      "version": "stable",
      "profile": "minimal",
      "targets": "wasm32-unknown-unknown"
    },
    "ghcr.io/devcontainers/features/go:1": { "version": "1.25" },
    "ghcr.io/devcontainers/features/docker-in-docker:2": {}
  },
  "forwardPorts": [5173, 8787],
  "postCreateCommand": "rustup toolchain install && cargo install cargo-watch --locked && curl -LsSf https://astral.sh/uv/install.sh | sh && pnpm install --frozen-lockfile"
}
```

Why each part: the Node feature installs through nvm and takes the exact versions of `.node-version` and `packageManager` (the test keeps the three in step); the Rust feature installs rustup, which is what `rust-toolchain.toml` needs, and `rustup toolchain install` with no argument then installs exactly what that file names; `wasm-pack` needs no entry because it is an npm dev dependency of `@quincejam/doc-engine-wasm`; docker-in-docker is there for `pnpm db:up` (Plan 02) and `pnpm selfhost:up` (Plan 07); `uv` is there for the Python SDK generator and tests of Plan 06; ports 5173 (Vite) and 8787 (wrangler) are the two the dev loop listens on.

- [ ] **Step 4: Write `CONTRIBUTING.md`**

Headings and what each must say (plain sentences, commands in code blocks, no em dashes):

| Heading | Content |
|---|---|
| `## Toolchain` | Either open the repository in the devcontainer (`.devcontainer/devcontainer.json`), or install on the host: Node 22 (`.node-version`), `corepack enable` so that `pnpm` resolves to the `packageManager` version, Rust through `rustup` (a Homebrew `rust` formula ignores `rust-toolchain.toml` and has no wasm32 target) followed by `rustup toolchain install`, Go 1.25, Docker. Then `pnpm install` once. `wasm-pack` comes with `pnpm install`. |
| `## Run it` | `cp apps/api/.dev.vars.example apps/api/.dev.vars`, the same for `apps/rt`, then `pnpm db:up`, `pnpm db:migrate`, `pnpm db:seed`, `pnpm dev`. What `pnpm dev` starts: one `wrangler dev` process for web, api, rt and jobs with `--persist-to .wrangler/state` (one process, so `script_name` Durable Object bindings and service bindings resolve), Vite on `http://localhost:5173` proxying `/api` and `/rt` to port 8787, and the wasm watcher for `crates/qj-doc`. Open `http://localhost:5173`. |
| `## Postgres` | Default: the local container from `pnpm db:up`, reached through the `localConnectionString` of the two Hyperdrive bindings in each `wrangler.jsonc`. Alternative, a Neon dev branch: export `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=<direct branch URL>` and `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_NOCACHE=<the same URL>` before `pnpm dev` (wrangler reads one variable per binding name, so both must be set), and run `pnpm db:migrate` with `DATABASE_URL` set to the same URL. `pnpm db:down` stops the container; `pnpm db:generate` and `pnpm db:studio` are the Drizzle commands. |
| `## Blobs, mail and AI` | Blobs: by default the `BLOBS` binding is the R2 simulator of `wrangler dev`, stored under `.wrangler/state` (dev only); to exercise the S3 driver instead, start the local MinIO with `docker compose -f dev/compose.yml up -d minio` (Plan 02 adds that service; endpoint `http://127.0.0.1:9000`, key and secret `minioadmin`) and set `BLOB_DRIVER=s3` and the `S3_*` variables in `apps/api/.dev.vars` and `apps/rt/.dev.vars`. Mail: `MESSENGER_DRIVER=console` prints each message as one JSON log line; copy the magic link from the terminal. AI: `QJ_AI_DRIVER=none` by default; for a local model, Ollama runs behind the self-host stack's AI shim (the `ollama` compose profile, described in `docs/selfhost/README.md` once Plan 07 lands). |
| `## Everyday commands` | One line each for `pnpm build`, `pnpm lint`, `pnpm check`, `pnpm test` (vitest in the Workers pool, `cargo test`, `go test`), `pnpm test:e2e` (Playwright against `wrangler dev`), `pnpm format`, `pnpm gen` (regenerates the OpenAPI document, the SDKs, the feature types and the protocol types), `pnpm gen:check`, `pnpm size`, `pnpm selfhost:dev` (the Miniflare bootstrap, locally), `pnpm selfhost:up` and `pnpm selfhost:down` (the compose stack). For the document engine, `cargo watch -x 'test -p qj-doc'` reruns the crate's tests in under a second (`cargo install cargo-watch --locked` on a host install). |
| `## Before you commit` | `pnpm install` installs the lefthook pre-commit hook: Biome on staged files, `cargo fmt --check`, `go vet`, and `turbo run check --affected`. Commit messages follow Conventional Commits with the package as scope. |

- [ ] **Step 5: Run the test to see it pass**

Run: `pnpm --filter @quincejam/config test && pnpm exec biome check .devcontainer CONTRIBUTING.md --files-ignore-unknown=true`
Expected: PASS, six files, 0 failed; Biome reports no errors.

If a devcontainer runtime is at hand (`npm exec --yes @devcontainers/cli -- up --workspace-folder .`), also run `pnpm turbo run lint check test build` inside it once and expect exit 0. This run is optional here and is not part of CI.

- [ ] **Step 6: Commit**

```bash
git add .devcontainer/devcontainer.json CONTRIBUTING.md packages/config/test/devloop.test.ts
git commit -m "docs: add devcontainer and dev-loop guide"
```

---

### Task 13: End-to-end verification of the Done criterion

**Files:**
- Create (local only, ignored by git): `apps/api/.dev.vars`, `apps/rt/.dev.vars`

**Interfaces:**
- Consumes: everything above.
- Produces: evidence that `pnpm turbo run lint check test build` is green across TypeScript, Rust and Go and that `pnpm dev` serves `/healthz` on every Worker. Fix any failure in the task that owns the file, then rerun this task from Step 1.

- [ ] **Step 1: Clean install from the lockfile**

Run: `git status --short`
Expected: empty. Commit or stash anything listed before going on.

Run: `git clean -Xdf && pnpm install --frozen-lockfile`
Expected: exit 0. `git clean -Xdf` removes only ignored files (`node_modules`, `dist`, `target`, `.turbo`, `.wrangler`, the built wasm, `.dev.vars`), so the run below starts cold. pnpm prints `Lockfile is up to date` and lefthook's install script reports that it synced the `pre-commit` hook.

- [ ] **Step 2: Confirm the graph covers all three languages**

Run:

```bash
pnpm turbo run lint check test build --dry=json | node -e '
const ids = new Set(JSON.parse(require("fs").readFileSync(0, "utf8")).tasks.filter((t) => t.command !== "<NONEXISTENT>").map((t) => t.taskId));
const need = ["@quincejam/config#test","@quincejam/log#test","@quincejam/web#test","@quincejam/api#test","@quincejam/rt#test","@quincejam/jobs#test","@quincejam/cache#test","@quincejam/doc-engine-wasm#test","@quincejam/web#build","@quincejam/api#build","@quincejam/rt#build","@quincejam/jobs#build","@quincejam/cache#build","@quincejam/doc-engine-wasm#build","@quincejam/api#check","@quincejam/api#lint","qj-cargo#test","qj-cargo#check","qj-cargo#lint","qj-doc#build","qj-sdk#build","qj-cli#build","sdk#test","sdk#lint","loadgen#test","loadgen#lint","loadgen#build","mailrelay#test","mailrelay#lint","mailrelay#build"];
const missing = need.filter((id) => !ids.has(id));
console.log(missing.length ? "MISSING " + missing.join(" ") : "graph ok: " + ids.size + " runnable tasks");
process.exit(missing.length ? 1 : 0);'
```

Expected: one line starting with `graph ok:`.

- [ ] **Step 3: Run the four tasks**

Run: `pnpm turbo run lint check test build`
Expected: exit 0. The summary shows `Tasks:` with equal "successful" and "total" counts and no `Failed:` line. The log contains `qj-cargo:test: test result: ok. 3 passed`, `sdk:test:` and `loadgen:lint:` lines, and `--dry-run: exiting now.` for web, api, rt, jobs and cache.

- [ ] **Step 4: Validate the staging and production blocks with wrangler itself**

Run:

```bash
for app in web api rt jobs; do for e in staging production; do
  pnpm --filter "@quincejam/$app" exec wrangler deploy --dry-run --env "$e" --outdir ".wrangler/dry/$e" | tail -n 1
done; done
```

Expected: eight lines, each `--dry-run: exiting now.`, and no `ERROR` or `Unexpected fields` warning above them.

- [ ] **Step 5: Run the pre-commit hooks**

Run: `pnpm exec lefthook run pre-commit --all-files --force`
Expected: exit 0 and the summary lists the four jobs `biome`, `cargo-fmt`, `go-vet` and `check` as passed. `--all-files` substitutes every tracked file for `{staged_files}`; `--force` runs the jobs although nothing is staged.

- [ ] **Step 6: Start the dev loop**

Run: `cp apps/api/.dev.vars.example apps/api/.dev.vars && cp apps/rt/.dev.vars.example apps/rt/.dev.vars && pnpm dev` (keep it running in a second terminal or in the background).
Expected within about a minute on a warm cache: `@quincejam/web:dev:workers` prints `Ready on http://localhost:8787` after listing `env.API (qj-api)`, `env.RT (qj-rt)` and `env.JOBS (qj-jobs)` as `[connected]`; `@quincejam/web:dev` prints `Local: http://localhost:5173/`; `@quincejam/doc-engine-wasm:dev` prints its first build line. No `qj-cli`, `loadgen`, `mailrelay` or `selfhost` task appears.

- [ ] **Step 7: Probe every Worker**

Run:

```bash
for p in /healthz /api/healthz /rt/healthz /jobs/healthz; do
  curl -fsS "http://localhost:8787$p" | node -e '
    const b = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const ok = b.runtime === "cloudflare" && b.version.length > 0 && JSON.stringify(b.checks) === JSON.stringify({ postgres: "skip", blobs: "skip", queue: "skip" });
    console.log(process.argv[1], ok ? "ok" : "BAD " + JSON.stringify(b)); process.exit(ok ? 0 : 1);' "$p"
done
curl -fsS http://localhost:5173/api/healthz | grep -c '"runtime":"cloudflare"'
curl -fsS http://localhost:5173/.well-known/quincejam.json
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' http://localhost:8787/boards/some/deep/link
curl -s -w ' %{http_code}\n' http://localhost:8787/api/nope
```

Expected, in order (the version is any non-empty string; the content type may carry a charset suffix):

```
/healthz ok
/api/healthz ok
/rt/healthz ok
/jobs/healthz ok
1
{"api_url":"http://localhost:5173/api","rt_url":"http://localhost:5173/rt","web_url":"http://localhost:5173","version":"<non-empty>","runtime":"cloudflare"}
200 text/html
{"code":"NOT_FOUND","message":"Not found"} 404
```

- [ ] **Step 8: Check the wasm watcher, then stop**

Run: `touch crates/qj-doc/src/lib.rs`
Expected: within a few seconds `@quincejam/doc-engine-wasm:dev` logs a second build ending with exit code 0.

Stop `pnpm dev` with Ctrl-C (or stop the background task you started). Run: `lsof -nP -iTCP:8787 -sTCP:LISTEN; lsof -nP -iTCP:5173 -sTCP:LISTEN`
Expected: no output.

- [ ] **Step 9: Confirm the tree is clean and commit anything Biome reformatted**

Run: `git status --short`
Expected: empty, or only files reformatted in Step 5. If any:

```bash
git commit -m "chore: format"
```
