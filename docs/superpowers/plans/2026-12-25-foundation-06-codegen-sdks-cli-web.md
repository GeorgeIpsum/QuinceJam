# Foundation 06: Codegen, SDKs, MCP, CLI, Load Generator and Web Shell Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship four generated SDKs (TypeScript, Go, Rust, Python), the MCP endpoint at `/mcp`, the `qj` CLI, the WebSocket load generator, board schema v0 with board-as-text, and a minimal SPA, all derived from `spec/openapi.json` and the protocol JSON Schema, guarded by a drift check.

**Architecture:** `spec/openapi.json` (OpenAPI 3.1, emitted by Plan 03) is the only REST source. `tools/gen/gen-sdks.sh` derives one committed OpenAPI 3.0.3 subset (`/healthz` plus `/v1/*`) for the generators that cannot read 3.1 or Better Auth's schema, then runs the generators, two verbatim copies (protocol sources into the TS SDK, frames JSON Schema into the CLI) and the Loro fixture generator. MCP tools are computed at runtime from `generateSpecs(createApp())` and executed through `createApp().request(...)`, so they share validation, entitlements and audit with REST. Every realtime client (TS SDK, `qj board watch`, `go/loadgen`) speaks the contract 5.9 frames and treats document bytes as opaque Loro data; `crates/qj-doc` alone knows the document schema.

**Tech Stack:** `@hey-api/openapi-ts` 0.99.0, tsdown 0.23.12, oapi-codegen v2.8.2, progenitor 0.17.1 (`generate_api!`), typify 0.11 (`import_types!`), openapi-python-client 0.30.0 through `uvx`, `@modelcontextprotocol/sdk` 1.32.3 with `@hono/mcp` 0.4.2, clap 4.6, reqwest 0.13, tokio-tungstenite 0.30, `github.com/coder/websocket` v1.8.15, loro 1.17.1 and loro-crdt 1.17.1, Vite 8, React 19, Playwright 1.66.

**Spec:** `/Users/g1n/lib/QuinceJam/docs/superpowers/specs/2026-10-31-foundation-design.md` (sections 10, 8.4, 3) and the binding contract `/Users/g1n/lib/QuinceJam/docs/superpowers/plans/2026-12-25-foundation-00-index.md` (sections 1.3, 2.3, 3, 4.9, 5.9, 5.13 to 5.16, 6.3, 7, 8). Executors read both.

## Prerequisites and stubs

Must be merged first: Plan 01 (workspace, catalog, `apps/web` Worker and `wrangler.jsonc`, `crates/qj-doc` and `packages/doc-engine-wasm` skeletons, Go module skeletons), Plan 03 (`createApp()`, `spec/openapi.json` with `x-mcp`, `@quincejam/auth/client`, `@quincejam/auth/testing`, `@quincejam/protocol/{errors,constants,testing}`, `/internal/outbox`), Plan 04 (`@quincejam/protocol/frames`, `packages/protocol/json-schema/frames.schema.json`, `apps/rt`). Plan 02 is needed transitively (api tests and `pnpm dev` need Postgres).

Stubbed here, per contract 1.2:

- No unit test in this plan needs a running rt. Realtime client tests use `createMemoryTransportPair()` (Task 4); the CLI and loadgen tests run their own in-process fake servers.
- `crates/qj-cli/src/commands/selfhost.rs` is created by Task 13 with the declarations below and a body that prints `not implemented` and exits 2. Plan 07 fills it in.
- If `spec/openapi.json` or `packages/protocol/json-schema/frames.schema.json` is missing when a task needs it, stop and run the owner's generator (`pnpm --filter @quincejam/api gen`, `pnpm --filter @quincejam/protocol gen`). Never hand-write either file.

## Facts verified on 2026-12-25 that changed the design

Each was reproduced against the pinned version; the reproduction is the source of the rule.

| Fact | Consequence in this plan |
|---|---|
| progenitor 0.17.1 rejects OpenAPI 3.1 (`invalid version: 3.1.0`) and requires a unique `operationId` on every operation. | Task 1 derives a 3.0.3 subset. |
| `cargo progenitor` 0.17.1 panics on stable Rust (`Unstable("wrap_comments, normalize_doc_attributes")`): it needs a nightly rustfmt. | The Rust client is expanded by `progenitor::generate_api!` from the committed subset document. No generator binary is installed. |
| `loro = "=1.17.1"` resolves `loro-internal` 1.21.3, which fails to compile against it. `cargo update -p loro-internal --precise 1.17.1` fixes it. | Task 10 step 1 checks the lockfile. |
| `oapi-codegen/v2 v2.9.0`, `oapi-codegen/runtime v1.10.0` and `coder/websocket v1.8.17` each declare `go 1.26` in their `go.mod`. They were out of reach while the Go line was 1.25. | Contract 3.3 (D25) keeps the releases chosen then, and this plan uses exactly those: `oapi-codegen/v2 v2.8.2`, `runtime v1.8.0`, `coder/websocket v1.8.15`, `msgpack/v5 v5.4.1`. The Go line is now `go 1.26.12`, so the newer ones build too; raising them is a separate change. |
| openapi-python-client 0.30.0 needs Python 3.11 or later and emits clients that import `httpx2`, not `httpx`. With `--meta none` the output path is the package directory itself, and it leaves a `.ruff_cache` directory inside. | Task 8 pins `httpx2` and removes the cache. |
| tsdown 0.23.12 cannot bundle the declarations of a workspace package that is consumed as TypeScript source (`MISSING_EXPORT ... frames.d.ts`). With the sources inside the package it emits `dist/index.js`, `dist/index.d.ts`, `dist/realtime.js`, `dist/realtime.d.ts`. | The SDK inlines `@quincejam/protocol` by a generated verbatim copy under `sdks/ts/src/protocol/`. |
| `@hono/mcp` 0.4.2 lists `hono-rate-limiter` as a peer but imports it only in type declarations of its auth router. | Do not install it; the missing-peer warning is expected. |
| A stateless `StreamableHTTPTransport` answers `GET` with an open SSE stream. | `/mcp` accepts `POST` only. |
| loro-crdt 1.17.1 exports are byte-identical for the same peer id and operations, importing a duplicate update is a no-op, and an update whose predecessors are missing is reported as `pending`. | The loadgen corpus is generated deterministically, drift-checked, and each stream is replayed in order on a fresh board. |
| `tools/gen/gen-protocol.ts` is owned by Plan 04 (contract 1.3), although this plan's brief lists it. | This plan only consumes the JSON Schema. |

## Global Constraints

- Contract names are binding: package names, binding names, signatures, route paths, DTO names, script names and test ids are copied exactly. A name this plan had to invent is listed in a task's Produces block.
- pnpm 10.34.10, Node 22 (`>=22.18.0 <23`), Turborepo 2.11.17, Rust stable, Go 1.26.12 (`go 1.26.12` in `go.work` and in every `go.mod`, changed on 2026-12-25 after this plan was written, index D25). Where a task below says `go 1.25` or `go 1.25.0`, read `go 1.26.12`: no pinned dependency declares a newer Go, so `go get` and `go mod tidy` leave the line alone, and `packages/config/test/native.test.ts` pins it.
- All npm versions are `"catalog:"`. This plan appends two catalog entries and changes none: `tsdown: 0.23.12`, `"@cfworker/json-schema": 4.2.0`.
- `[workspace.dependencies]` entries appended by this plan: `chrono = { version = "0.4", default-features = false, features = ["serde"] }`, `uuid = { version = "1", features = ["serde", "v7"] }`, `anyhow = "1"`, `futures-util = "0.3"`, `serde_bytes = "0.11"`, `toml = "1"`, `httpmock = "0.9"`, `assert_cmd = "2"`, `predicates = "3"`.
- ESM only, TypeScript `strict`, extensionless relative imports, Biome formatting (2 spaces, double quotes, semicolons, trailing commas, width 100).
- Public JSON is snake_case and never contains `null`; a value that is not set is omitted.
- Zod constants are PascalCase with a `Schema` suffix; ids come from `uuidv7()`.
- "All generated output is committed; `tools/gen/check-drift.sh` fails CI on drift." Generated files are never edited by hand; a wrong output is fixed in the generator input or in `tools/gen`.
- "TypeScript owns transport types; `crates/qj-doc` owns the document schema and board-as-text."
- `loro` (Rust) and `loro-crdt` (JS) stay on 1.17.1 so encodings match.
- Wire constants used by every client: frame byte 0 `HELLO 0x01, UPDATE 0x02, SYNC 0x03, SYNC_REPLY 0x04, SNAPSHOT_REQ 0x05, SNAPSHOT 0x06, PRESENCE 0x10, JOIN 0x11, LEAVE 0x12, SIGNAL 0x20, ERROR 0x7f`; `PROTOCOL_VERSION = 1`; `MAX_FRAME_BYTES = 1_048_576`; `FRAMES_PER_SECOND = 120`; `DOC_CODEC = "loro-v1"`; `DOC_SCHEMA_VERSION = 0`; close codes 4401, 4410, 1008, 1009, 1011; tickets expire after 60 s.
- A realtime client connects to `ws_url` from the ticket response as given. It never builds a realtime URL.
- The web bundle contains no baked URLs: it reads `/.well-known/quincejam.json` at boot.
- Conventional Commits with the package as scope. No em dashes in code comments or docs.

## Review Focus

Inputs the spec implies but does not spell out, most likely first. Each has a pinning test in the task named.

1. A browser cannot read the body of a rejected WebSocket upgrade. The editor-limit rejection (HTTP 429) and an expired ticket (HTTP 401) both look like close code 1006 before `HELLO`. Expected: the client stops after 5 attempts that never reached `HELLO` and reports `connect_failed`; it does not retry forever. Task 5.
2. Tickets live 60 s. Expected: every connection attempt mints a new ticket; nothing caches one. Task 5 (TS), Task 14 (CLI), Task 15 (loadgen mints one per client just before dialing).
3. A token that is missing, expired or lacks a scope. Expected: the SDK helper, the CLI and an MCP tool surface the server's `code` and `message` and fail (CLI exit code 1, MCP `isError: true`); none prints an empty list or panics. Tasks 3, 12, 13.
4. A workspace with more boards than one page (default `limit` 50, maximum 100). Expected: `qj boards list` and every SDK example follow `next_cursor` until it is absent. Tasks 3, 6, 7, 13.
5. Document bytes that are not a valid v0 board: garbage, a newer `meta.schema`, note text containing quotes, newlines or non-ASCII, coordinates written by JavaScript as integers. Expected: validation returns messages, text round-trips exactly, nothing traps in wasm. Tasks 10, 11.

## File map

| Path | Responsibility | Task |
|---|---|---|
| `tools/gen/openapi-subset.ts` | 3.1 to 3.0.3 subset for Go, Rust, Python | 1 |
| `tools/gen/gen-sdks.sh`, `tools/gen/check-drift.sh` | Orchestration and drift gate | 2 |
| `sdks/ts/src/client/**` (generated), `src/qj-client.ts`, `src/index.ts` | REST client | 3 |
| `sdks/ts/src/protocol/**` (generated copy), `src/realtime/{transport,client,index}.ts` | Realtime client | 3, 4, 5 |
| `go/sdk/client.gen.go` (generated), `go/sdk/qj.go` | Go client | 6 |
| `crates/qj-sdk/openapi.v1.json` (generated), `src/lib.rs` | Rust client | 1, 7 |
| `sdks/python/quincejam/**` (generated), `pyproject.toml` | Python client | 8 |
| `tools/gen/gen-loro-fixtures.ts`, `go/loadgen/corpus/corpus.msgpack`, `crates/qj-doc/tests/fixtures/js-board.loro` | Loro fixtures written by loro-crdt | 9 |
| `crates/qj-doc/src/{lib,board,validate,text,wasm}.rs`, `spec/board-text.md`, `packages/doc-engine-wasm/**` | Board schema v0, board-as-text, wasm surface | 10, 11 |
| `apps/api/src/mcp/{index,tools}.ts`, `apps/api/test/mcp/**` | MCP server | 12 |
| `crates/qj-cli/src/**`, `crates/qj-cli/schema/frames.schema.json` (generated copy) | `qj` CLI | 13, 14 |
| `go/loadgen/*.go` | Load generator | 15 |
| `apps/web/index.html`, `vite.config.ts`, `src/app/**`, `e2e/**` | SPA | 16, 17 |

---

### Task 1: SDK subset document

**Files:**
- Create: `tools/gen/openapi-subset.ts`, `tools/gen/openapi-subset.test.ts`, `tools/gen/fixtures/openapi.fixture.json`, `tools/gen/vitest.config.ts`
- Modify: `tools/gen/package.json` (devDependencies `vitest`, `tsx`, `@quincejam/config`; script `"test": "vitest run"`)

**Interfaces:**
- Consumes: `nodeProject()` from `@quincejam/config/vitest/node`.
- Produces:
  ```ts
  export interface OpenApiDoc {
    openapi: string;
    paths: Record<string, Record<string, unknown>>;
    components?: { schemas?: Record<string, unknown> } & Record<string, unknown>;
    [key: string]: unknown;
  }
  export function toSdkSubset(doc: OpenApiDoc): OpenApiDoc;
  export function stableStringify(value: unknown): string; // keys sorted at every depth, 2 spaces, one trailing newline
  ```
  CLI form: `tsx tools/gen/openapi-subset.ts <input.json> <output.json>` writes `stableStringify(toSdkSubset(input))`.
- Fixture (also used by Task 12): an OpenAPI 3.1.0 document with paths `/healthz`, `/openapi.json`, `/mcp`, `/auth/sign-in/email` (no `operationId`, a body property `{ "type": ["string", "null"] }`, references `#/components/schemas/AuthOnly`), `/v1/capabilities`, `/v1/me`, `/v1/workspaces`, `/v1/boards` (GET `boardsList` with query `workspace_id`, `cursor`, `limit` 1 to 100 default 50; POST `boardsCreate`), `/v1/boards/{boardId}` (GET `boardsGet`, PATCH `boardsUpdate`, DELETE `boardsDelete` with 204), `/v1/boards/{boardId}/ticket` (POST `boardTicketCreate`). `operationId`, `tags` and `x-mcp` values are copied from contract 6.3. Schemas `Board`, `BoardList`, `CreateBoardRequest`, `UpdateBoardRequest`, `Ticket`, `TicketRequest`, `Me`, `Workspace`, `WorkspaceList`, `Capabilities`, `Healthz`, `Error`, `AuthOnly` use the field lists of contract 6.3; every error response references `Error`.

- [ ] **Step 1: Write the failing test** (`tools/gen/openapi-subset.test.ts`)

```ts
import { describe, expect, test } from "vitest";
import fixture from "./fixtures/openapi.fixture.json";
import { type OpenApiDoc, stableStringify, toSdkSubset } from "./openapi-subset";

const schemaDoc = (schema: unknown): OpenApiDoc => ({
  openapi: "3.1.0",
  info: { title: "t", version: "0" },
  paths: { "/v1/x": { get: { operationId: "xGet", responses: { 200: { description: "ok",
    content: { "application/json": { schema } } } } } } },
});
const out = (schema: unknown) =>
  (toSdkSubset(schemaDoc(schema)).paths["/v1/x"] as any).get.responses[200].content["application/json"].schema;

describe("toSdkSubset", () => {
  const sub = toSdkSubset(fixture as OpenApiDoc);
  test("is OpenAPI 3.0.3", () => expect(sub.openapi).toBe("3.0.3"));
  test("keeps /healthz and /v1 only", () => {
    expect(Object.keys(sub.paths).sort()).toEqual([
      "/healthz", "/v1/boards", "/v1/boards/{boardId}", "/v1/boards/{boardId}/ticket",
      "/v1/capabilities", "/v1/me", "/v1/workspaces",
    ]);
  });
  test("prunes schemas no kept path reaches", () => {
    expect(sub.components?.schemas?.AuthOnly).toBeUndefined();
    expect(sub.components?.schemas?.Board).toBeDefined();
  });
  test("keeps x-mcp", () =>
    expect((sub.paths["/v1/boards"] as any).get["x-mcp"]).toEqual({ tool: "boards_list", readOnly: true }));
  test("rewrites 3.1 idioms", () => {
    expect(out({ type: ["string", "null"] })).toEqual({ type: "string", nullable: true });
    expect(out({ anyOf: [{ type: "integer" }, { type: "null" }] })).toEqual({ type: "integer", nullable: true });
    expect(out({ const: "x" })).toEqual({ enum: ["x"] });
    expect(out({ type: "number", exclusiveMinimum: 0 })).toEqual({ type: "number", minimum: 0, exclusiveMinimum: true });
    expect(out({ type: "string", examples: ["a", "b"] })).toEqual({ type: "string", example: "a" });
  });
  test("rejects what 3.0 cannot express", () => {
    expect(() => out({ type: ["string", "number"] })).toThrow(/no OpenAPI 3.0 form/);
    expect(() => out({ oneOf: [{ oneOf: [{ type: "string" }] }] })).toThrow(/nested oneOf/);
  });
  test("rejects a kept operation without operationId", () => {
    const doc = schemaDoc({ type: "string" });
    delete (doc.paths["/v1/x"] as any).get.operationId;
    expect(() => toSdkSubset(doc)).toThrow(/operationId.*GET \/v1\/x/);
  });
  test("does not mutate its input", () => expect((fixture as OpenApiDoc).openapi).toBe("3.1.0"));
});

test("stableStringify sorts keys and ends with one newline", () =>
  expect(stableStringify({ b: 1, a: { d: 1, c: 2 } })).toBe('{\n  "a": {\n    "c": 2,\n    "d": 1\n  },\n  "b": 1\n}\n'));
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/gen test -- openapi-subset`
Expected: FAIL, `Cannot find module './openapi-subset'`.

- [ ] **Step 3: Implement `toSdkSubset` and `stableStringify`**

Rules, applied to a deep clone:
1. Keep a path when it equals `/healthz` or starts with `/v1/`. Everything else is dropped (`/auth/*`, `/openapi.json`, `/mcp`).
2. Set `openapi` to `"3.0.3"`; delete top-level `webhooks` and `jsonSchemaDialect`.
3. In every schema position: `type: [T, "null"]` becomes `type: T, nullable: true`; an `anyOf` or `oneOf` of exactly one schema plus `{ type: "null" }` becomes that schema with `nullable: true`; `const: v` becomes `enum: [v]`; `examples: [a, ...]` becomes `example: a`; numeric `exclusiveMinimum` or `exclusiveMaximum` becomes the 3.0 boolean pair; `$schema`, `$id`, `propertyNames`, `patternProperties`, `unevaluatedProperties`, `contentEncoding`, `contentMediaType` are deleted; siblings of `$ref` are deleted.
4. Throw `Error("openapi-subset: <json pointer>: <construct> has no OpenAPI 3.0 form")` for a `type` array with two or more non-null members and for `prefixItems`. Throw `"... nested oneOf"` for a `oneOf` directly inside a `oneOf` or `anyOf` (spec section 10, conservative subset).
5. Throw `"openapi-subset: missing operationId on <METHOD> <path>"` for a kept operation without one.
6. Drop `components.schemas` entries that no kept operation reaches through `$ref`, transitively.

- [ ] **Step 4: Run the test and see it pass**

Run: `pnpm --filter @quincejam/gen test -- openapi-subset`
Expected: PASS, 9 tests.

- [ ] **Step 5: Commit**

```bash
git add tools/gen/openapi-subset.ts tools/gen/openapi-subset.test.ts tools/gen/fixtures tools/gen/vitest.config.ts tools/gen/package.json pnpm-lock.yaml
git commit -m "feat(gen): derive the OpenAPI 3.0.3 SDK subset"
```

---

### Task 2: `gen-sdks.sh` and `check-drift.sh`

**Files:**
- Create: `tools/gen/gen-sdks.sh`, `tools/gen/check-drift.sh`, `tools/gen/check-drift.test.ts`
- Modify: `tools/gen/package.json` (script `"gen": "bash gen-sdks.sh"`)

**Interfaces:**
- Consumes: `toSdkSubset` CLI form (Task 1); root scripts `gen` and `gen:check` (Plan 01).
- Produces:
  - `bash tools/gen/gen-sdks.sh`. Environment `GEN_ONLY` is a comma-separated subset of the steps; default is all, in this order:

    | Step | Command (paths relative to the repo root; the script resolves the root from its own location) | Output |
    |---|---|---|
    | `subset` | `tsx tools/gen/openapi-subset.ts spec/openapi.json crates/qj-sdk/openapi.v1.json` | `crates/qj-sdk/openapi.v1.json` |
    | `ts` | copy `packages/protocol/src/{frames,errors,constants}.ts` to `sdks/ts/src/protocol/`, each prefixed with `// GENERATED copy of packages/protocol/src/<name>.ts by tools/gen/gen-sdks.sh. Do not edit.`; then `pnpm --filter @quincejam/sdk exec openapi-ts` | `sdks/ts/src/protocol/**`, `sdks/ts/src/client/**` |
    | `go` | `(cd go/sdk && go tool oapi-codegen -config oapi-codegen.yaml ../../crates/qj-sdk/openapi.v1.json)` | `go/sdk/client.gen.go` |
    | `rust` | `cargo check -p qj-sdk --locked` (the client is macro-expanded from the subset; this proves it expands) | none |
    | `python` | `rm -rf sdks/python/quincejam && uvx --from openapi-python-client==0.30.0 openapi-python-client generate --path crates/qj-sdk/openapi.v1.json --config sdks/python/openapi-python-client.yaml --meta none --output-path sdks/python/quincejam --overwrite && rm -rf sdks/python/quincejam/.ruff_cache` | `sdks/python/quincejam/**` |
    | `wire` | `cp packages/protocol/json-schema/frames.schema.json crates/qj-cli/schema/frames.schema.json` | `crates/qj-cli/schema/frames.schema.json` |
    | `fixtures` | `tsx tools/gen/gen-loro-fixtures.ts go/loadgen/corpus/corpus.msgpack crates/qj-doc/tests/fixtures/js-board.loro` | both files |

    `subset` always runs first when any of `go`, `rust`, `python` is selected. Exit codes: 0 success; 2 unknown step (`gen-sdks: unknown step: <name>`); 3 a required tool is missing (`gen-sdks: missing tool: <name>`), checked before any step runs: `pnpm` always, `go` for `go`, `cargo` for `rust`, `uv` for `python`. `set -euo pipefail`. The `ts` step fails with `gen-sdks: protocol sources gained an import the SDK cannot vendor: <specifier>` when a copied file imports anything other than `msgpackr`, `zod`, `./errors` or `./constants`.
  - `bash tools/gen/check-drift.sh [path ...]`. Works on the git repository that contains the current directory. Default paths: `spec/openapi.json`, `packages/entitlements/src/types.ts`, `packages/db/src/seed.ts`, `packages/protocol/json-schema`, `sdks/ts/src/client`, `sdks/ts/src/protocol`, `go/sdk/client.gen.go`, `crates/qj-sdk/openapi.v1.json`, `sdks/python/quincejam`, `crates/qj-cli/schema`, `go/loadgen/corpus`, `crates/qj-doc/tests/fixtures`, `packages/doc-engine-wasm/pkg`. A path drifts when `git diff --name-only -- <path>` or `git ls-files --others --exclude-standard -- <path>` prints anything. Clean: stdout `check-drift: clean (<N> paths)`, exit 0. Drift: one `DRIFT: <file>` line per file on stderr, then `Run pnpm gen and commit the result.`, exit 1.

- [ ] **Step 1: Write the failing test** (`tools/gen/check-drift.test.ts`)

```ts
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, expect, test } from "vitest";

const script = resolve(import.meta.dirname, "check-drift.sh");
let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
const run = (...paths: string[]) => spawnSync("bash", [script, ...paths], { cwd: repo, encoding: "utf8" });

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "qj-drift-"));
  git("init", "-q");
  git("config", "user.email", "t@example.test");
  git("config", "user.name", "t");
  mkdirSync(join(repo, "gen"));
  writeFileSync(join(repo, "gen/a.txt"), "one\n");
  writeFileSync(join(repo, "other.txt"), "one\n");
  git("add", ".");
  git("commit", "-qm", "init");
});

test("clean tree exits 0", () => {
  const r = run("gen");
  expect(r.status).toBe(0);
  expect(r.stdout).toContain("check-drift: clean (1 paths)");
});
test("a modified generated file is drift", () => {
  writeFileSync(join(repo, "gen/a.txt"), "two\n");
  const r = run("gen");
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("DRIFT: gen/a.txt");
  expect(r.stderr).toContain("Run pnpm gen and commit the result.");
});
test("a new untracked generated file is drift", () => {
  writeFileSync(join(repo, "gen/new.txt"), "x\n");
  expect(run("gen").stderr).toContain("DRIFT: gen/new.txt");
});
test("changes outside the watched paths are ignored", () => {
  writeFileSync(join(repo, "other.txt"), "two\n");
  expect(run("gen").status).toBe(0);
});
test("gen-sdks rejects an unknown step", () => {
  const r = spawnSync("bash", [resolve(import.meta.dirname, "gen-sdks.sh")], {
    env: { ...process.env, GEN_ONLY: "bogus" }, encoding: "utf8",
  });
  expect(r.status).toBe(2);
  expect(r.stderr).toContain("gen-sdks: unknown step: bogus");
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/gen test -- check-drift`
Expected: FAIL, bash reports `No such file or directory` for both scripts.

- [ ] **Step 3: Write both scripts to the Produces block above**

- [ ] **Step 4: Run the tests and the first real step**

Run: `pnpm --filter @quincejam/gen test -- check-drift`
Expected: PASS, 5 tests.

Run: `GEN_ONLY=subset bash tools/gen/gen-sdks.sh && head -c 400 crates/qj-sdk/openapi.v1.json`
Expected: the file exists and contains `"openapi": "3.0.3"`. If this step throws, the fix belongs in `tools/gen/openapi-subset.ts` (a new rewrite rule with a test in Task 1), never in `spec/openapi.json`.

- [ ] **Step 5: Commit**

```bash
git add tools/gen/gen-sdks.sh tools/gen/check-drift.sh tools/gen/check-drift.test.ts tools/gen/package.json crates/qj-sdk/openapi.v1.json
git commit -m "feat(gen): gen-sdks orchestration and drift check"
```

---

### Task 3: TypeScript SDK, REST client

**Files:**
- Create: `sdks/ts/openapi-ts.config.ts`, `sdks/ts/tsdown.config.ts`, `sdks/ts/biome.json`, `sdks/ts/vitest.config.ts`, `sdks/ts/src/index.ts`, `sdks/ts/src/qj-client.ts`, `sdks/ts/src/qj-client.test.ts`, `sdks/ts/examples/list-boards.ts`, `sdks/ts/.gitignore` (`dist`)
- Generated: `sdks/ts/src/client/**`, `sdks/ts/src/protocol/{frames,errors,constants}.ts`
- Modify: `sdks/ts/package.json`, `pnpm-workspace.yaml` (catalog `tsdown: 0.23.12`)

**Interfaces:**
- Consumes: `GEN_ONLY=ts bash tools/gen/gen-sdks.sh` (Task 2). `@hey-api/openapi-ts` 0.99.0 writes `src/client/{index.ts,sdk.gen.ts,types.gen.ts,client.gen.ts}` plus `src/client/client/` and `src/client/core/`; one exported function per operation, named by `operationId` (`boardsList`, `boardsCreate`, `boardTicketCreate`, `meGet`, `shareLinksResolve`, `adminBoardStats`); `createClient` and `createConfig` are exported from `./client/client`; the fetch client calls `fetch` with a single `Request`.
- Produces (`@quincejam/sdk`):
  ```ts
  export * from "./client";                      // generated functions and DTO types
  export type { Client } from "./client/client";
  export interface QjClientOptions {
    apiUrl: string;                              // PUBLIC_API_URL, no trailing slash
    token?: string | (() => string | undefined); // API key or session token, sent as Authorization: Bearer
    fetch?: typeof fetch;
    credentials?: RequestCredentials;            // "include" in the SPA
  }
  export function createQjClient(opts: QjClientOptions): Client;
  export class QjApiError extends Error {
    readonly code: string; readonly status: number; readonly body: ErrorBody; readonly requestId: string | null;
  }
  /** Resolves with data, or throws QjApiError built from the error body (code "INTERNAL" when the body is not an ErrorBody). */
  export function unwrap<T>(call: Promise<{ data?: T; error?: unknown; response: Response }>): Promise<T>;
  /** Calls page(undefined), then page(next_cursor) until next_cursor is absent. */
  export function listAll<T>(page: (cursor?: string) => Promise<{ items: T[]; next_cursor?: string }>): Promise<T[]>;
  ```
  `package.json`: `"exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" }, "./realtime": { "types": "./dist/realtime.d.ts", "import": "./dist/realtime.js" } }`, `"files": ["dist"]`, scripts `build: tsdown`, `dev: tsdown --watch`, `check: tsc --noEmit`, `test: vitest run`, `lint: biome check .`; dependencies `msgpackr`, `zod`, `uuidv7`; devDependencies `@hey-api/openapi-ts`, `tsdown`, `tsx`, `typescript`, `vitest`, `@quincejam/config`, `@quincejam/protocol` (`workspace:*`, the copy source).

- [ ] **Step 1: Write the configs and generate**

`sdks/ts/openapi-ts.config.ts`:
```ts
import { defineConfig } from "@hey-api/openapi-ts";

export default defineConfig({
  input: "../../spec/openapi.json",
  output: { path: "src/client" },
  plugins: ["@hey-api/client-fetch", "@hey-api/typescript", "@hey-api/sdk"],
});
```
`sdks/ts/tsdown.config.ts`: `defineConfig({ entry: { index: "src/index.ts", realtime: "src/realtime/index.ts" }, format: ["esm"], platform: "neutral", dts: true })`.
`sdks/ts/biome.json`: `{ "extends": "//", "files": { "includes": ["**", "!src/client", "!src/protocol", "!dist"] } }`.

Run: `pnpm install && GEN_ONLY=ts bash tools/gen/gen-sdks.sh`
Expected: `sdks/ts/src/client/sdk.gen.ts` contains `export const boardsList`.

- [ ] **Step 2: Write the failing test** (`sdks/ts/src/qj-client.test.ts`)

```ts
import { expect, test } from "vitest";
import { QjApiError, boardsCreate, boardsList, createQjClient, listAll, unwrap } from "./index";

const KEY = `qj_test_abcdefgh_${"0".repeat(64)}`;
const BOARD = { id: "0198c0de-0000-7000-8000-000000000001", workspace_id: "0198c0de-0000-7000-8000-000000000002",
  title: "Roadmap", slug: "roadmap", visibility: "private", room_mode: "hosted", doc_codec: "loro-v1",
  doc_schema_version: 0, snapshot_seq: 0, size_bytes: 0, created_by: "0198c0de-0000-7000-8000-000000000003",
  created_at: "2026-12-25T00:00:00.000Z", updated_at: "2026-12-25T00:00:00.000Z" };
const sdkWith = (respond: (req: Request) => Response, calls: Request[] = []) =>
  createQjClient({ apiUrl: "http://api.test", token: KEY,
    fetch: (async (req: Request) => { calls.push(req); return respond(req); }) as typeof fetch });

test("boardsList sends the bearer token and a request id and parses items", async () => {
  const calls: Request[] = [];
  const sdk = sdkWith(() => Response.json({ items: [BOARD] }), calls);
  const page = await unwrap(boardsList({ client: sdk, query: { limit: 50 } }));
  expect(page.items[0]?.title).toBe("Roadmap");
  expect(calls[0]?.url).toBe("http://api.test/v1/boards?limit=50");
  expect(calls[0]?.headers.get("Authorization")).toBe(`Bearer ${KEY}`);
  expect(calls[0]?.headers.get("X-QJ-Request-Id")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/);
});

test("unwrap throws QjApiError carrying the entitlement fields", async () => {
  const sdk = sdkWith(() => Response.json({ code: "ENTITLEMENT_EXCEEDED", message: "Board limit reached",
    feature_key: "boards.max_per_workspace", current: 3, limit: 3 }, { status: 429 }));
  const err = await unwrap(boardsCreate({ client: sdk, body: { title: "x" } })).catch((e) => e);
  expect(err).toBeInstanceOf(QjApiError);
  expect(err).toMatchObject({ status: 429, code: "ENTITLEMENT_EXCEEDED",
    body: { feature_key: "boards.max_per_workspace", current: 3, limit: 3 } });
});

test("unwrap maps a non-JSON failure to INTERNAL", async () => {
  const sdk = sdkWith(() => new Response("bad gateway", { status: 502 }));
  await expect(unwrap(boardsList({ client: sdk }))).rejects.toMatchObject({ status: 502, code: "INTERNAL" });
});

test("listAll follows next_cursor until it is absent", async () => {
  const cursors: (string | undefined)[] = [];
  const items = await listAll(async (cursor) => {
    cursors.push(cursor);
    return cursor ? { items: [3] } : { items: [1, 2], next_cursor: "c1" };
  });
  expect(items).toEqual([1, 2, 3]);
  expect(cursors).toEqual([undefined, "c1"]);
});
```

- [ ] **Step 3: Run it and see it fail**

Run: `pnpm --filter @quincejam/sdk test -- qj-client`
Expected: FAIL, `createQjClient` is not exported.

- [ ] **Step 4: Implement `createQjClient`, `QjApiError`, `unwrap`, `listAll`**

`createQjClient` returns `createClient(createConfig({ baseUrl: opts.apiUrl, fetch: opts.fetch, credentials: opts.credentials }))` with one request interceptor (`client.interceptors.request.use`) that sets `Authorization: Bearer <token>` when the token resolves to a non-empty string, and sets `X-QJ-Request-Id` to `uuidv7()` when the header is absent. Headers are set in the interceptor, not through the `auth` option, so they do not depend on security metadata in the spec. `QjApiError.requestId` is the response's `X-QJ-Request-Id` header. `ErrorBody` comes from `./protocol/errors`.

- [ ] **Step 5: Write `examples/list-boards.ts`**

Reads `QJ_API_URL` and `QJ_TOKEN`, calls `listAll((cursor) => unwrap(boardsList({ client, query: { limit: 100, cursor } })))`, prints one `<id>\t<title>` line per board, exits 0. On `QjApiError` prints `error: <code>: <message>` to stderr and exits 1.

- [ ] **Step 6: Run tests, typecheck and build**

Run: `pnpm --filter @quincejam/sdk test -- qj-client && pnpm --filter @quincejam/sdk check`
Expected: PASS, 4 tests; `tsc` prints nothing.

The build is verified in Task 5, after `src/realtime/index.ts` exists.

- [ ] **Step 7: Commit**

```bash
git add sdks/ts pnpm-workspace.yaml pnpm-lock.yaml
git commit -m "feat(sdk): generated REST client with createQjClient, unwrap and listAll"
```

---

### Task 4: Realtime transports

**Files:**
- Create: `sdks/ts/src/realtime/transport.ts`, `sdks/ts/src/realtime/transport.test.ts`

**Interfaces:**
- Consumes: `QjError` from `../protocol/errors`.
- Produces (contract 5.14, exact):
  ```ts
  export interface Transport {
    send(bytes: Uint8Array): void;
    onMessage: ((bytes: Uint8Array) => void) | null;
    close(code?: number, reason?: string): void;
    onOpen: (() => void) | null;
    onClose: ((event: { code: number; reason: string }) => void) | null;
  }
  export function createWebSocketTransport(url: string, opts?: { WebSocket?: typeof WebSocket }): Transport;
  export function createWebRtcTransport(): Transport;                        // throws QjError("NOT_IMPLEMENTED")
  export function createBroadcastChannelTransport(name: string): Transport;  // throws QjError("NOT_IMPLEMENTED")
  export function createMemoryTransportPair(): [Transport, Transport];
  export const KEEPALIVE_MS = 30_000;
  ```
  Semantics. Memory pair: each side's `onOpen` fires once from a `setTimeout(0)` after creation; `a.send(x)` delivers a copy of `x` to `b.onMessage` on a microtask, in order; `close(code = 1000, reason = "")` on either side calls both `onClose` handlers once with that code and reason; `send` after close does nothing. WebSocket transport: `binaryType = "arraybuffer"`; a binary message is delivered as `Uint8Array`; text messages are never delivered; while open it sends the text `ping` every `KEEPALIVE_MS` (the Durable Object answers `pong` without waking); `send` while the socket is not open does nothing; `onClose` receives the socket's `code` and `reason`.

- [ ] **Step 1: Write the failing test** (`transport.test.ts`)

```ts
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { KEEPALIVE_MS, createBroadcastChannelTransport, createMemoryTransportPair,
  createWebRtcTransport, createWebSocketTransport } from "./transport";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

class FakeSocket {
  static last: FakeSocket;
  binaryType = "blob"; readyState = 0; sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  constructor(public url: string) { FakeSocket.last = this; }
  send(data: unknown) { this.sent.push(data); }
  close(code = 1000, reason = "") { this.readyState = 3; this.onclose?.({ code, reason }); }
  open() { this.readyState = 1; this.onopen?.(); }
}

test("memory pair opens, delivers in order and closes both sides once", async () => {
  const [a, b] = createMemoryTransportPair();
  const got: number[] = []; const closes: number[] = []; let opened = 0;
  a.onOpen = () => opened++; b.onOpen = () => opened++;
  b.onMessage = (bytes) => got.push(bytes[0] ?? -1);
  a.onClose = (e) => closes.push(e.code); b.onClose = (e) => closes.push(e.code);
  await vi.advanceTimersByTimeAsync(0);
  expect(opened).toBe(2);
  a.send(new Uint8Array([1])); a.send(new Uint8Array([2]));
  await vi.advanceTimersByTimeAsync(0);
  expect(got).toEqual([1, 2]);
  b.close(4401, "revoked"); a.close();
  expect(closes).toEqual([4401, 4401]);
  a.send(new Uint8Array([3]));
  await vi.advanceTimersByTimeAsync(0);
  expect(got).toEqual([1, 2]);
});

test("websocket transport is binary, keeps alive and hides text frames", async () => {
  const t = createWebSocketTransport("ws://rt.test/v1/boards/b/ws?ticket=t", { WebSocket: FakeSocket as never });
  const got: Uint8Array[] = []; const closes: unknown[] = [];
  t.onMessage = (b) => got.push(b); t.onClose = (e) => closes.push(e);
  const ws = FakeSocket.last;
  expect(ws.url).toBe("ws://rt.test/v1/boards/b/ws?ticket=t");
  expect(ws.binaryType).toBe("arraybuffer");
  t.send(new Uint8Array([9]));
  expect(ws.sent).toEqual([]);                       // not open yet
  ws.open();
  ws.onmessage?.({ data: "pong" });
  ws.onmessage?.({ data: new Uint8Array([2, 7]).buffer });
  expect(got).toEqual([new Uint8Array([2, 7])]);
  await vi.advanceTimersByTimeAsync(KEEPALIVE_MS);
  expect(ws.sent).toEqual(["ping"]);
  ws.close(1009, "too large");
  expect(closes).toEqual([{ code: 1009, reason: "too large" }]);
  await vi.advanceTimersByTimeAsync(KEEPALIVE_MS * 2);
  expect(ws.sent).toEqual(["ping"]);                 // keepalive stopped
});

test("WebRTC and BroadcastChannel transports are stubs", () => {
  for (const make of [() => createWebRtcTransport(), () => createBroadcastChannelTransport("room")]) {
    expect(make).toThrowError(expect.objectContaining({ code: "NOT_IMPLEMENTED", status: 501 }));
  }
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/sdk test -- transport`
Expected: FAIL, `Cannot find module './transport'`.

- [ ] **Step 3: Implement the four factories in `transport.ts`**

- [ ] **Step 4: Run the test and see it pass**

Run: `pnpm --filter @quincejam/sdk test -- transport`
Expected: PASS, 3 tests.

- [ ] **Step 5: Commit**

```bash
git add sdks/ts/src/realtime/transport.ts sdks/ts/src/realtime/transport.test.ts
git commit -m "feat(sdk): realtime Transport with WebSocket and memory implementations"
```

---

### Task 5: Realtime board client

**Files:**
- Create: `sdks/ts/src/realtime/client.ts`, `sdks/ts/src/realtime/client.test.ts`, `sdks/ts/src/realtime/index.ts`

**Interfaces:**
- Consumes: `Transport`, `createWebSocketTransport`, `createMemoryTransportPair` (Task 4); from `../protocol/frames`: `Frame`, `Peer`, `frame`, `decodeFrame`; from `../protocol/errors`: `ErrorBody`, `QjError`; from `../protocol/constants`: `MAX_FRAME_BYTES`, `PROTOCOL_VERSION`.
- Produces (`@quincejam/sdk/realtime`):
  ```ts
  export interface RealtimeClientOptions {              // contract 5.14, exact
    getTicket: () => Promise<{ ticket: string; ws_url: string }>;
    transport?: (url: string) => Transport;
  }
  export type RealtimeStatus = "connecting" | "open" | "reconnecting" | "closed";
  export type HelloFrame = Extract<Frame, { t: "hello" }>;
  export interface RealtimeEvents {
    status: (status: RealtimeStatus) => void;
    hello: (hello: HelloFrame) => void;
    update: (bytes: Uint8Array, kind: "update" | "syncReply" | "snapshot") => void;  // never called with empty bytes
    synced: () => void;                                  // after every SYNC_REPLY or SNAPSHOT, empty or not
    presence: (cid: string, data: unknown) => void;
    join: (peer: Peer) => void;
    leave: (cid: string) => void;
    error: (error: ErrorBody, fatal: boolean) => void;
    close: (event: { code: number; reason: string; willReconnect: boolean }) => void;
  }
  export interface RealtimeClient {
    readonly status: RealtimeStatus;
    readonly hello: HelloFrame | null;                   // HELLO of the current connection
    readonly peers: ReadonlyMap<string, Peer>;           // by cid, without this client
    sendUpdate(bytes: Uint8Array): boolean;              // false and nothing sent unless status is "open"
    sync(vv: Uint8Array): boolean;
    requestSnapshot(): boolean;
    setPresence(data: unknown): boolean;
    on<E extends keyof RealtimeEvents>(event: E, listener: RealtimeEvents[E]): () => void;
    close(): void;                                       // code 1000, no reconnect
  }
  export function connectBoard(opts: RealtimeClientOptions): RealtimeClient;
  export const RECONNECT_BASE_MS = 250;
  export const RECONNECT_MAX_MS = 10_000;
  export const MAX_CONNECT_FAILURES = 5;
  export const REVOKED_RETRY_MIN_MS = 1_000;
  export const NO_RECONNECT_CODES = [1000, 1008, 1009, 4410] as const;      // 4401 is not final: spec/ws-protocol.md section 7
  ```
  `index.ts` re-exports this file, `./transport`, and from the vendored protocol: `FRAME`, `frame`, `encodeFrame`, `decodeFrame`, `Frame`, `Peer`, `QjError`, `ErrorBody`, `WS_CLOSE`, `MAX_FRAME_BYTES`, `PROTOCOL_VERSION`, `FRAMES_PER_SECOND`, `DOC_CODEC`, `DOC_SCHEMA_VERSION`.

  Rules the tests pin:
  - The client never sends `SYNC` on its own. The consumer answers every `hello` event with `sync(vv)` and resends what the server lacks. This is the local-first resend of spec 8.2.
  - `status` becomes `open` only when a `HELLO` with `v === PROTOCOL_VERSION` is decoded. Another version emits `error({ code: "BAD_FRAME", message: "unsupported protocol version <v>" }, true)`, closes the transport with 1002 and ends in `closed`.
  - `sendUpdate` throws `QjError("PAYLOAD_TOO_LARGE")` when `bytes.length + 1 > MAX_FRAME_BYTES`, open or not.
  - A frame that `decodeFrame` rejects emits `error({ code: "BAD_FRAME", ... }, false)`; the connection stays up.
  - One `getTicket()` call per connection attempt.
  - After a close whose code is not in `NO_RECONNECT_CODES`: status `reconnecting`, wait `min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** attempt) * (0.5 + Math.random() / 2)`, try again. `attempt` resets to 0 on `HELLO`.
  - Close 4401 is not in `NO_RECONNECT_CODES` (`spec/ws-protocol.md` section 7: `REVOKED` is not final; the board closes every socket when it is deleted, archived or hidden, also those of users who keep access). After a 4401 close, and after any attempt that ended before `HELLO`, the wait is `Math.max(REVOKED_RETRY_MIN_MS, <the wait above>)`: a ticket issued in the second of the close is refused, and a browser sees that refusal only as a failed connection. The new ticket may carry a lower role; the consumer reads it from the next `hello`. After 4401 the client is final only through the two rules below.
  - `MAX_CONNECT_FAILURES` consecutive attempts that end before `HELLO` (transport closed, or `getTicket` rejected) end in `closed` with `close({ code: 1006, reason: "connect_failed", willReconnect: false })`.
  - `getTicket` rejecting with a numeric `status` of 401, 403 or 404 ends immediately in `closed` with `close({ code: 4401, reason: <error.code or "UNAUTHENTICATED">, willReconnect: false })`.

- [ ] **Step 1: Write the failing test** (`client.test.ts`)

```ts
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { frame } from "../protocol/frames";
import { MAX_CONNECT_FAILURES, connectBoard } from "./client";
import { type Transport, createMemoryTransportPair } from "./transport";

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(Math, "random").mockReturnValue(1); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const PEER = { cid: "c-other", uid: "u2", role: "editor" as const, anon: false };
const hello = (over: object = {}) => frame.hello({ seq: 0, vv: new Uint8Array(), codec: "loro-v1",
  peers: [PEER, { cid: "c-self", uid: "u1", role: "editor", anon: false }], cid: "c-self", role: "editor",
  mode: "hosted", ...over });

function harness(opts: { ticket?: () => Promise<{ ticket: string; ws_url: string }> } = {}) {
  const servers: Transport[] = []; const received: Uint8Array[] = [];
  const getTicket = vi.fn(opts.ticket ?? (async () => ({ ticket: "t", ws_url: "ws://rt.test/x?ticket=t" })));
  const client = connectBoard({ getTicket, transport: () => {
    const [c, s] = createMemoryTransportPair();
    s.onMessage = (b) => received.push(b);
    servers.push(s);
    return c;
  } });
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  return { client, servers, received, getTicket, tick, server: () => servers[servers.length - 1] as Transport };
}

test("opens on HELLO and tracks peers", async () => {
  const h = harness(); const joined: string[] = [];
  h.client.on("join", (p) => joined.push(p.cid));
  await h.tick(); expect(h.client.status).toBe("connecting");
  h.server().send(hello()); await h.tick();
  expect(h.client.status).toBe("open");
  expect([...h.client.peers.keys()]).toEqual(["c-other"]);
  h.server().send(frame.join({ cid: "c3", uid: "u3", role: "viewer", anon: true })); await h.tick();
  h.server().send(frame.leave("c-other")); await h.tick();
  expect([...h.client.peers.keys()]).toEqual(["c3"]); expect(joined).toEqual(["c3"]);
});

test("frames go out with the contract type bytes", async () => {
  const h = harness(); await h.tick();
  expect(h.client.sendUpdate(new Uint8Array([7]))).toBe(false);          // not open yet
  h.server().send(hello()); await h.tick();
  h.client.sendUpdate(new Uint8Array([7, 8])); h.client.sync(new Uint8Array([1])); h.client.requestSnapshot();
  await h.tick();
  expect(h.received.map((b) => [...b])).toEqual([[0x02, 7, 8], [0x03, 1], [0x05]]);
});

test("an UPDATE frame may be exactly 1 MiB and no larger", async () => {
  const h = harness(); await h.tick(); h.server().send(hello()); await h.tick();
  expect(h.client.sendUpdate(new Uint8Array(1_048_575))).toBe(true);
  expect(() => h.client.sendUpdate(new Uint8Array(1_048_576)))
    .toThrowError(expect.objectContaining({ code: "PAYLOAD_TOO_LARGE" }));
});

test("update, syncReply and snapshot arrive as update events; an empty reply only syncs", async () => {
  const h = harness(); const kinds: string[] = []; let synced = 0;
  h.client.on("update", (_b, kind) => kinds.push(kind)); h.client.on("synced", () => synced++);
  await h.tick(); h.server().send(hello()); await h.tick();
  h.server().send(frame.update(new Uint8Array([1]))); h.server().send(frame.syncReply(new Uint8Array()));
  h.server().send(frame.snapshot(new Uint8Array([2]))); await h.tick();
  expect(kinds).toEqual(["update", "snapshot"]); expect(synced).toBe(2);
});

test("a dropped connection reconnects with a new ticket", async () => {
  const h = harness(); await h.tick(); h.server().send(hello()); await h.tick();
  h.server().close(1011, "internal"); await h.tick();
  expect(h.client.status).toBe("reconnecting");
  await h.tick(250); h.server().send(hello()); await h.tick();
  expect(h.client.status).toBe("open"); expect(h.getTicket).toHaveBeenCalledTimes(2);
});

test.each([4410, 1008, 1009])("close %i is final", async (code) => {
  const h = harness(); const closes: unknown[] = []; h.client.on("close", (e) => closes.push(e));
  await h.tick(); h.server().send(hello()); await h.tick();
  h.server().close(code, "bye"); await h.tick(60_000);
  expect(h.client.status).toBe("closed"); expect(h.getTicket).toHaveBeenCalledTimes(1);
  expect(closes).toEqual([{ code, reason: "bye", willReconnect: false }]);
});

test("close 4401 is not final: a new ticket after at least one second", async () => {
  const h = harness(); const closes: unknown[] = []; h.client.on("close", (e) => closes.push(e));
  await h.tick(); h.server().send(hello()); await h.tick();
  h.server().close(4401, "revoked"); await h.tick(999);
  expect(h.client.status).toBe("reconnecting"); expect(h.getTicket).toHaveBeenCalledTimes(1);
  await h.tick(1); expect(h.getTicket).toHaveBeenCalledTimes(2);
  h.server().close(1006, ""); await h.tick(999);                         // the upgrade was refused: same minimum wait
  expect(h.getTicket).toHaveBeenCalledTimes(2);
  await h.tick(1); h.server().send(hello({ role: "viewer" })); await h.tick();
  expect(h.client.status).toBe("open"); expect(h.getTicket).toHaveBeenCalledTimes(3);
  expect(h.client.hello?.role).toBe("viewer");
  expect(closes[0]).toEqual({ code: 4401, reason: "revoked", willReconnect: true });
});

test("after 4401, a refused ticket is final", async () => {
  let calls = 0;
  const h = harness({ ticket: async () => {
    if (calls++ > 0) throw Object.assign(new Error("gone"), { status: 404, code: "NOT_FOUND" });
    return { ticket: "t", ws_url: "ws://rt.test/x?ticket=t" };
  } });
  const closes: unknown[] = []; h.client.on("close", (e) => closes.push(e));
  await h.tick(); h.server().send(hello()); await h.tick();
  h.server().close(4401, "revoked"); await h.tick(60_000);
  expect(h.client.status).toBe("closed"); expect(h.getTicket).toHaveBeenCalledTimes(2);
  expect(closes).toEqual([{ code: 4401, reason: "revoked", willReconnect: true },
    { code: 4401, reason: "NOT_FOUND", willReconnect: false }]);
});

test("gives up after 5 attempts that never reach HELLO", async () => {
  const h = harness(); const closes: unknown[] = []; h.client.on("close", (e) => closes.push(e));
  for (let i = 0; i < MAX_CONNECT_FAILURES; i++) { await h.tick(); h.server().close(1006, ""); await h.tick(10_000); }
  expect(h.client.status).toBe("closed"); expect(h.getTicket).toHaveBeenCalledTimes(5);
  expect(closes.at(-1)).toEqual({ code: 1006, reason: "connect_failed", willReconnect: false });
});

test("a 403 from getTicket is final", async () => {
  const h = harness({ ticket: async () => { throw Object.assign(new Error("no"), { status: 403, code: "FORBIDDEN" }); } });
  const closes: unknown[] = []; h.client.on("close", (e) => closes.push(e)); await h.tick(60_000);
  expect(h.getTicket).toHaveBeenCalledTimes(1);
  expect(closes).toEqual([{ code: 4401, reason: "FORBIDDEN", willReconnect: false }]);
});

test("an unsupported protocol version is fatal; a bad frame is not", async () => {
  const h = harness(); const errors: [string, boolean][] = [];
  h.client.on("error", (e, fatal) => errors.push([e.code, fatal]));
  await h.tick(); h.server().send(hello()); await h.tick();
  h.server().send(new Uint8Array([0x55])); await h.tick();
  expect(h.client.status).toBe("open");
  const bad = hello(); bad[1] = 2; h.server().send(bad); await h.tick();
  expect(errors).toEqual([["BAD_FRAME", false], ["BAD_FRAME", true]]);
  expect(h.client.status).toBe("closed");
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/sdk test -- realtime/client`
Expected: FAIL, `Cannot find module './client'`.

- [ ] **Step 3: Implement `connectBoard` and `index.ts` to the Produces block**

- [ ] **Step 4: Run all SDK tests and build**

Run: `pnpm --filter @quincejam/sdk test && pnpm --filter @quincejam/sdk build && ls sdks/ts/dist`
Expected: PASS; `dist` lists `index.d.ts index.js realtime.d.ts realtime.js`. `grep -c "@quincejam/protocol" sdks/ts/dist/*.js` prints `0` for each file.

- [ ] **Step 5: Commit**

```bash
git add sdks/ts/src/realtime
git commit -m "feat(sdk): realtime board client with reconnect and frame limits"
```

---

### Task 6: Go SDK

**Files:**
- Create: `go/sdk/oapi-codegen.yaml`, `go/sdk/qj.go`, `go/sdk/qj_test.go`, `go/sdk/examples/list-boards/main.go`
- Generated: `go/sdk/client.gen.go`
- Modify: `go/sdk/go.mod`, `go/sdk/go.sum`, `go.work` (only its `go` line, rewritten by `go get` in Step 1); delete the Plan 01 placeholder `.go` file

**Interfaces:**
- Consumes: `crates/qj-sdk/openapi.v1.json` (Task 2). Generated names (oapi-codegen v2.8.2, package `sdk`): `NewClientWithResponses(server string, opts ...ClientOption)`, `WithRequestEditorFn`, `BoardsListWithResponse(ctx, *BoardsListParams)` with `resp.JSON200 *BoardList`, `BoardsListParams{WorkspaceId *openapi_types.UUID; Cursor *string; Limit *int}`, `BoardList{Items []Board; NextCursor *string}`, `BoardsCreateWithResponse` (`resp.JSON201 *Board`), `BoardsDeleteWithResponse` (204, no body), `BoardTicketCreateWithResponse` (`resp.JSON201 *Ticket`). The api answers 201 for creates and for the POSTs that mint something (tickets, TURN credentials, webhook ping; contract 6.1), so the success field of those calls is `JSON201` and `JSON200` does not exist on them.
- Produces:
  ```go
  // New returns a client that sends Authorization: Bearer <token> and a fresh UUIDv7 X-QJ-Request-Id on every request.
  func New(apiURL, token string, opts ...ClientOption) (*ClientWithResponses, error)
  type APIError struct {
      Status     int
      Code       string
      Message    string
      FeatureKey string
      Current    float64
      Limit      float64
  }
  func (e *APIError) Error() string                           // "<code>: <message> (HTTP <status>)"
  func ErrorFromResponse(status int, body []byte) *APIError  // code "INTERNAL" when the body is not an error body
  // ListAllBoards pages with limit 100 until next_cursor is absent.
  func ListAllBoards(ctx context.Context, c *ClientWithResponses, workspaceID *openapi_types.UUID) ([]Board, error)
  ```
  `go.mod`: `module github.com/GeorgeIpsum/QuinceJam/go/sdk`, `go 1.26.12`, `tool github.com/oapi-codegen/oapi-codegen/v2/cmd/oapi-codegen` at v2.8.2, `require github.com/oapi-codegen/runtime v1.8.0`. `oapi-codegen.yaml`: `package: sdk`, `output: client.gen.go`, `generate: { models: true, client: true }`.

- [ ] **Step 1: Pin the tool, write the config, generate**

Run: `cd go/sdk && go get -tool github.com/oapi-codegen/oapi-codegen/v2/cmd/oapi-codegen@v2.8.2 && go get github.com/oapi-codegen/runtime@v1.8.0 && cd ../.. && GEN_ONLY=go bash tools/gen/gen-sdks.sh && grep -n "^go " go/sdk/go.mod`
Expected: `client.gen.go` exists; the last line is `go 1.26.12`, unchanged. `oapi-codegen/v2 v2.8.2` declares `go 1.25.0`, which is below the line of `go/sdk/go.mod` and of the root `go.work`, so `go get -tool` rewrites neither. `packages/config/test/native.test.ts` accepts `go 1.26.12` and nothing else. A higher `go` line, or a `toolchain` line, means a dependency newer than the versions above slipped in: remove it.

- [ ] **Step 2: Write the failing test** (`go/sdk/qj_test.go`)

```go
package sdk

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"regexp"
	"testing"
)

const boardJSON = `{"id":"0198c0de-0000-7000-8000-00000000000%d","workspace_id":"0198c0de-0000-7000-8000-0000000000aa","title":"%s","slug":"s","visibility":"private","room_mode":"hosted","doc_codec":"loro-v1","doc_schema_version":0,"snapshot_seq":0,"size_bytes":0,"created_by":"0198c0de-0000-7000-8000-0000000000bb","created_at":"2026-12-25T00:00:00Z","updated_at":"2026-12-25T00:00:00Z"}`

func TestListAllBoardsFollowsCursor(t *testing.T) {
	var urls, auth, reqIDs []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		urls = append(urls, r.URL.String())
		auth = append(auth, r.Header.Get("Authorization"))
		reqIDs = append(reqIDs, r.Header.Get("X-QJ-Request-Id"))
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Query().Get("cursor") == "" {
			w.Write([]byte(`{"items":[` + fmt.Sprintf(boardJSON, 1, "Roadmap") + `,` + fmt.Sprintf(boardJSON, 2, "Retro") + `],"next_cursor":"c1"}`))
			return
		}
		w.Write([]byte(`{"items":[` + fmt.Sprintf(boardJSON, 3, "Launch") + `]}`))
	}))
	defer srv.Close()
	c, err := New(srv.URL, "qj_test_abcdefgh_0000")
	if err != nil {
		t.Fatal(err)
	}
	boards, err := ListAllBoards(context.Background(), c, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(boards) != 3 || boards[0].Title != "Roadmap" || boards[2].Title != "Launch" {
		t.Fatalf("boards = %+v", boards)
	}
	if urls[0] != "/v1/boards?limit=100" || urls[1] != "/v1/boards?cursor=c1&limit=100" {
		t.Fatalf("urls = %v", urls)
	}
	if auth[0] != "Bearer qj_test_abcdefgh_0000" {
		t.Fatalf("auth = %q", auth[0])
	}
	v7 := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-`)
	if !v7.MatchString(reqIDs[0]) || reqIDs[0] == reqIDs[1] {
		t.Fatalf("request ids = %v", reqIDs)
	}
}

func TestErrorFromResponse(t *testing.T) {
	e := ErrorFromResponse(429, []byte(`{"code":"ENTITLEMENT_EXCEEDED","message":"Board limit reached","feature_key":"boards.max_per_workspace","current":3,"limit":3}`))
	if e.Status != 429 || e.Code != "ENTITLEMENT_EXCEEDED" || e.FeatureKey != "boards.max_per_workspace" || e.Current != 3 || e.Limit != 3 {
		t.Fatalf("%+v", e)
	}
	if e.Error() != "ENTITLEMENT_EXCEEDED: Board limit reached (HTTP 429)" {
		t.Fatal(e.Error())
	}
	if ErrorFromResponse(502, []byte("bad gateway")).Code != "INTERNAL" {
		t.Fatal("non-JSON body must map to INTERNAL")
	}
}

func TestListAllBoardsReturnsAPIError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(401)
		w.Write([]byte(`{"code":"UNAUTHENTICATED","message":"Sign in"}`))
	}))
	defer srv.Close()
	c, _ := New(srv.URL, "bad")
	_, err := ListAllBoards(context.Background(), c, nil)
	apiErr, ok := err.(*APIError)
	if !ok || apiErr.Code != "UNAUTHENTICATED" || apiErr.Status != 401 {
		t.Fatalf("err = %v", err)
	}
}
```

- [ ] **Step 3: Run it and see it fail**

Run: `cd go/sdk && go test ./...`
Expected: FAIL, `undefined: New`.

- [ ] **Step 4: Implement `qj.go`** (`uuid.NewV7()` from `github.com/google/uuid`, already required by the runtime)

- [ ] **Step 5: Write `examples/list-boards/main.go`**

Reads `QJ_API_URL` and `QJ_TOKEN`, prints `<id>\t<title>` per board from `ListAllBoards`, exits 0; on error prints `error: <err>` to stderr and exits 1.

- [ ] **Step 6: Run the tests and see them pass**

Run: `cd go/sdk && go vet ./... && go test ./...`
Expected: `ok  github.com/GeorgeIpsum/QuinceJam/go/sdk`.

- [ ] **Step 7: Commit**

```bash
git add go/sdk go.work
git commit -m "feat(sdk): Go client generated by oapi-codegen with pagination and error helpers"
```

---

### Task 7: Rust SDK

**Files:**
- Create: `crates/qj-sdk/tests/boards_list.rs`, `crates/qj-sdk/examples/list_boards.rs`
- Modify: `crates/qj-sdk/Cargo.toml`, `crates/qj-sdk/src/lib.rs`, root `Cargo.toml` (`[workspace.dependencies]` entries from Global Constraints), `Cargo.lock`

**Interfaces:**
- Consumes: `crates/qj-sdk/openapi.v1.json` (Task 2).
- Produces (`qj_sdk`):
  ```rust
  progenitor::generate_api!(spec = "openapi.v1.json", interface = Builder, tags = Merged);
  // generated: Client, Client::new_with_client(baseurl: &str, reqwest::Client), types::*, Error<E>, ResponseValue<T>,
  // one builder per operation in snake_case: client.boards_list().limit(100).cursor(c).send().await
  /// reqwest client with default headers Authorization: Bearer <token> and User-Agent qj-sdk/<crate version>.
  pub fn client(api_url: &str, token: &str) -> Result<Client, reqwest::Error>;
  /// Pages with limit 100 until next_cursor is absent.
  pub async fn list_all_boards(client: &Client, workspace_id: Option<uuid::Uuid>) -> Result<Vec<types::Board>, Error<types::Error>>;
  /// "<code>: <message>" for an error response, the Display text otherwise.
  pub fn describe_error(err: &Error<types::Error>) -> String;
  ```
  `Cargo.toml` dependencies (all `workspace = true`): `progenitor`, `progenitor-client`, `reqwest` (features `json`, `query`, `stream`), `serde` (feature `derive`), `serde_json`, `chrono`, `uuid`. Dev-dependencies: `httpmock`, `tokio` (features `macros`, `rt-multi-thread`). If the macro names a crate that is missing (for example `regress` when a schema has `pattern`), add that crate to `[workspace.dependencies]` and here. The Rust and Python clients do not send `X-QJ-Request-Id`; the api generates one when the header is absent.

- [ ] **Step 1: Write the failing test** (`crates/qj-sdk/tests/boards_list.rs`)

```rust
use httpmock::prelude::*;
use serde_json::json;

fn board(n: u8, title: &str) -> serde_json::Value {
    json!({"id": format!("0198c0de-0000-7000-8000-00000000000{n}"), "workspace_id": "0198c0de-0000-7000-8000-0000000000aa",
        "title": title, "slug": "s", "visibility": "private", "room_mode": "hosted", "doc_codec": "loro-v1",
        "doc_schema_version": 0, "snapshot_seq": 0, "size_bytes": 0, "created_by": "0198c0de-0000-7000-8000-0000000000bb",
        "created_at": "2026-12-25T00:00:00Z", "updated_at": "2026-12-25T00:00:00Z"})
}

#[tokio::test]
async fn list_all_boards_follows_next_cursor_with_bearer_auth() {
    let server = MockServer::start_async().await;
    let page2 = server.mock_async(|when, then| {
        when.method(GET).path("/v1/boards").query_param("cursor", "c1").query_param("limit", "100")
            .header("authorization", "Bearer qj_test_abcdefgh_0000");
        then.status(200).json_body(json!({"items": [board(3, "Launch")]}));
    }).await;
    let page1 = server.mock_async(|when, then| {
        when.method(GET).path("/v1/boards").query_param("limit", "100")
            .header("authorization", "Bearer qj_test_abcdefgh_0000");
        then.status(200).json_body(json!({"items": [board(1, "Roadmap"), board(2, "Retro")], "next_cursor": "c1"}));
    }).await;
    let client = qj_sdk::client(&server.base_url(), "qj_test_abcdefgh_0000").unwrap();
    let boards = qj_sdk::list_all_boards(&client, None).await.unwrap();
    let titles: Vec<&str> = boards.iter().map(|b| b.title.as_str()).collect();
    assert_eq!(titles, ["Roadmap", "Retro", "Launch"]);
    page1.assert_async().await;
    page2.assert_async().await;
}

#[tokio::test]
async fn an_error_response_keeps_the_entitlement_fields() {
    let server = MockServer::start_async().await;
    server.mock_async(|when, then| {
        when.method(POST).path("/v1/boards");
        then.status(429).json_body(json!({"code": "ENTITLEMENT_EXCEEDED", "message": "Board limit reached",
            "feature_key": "boards.max_per_workspace", "current": 3, "limit": 3}));
    }).await;
    let client = qj_sdk::client(&server.base_url(), "t").unwrap();
    let err = client.boards_create().body_map(|b| b.title("x")).send().await.unwrap_err();
    assert_eq!(qj_sdk::describe_error(&err), "ENTITLEMENT_EXCEEDED: Board limit reached");
    match err {
        qj_sdk::Error::ErrorResponse(rv) => {
            assert_eq!(rv.status().as_u16(), 429);
            let body = rv.into_inner();
            assert_eq!(body.feature_key.as_deref(), Some("boards.max_per_workspace"));
            assert_eq!(body.limit, Some(3.0));
        }
        other => panic!("unexpected: {other:?}"),
    }
}
```

httpmock answers with the first mock, in creation order, whose matchers all hold; `page2` is created first because its matcher is the stricter one.

- [ ] **Step 2: Run it and see it fail**

Run: `cargo test -p qj-sdk --test boards_list`
Expected: FAIL, `cannot find function 'client' in crate 'qj_sdk'`.

- [ ] **Step 3: Implement `lib.rs` to the Produces block**

- [ ] **Step 4: Write `examples/list_boards.rs`**

Reads `QJ_API_URL` and `QJ_TOKEN`, prints `<id>\t<title>` per board, exits 0; on error prints `error: <describe_error>` to stderr and exits 1.

- [ ] **Step 5: Run the tests and see them pass**

Run: `cargo test -p qj-sdk && cargo clippy -p qj-sdk -- -D warnings`
Expected: `test result: ok. 2 passed`. A progenitor error at expansion names the operation it rejects; fix it with a rewrite rule and a test in Task 1, then rerun `GEN_ONLY=subset bash tools/gen/gen-sdks.sh`.

- [ ] **Step 6: Commit**

```bash
git add crates/qj-sdk Cargo.toml Cargo.lock
git commit -m "feat(sdk): Rust client expanded by progenitor from the committed subset"
```

---

### Task 8: Python SDK

**Files:**
- Create: `sdks/python/openapi-python-client.yaml`, `sdks/python/pyproject.toml`, `sdks/python/tests/test_boards_list.py`, `sdks/python/examples/list_boards.py`, `sdks/python/.gitignore` (`.venv`, `__pycache__`, `.pytest_cache`, `.ruff_cache`)
- Generated: `sdks/python/quincejam/**`; committed lockfile `sdks/python/uv.lock`
- Modify: `tools/gen/package.json` (script `"test": "vitest run && uv run --directory ../../sdks/python pytest -q"`)

**Interfaces:**
- Consumes: `GEN_ONLY=python bash tools/gen/gen-sdks.sh` (Task 2). openapi-python-client 0.30.0 writes `quincejam/client.py` (`Client`, `AuthenticatedClient`), `quincejam/api/<first tag>/<operation_id in snake_case>.py` with `sync`, `sync_detailed`, `asyncio`, `asyncio_detailed`, and `quincejam/models/`.
- Produces: distribution and import name `quincejam`. `openapi-python-client.yaml`: `project_name_override: quincejam`, `package_name_override: quincejam`. `pyproject.toml`: `[project] name = "quincejam"`, `version = "0.0.0"`, `requires-python = ">=3.11"`, `dependencies = ["httpx2>=2.13.1,<3", "attrs>=22.2.0"]`; `[dependency-groups] dev = ["pytest>=9"]`; build backend `hatchling` with `[tool.hatch.build.targets.wheel] packages = ["quincejam"]`.

- [ ] **Step 1: Write config and `pyproject.toml`, then generate**

Run: `GEN_ONLY=python bash tools/gen/gen-sdks.sh && ls sdks/python/quincejam/api/boards/boards_list.py`
Expected: the file is listed and `sdks/python/quincejam/.ruff_cache` does not exist.

- [ ] **Step 2: Write the failing test** (`sdks/python/tests/test_boards_list.py`)

```python
import httpx2
from quincejam import AuthenticatedClient
from quincejam.api.boards import boards_list

TOKEN = "qj_test_abcdefgh_" + "0" * 64
BOARD = {
    "id": "0198c0de-0000-7000-8000-000000000001", "workspace_id": "0198c0de-0000-7000-8000-0000000000aa",
    "title": "Roadmap", "slug": "roadmap", "visibility": "private", "room_mode": "hosted",
    "doc_codec": "loro-v1", "doc_schema_version": 0, "snapshot_seq": 0, "size_bytes": 0,
    "created_by": "0198c0de-0000-7000-8000-0000000000bb",
    "created_at": "2026-12-25T00:00:00Z", "updated_at": "2026-12-25T00:00:00Z",
}


def client_for(handler) -> AuthenticatedClient:
    client = AuthenticatedClient(base_url="http://api.test", token=TOKEN)
    client.set_httpx_client(httpx2.Client(
        base_url="http://api.test",
        headers={"Authorization": f"Bearer {TOKEN}"},
        transport=httpx2.MockTransport(handler),
    ))
    return client


def test_boards_list_sends_bearer_and_parses_items():
    seen = {}

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen["url"] = str(request.url)
        seen["auth"] = request.headers.get("authorization")
        return httpx2.Response(200, json={"items": [BOARD]})

    page = boards_list.sync(client=client_for(handler), limit=50)
    assert page.items[0].title == "Roadmap"
    assert seen["url"] == "http://api.test/v1/boards?limit=50"
    assert seen["auth"] == f"Bearer {TOKEN}"


def test_error_response_is_parsed_as_error_model():
    def handler(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(401, json={"code": "UNAUTHENTICATED", "message": "Sign in"})

    response = boards_list.sync_detailed(client=client_for(handler))
    assert response.status_code == 401
    assert response.parsed.code == "UNAUTHENTICATED"
```

- [ ] **Step 3: Run it**

Run: `uv run --directory sdks/python pytest -q`
Expected: `2 passed`. (The generated package already exists, so this test fails only when Step 1 was skipped: `ModuleNotFoundError: No module named 'quincejam'`.)

- [ ] **Step 4: Write `examples/list_boards.py`**

Reads `QJ_API_URL` and `QJ_TOKEN`; loops `boards_list.sync_detailed(client=client, limit=100, cursor=cursor)` until `next_cursor` is unset; prints `<id>\t<title>` per board; on a status other than 200 prints `error: <code>: <message>` to stderr and exits 1.

- [ ] **Step 5: Commit**

```bash
git add sdks/python tools/gen/package.json
git commit -m "feat(sdk): Python client generated by openapi-python-client"
```

---

### Task 9: Loro fixtures written by loro-crdt

**Files:**
- Create: `tools/gen/gen-loro-fixtures.ts`, `tools/gen/gen-loro-fixtures.test.ts`
- Generated: `go/loadgen/corpus/corpus.msgpack`, `crates/qj-doc/tests/fixtures/js-board.loro`
- Modify: `tools/gen/package.json` (devDependencies `loro-crdt`, `msgpackr`)

**Interfaces:**
- Consumes: `loro-crdt` 1.17.1 (`LoroDoc`, `LoroMap`, `doc.setPeerId`, `doc.commit()`, `doc.oplogVersion()`, `doc.export({ mode: "update", from })`, `doc.export({ mode: "snapshot" })`).
- Produces:
  ```ts
  export const CORPUS_STREAMS = 8;
  export const CORPUS_UPDATES = 200;
  export const CORPUS_FIRST_PEER = 1001n;
  export const GENESIS_PEER = 1n;
  export interface Corpus { version: 1; codec: "loro-v1"; streams: Uint8Array[][] }
  export function buildCorpus(): Corpus;
  export function buildJsBoardFixture(): Uint8Array;
  ```
  CLI form: `tsx tools/gen/gen-loro-fixtures.ts <corpus.msgpack> <js-board.loro>`. The corpus file is `new Packr({ useRecords: false }).pack(buildCorpus())` (plain MessagePack: a map with `version`, `codec`, and `streams` as an array of arrays of `bin`).
  - Stream `s` (0 to 7) is written by peer `1001 + s`. Update 0 creates node `s<s>` in the root map `nodes` as a child map `{ kind: "note", x: 0, y: s * 100, text: "stream <s>" }`. Update `i` (1 to 199) sets `x = i` on that node. Each update is one `commit()` exported from the version vector taken before it.
  - `buildJsBoardFixture()` is the snapshot of a document where peer `1` set `meta.schema = 0` and peer `2` created node `a` as `{ kind: "note", x: 10, y: 20.5, text: "from js" }`.

- [ ] **Step 1: Write the failing test** (`gen-loro-fixtures.test.ts`)

```ts
import { LoroDoc } from "loro-crdt";
import { expect, test } from "vitest";
import { CORPUS_STREAMS, CORPUS_UPDATES, buildCorpus, buildJsBoardFixture } from "./gen-loro-fixtures";

test("the corpus is deterministic and has 8 streams of 200 updates", () => {
  const a = buildCorpus(); const b = buildCorpus();
  expect(a.version).toBe(1); expect(a.codec).toBe("loro-v1");
  expect(a.streams).toHaveLength(CORPUS_STREAMS);
  for (const [s, stream] of a.streams.entries()) {
    expect(stream).toHaveLength(CORPUS_UPDATES);
    stream.forEach((u, i) => expect(Buffer.from(u).equals(Buffer.from(b.streams[s]![i]!))).toBe(true));
  }
});

test("each stream imports in order with nothing pending", () => {
  const stream = buildCorpus().streams[3]!;
  const doc = new LoroDoc();
  for (const update of stream) expect(doc.import(update).pending ?? null).toBeNull();
  expect(doc.toJSON()).toEqual({ nodes: { s3: { kind: "note", x: 199, y: 300, text: "stream 3" } } });
});

test("every update fits one frame with room to spare", () => {
  for (const stream of buildCorpus().streams) for (const u of stream) expect(u.length).toBeLessThan(1024);
});

test("the JS board fixture is a v0 board", () => {
  const doc = new LoroDoc(); doc.import(buildJsBoardFixture());
  expect(doc.toJSON()).toEqual({ meta: { schema: 0 }, nodes: { a: { kind: "note", x: 10, y: 20.5, text: "from js" } } });
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/gen test -- gen-loro-fixtures`
Expected: FAIL, `Cannot find module './gen-loro-fixtures'`.

- [ ] **Step 3: Implement the generator to the Produces block**

- [ ] **Step 4: Run the test, then write the fixtures**

Run: `pnpm --filter @quincejam/gen test -- gen-loro-fixtures && GEN_ONLY=fixtures bash tools/gen/gen-sdks.sh && shasum go/loadgen/corpus/corpus.msgpack crates/qj-doc/tests/fixtures/js-board.loro > /tmp/qj-fixtures.sha && GEN_ONLY=fixtures bash tools/gen/gen-sdks.sh && shasum -c /tmp/qj-fixtures.sha`
Expected: PASS, 4 tests; `shasum -c` prints `OK` for both files (a second generation writes the same bytes).

- [ ] **Step 5: Commit**

```bash
git add tools/gen/gen-loro-fixtures.ts tools/gen/gen-loro-fixtures.test.ts tools/gen/package.json go/loadgen/corpus crates/qj-doc/tests/fixtures pnpm-lock.yaml
git commit -m "feat(gen): deterministic Loro fixtures for loadgen and qj-doc"
```

---

### Task 10: `qj-doc` board schema v0 and validation

**Files:**
- Create: `crates/qj-doc/src/board.rs`, `crates/qj-doc/src/validate.rs`, `crates/qj-doc/tests/schema.rs`
- Modify: `crates/qj-doc/src/lib.rs`, `Cargo.lock` if Step 1 says so

**Interfaces:**
- Consumes: `loro` 1.17.1 (`LoroDoc::new`, `set_peer_id`, `get_map`, `LoroMap::insert`, `insert_container`, `commit`, `export(ExportMode::Snapshot)`, `export(ExportMode::updates(&vv))`, `import`, `oplog_vv().encode()`, `VersionVector::decode`, `get_deep_value` returning `LoroValue::{Map, String, I64, Double}`); fixture `tests/fixtures/js-board.loro` (Task 9).
- Produces (`qj_doc`):
  ```rust
  pub const SCHEMA_VERSION: u32 = 0;
  pub const DOC_CODEC: &str = "loro-v1";
  pub const GENESIS_PEER_ID: u64 = 1;

  #[derive(Debug, Clone, PartialEq)]
  pub struct Note { pub id: String, pub x: f64, pub y: f64, pub text: String }

  #[derive(Debug)]
  pub enum DocError { Decode(String), Invalid(Vec<String>), Text { line: usize, message: String } }
  // implements Display and std::error::Error; Text displays as "line <n>: <message>"

  pub struct BoardDoc { /* owns a loro::LoroDoc */ }
  impl BoardDoc {
      pub fn new() -> Self;                                        // a fresh document that has imported genesis_bytes()
      pub fn genesis_bytes() -> Vec<u8>;                           // snapshot of meta.schema = 0 authored by GENESIS_PEER_ID
      pub fn from_bytes(bytes: &[u8]) -> Result<Self, DocError>;   // imports into an empty document, no genesis added
      pub fn import(&mut self, bytes: &[u8]) -> Result<(), DocError>;
      pub fn export_snapshot(&self) -> Vec<u8>;
      pub fn export_updates_since(&self, vv: &[u8]) -> Result<Vec<u8>, DocError>;  // empty vv slice means everything
      pub fn version_vector(&self) -> Vec<u8>;                     // oplog_vv().encode(), the SYNC payload
      pub fn put_note(&mut self, note: &Note) -> Result<(), DocError>;  // creates or overwrites, then commits
      pub fn notes(&self) -> Vec<Note>;                            // valid notes only, sorted by id in byte order
      pub fn validate(&self) -> Vec<String>;                       // empty means valid
  }
  pub fn validate_board_doc(bytes: &[u8]) -> Vec<String>;          // a decode failure yields vec!["decode: <message>"]
  ```
  Schema v0:
  - Root map `meta`: key `schema` is the integer 0.
  - Root map `nodes`: key is the node id, matching `[A-Za-z0-9_-]{1,64}`; value is a child map with `kind` (string, only `"note"` in v0), `x` and `y` (finite numbers; `LoroValue::I64` and `LoroValue::Double` are both accepted because JavaScript writes whole numbers as integers), `text` (string).
  - Other root containers and other keys inside a node are ignored.
  - Because every client imports the same genesis operation (peer 1, counter 0), any number of clients can start from `BoardDoc::new()` without creating concurrent writes to `meta.schema`.

  Validation messages, sorted by node id: `meta.schema: missing`; `meta.schema: expected 0, found <n>`; `nodes.<id>: invalid id`; `nodes.<id>: expected a map`; `nodes.<id>.kind: missing`; `nodes.<id>.kind: unknown kind "<k>"`; `nodes.<id>.x: expected a finite number` (same for `y`); `nodes.<id>.text: expected a string`.

- [ ] **Step 1: Check the Loro lockfile entry**

Run: `cargo tree -p qj-doc -i loro-internal --depth 0`
Expected: `loro-internal v1.17.1`. If it prints another version, run `cargo update -p loro-internal --precise 1.17.1` and rerun; `loro` 1.17.1 does not compile against a newer `loro-internal`.

- [ ] **Step 2: Write the failing test** (`crates/qj-doc/tests/schema.rs`)

```rust
use qj_doc::{validate_board_doc, BoardDoc, Note};

fn note(id: &str, x: f64, y: f64, text: &str) -> Note {
    Note { id: id.into(), x, y, text: text.into() }
}

#[test]
fn constants_match_the_protocol() {
    assert_eq!(qj_doc::SCHEMA_VERSION, 0);
    assert_eq!(qj_doc::DOC_CODEC, "loro-v1");
}

#[test]
fn a_new_board_is_valid_and_empty() {
    let doc = BoardDoc::new();
    assert!(doc.validate().is_empty());
    assert!(doc.notes().is_empty());
    assert!(validate_board_doc(&BoardDoc::genesis_bytes()).is_empty());
}

#[test]
fn genesis_is_idempotent() {
    let mut doc = BoardDoc::new();
    let before = doc.version_vector();
    doc.import(&BoardDoc::genesis_bytes()).unwrap();
    assert_eq!(doc.version_vector(), before);
}

#[test]
fn two_boards_converge_through_updates() {
    let (mut a, mut b) = (BoardDoc::new(), BoardDoc::new());
    a.put_note(&note("n1", 1.0, 2.0, "from a")).unwrap();
    b.put_note(&note("n2", 3.0, 4.5, "from b")).unwrap();
    let a_to_b = a.export_updates_since(&b.version_vector()).unwrap();
    let b_to_a = b.export_updates_since(&a.version_vector()).unwrap();
    b.import(&a_to_b).unwrap();
    a.import(&b_to_a).unwrap();
    assert_eq!(a.notes(), b.notes());
    assert_eq!(a.notes(), vec![note("n1", 1.0, 2.0, "from a"), note("n2", 3.0, 4.5, "from b")]);
    assert_eq!(a.version_vector(), b.version_vector());
}

#[test]
fn reads_a_board_written_by_loro_crdt_js() {
    let doc = BoardDoc::from_bytes(include_bytes!("fixtures/js-board.loro")).unwrap();
    assert!(doc.validate().is_empty());
    assert_eq!(doc.notes(), vec![note("a", 10.0, 20.5, "from js")]);   // x was written as the integer 10
}

#[test]
fn reports_a_newer_schema_and_bad_nodes() {
    let raw = loro::LoroDoc::new();
    raw.get_map("meta").insert("schema", 7i64).unwrap();
    let bad = raw.get_map("nodes").insert_container("b", loro::LoroMap::new()).unwrap();
    bad.insert("kind", "blob").unwrap();
    let half = raw.get_map("nodes").insert_container("a", loro::LoroMap::new()).unwrap();
    half.insert("kind", "note").unwrap();
    half.insert("x", "left").unwrap();
    half.insert("y", 1i64).unwrap();
    raw.get_map("nodes").insert("has space", 1i64).unwrap();
    raw.commit();
    let bytes = raw.export(loro::ExportMode::Snapshot).unwrap();
    assert_eq!(validate_board_doc(&bytes), vec![
        "meta.schema: expected 0, found 7",
        "nodes.a.x: expected a finite number",
        "nodes.a.text: expected a string",
        "nodes.b.kind: unknown kind \"blob\"",
        "nodes.has space: invalid id",
    ]);
    assert!(BoardDoc::from_bytes(&bytes).unwrap().notes().is_empty());
}

#[test]
fn garbage_bytes_are_reported_not_panicked() {
    let problems = validate_board_doc(&[1, 2, 3]);
    assert_eq!(problems.len(), 1);
    assert!(problems[0].starts_with("decode: "));
    assert!(validate_board_doc(&[]).iter().any(|p| p == "meta.schema: missing"));
}
```

- [ ] **Step 3: Run it and see it fail**

Run: `cargo test -p qj-doc --test schema`
Expected: FAIL, `unresolved import 'qj_doc::BoardDoc'` (or `Note`).

- [ ] **Step 4: Implement `board.rs` and `validate.rs`; re-export from `lib.rs`**

`BoardDoc::new()` keeps Loro's random peer id for local edits; only `genesis_bytes()` uses `GENESIS_PEER_ID`. An empty byte slice passed to `import` or `from_bytes` is a no-op, not an error.

- [ ] **Step 5: Run the tests and see them pass**

Run: `cargo test -p qj-doc --locked && cargo clippy -p qj-doc -- -D warnings`
Expected: `test result: ok. 7 passed` for `schema`.

- [ ] **Step 6: Commit**

```bash
git add crates/qj-doc Cargo.lock
git commit -m "feat(doc): board schema v0 with validation"
```

---

### Task 11: Board-as-text, `spec/board-text.md`, wasm surface

**Files:**
- Create: `crates/qj-doc/src/text.rs`, `crates/qj-doc/src/wasm.rs`, `crates/qj-doc/tests/text.rs`, `spec/board-text.md`, `packages/doc-engine-wasm/test/surface.test.ts`
- Modify: `crates/qj-doc/src/lib.rs`, `packages/doc-engine-wasm/package.json` (add devDependency `loro-crdt` only; Plan 01 Task 8 already wrote `vitest`, `@quincejam/config`, the `test` script, `vitest.config.ts` (`nodeProject()`) and both export subpaths of contract 3.1, `.` and `./pkg/qj_doc_bg.wasm`, which stay as they are), committed `packages/doc-engine-wasm/pkg/*.d.ts`. Plan 01's `test/wasm.test.ts` stays and keeps passing.

**Interfaces:**
- Consumes: `BoardDoc`, `Note`, `DocError`, `validate_board_doc` (Task 10); the Plan 01 `build` script of `@quincejam/doc-engine-wasm` (wasm-pack `--target web`, feature `wasm`, output `pkg/qj_doc.js`, `pkg/qj_doc_bg.wasm`, `pkg/qj_doc.d.ts`). The file stem `qj_doc` is pinned by contract 5.16 (Plan 01 passes `--out-name qj_doc`); Task 17 uses the same stem.
- Produces:
  ```rust
  pub fn board_to_text(doc: &BoardDoc) -> String;
  pub fn text_to_board(text: &str) -> Result<BoardDoc, DocError>;   // errors are DocError::Text with a 1-based line
  ```
  wasm exports (contract 5.16, `#[wasm_bindgen(js_name = ...)]`): `schemaVersion(): number`, `newBoardDoc(): Uint8Array` (`BoardDoc::genesis_bytes()`), `validateBoardDoc(bytes: Uint8Array): string[]`, `boardToText(bytes: Uint8Array): string` (throws on undecodable bytes), `textToBoard(text: string): Uint8Array` (a snapshot; throws `Error("line <n>: <message>")`).

  Format version 0, normative text for `spec/board-text.md`:
  ```
  qj-board 0
  note <id> <x> <y> <json string>
  ```
  - Line 1 is exactly `qj-board 0`.
  - One `note` line per note, ordered by id in byte order. Fields are separated by one space.
  - Numbers are the shortest decimal that round-trips to the same `f64`; a whole number has no fraction and no exponent (`10`, `-3`, `20.5`).
  - Text is a JSON string literal (RFC 8259): `"`, `\` and control characters are escaped, everything else is literal UTF-8.
  - The output ends with one newline. An empty board is `qj-board 0\n`.
  - Reading: blank lines and lines starting with `#` are skipped. Errors: line 1 not a `qj-board` header (`expected "qj-board 0"`); another version (`unsupported version <v>`); an unknown first word (`unknown directive "<word>"`); a wrong field count, an invalid id, a non-finite or unparsable number, or an invalid JSON string (`invalid note: <reason>`); a repeated id (`duplicate id "<id>"`).

- [ ] **Step 1: Write the failing Rust test** (`crates/qj-doc/tests/text.rs`)

```rust
use qj_doc::{board_to_text, text_to_board, BoardDoc, DocError};

const CANONICAL: &str = "qj-board 0\nnote a 10 20.5 \"from js\"\nnote b -3 0 \"line1\\nline2 \\\"quoted\\\" \\\\ caf\u{e9} \u{1F351}\"\n";

#[test]
fn an_empty_board_is_just_the_header() {
    assert_eq!(board_to_text(&BoardDoc::new()), "qj-board 0\n");
}

#[test]
fn canonical_text_round_trips_byte_for_byte() {
    let doc = text_to_board(CANONICAL).unwrap();
    assert!(doc.validate().is_empty());
    assert_eq!(doc.notes()[1].text, "line1\nline2 \"quoted\" \\ caf\u{e9} \u{1F351}");
    assert_eq!(board_to_text(&doc), CANONICAL);
}

#[test]
fn renders_the_board_written_by_loro_crdt_js() {
    let doc = BoardDoc::from_bytes(include_bytes!("fixtures/js-board.loro")).unwrap();
    assert_eq!(board_to_text(&doc), "qj-board 0\nnote a 10 20.5 \"from js\"\n");
}

#[test]
fn comments_blank_lines_and_unsorted_input_are_accepted() {
    let doc = text_to_board("qj-board 0\n\n# layout\nnote z 1 1 \"z\"\nnote a 2 2 \"a\"\n").unwrap();
    assert_eq!(board_to_text(&doc), "qj-board 0\nnote a 2 2 \"a\"\nnote z 1 1 \"z\"\n");
}

fn line_of(text: &str) -> (usize, String) {
    match text_to_board(text) {
        Err(DocError::Text { line, message }) => (line, message),
        other => panic!("expected a text error, got {:?}", other.map(|_| ())),
    }
}

#[test]
fn errors_name_the_line() {
    assert_eq!(line_of("nope\n"), (1, "expected \"qj-board 0\"".into()));
    assert_eq!(line_of("qj-board 3\n"), (1, "unsupported version 3".into()));
    assert_eq!(line_of("qj-board 0\ncircle a 1 1\n"), (2, "unknown directive \"circle\"".into()));
    assert_eq!(line_of("qj-board 0\nnote a x 1 \"t\"\n").0, 2);
    assert_eq!(line_of("qj-board 0\nnote a 1 NaN \"t\"\n").0, 2);
    assert_eq!(line_of("qj-board 0\nnote a 1 1 unquoted\n").0, 2);
    assert_eq!(line_of("qj-board 0\nnote a 1 1 \"t\"\nnote a 2 2 \"u\"\n"), (3, "duplicate id \"a\"".into()));
    assert_eq!(line_of("").0, 1);
}
```

- [ ] **Step 2: Run it and see it fail**

Run: `cargo test -p qj-doc --test text`
Expected: FAIL, `unresolved imports qj_doc::board_to_text, qj_doc::text_to_board`.

- [ ] **Step 3: Implement `text.rs`** (JSON string encoding and decoding through `serde_json`, already a workspace dependency), write `spec/board-text.md` from the Produces block with the two examples of the test, then run

Run: `cargo test -p qj-doc --locked`
Expected: `test result: ok. 5 passed` for `text`.

- [ ] **Step 4: Write the failing wasm test** (`packages/doc-engine-wasm/test/surface.test.ts`)

```ts
import { readFile } from "node:fs/promises";
import { LoroDoc, LoroMap } from "loro-crdt";
import { beforeAll, expect, test } from "vitest";
import init, { boardToText, newBoardDoc, schemaVersion, textToBoard, validateBoardDoc } from "../pkg/qj_doc.js";

beforeAll(async () => {
  await init({ module_or_path: await readFile(new URL("../pkg/qj_doc_bg.wasm", import.meta.url)) });
});

test("schema version is 0", () => expect(schemaVersion()).toBe(0));
test("a new board is valid", () => {
  expect(validateBoardDoc(newBoardDoc())).toEqual([]);
  expect(boardToText(newBoardDoc())).toBe("qj-board 0\n");
});
test("text round-trips", () => {
  const text = 'qj-board 0\nnote a 10 20.5 "from js"\n';
  expect(boardToText(textToBoard(text))).toBe(text);
});
test("bad input is reported, never a trap", () => {
  expect(validateBoardDoc(new Uint8Array([1, 2, 3]))[0]).toMatch(/^decode: /);
  expect(() => textToBoard("nope")).toThrow(/line 1/);
  expect(() => boardToText(new Uint8Array([1, 2, 3]))).toThrow();
});
test("a document edited by loro-crdt reads the same through the Rust engine", () => {
  const doc = new LoroDoc();
  doc.import(newBoardDoc());
  const node = doc.getMap("nodes").setContainer("n1", new LoroMap());
  node.set("kind", "note"); node.set("x", 5); node.set("y", 6.25); node.set("text", "héllo \"q\"");
  doc.commit();
  const snapshot = doc.export({ mode: "snapshot" });
  expect(validateBoardDoc(snapshot)).toEqual([]);
  expect(boardToText(snapshot)).toBe('qj-board 0\nnote n1 5 6.25 "héllo \\"q\\""\n');
});
```

- [ ] **Step 5: Run it and see it fail**

Run: `pnpm --filter @quincejam/doc-engine-wasm build && pnpm --filter @quincejam/doc-engine-wasm test`
Expected: FAIL, `newBoardDoc` is not exported by `../pkg/qj_doc.js`.

- [ ] **Step 6: Implement `wasm.rs` behind `#[cfg(feature = "wasm")]`**

- [ ] **Step 7: Rebuild and run**

Run: `pnpm --filter @quincejam/doc-engine-wasm build && pnpm --filter @quincejam/doc-engine-wasm test && grep -c "export function" packages/doc-engine-wasm/pkg/qj_doc.d.ts`
Expected: PASS, 5 tests; the count covers `schemaVersion`, `newBoardDoc`, `validateBoardDoc`, `boardToText`, `textToBoard`, `initSync`.

- [ ] **Step 8: Commit**

```bash
git add crates/qj-doc spec/board-text.md packages/doc-engine-wasm pnpm-lock.yaml
git commit -m "feat(doc): board-as-text v0 and the wasm surface"
```

---

### Task 12: MCP server at `/mcp`

**Files:**
- Create: `apps/api/src/mcp/tools.ts`, `apps/api/test/mcp/tools.test.ts`, `apps/api/test/mcp/server.test.ts`
- Modify: `apps/api/src/mcp/index.ts` (replace the Plan 03 stub), `apps/api/package.json` (dependencies `@modelcontextprotocol/sdk`, `@hono/mcp`, `@cfworker/json-schema`), `pnpm-workspace.yaml` (catalog `"@cfworker/json-schema": 4.2.0`)

**Interfaces:**
- Consumes: `createApp(): Hono<AppEnv>`, `AppEnv`, the mount `app.route("/mcp", mcpApp)` behind `requireAuth({ scopes: ["mcp"] })` (Plan 03); `generateSpecs` from `hono-openapi`; `QjError`, `toErrorBody` from `@quincejam/protocol/errors`; `signInTestUser` from `@quincejam/auth/testing`; `makeApiKey` from `@quincejam/db/testing`; `setFakeMeter` from `@quincejam/protocol/testing`; `tools/gen/fixtures/openapi.fixture.json` (Task 1). Verified library facts: `Server` from `@modelcontextprotocol/sdk/server/index.js` takes `{ capabilities, jsonSchemaValidator }` and accepts raw JSON Schema in `tools/list`; `CfWorkerJsonSchemaValidator` from `@modelcontextprotocol/sdk/validation/cfworker` (the default Ajv validator compiles code, which Workers forbid); `ListToolsRequestSchema` and `CallToolRequestSchema` from `@modelcontextprotocol/sdk/types.js`; `StreamableHTTPTransport` from `@hono/mcp` takes `{ sessionIdGenerator: undefined, enableJsonResponse: true }` and has `handleRequest(c)`; the client transport `StreamableHTTPClientTransport` accepts `{ fetch, requestInit }`.
- Produces:
  ```ts
  // apps/api/src/mcp/tools.ts
  export interface McpToolDef {
    name: string;                 // x-mcp.tool
    operationId: string;
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    path: string;                 // OpenAPI template, for example /v1/boards/{boardId}
    description: string;          // summary, else description, else "<METHOD> <path>"
    readOnly: boolean;            // x-mcp.readOnly
    pathParams: string[];         // sorted
    queryParams: string[];        // sorted
    bodyProps: string[];          // sorted property names of an object JSON body
    inputSchema: { type: "object"; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
  }
  /** Sorted by name. Arguments are flat: path params, query params and body properties share one object. */
  export function toolsFromOpenApi(doc: { paths?: Record<string, unknown>; components?: unknown }): McpToolDef[];
  export function buildRequest(tool: McpToolDef, args: Record<string, unknown>, origin: string):
    { url: string; init: { method: string; headers: Record<string, string>; body?: string } };
  // apps/api/src/mcp/index.ts
  export const MCP_SERVER_NAME = "quincejam";
  export const mcpApp: Hono<AppEnv>;
  ```
  Rules:
  - `toolsFromOpenApi` inlines every `#/components/schemas/*` reference (a cycle throws), throws `duplicate MCP tool "<name>"` when two operations share a tool name, and throws `MCP tool "<name>": argument "<arg>" is defined twice` when a path, query and body name collide. `required` holds the path params, the required query params and the required body properties.
  - `buildRequest` substitutes path params with `encodeURIComponent`, appends the query params that are present in the order of `queryParams`, and sends the present `bodyProps` as a JSON body with `content-type: application/json` (no body and no content type when the operation has none).
  - `mcpApp.post("/")`: builds a new `Server({ name: MCP_SERVER_NAME, version: env.VERSION?.id ?? env.QJ_VERSION ?? "dev" }, ...)` and a new transport for every request (stateless; an isolate keeps nothing). `tools/list` returns each tool with `annotations: { readOnlyHint: readOnly, destructiveHint: method === "DELETE" }`. `tools/call` runs `createApp().request(url, init, c.env, executionCtx)` with the caller's `Authorization`, `Cookie` and `X-QJ-Request-Id` (`c.var.reqId`) headers and returns `{ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, isError: status >= 400 }`; a 204 yields body `{ ok: true }`; an unknown tool yields `isError: true` with body `{ code: "NOT_FOUND", message: "unknown tool <name>" }`.
  - The tool list and the inner app are built once per isolate, lazily inside the handler. `apps/api/src/app.ts` imports this module and this module imports `createApp`; the cycle is safe only because nothing is called at module scope.
  - Any other method on `/` answers 405 with `Allow: POST` and the body of `new QjError("BAD_REQUEST", "MCP is stateless here: use POST", { status: 405 })`.

- [ ] **Step 1: Write the failing unit test** (`apps/api/test/mcp/tools.test.ts`)

```ts
import { generateSpecs } from "hono-openapi";
import { expect, test } from "vitest";
import fixture from "../../../../tools/gen/fixtures/openapi.fixture.json";
import { createApp } from "../../src/app";
import { buildRequest, toolsFromOpenApi } from "../../src/mcp/tools";

const TOOLS = ["boards_create", "boards_delete", "boards_get", "boards_list", "boards_update",
  "capabilities_get", "whoami", "workspaces_list"];
const tools = toolsFromOpenApi(fixture);
const tool = (name: string) => tools.find((t) => t.name === name)!;
const W = "0198c0de-0000-7000-8000-0000000000aa";

test("one tool per x-mcp operation", () => expect(tools.map((t) => t.name)).toEqual(TOOLS));
test("the real routes declare the same tools", async () =>
  expect(toolsFromOpenApi(await generateSpecs(createApp())).map((t) => t.name)).toEqual(TOOLS));

test("boards_list takes the query parameters", () => {
  const t = tool("boards_list");
  expect(t).toMatchObject({ method: "GET", path: "/v1/boards", readOnly: true,
    queryParams: ["cursor", "limit", "workspace_id"], pathParams: [], bodyProps: [] });
  expect(t.inputSchema.required).toEqual([]);
  expect(t.inputSchema.properties.limit).toMatchObject({ minimum: 1, maximum: 100 });
  expect(JSON.stringify(t.inputSchema)).not.toContain("$ref");
});
test("boards_update merges the path parameter and the body", () =>
  expect(tool("boards_update")).toMatchObject({ method: "PATCH", pathParams: ["boardId"],
    bodyProps: ["archived", "title", "visibility"], inputSchema: { required: ["boardId"] } }));

test("buildRequest places each argument", () => {
  expect(buildRequest(tool("boards_list"), { workspace_id: W, limit: 5 }, "http://api.test")).toEqual({
    url: `http://api.test/v1/boards?limit=5&workspace_id=${W}`, init: { method: "GET", headers: {} } });
  expect(buildRequest(tool("boards_update"), { boardId: W, title: "New" }, "http://api.test")).toEqual({
    url: `http://api.test/v1/boards/${W}`,
    init: { method: "PATCH", headers: { "content-type": "application/json" }, body: '{"title":"New"}' } });
});

test("duplicate tool names and argument collisions are build errors", () => {
  const op = (extra: object) => ({ operationId: "a", "x-mcp": { tool: "t", readOnly: true }, responses: {}, ...extra });
  expect(() => toolsFromOpenApi({ paths: { "/v1/a": { get: op({}) }, "/v1/b": { get: op({ operationId: "b" }) } } }))
    .toThrow('duplicate MCP tool "t"');
  expect(() => toolsFromOpenApi({ paths: { "/v1/a/{id}": { get: op({ parameters: [
    { name: "id", in: "path", required: true, schema: { type: "string" } },
    { name: "id", in: "query", schema: { type: "string" } }] }) } } })).toThrow('argument "id" is defined twice');
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/api test -- mcp/tools`
Expected: FAIL, `Cannot find module '../../src/mcp/tools'`.

- [ ] **Step 3: Implement `tools.ts`, then run**

Run: `pnpm --filter @quincejam/api test -- mcp/tools`
Expected: PASS, 6 tests.

- [ ] **Step 4: Write the failing server test** (`apps/api/test/mcp/server.test.ts`)

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { signInTestUser } from "@quincejam/auth/testing";
import { createDbFromUrl } from "@quincejam/db";
import { makeApiKey, makeUser, makeWorkspace } from "@quincejam/db/testing";
import { setFakeMeter } from "@quincejam/protocol/testing";
import { env } from "cloudflare:workers";
import { expect, inject, test } from "vitest";
import { createApp } from "../../src/app";

const app = createApp();
async function connect(headers: Record<string, string>) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("http://api.test/mcp"), {
    fetch: (input, init) => app.request(input as string, init, env),
    requestInit: { headers },
  }));
  return client;
}
const session = async () => Object.fromEntries((await signInTestUser(app, env, {})).headers);

test("lists the eight tools with annotations", async () => {
  const { tools } = await (await connect(await session())).listTools();
  expect(tools.map((t) => t.name).sort()).toEqual(["boards_create", "boards_delete", "boards_get", "boards_list",
    "boards_update", "capabilities_get", "whoami", "workspaces_list"]);
  expect(tools.find((t) => t.name === "boards_list")?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  expect(tools.find((t) => t.name === "boards_delete")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
});

test("boards_create then boards_list go through the REST routes", async () => {
  const client = await connect(await session());
  const created = await client.callTool({ name: "boards_create", arguments: { title: "From MCP" } });
  expect(created.isError).toBeFalsy();
  const listed = await client.callTool({ name: "boards_list", arguments: {} });
  const items = (listed.structuredContent as { items: { title: string }[] }).items;
  expect(items.map((b) => b.title)).toContain("From MCP");
  expect(JSON.parse((listed.content as { text: string }[])[0]!.text)).toEqual(listed.structuredContent);
});

test("an entitlement denial is a tool error with the standard body", async () => {
  setFakeMeter({ limits: { "boards.max_per_workspace": 1 } });
  const client = await connect(await session());
  await client.callTool({ name: "boards_create", arguments: { title: "one" } });
  const denied = await client.callTool({ name: "boards_create", arguments: { title: "two" } });
  expect(denied.isError).toBe(true);
  expect(denied.structuredContent).toMatchObject({ code: "ENTITLEMENT_EXCEEDED",
    feature_key: "boards.max_per_workspace", limit: 1 });
  setFakeMeter({});
});

test("a key with only the mcp scope reaches the endpoint but not the board routes", async () => {
  const { db, close } = createDbFromUrl(inject("databaseUrl"));
  const user = await makeUser(db);
  const ws = await makeWorkspace(db, { ownerId: user.id });
  const { key } = await makeApiKey(db, { workspaceId: ws.id, userId: user.id, scopes: ["mcp"] });
  await close();
  const res = await (await connect({ Authorization: `Bearer ${key}` })).callTool({ name: "boards_list", arguments: {} });
  expect(res.isError).toBe(true);
  expect(res.structuredContent).toMatchObject({ code: "FORBIDDEN" });
});

test("an unknown tool is a tool error", async () => {
  const res = await (await connect(await session())).callTool({ name: "nope", arguments: {} });
  expect(res).toMatchObject({ isError: true, structuredContent: { code: "NOT_FOUND" } });
});

test("no credentials is 401; GET is 405", async () => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const anon = await app.request("http://api.test/mcp", { method: "POST", body,
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" } }, env);
  expect(anon.status).toBe(401);
  expect(await anon.json()).toMatchObject({ code: "UNAUTHENTICATED" });
  const get = await app.request("http://api.test/mcp", { method: "GET", headers: await session() }, env);
  expect(get.status).toBe(405);
  expect(get.headers.get("Allow")).toBe("POST");
});
```

- [ ] **Step 5: Run it and see it fail**

Run: `pnpm db:up && pnpm --filter @quincejam/api test -- mcp/server`
Expected: FAIL, the first test receives HTTP 501 `NOT_IMPLEMENTED` from the stub.

- [ ] **Step 6: Implement `mcp/index.ts` to the Produces block**

- [ ] **Step 7: Run both files and see them pass**

Run: `pnpm --filter @quincejam/api test -- mcp && pnpm --filter @quincejam/api check`
Expected: PASS, 12 tests. pnpm warns about the missing peer `hono-rate-limiter`; that is expected.

- [ ] **Step 8: Commit**

```bash
git add apps/api/src/mcp apps/api/test/mcp apps/api/package.json pnpm-workspace.yaml pnpm-lock.yaml
git commit -m "feat(api): MCP server at /mcp built from x-mcp route extensions"
```

---

### Task 13: `qj` CLI: configuration, `login`, `boards list`

**Files:**
- Create: `crates/qj-cli/src/cli.rs`, `crates/qj-cli/src/config.rs`, `crates/qj-cli/src/commands/mod.rs`, `crates/qj-cli/src/commands/login.rs`, `crates/qj-cli/src/commands/boards.rs`, `crates/qj-cli/src/commands/selfhost.rs` (stub; content owner is Plan 07), `crates/qj-cli/tests/cli.rs`
- Modify: `crates/qj-cli/Cargo.toml`, `crates/qj-cli/src/main.rs`

**Interfaces:**
- Consumes: `qj_sdk::{client, list_all_boards, describe_error, types}` (Task 7).
- Produces:
  - Binary `qj`. `Cargo.toml` dependencies: `qj-sdk` and `qj-doc` by path, `clap` (features `derive`, `env`), `reqwest` (feature `json`), `tokio` (features `macros`, `rt-multi-thread`, `signal`, `time`), `serde`, `serde_json`, `toml`, `anyhow`, `uuid`. Dev-dependencies: `assert_cmd`, `httpmock`, `predicates`.
  - Global options: `--api <url>` (env `QJ_API_URL`), `--token <token>` (env `QJ_TOKEN`).
  - Commands: `qj login [--email <email>] [--code <code>]`, `qj boards list [--workspace <uuid>] [--json]`, `qj board watch <board-id> [--text] [--once]` (Task 14), `qj selfhost doctor [--url <PUBLIC_URL>]`.
  - ```rust
    // config.rs
    pub const DEFAULT_API_URL: &str = "https://api.quincejam.com";
    #[derive(Default, Serialize, Deserialize, PartialEq, Debug)]
    pub struct ConfigFile { pub api_url: Option<String>, pub token: Option<String> }
    pub struct Resolved { pub api_url: String, pub token: Option<String> }
    pub fn config_path() -> PathBuf;   // $QJ_CONFIG, else $XDG_CONFIG_HOME/qj/config.toml, else $HOME/.config/qj/config.toml
    pub fn load(path: &Path) -> anyhow::Result<ConfigFile>;        // a missing file is ConfigFile::default()
    pub fn save(path: &Path, file: &ConfigFile) -> anyhow::Result<()>;  // creates parents; mode 0600 on unix
    pub fn resolve(flag_api: Option<String>, flag_token: Option<String>, file: &ConfigFile) -> Resolved;
    // commands/selfhost.rs (stub)
    #[derive(clap::Args)] pub struct SelfhostArgs { #[command(subcommand)] pub command: SelfhostCommand }
    #[derive(clap::Subcommand)] pub enum SelfhostCommand { Doctor { #[arg(long)] url: Option<String> } }
    pub fn run(args: SelfhostArgs) -> anyhow::Result<()>;          // prints "not implemented" to stderr and exits 2
    ```
  - Precedence: flag, then environment (clap resolves both), then the config file, then `DEFAULT_API_URL`. A trailing `/` on the api url is removed. The path is `~/.config/qj/config.toml` on every platform; do not use the platform config directory.
  - `login --token <t>` (or `QJ_TOKEN`): `GET <api>/v1/me` with the token, print `Logged in as <email>`, save `api_url` and `token`.
  - `login --email <e>`: `POST <api>/auth/email-otp/send-verification-otp` with `{"email": e, "type": "sign-in"}`, prompt `Code: ` on stderr, read one line from stdin, `POST <api>/auth/sign-in/email-otp` with `{"email": e, "otp": code}`; the token is the `set-auth-token` response header, else the `token` field of the body; then verify through `/v1/me` and save. `--code <c>` skips the send and the prompt. Both `/auth` requests carry `Origin: <scheme://host[:port] of the api url>`: Better Auth checks the origin of state-changing requests and always trusts the origin of its own base URL. Whether it would accept a request with no `Origin` header at all was not verified, so the CLI does not rely on it. With neither `--email` nor a token: exit 2, `error: pass --email or --token`.
  - `boards list`: `list_all_boards`; prints the header `ID\tTITLE\tUPDATED` and one `<id>\t<title>\t<updated_at>` line per board, with `updated_at` in RFC 3339 form (`2026-12-25T10:00:00Z`; chrono's `Display` is a different format, so use `to_rfc3339_opts(SecondsFormat::Secs, true)`); `--json` prints a JSON array of the board objects. Without a token: exit 1, `error: not logged in: run qj login or set QJ_TOKEN`.
  - Exit codes: 0 success; 1 an api or network failure, printed as `error: <code>: <message>` (`describe_error`); 2 usage errors and `not implemented`.

- [ ] **Step 1: Write the failing test** (`crates/qj-cli/tests/cli.rs`)

```rust
use assert_cmd::Command;
use httpmock::prelude::*;
use serde_json::json;

const KEY: &str = "qj_test_abcdefgh_0000000000000000000000000000000000000000000000000000000000000000";

fn qj(config: &std::path::Path) -> Command {
    let mut cmd = Command::cargo_bin("qj").unwrap();
    cmd.env("QJ_CONFIG", config).env_remove("QJ_TOKEN").env_remove("QJ_API_URL");
    cmd
}
fn tmp() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("qj-test-{}-{}", std::process::id(), uuid::Uuid::now_v7())).join("config.toml")
}
fn board(n: u8, title: &str) -> serde_json::Value {
    json!({"id": format!("0198c0de-0000-7000-8000-00000000000{n}"), "workspace_id": "0198c0de-0000-7000-8000-0000000000aa",
        "title": title, "slug": "s", "visibility": "private", "room_mode": "hosted", "doc_codec": "loro-v1",
        "doc_schema_version": 0, "snapshot_seq": 0, "size_bytes": 0, "created_by": "0198c0de-0000-7000-8000-0000000000bb",
        "created_at": "2026-12-25T00:00:00Z", "updated_at": "2026-12-25T10:00:00Z"})
}

#[test]
fn boards_list_follows_pages_and_prints_rows() {
    let server = MockServer::start();
    let page2 = server.mock(|when, then| {
        when.method(GET).path("/v1/boards").query_param("cursor", "c1").header("authorization", format!("Bearer {KEY}"));
        then.status(200).json_body(json!({"items": [board(3, "Launch")]}));
    });
    server.mock(|when, then| {
        when.method(GET).path("/v1/boards").query_param("limit", "100");
        then.status(200).json_body(json!({"items": [board(1, "Roadmap"), board(2, "Retro")], "next_cursor": "c1"}));
    });
    let out = qj(&tmp()).args(["boards", "list", "--api", &format!("{}/", server.base_url()), "--token", KEY])
        .assert().success().get_output().stdout.clone();
    let text = String::from_utf8(out).unwrap();
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines[0], "ID\tTITLE\tUPDATED");
    assert_eq!(lines.len(), 4);
    assert!(lines[1].starts_with("0198c0de-0000-7000-8000-000000000001\tRoadmap\t2026-12-25T10:00:00"));
    assert!(lines[3].contains("\tLaunch\t"));
    page2.assert();
}

#[test]
fn an_api_error_is_printed_and_exits_1() {
    let server = MockServer::start();
    server.mock(|when, then| {
        when.method(GET).path("/v1/boards");
        then.status(401).json_body(json!({"code": "UNAUTHENTICATED", "message": "Sign in"}));
    });
    qj(&tmp()).args(["boards", "list", "--api", &server.base_url(), "--token", "expired"])
        .assert().code(1).stderr(predicates::str::contains("error: UNAUTHENTICATED: Sign in")).stdout("");
}

#[test]
fn boards_list_without_a_token_says_how_to_log_in() {
    qj(&tmp()).args(["boards", "list", "--api", "http://127.0.0.1:9"])
        .assert().code(1).stderr(predicates::str::contains("not logged in: run qj login or set QJ_TOKEN"));
}

#[test]
fn login_with_a_token_verifies_and_saves_the_config() {
    let server = MockServer::start();
    server.mock(|when, then| {
        when.method(GET).path("/v1/me").header("authorization", format!("Bearer {KEY}"));
        then.status(200).json_body(json!({"user": {"id": "0198c0de-0000-7000-8000-0000000000bb", "name": "A",
            "email": "a@example.test", "email_verified": true, "is_anonymous": false},
            "principal": {"type": "api_key", "scopes": ["boards:read"]}, "workspaces": []}));
    });
    let path = tmp();
    qj(&path).args(["login", "--api", &server.base_url(), "--token", KEY])
        .assert().success().stdout(predicates::str::contains("Logged in as a@example.test"));
    let saved = std::fs::read_to_string(&path).unwrap();
    assert!(saved.contains(&format!("api_url = \"{}\"", server.base_url())));
    assert!(saved.contains(&format!("token = \"{KEY}\"")));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }
    // the saved config is enough for the next command
    server.mock(|when, then| { when.method(GET).path("/v1/boards"); then.status(200).json_body(json!({"items": []})); });
    qj(&path).args(["boards", "list"]).assert().success().stdout("ID\tTITLE\tUPDATED\n");
}

#[test]
fn login_with_an_email_code_stores_the_session_token() {
    let server = MockServer::start();
    let sign_in = server.mock(|when, then| {
        when.method(POST).path("/auth/sign-in/email-otp").header("origin", server.base_url())
            .json_body(json!({"email": "a@example.test", "otp": "123456"}));
        then.status(200).header("set-auth-token", "sess_abc").json_body(json!({"token": "raw", "user": {}}));
    });
    server.mock(|when, then| {
        when.method(GET).path("/v1/me").header("authorization", "Bearer sess_abc");
        then.status(200).json_body(json!({"user": {"id": "0198c0de-0000-7000-8000-0000000000bb", "name": "A",
            "email": "a@example.test", "email_verified": true, "is_anonymous": false},
            "principal": {"type": "user", "scopes": []}, "workspaces": []}));
    });
    let path = tmp();
    qj(&path).args(["login", "--api", &server.base_url(), "--email", "a@example.test", "--code", "123456"]).assert().success();
    sign_in.assert();
    assert!(std::fs::read_to_string(&path).unwrap().contains("token = \"sess_abc\""));
}

#[test]
fn login_needs_an_email_or_a_token() {
    qj(&tmp()).args(["login", "--api", "http://127.0.0.1:9"])
        .assert().code(2).stderr(predicates::str::contains("pass --email or --token"));
}

#[test]
fn selfhost_doctor_is_a_stub_until_plan_07() {
    qj(&tmp()).args(["selfhost", "doctor"]).assert().code(2).stderr(predicates::str::contains("not implemented"));
}
```

`predicates` (the matcher crate `assert_cmd` is built on) is a dev-dependency.

Unit tests in `config.rs` (`#[cfg(test)]`): `resolve(Some("http://a/"), None, &file)` gives `api_url == "http://a"`; a flag beats the file for both fields; the file is used when no flag is given; with neither, `api_url == "https://api.quincejam.com"` and `token == None`; `load` of a missing path is the default.

- [ ] **Step 2: Run it and see it fail**

Run: `cargo test -p qj-cli --test cli`
Expected: FAIL, the binary prints the Plan 01 placeholder output; every assertion on stdout or the exit code fails.

- [ ] **Step 3: Implement `cli.rs`, `config.rs`, `commands/{mod,login,boards,selfhost}.rs`, `main.rs`**

`main.rs` runs a tokio runtime, dispatches, and maps `anyhow::Error` to `error: <message>` and exit code 1. The `Selfhost` variant calls `commands::selfhost::run(args)`.

- [ ] **Step 4: Run the tests and see them pass**

Run: `cargo test -p qj-cli && cargo clippy -p qj-cli -- -D warnings`
Expected: `test result: ok. 7 passed` for `cli`, plus the `config` unit tests.

- [ ] **Step 5: Commit**

```bash
git add crates/qj-cli Cargo.toml Cargo.lock
git commit -m "feat(cli): qj login and qj boards list"
```

---

### Task 14: `qj board watch`

**Files:**
- Create: `crates/qj-cli/src/wire.rs`, `crates/qj-cli/src/commands/watch.rs`, `crates/qj-cli/tests/watch.rs`
- Generated: `crates/qj-cli/schema/frames.schema.json` (`GEN_ONLY=wire bash tools/gen/gen-sdks.sh`)
- Modify: `crates/qj-cli/Cargo.toml` (dependencies `tokio-tungstenite` with feature `rustls-tls-webpki-roots`, `futures-util`, `typify`, `rmp-serde`, `serde_bytes`), `crates/qj-cli/src/commands/mod.rs`, `crates/qj-cli/src/cli.rs`

**Interfaces:**
- Consumes: `qj_sdk` (`client.board_ticket_create().board_id(id).body(..).send()`, `types::Ticket { ws_url, .. }`); `qj_doc::{BoardDoc, board_to_text}`; `frames.schema.json` with `$defs` `HelloBody`, `Peer`, `LeaveBody`, `ErrorFrameBody` (contract 5.9). Verified: `typify::import_types!(schema = "...", replace = { Name = path })`; `rmp_serde::from_slice` decodes a MessagePack `bin` into `serde_bytes::ByteBuf` and not into `Vec<u8>` or `serde_json::Value`; `tokio_tungstenite::connect_async(url)`, `Message::Binary(bytes.into())`, `Message::Close(Some(frame))` with `u16::from(frame.code)`; a rejected upgrade is `tungstenite::Error::Http(response)` carrying the status and body.
- Produces:
  ```rust
  // wire.rs
  pub const HELLO: u8 = 0x01; pub const UPDATE: u8 = 0x02; pub const SYNC: u8 = 0x03; pub const SYNC_REPLY: u8 = 0x04;
  pub const SNAPSHOT_REQ: u8 = 0x05; pub const SNAPSHOT: u8 = 0x06; pub const PRESENCE: u8 = 0x10; pub const JOIN: u8 = 0x11;
  pub const LEAVE: u8 = 0x12; pub const SIGNAL: u8 = 0x20; pub const ERROR: u8 = 0x7f;
  pub const PROTOCOL_VERSION: u8 = 1;
  pub mod generated {
      typify::import_types!(schema = "schema/frames.schema.json", replace = { HelloBody = crate::wire::HelloBody });
  }
  /// Hand-written because the JSON Schema cannot say "MessagePack bin" for vv.
  #[derive(Debug, Clone, Serialize, Deserialize)]
  pub struct HelloBody { pub seq: u64, pub vv: serde_bytes::ByteBuf, pub codec: String, pub peers: Vec<generated::Peer>,
      pub cid: String, pub role: String, pub mode: String }
  #[derive(Debug)]
  pub enum Frame { Hello(HelloBody), Update(Vec<u8>), SyncReply(Vec<u8>), Snapshot(Vec<u8>), Join(generated::Peer),
      Leave(generated::LeaveBody), Error(generated::ErrorFrameBody), Ignored(u8) }   // PRESENCE and SIGNAL are Ignored
  #[derive(Debug, PartialEq)]
  pub enum WireError { Empty, UnknownType(u8), Version(u8), Body(String) }
  pub fn decode(data: &[u8]) -> Result<Frame, WireError>;
  pub fn encode_sync(vv: &[u8]) -> Vec<u8>;
  ```
  `watch` behaviour, one line per event on stdout:
  - Mint a ticket, connect to `ws_url` as given. One ticket per attempt.
  - Upgrade rejected with HTTP 4xx: print `error: <code>: <message>` from the JSON body (plus ` (<feature_key> <current>/<limit>)` when `feature_key` is present) and exit 1 without retrying. The exception is HTTP 401 with code `REVOKED`, which is retried like a 4401 close (the 4401 rule below). HTTP 5xx and network errors are retried.
  - `HELLO`: print `hello seq=<seq> peers=<n> codec=<codec> role=<role>`, where `<n>` counts the peers whose `cid` differs from the `cid` of the HELLO (contract 5.9: `peers` lists the other live sockets and never the receiver, so the filter is defensive only); a codec other than `loro-v1` is `error: unsupported codec <codec>`, exit 1; then send `encode_sync(doc.version_vector())`. The local document starts as `BoardDoc::from_bytes(&[])`, so the first sync asks for everything.
  - `UPDATE`, `SYNC_REPLY`, `SNAPSHOT` with a non-empty payload: import, print `update bytes=<n> notes=<count>`, and with `--text` print `board_to_text` after it. A payload Loro rejects prints `warn: undecodable update (<n> bytes)` on stderr and the loop continues.
  - `JOIN`: `join cid=<cid> uid=<uid> role=<role>`. `LEAVE`: `leave cid=<cid>`. `ERROR`: stderr `error: <code>: <message>`.
  - Close 4410, 1008 or 1009: stderr `error: closed <code> <reason>`, exit 1. Any other close: reconnect with a new ticket after 250 ms, doubling to at most 10 s; 5 consecutive attempts without `HELLO` exit 1 with `error: connect_failed`.
  - Close 4401 is not final (`spec/ws-protocol.md` section 7): print `warn: access revoked (4401), reconnecting` on stderr, wait at least 1,000 ms (the larger of that and the current backoff), mint a new ticket and connect again. The same wait applies after an upgrade rejected with 401 `REVOKED`. A ticket request the api refuses with 401, 403 or 404 ends the command: `error: <code>: <message>`, exit 1. The `HELLO` of the new connection prints the role the user has now.
  - `--once`: exit 0 after the first `SYNC_REPLY` or `SNAPSHOT` that follows `HELLO`. Ctrl-C: close with 1000, exit 0.

- [ ] **Step 1: Copy the schema**

Run: `GEN_ONLY=wire bash tools/gen/gen-sdks.sh && grep -c '"HelloBody"' crates/qj-cli/schema/frames.schema.json`
Expected: `1` or more.

- [ ] **Step 2: Write the failing tests**

Unit tests in `wire.rs` (`#[cfg(test)]`):

```rust
#[derive(serde::Serialize)]
struct Hello<'a> { seq: u64, vv: &'a serde_bytes::Bytes, codec: &'a str, peers: Vec<u8>, cid: &'a str, role: &'a str, mode: &'a str }
fn hello_frame(version: u8) -> Vec<u8> {
    let body = rmp_serde::to_vec_named(&Hello { seq: 3, vv: serde_bytes::Bytes::new(&[1, 2, 3]), codec: "loro-v1",
        peers: vec![], cid: "c1", role: "viewer", mode: "hosted" }).unwrap();
    [vec![HELLO, version], body].concat()
}
#[test]
fn type_bytes_match_the_protocol() {
    assert_eq!([HELLO, UPDATE, SYNC, SYNC_REPLY, SNAPSHOT_REQ, SNAPSHOT, PRESENCE, JOIN, LEAVE, SIGNAL, ERROR],
        [0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x10, 0x11, 0x12, 0x20, 0x7f]);
    assert_eq!(PROTOCOL_VERSION, 1);
}
#[test]
fn decodes_hello_with_a_binary_version_vector() {
    match decode(&hello_frame(1)).unwrap() {
        Frame::Hello(h) => { assert_eq!(h.seq, 3); assert_eq!(h.vv.as_ref(), &[1, 2, 3]); assert_eq!(h.codec, "loro-v1"); }
        other => panic!("{other:?}"),
    }
}
#[test]
fn rejects_what_it_cannot_read() {
    assert_eq!(decode(&hello_frame(2)).unwrap_err(), WireError::Version(2));
    assert_eq!(decode(&[]).unwrap_err(), WireError::Empty);
    assert_eq!(decode(&[0x55]).unwrap_err(), WireError::UnknownType(0x55));
    assert!(matches!(decode(&[JOIN, 0xc1]).unwrap_err(), WireError::Body(_)));
}
#[test]
fn raw_frames_keep_their_payload() {
    assert!(matches!(decode(&[UPDATE, 9, 9]).unwrap(), Frame::Update(b) if b == [9, 9]));
    assert!(matches!(decode(&[SYNC_REPLY]).unwrap(), Frame::SyncReply(b) if b.is_empty()));
    assert!(matches!(decode(&[PRESENCE, 0x80]).unwrap(), Frame::Ignored(0x10)));
    assert_eq!(encode_sync(&[1, 2]), [0x03, 1, 2]);
}
```

Integration tests in `crates/qj-cli/tests/watch.rs`. A helper `fake_room(script)` binds `127.0.0.1:0`, accepts one WebSocket with `tokio_tungstenite::accept_async`, runs the script and returns the port; `ticket_mock(server, board_id, port)` answers `POST /v1/boards/<id>/ticket` with a `Ticket` whose `ws_url` is `ws://127.0.0.1:<port>/v1/boards/<id>/ws?ticket=t`. `run_qj(args: &[&str]) -> std::process::Output` runs the binary with `tokio::task::spawn_blocking` and an isolated `QJ_CONFIG`. In each test below `api` is the `httpmock::MockServer`, `ticket` is the mock returned by `ticket_mock`, `BOARD` is `"0198c0de-0000-7000-8000-000000000001"` and `KEY` is the key constant of `tests/cli.rs`; the comment at the top of each test is the script its fake room runs.

```rust
#[tokio::test(flavor = "multi_thread")]
async fn watch_once_syncs_and_prints_the_board() {
    // room: send HELLO (v1, seq 0, empty vv, codec loro-v1, role viewer); read one frame and assert its first byte is 0x03;
    // reply SNAPSHOT with the snapshot of a BoardDoc holding Note { id: "a", x: 10.0, y: 20.5, text: "from js" }.
    let out = run_qj(&["board", "watch", BOARD, "--once", "--text", "--api", &api.base_url(), "--token", KEY]).await;
    assert_eq!(out.status.code(), Some(0));
    let stdout = String::from_utf8(out.stdout).unwrap();
    assert!(stdout.contains("hello seq=0 peers=0 codec=loro-v1 role=viewer"));
    assert!(stdout.contains("update bytes="));
    assert!(stdout.contains("qj-board 0\nnote a 10 20.5 \"from js\"\n"));
    ticket.assert();
}

#[tokio::test(flavor = "multi_thread")]
async fn revocation_reconnects_with_a_new_ticket() {
    // room accepts twice: first connection sends HELLO (role editor) then closes with code 4401 and reason "revoked";
    // second sends HELLO with role viewer and an empty SYNC_REPLY.
    let started = std::time::Instant::now();
    let out = run_qj(&["board", "watch", BOARD, "--once", "--api", &api.base_url(), "--token", KEY]).await;
    assert_eq!(out.status.code(), Some(0));
    assert!(started.elapsed() >= std::time::Duration::from_secs(1));     // a ticket of the same second would be refused
    assert!(String::from_utf8(out.stderr).unwrap().contains("warn: access revoked (4401), reconnecting"));
    assert!(String::from_utf8(out.stdout).unwrap().contains("role=viewer"));
    ticket.assert_calls(2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_ticket_after_revocation_exits_1() {
    // room: send HELLO; then, before closing with code 4401, the script deletes `ticket` and mocks the same route
    // with status 404 and body {"code":"NOT_FOUND","message":"Board not found"} (`gone`).
    let out = run_qj(&["board", "watch", BOARD, "--api", &api.base_url(), "--token", KEY]).await;
    assert_eq!(out.status.code(), Some(1));
    assert!(String::from_utf8(out.stderr).unwrap().contains("error: NOT_FOUND: Board not found"));
    gone.assert();              // one more ticket request, and no third
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rejected_upgrade_prints_the_entitlement_error() {
    // raw TCP server: read the request, answer "HTTP/1.1 429 Too Many Requests" with content-type application/json and body
    // {"code":"ENTITLEMENT_EXCEEDED","message":"Editor limit reached","feature_key":"board.max_concurrent_editors","current":5,"limit":5}
    let out = run_qj(&["board", "watch", BOARD, "--api", &api.base_url(), "--token", KEY]).await;
    assert_eq!(out.status.code(), Some(1));
    let stderr = String::from_utf8(out.stderr).unwrap();
    assert!(stderr.contains("error: ENTITLEMENT_EXCEEDED: Editor limit reached (board.max_concurrent_editors 5/5)"));
    ticket.assert();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dropped_connection_mints_a_new_ticket() {
    // room accepts twice: first connection sends HELLO then closes 1011; second sends HELLO and an empty SYNC_REPLY.
    let out = run_qj(&["board", "watch", BOARD, "--once", "--api", &api.base_url(), "--token", KEY]).await;
    assert_eq!(out.status.code(), Some(0));
    ticket.assert_calls(2);
}
```

- [ ] **Step 3: Run them and see them fail**

Run: `cargo test -p qj-cli wire:: ; cargo test -p qj-cli --test watch`
Expected: FAIL, `unresolved module 'wire'`; the `watch` subcommand is unknown (exit code 2).

- [ ] **Step 4: Implement `wire.rs` and `commands/watch.rs`**

- [ ] **Step 5: Run the tests and see them pass**

Run: `cargo test -p qj-cli && cargo clippy -p qj-cli -- -D warnings`
Expected: `ok` for the `wire` unit tests (4) and `watch` (4).

- [ ] **Step 6: Commit**

```bash
git add crates/qj-cli Cargo.lock
git commit -m "feat(cli): qj board watch over the realtime protocol"
```

---

### Task 15: `go/loadgen`

**Files:**
- Create: `go/loadgen/main.go`, `go/loadgen/config.go`, `go/loadgen/run.go`, `go/loadgen/client.go`, `go/loadgen/frames.go`, `go/loadgen/corpus.go`, `go/loadgen/stats.go`, and `_test.go` files for `config`, `frames`, `corpus`, `stats`, `run`
- Modify: `go/loadgen/go.mod` (`go 1.26.12`; require `github.com/GeorgeIpsum/QuinceJam/go/sdk` (resolved through `go.work`), `github.com/coder/websocket v1.8.15`, `github.com/vmihailenco/msgpack/v5 v5.4.1`). Added on 2026-12-25: the `deps` job of CI runs `go mod verify` and `go mod tidy -diff` in each module with `GOWORK=off`, where a requirement that only `go.work` resolves has no source and the job fails. So `go/loadgen/go.mod` also carries `replace github.com/GeorgeIpsum/QuinceJam/go/sdk => ../sdk` next to the `require` line (checked with Go 1.26.12: with it both commands pass under `GOWORK=off`, and the workspace build is unchanged).

**Interfaces:**
- Consumes: `sdk.New`, `BoardsCreateWithResponse`, `BoardTicketCreateWithResponse`, `BoardsDeleteWithResponse`, `ErrorFromResponse` (Task 6); `corpus/corpus.msgpack` (Task 9), embedded with `//go:embed`. `coder/websocket`: `websocket.Dial(ctx, url, opts)`, `conn.Read(ctx)`, `conn.Write(ctx, websocket.MessageBinary, b)`, `conn.Close(websocket.StatusNormalClosure, "")`, `websocket.CloseStatus(err)`, and `conn.SetReadLimit(n)`; the default read limit is 32 KiB, so every connection calls `SetReadLimit(16 << 20)`.
- Produces:
  ```go
  type Config struct {
      API       string // --api, env QJ_API_URL
      APIKey    string // --api-key, env QJ_API_KEY
      Boards    int    // --boards, default 1
      Clients   int    // --clients, default 2; total, spread round-robin over the boards
      Seconds   int    // --seconds, default 10
      MaxP99Ms  int    // --max-p99-ms, default 2000
      JSON      bool   // --json
  }
  func (c Config) Validate() error
  type Report struct {
      Boards        int     `json:"boards"`
      Clients       int     `json:"clients"`
      Seconds       int     `json:"seconds"`
      Sent          int     `json:"sent"`
      Received      int     `json:"received"`
      Expected      int     `json:"expected"`
      FailedClients int     `json:"failed_clients"`
      P50Ms         float64 `json:"p50_ms"`
      P95Ms         float64 `json:"p95_ms"`
      P99Ms         float64 `json:"p99_ms"`
      MaxMs         float64 `json:"max_ms"`
      OK            bool    `json:"ok"`
  }
  func Run(ctx context.Context, cfg Config) (Report, error)
  func percentile(sortedMs []float64, q float64) float64   // nearest rank: sorted[ceil(q*n)-1]; 0 for no samples
  func sendInterval(seconds int) time.Duration             // max(100ms, seconds*1000/200 ms)
  ```
  Rules:
  - `Validate` errors (exit code 2): missing api url or key; `Boards < 1`; `Seconds < 1`; `Clients < 2*Boards` (`need at least 2 clients per board to measure latency`); more than 8 clients on one board (`at most 8 clients per board (corpus streams)`).
  - Run: create the boards through REST, titled `loadgen-<unix seconds>-<i>`; for each client mint a ticket and dial its `ws_url` at once (a ticket lives 60 s); wait up to 10 s for `HELLO` and check byte 1 equals 1; when every client is connected, each sends corpus stream number `(its index on the board)` in order, one `UPDATE` frame per `sendInterval(Seconds)`, for `Seconds`; wait 2 s for stragglers; close with 1000; delete the boards, also after a failure.
  - Rate: at most 10 frames per second per socket, far below the limit of 120.
  - Latency: before writing an update the sender stores `time.Now()` under the key `(board index, FNV-1a 64 of the payload)`; a receiver that reads an `UPDATE` frame with that payload records the elapsed time. `Expected = Sent * (clients on the board - 1)` summed over boards.
  - A client fails when its ticket is not HTTP 201 (contract 6.1; `resp.JSON201 == nil`), the dial fails, no `HELLO` arrives, the socket closes before the end with a code other than 1000, or an `ERROR` frame is fatal or has code `ENTITLEMENT_EXCEEDED`.
  - `OK` is false when `FailedClients > 0`, when there is no latency sample, or when `P99Ms > MaxP99Ms`.
  - Output: without `--json`, one line `boards=2 clients=10 seconds=20 sent=<n> received=<n> expected=<n> failed=<n> p50_ms=<f> p95_ms=<f> p99_ms=<f> max_ms=<f> ok=<bool>`; with `--json`, the `Report` as one JSON object. Exit codes: 0 when `OK`, 1 otherwise, 2 for `Validate` errors.

- [ ] **Step 1: Write the failing tests**

```go
// stats_test.go
func TestPercentileNearestRank(t *testing.T) {
	s := make([]float64, 100)
	for i := range s {
		s[i] = float64(i + 1)
	}
	if percentile(s, 0.50) != 50 || percentile(s, 0.95) != 95 || percentile(s, 0.99) != 99 {
		t.Fatal("nearest rank")
	}
	if percentile([]float64{7}, 0.99) != 7 || percentile(nil, 0.99) != 0 {
		t.Fatal("edge cases")
	}
}

func TestSendIntervalStaysUnderTheFrameLimit(t *testing.T) {
	if sendInterval(20) != 100*time.Millisecond || sendInterval(5) != 100*time.Millisecond || sendInterval(60) != 300*time.Millisecond {
		t.Fatal("interval")
	}
}

// config_test.go
func TestValidate(t *testing.T) {
	ok := Config{API: "http://a", APIKey: "k", Boards: 2, Clients: 10, Seconds: 20, MaxP99Ms: 2000}
	if err := ok.Validate(); err != nil {
		t.Fatal(err)
	}
	for name, c := range map[string]Config{
		"need at least 2 clients per board": {API: "http://a", APIKey: "k", Boards: 2, Clients: 3, Seconds: 1},
		"at most 8 clients per board":       {API: "http://a", APIKey: "k", Boards: 1, Clients: 9, Seconds: 1},
		"QJ_API_KEY":                        {API: "http://a", Boards: 1, Clients: 2, Seconds: 1},
	} {
		if err := c.Validate(); err == nil || !strings.Contains(err.Error(), name) {
			t.Fatalf("%s: %v", name, err)
		}
	}
}
func TestDefaults(t *testing.T) {
	c, err := parseFlags([]string{"--api", "http://a", "--api-key", "k"}, func(string) string { return "" })
	if err != nil || c.Boards != 1 || c.Clients != 2 || c.Seconds != 10 || c.MaxP99Ms != 2000 || c.JSON {
		t.Fatalf("%+v %v", c, err)
	}
}

// frames_test.go
func TestFrameBytes(t *testing.T) {
	if frameHello != 0x01 || frameUpdate != 0x02 || frameError != 0x7f || protocolVersion != 1 {
		t.Fatal("constants")
	}
	body, _ := msgpack.Marshal(map[string]any{"seq": 0, "vv": []byte{}, "codec": "loro-v1", "peers": []any{}, "cid": "c", "role": "editor", "mode": "hosted"})
	h, err := decodeHello(append([]byte{frameHello, 1}, body...))
	if err != nil || h.Codec != "loro-v1" || h.Cid != "c" {
		t.Fatalf("%+v %v", h, err)
	}
	if _, err := decodeHello(append([]byte{frameHello, 2}, body...)); err == nil {
		t.Fatal("version 2 must be rejected")
	}
}

// corpus_test.go
func TestCorpusShape(t *testing.T) {
	c, err := loadCorpus()
	if err != nil || c.Version != 1 || c.Codec != "loro-v1" || len(c.Streams) != 8 {
		t.Fatalf("%v", err)
	}
	for _, s := range c.Streams {
		if len(s) != 200 || len(s[0]) == 0 {
			t.Fatal("each stream has 200 non-empty updates")
		}
	}
}
```

`run_test.go` starts one `httptest.Server` that plays api and rt: `POST /v1/boards` (201 with a `Board`, counting creations), `DELETE /v1/boards/{id}` (204, counting deletions), `POST /v1/boards/{id}/ticket` (201 with `ws_url` pointing at the same server), and `GET /v1/boards/{id}/ws` (accepts with `websocket.Accept`, sends `HELLO`, relays every `UPDATE` frame unchanged to the other sockets of that board after an optional delay).

```go
func TestRunMeasuresRelayLatency(t *testing.T) {
	fake := newFakeStack(t, fakeOptions{})
	r, err := Run(context.Background(), Config{API: fake.URL, APIKey: "k", Boards: 1, Clients: 2, Seconds: 1, MaxP99Ms: 2000})
	if err != nil || !r.OK || r.FailedClients != 0 || r.Sent == 0 || r.Received != r.Expected {
		t.Fatalf("%+v %v", r, err)
	}
	if fake.created.Load() != 1 || fake.deleted.Load() != 1 || fake.tickets.Load() != 2 {
		t.Fatalf("created=%d deleted=%d tickets=%d", fake.created.Load(), fake.deleted.Load(), fake.tickets.Load())
	}
}
func TestRunFailsWhenP99IsOverTheThreshold(t *testing.T) {
	fake := newFakeStack(t, fakeOptions{relayDelay: 300 * time.Millisecond})
	r, _ := Run(context.Background(), Config{API: fake.URL, APIKey: "k", Boards: 1, Clients: 2, Seconds: 1, MaxP99Ms: 100})
	if r.OK || r.P99Ms < 300 {
		t.Fatalf("%+v", r)
	}
}
func TestRunCountsFailedClientsAndStillDeletesBoards(t *testing.T) {
	fake := newFakeStack(t, fakeOptions{ticketStatus: 429,
		ticketBody: `{"code":"ENTITLEMENT_EXCEEDED","message":"x","feature_key":"board.max_concurrent_editors","current":5,"limit":5}`})
	r, _ := Run(context.Background(), Config{API: fake.URL, APIKey: "k", Boards: 1, Clients: 2, Seconds: 1, MaxP99Ms: 2000})
	if r.OK || r.FailedClients != 2 || fake.deleted.Load() != 1 {
		t.Fatalf("%+v deleted=%d", r, fake.deleted.Load())
	}
}
```

- [ ] **Step 2: Run them and see them fail**

Run: `cd go/loadgen && go test ./...`
Expected: FAIL, `undefined: percentile`, `undefined: Config`, `undefined: Run`.

- [ ] **Step 3: Implement the package to the Produces block**

`parseFlags(args []string, getenv func(string) string) (Config, error)` uses the standard `flag` package, which accepts both `-name` and `--name`.

- [ ] **Step 4: Run the tests and see them pass**

Run: `cd go/loadgen && go vet ./... && go test ./... && grep "^go " go.mod`
Expected: `ok  github.com/GeorgeIpsum/QuinceJam/go/loadgen`; `go 1.26.12`, never a higher line.

- [ ] **Step 5: Commit**

```bash
git add go/loadgen
git commit -m "feat(loadgen): WebSocket load generator with latency percentiles"
```

---

### Task 16: SPA shell: boot, router, sign-in, workspace and board list

**Files:**
- Create: `apps/web/index.html` and `apps/web/vite.config.ts` (both replace the placeholders Plan 01 Task 5 wrote), `apps/web/src/app/main.tsx`, `apps/web/src/app/boot.ts`, `apps/web/src/app/router.ts`, `apps/web/src/app/errors.ts`, `apps/web/src/app/services.tsx`, `apps/web/src/app/App.tsx`, `apps/web/src/app/pages/LoginPage.tsx`, `apps/web/src/app/pages/HomePage.tsx`, `apps/web/src/app/pages/InvitePage.tsx`, and tests `boot.test.ts`, `router.test.ts`, `errors.test.ts` next to their sources; `apps/web/vitest.app.config.ts`, `apps/web/tsconfig.app.json`
- Modify: `apps/web/vitest.config.ts` (Plan 01's workers-pool config; restrict it to the Worker tests, see the layout table after the Interfaces block), `apps/web/package.json` (dependencies `react`, `react-dom`, `@quincejam/sdk`, `@quincejam/auth`, `@quincejam/doc-engine-wasm`, `loro-crdt`, `uuidv7`; devDependencies `vite`, `@vitejs/plugin-react`, `@types/react`, `@types/react-dom`, `@playwright/test`, `vitest`, `@quincejam/config`; scripts: `build` stays Plan 01's `vite build && wrangler deploy --dry-run --outdir dist/worker && mv dist/worker/worker.js dist/worker/index.js`, unchanged and with the `mv` (wrangler names the bundle `worker.js` after `main`; Plans 07 and 08 read `dist/worker/index.js`, and `packages/config/test/wrangler.test.ts` pins the script); `dev` and `dev:workers` stay as Plan 01 wrote them; `test` becomes `vitest run && vitest run --config vitest.app.config.ts`; `check` becomes `tsc --noEmit && tsc --noEmit -p tsconfig.app.json`; `test:e2e` becomes `playwright test -c e2e/playwright.config.ts`)

**Interfaces:**
- Consumes: `GET /.well-known/quincejam.json` returning `{ api_url, rt_url, web_url, version, runtime }` (contract 4.9); `createQjAuthClient(apiUrl)` from `@quincejam/auth/client`; `createQjClient`, `unwrap`, `listAll`, `QjApiError`, `meGet`, `boardsList`, `boardsCreate` from `@quincejam/sdk`.
- Produces:
  ```ts
  // boot.ts
  export interface RuntimeConfig { apiUrl: string; rtUrl: string; webUrl: string; version: string; runtime: "cloudflare" | "selfhost" }
  export function loadRuntimeConfig(fetchImpl?: typeof fetch): Promise<RuntimeConfig>;
  // router.ts
  export type Route =
    | { name: "login" } | { name: "home" }
    | { name: "debugSync"; boardId: string; share?: string }
    | { name: "share"; token: string }
    | { name: "invite"; invitationId: string }                     // /invite/:invitationId, the URL of Plan 03's workspace-invite email
    | { name: "notFound" };
  export function matchRoute(pathname: string, search?: string): Route;
  export function navigate(to: string): void;                    // history.pushState plus a popstate event
  // errors.ts
  export function describeError(err: unknown): { code: string; text: string };
  // services.tsx
  export interface Services { config: RuntimeConfig; sdk: Client; auth: ReturnType<typeof createQjAuthClient> }
  export const ServicesContext: React.Context<Services | null>;
  export function useServices(): Services;
  ```
  - `vite.config.ts`: `plugins: [react()]`, `build: { outDir: "dist/client", target: "es2023" }`, `server: { port: 5173, strictPort: true, proxy }`, `preview: { port: 5173, strictPort: true, proxy }`, where `proxy` maps each of `/api`, `/rt`, `/jobs`, `/healthz`, `/.well-known` to `{ target: "http://localhost:8787", ws: true }`.
  - `main.tsx` calls `loadRuntimeConfig()` once, builds `createQjClient({ apiUrl, credentials: "include" })` and `createQjAuthClient(apiUrl)`, renders `App`. No URL is baked into the bundle.
  - `App` loads `meGet`. A 401 on any route except `/login` and `/s/:token` navigates to `/login`.
  - `/invite/:invitationId` (`InvitePage`; the link target of the `workspace-invite` message, contract 5.3): `invitationId` must be a UUID, else `notFound`. A signed-out visitor is sent to `/login` by the rule above and returns to the link after signing in. Signed in, the page shows `invite-accept`; clicking it calls `auth.organization.acceptInvitation({ invitationId })`, then `navigate("/")`; a failure shows `invite-error` with `describeError(...).text`. Nothing is accepted on page load.
  - `/login`: input `data-testid="login-email"`, button `login-magic-link-submit` calling `auth.signIn.magicLink({ email, callbackURL: config.webUrl + "/" })`, and `login-sent` shown after success; a failure shows `login-error` with `describeError(...).text`.
  - `/`: `user-menu` (the email and a `sign-out` button), `workspace-list` (one `workspace-item` per `me.workspaces`; the selected one is `me.principal.workspace_id`, else the first), `board-list` (one `board-item` link per board of the selected workspace, `href="/debug/sync/<id>"`, loaded with `listAll`), `board-create` (creates a board titled `Untitled board` in the selected workspace, then reloads the list), `board-error` (`describeError(...).text` of the last failed create).
  - `describeError`: for a `QjApiError` with code `ENTITLEMENT_EXCEEDED` the text is `ENTITLEMENT_EXCEEDED: <feature_key> <current>/<limit>`; for another `QjApiError` it is `<code>: <message>`; otherwise code `INTERNAL` and the error's message.

Test and type-check layout of `apps/web` (contract 8.4). The package holds three kinds of test file, and each runner must see only its own:

| Files | Runner | Config |
|---|---|---|
| `test/**/*.test.ts` (Plan 01, the front-door Worker) | vitest in workerd | `vitest.config.ts`: wrap Plan 01's export as `mergeConfig(workersProject({ ...unchanged options }), { test: { include: ["test/**/*.test.ts"] } })` with `mergeConfig` from `vitest/config`. Without the `include`, vitest's default pattern also collects `src/app/**/*.test.ts` and `e2e/*.spec.ts` into the Workers pool. |
| `src/app/**/*.test.ts` (this plan) | vitest in Node | `vitest.app.config.ts`: `defineConfig({ test: { environment: "node", include: ["src/app/**/*.test.ts"] } })`. Written out instead of `nodeProject()` because that preset also includes `test/**/*.test.ts`. |
| `e2e/*.spec.ts` (Task 17) | Playwright | `e2e/playwright.config.ts`; matched by neither vitest config. |

`tsconfig.json` stays Plan 01's (Worker types; `include` `src/worker.ts`, `src/env.ts`, `test`). `tsconfig.app.json` extends `@quincejam/config/tsconfig.web.json` with `"include": ["src/app", "e2e", "vite.config.ts", "vitest.app.config.ts"]` and `"types": ["node", "vite/client"]`; add `@types/node` to devDependencies.

- [ ] **Step 1: Write the failing tests**

```ts
// boot.test.ts
import { expect, test } from "vitest";
import { loadRuntimeConfig } from "./boot";

const respond = (body: unknown, status = 200) => (async () => Response.json(body, { status })) as typeof fetch;

test("maps the well-known document", async () => {
  let url = "";
  const config = await loadRuntimeConfig((async (input: RequestInfo) => {
    url = String(input);
    return Response.json({ api_url: "http://localhost:5173/api", rt_url: "http://localhost:5173/rt",
      web_url: "http://localhost:5173", version: "dev", runtime: "cloudflare" });
  }) as typeof fetch);
  expect(url).toBe("/.well-known/quincejam.json");
  expect(config).toEqual({ apiUrl: "http://localhost:5173/api", rtUrl: "http://localhost:5173/rt",
    webUrl: "http://localhost:5173", version: "dev", runtime: "cloudflare" });
});
test("a missing key or a failed fetch is a readable error", async () => {
  await expect(loadRuntimeConfig(respond({ api_url: "x" }))).rejects.toThrow(/quincejam\.json.*rt_url/);
  await expect(loadRuntimeConfig(respond({}, 503))).rejects.toThrow(/quincejam\.json.*503/);
});

// router.test.ts
import { expect, test } from "vitest";
import { matchRoute } from "./router";

const ID = "0198c0de-0000-7000-8000-000000000001";
test("routes", () => {
  expect(matchRoute("/")).toEqual({ name: "home" });
  expect(matchRoute("/login")).toEqual({ name: "login" });
  expect(matchRoute(`/debug/sync/${ID}`)).toEqual({ name: "debugSync", boardId: ID });
  expect(matchRoute(`/debug/sync/${ID}`, "?share=tok")).toEqual({ name: "debugSync", boardId: ID, share: "tok" });
  expect(matchRoute("/s/AbC-_123")).toEqual({ name: "share", token: "AbC-_123" });
  expect(matchRoute(`/invite/${ID}`)).toEqual({ name: "invite", invitationId: ID });
  expect(matchRoute("/invite/nope")).toEqual({ name: "notFound" });
  expect(matchRoute("/debug/sync/not-a-uuid")).toEqual({ name: "notFound" });
  expect(matchRoute("/nope")).toEqual({ name: "notFound" });
});

// errors.test.ts
import { QjApiError } from "@quincejam/sdk";
import { expect, test } from "vitest";
import { describeError } from "./errors";

const apiError = (status: number, body: Record<string, unknown>) =>
  Object.assign(Object.create(QjApiError.prototype), { status, code: body.code, message: body.message, body });
test("entitlement denials show the key and the numbers", () =>
  expect(describeError(apiError(429, { code: "ENTITLEMENT_EXCEEDED", message: "Board limit reached",
    feature_key: "boards.max_per_workspace", current: 3, limit: 3 })))
    .toEqual({ code: "ENTITLEMENT_EXCEEDED", text: "ENTITLEMENT_EXCEEDED: boards.max_per_workspace 3/3" }));
test("other errors show code and message", () => {
  expect(describeError(apiError(403, { code: "FORBIDDEN", message: "No access" })).text).toBe("FORBIDDEN: No access");
  expect(describeError(new Error("offline"))).toEqual({ code: "INTERNAL", text: "offline" });
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm --filter @quincejam/sdk build && pnpm --filter @quincejam/web exec vitest run --config vitest.app.config.ts`
Expected: FAIL, `Cannot find module './boot'`, `'./router'`, `'./errors'` (create `vitest.app.config.ts` first if the command reports no config).

- [ ] **Step 3: Write the two vitest configs and `tsconfig.app.json` from the layout table, then implement `boot.ts`, `router.ts`, `errors.ts`, the shell, `LoginPage`, `HomePage` and `InvitePage` to the Produces block**

- [ ] **Step 4: Run tests, typecheck and build**

Run: `pnpm --filter @quincejam/web test && pnpm --filter @quincejam/web check && pnpm --filter @quincejam/web build && ls apps/web/dist/client/index.html`
Expected: two vitest runs, both green: the Worker run with Plan 01's `test/worker.test.ts` only, then the app run with 5 tests in 3 files; the built `index.html` is listed. `grep -rl "localhost\|quincejam.com" apps/web/dist/client/assets || echo none` prints `none`.

- [ ] **Step 5: Commit**

```bash
git add apps/web pnpm-lock.yaml
git commit -m "feat(web): SPA shell with magic-link sign-in and board list"
```

---

### Task 17: Two-client sync page, share landing, Playwright suite

**Files:**
- Create: `apps/web/src/app/debug/peer.ts`, `apps/web/src/app/debug/fake-room.ts` (test support), `apps/web/src/app/debug/peer.test.ts`, `apps/web/src/app/pages/DebugSyncPage.tsx`, `apps/web/src/app/pages/ShareLandingPage.tsx`, `apps/web/e2e/playwright.config.ts`, `apps/web/e2e/helpers.ts`, `apps/web/e2e/login.spec.ts`, `apps/web/e2e/boards.spec.ts`, `apps/web/e2e/sync.spec.ts`, `apps/web/e2e/share.spec.ts`, `apps/web/e2e/.gitignore` (`.results`)
- Modify: `apps/web/src/app/App.tsx` (route the two pages)

**Interfaces:**
- Consumes: `connectBoard`, `RealtimeClient`, `RealtimeStatus`, `createMemoryTransportPair`, `frame`, `decodeFrame`, `DOC_SCHEMA_VERSION` from `@quincejam/sdk/realtime`; `boardTicketCreate`, `shareLinksResolve`, `adminBoardStats`, `unwrap` from `@quincejam/sdk`; `init`, `schemaVersion`, `newBoardDoc`, `validateBoardDoc`, `boardToText` from `@quincejam/doc-engine-wasm`; `loro-crdt/web` in the browser (`import initLoro, { LoroDoc, LoroMap, VersionVector } from "loro-crdt/web"`, no Vite plugin needed) and `loro-crdt` in Node tests; `doc.subscribeLocalUpdates(cb)`, `VersionVector.decode(bytes)`; `GET /internal/outbox?to=` with `X-QJ-Internal-Token: dev-internal-token` (contract D14); share headers `X-QJ-Share-Token`, `X-QJ-Share-Password`.
- Produces:
  ```ts
  // debug/peer.ts
  export const LOCAL_BATCH_MS = 50;
  export interface LoroModule { LoroDoc: typeof import("loro-crdt").LoroDoc; LoroMap: typeof import("loro-crdt").LoroMap;
    VersionVector: typeof import("loro-crdt").VersionVector }
  export interface DocEngine { newBoardDoc(): Uint8Array; validateBoardDoc(bytes: Uint8Array): string[]; boardToText(bytes: Uint8Array): string }
  export interface DebugPeer {
    readonly status: RealtimeStatus;
    readonly lastError: string | null;       // "<code>: <message>" of the last ERROR frame
    text(): string;                          // engine.boardToText(snapshot)
    problems(): string[];                    // engine.validateBoardDoc(snapshot)
    addNote(text: string): string;           // returns the new node id (uuidv7 without dashes)
    onChange(listener: () => void): () => void;
    close(): void;
  }
  export function createDebugPeer(deps: { loro: LoroModule; engine: DocEngine; connect: () => RealtimeClient }): DebugPeer;
  ```
  Peer rules: the document starts by importing `engine.newBoardDoc()`. On every `hello`: `client.sync(doc.oplogVersion().encode())`, then send `doc.export({ mode: "update", from: VersionVector.decode(hello.vv) })` when it is not empty. On `update`: `doc.import(bytes)`. `addNote` writes `{ kind: "note", x, y, text }` under `nodes` and marks the peer dirty; a `LOCAL_BATCH_MS` interval calls `doc.commit()` when dirty, and the `subscribeLocalUpdates` callback sends the resulting bytes with `client.sendUpdate`, so edits inside one 50 ms window travel as one frame (spec 8.2: clients batch every 50 to 100 ms).

  `/debug/sync/:boardId`: two peers, A and B, each with its own `connectBoard` and its own ticket (`boardTicketCreate` with body `{}` and, when the route has `share`, the header `X-QJ-Share-Token`). The page calls `init()` and `initLoro()` with no argument, so both `.wasm` files are fetched by URL and compiled with `WebAssembly.instantiateStreaming`; never inline them. Elements: `sync-status` (`connected` when both peers are `open`, `closed` when either is `closed`, else `connecting`), `sync-peer-a` and `sync-peer-b` (`<pre>` of `text()`), `sync-add-a` and `sync-add-b` (add note `a-<n>` or `b-<n>`), `sync-converged` (`true` when both are open and the two texts are equal, else `false`), `sync-problems` (validation messages of both peers joined by `; `, empty when valid), `sync-error` (`lastError` of either peer), `sync-snapshot-key` (`snapshot_key` from `adminBoardStats`, polled every 5 s, `none` until a snapshot exists, hidden when the call is forbidden).

  `/s/:token`: `shareLinksResolve`; shows `share-board-title` and `share-role`; `share-password` input when `requires_password`; `share-open` mints nothing itself: when there is no session and `allow_anonymous` is true it calls `auth.signIn.anonymous()`, when there is no session and it is false it navigates to `/login`, then it navigates to `/debug/sync/<board_id>?share=<token>`. An invalid token shows `share-error` with `describeError(...).text`.

  `e2e/playwright.config.ts`: `testDir: "."`, `outputDir: ".results"`, `use: { baseURL: "http://localhost:5173" }`, one chromium project, `webServer` (both with `cwd` at the repo root, `reuseExistingServer: !process.env.CI`):
  1. `pnpm exec wrangler dev -c apps/web/wrangler.jsonc -c apps/api/wrangler.jsonc -c apps/rt/wrangler.jsonc -c apps/jobs/wrangler.jsonc --persist-to .wrangler/e2e-state --port 8787`, ready at `http://localhost:8787/api/healthz`.
  2. `pnpm --filter @quincejam/web exec vite preview`, ready at `http://localhost:5173/healthz`.

  The browser enters through port 5173 because the development values of `PUBLIC_WEB_URL`, `PUBLIC_API_URL` and `PUBLIC_RT_URL` name that origin; magic-link URLs and Better Auth's origin check depend on it. Port 8787 still serves the built assets.

  `e2e/helpers.ts`: `uniqueEmail(): string` (`e2e-<Date.now()>-<random>@example.test`) and `signIn(page, email): Promise<void>` (go to `/login`, fill `login-email`, click `login-magic-link-submit`, wait for `login-sent`, poll `GET /api/internal/outbox?to=<email>` with the internal token until it is 200, open `tags.url`, wait for `user-menu`).

- [ ] **Step 1: Write the failing unit test** (`debug/peer.test.ts`)

The test uses `createFakeRoom(loro: LoroModule): { connect(): Transport; readonly updateFrames: number }` from `fake-room.ts`. The room holds a server-side `LoroDoc`. For each `connect()` it makes a memory transport pair, sends `HELLO` (with the room's version vector) on the server side, answers `SYNC` with `SYNC_REPLY` of `export({ mode: "update", from })`, imports every `UPDATE`, counts it in `updateFrames` and relays the frame to the other clients. It returns the client side.

```ts
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import init, * as engine from "@quincejam/doc-engine-wasm";
import { DOC_SCHEMA_VERSION, connectBoard } from "@quincejam/sdk/realtime";
import * as loro from "loro-crdt";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { LOCAL_BATCH_MS, createDebugPeer } from "./peer";
import { createFakeRoom } from "./fake-room";

beforeAll(async () => {
  const wasm = createRequire(import.meta.url).resolve("@quincejam/doc-engine-wasm/pkg/qj_doc_bg.wasm");
  await init({ module_or_path: await readFile(wasm) });
});
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const peerIn = (room: ReturnType<typeof createFakeRoom>) => createDebugPeer({ loro, engine,
  connect: () => connectBoard({ getTicket: async () => ({ ticket: "t", ws_url: "ws://fake" }), transport: () => room.connect() }) });

test("the wasm engine and the protocol agree on the schema version", () =>
  expect(engine.schemaVersion()).toBe(DOC_SCHEMA_VERSION));

test("two peers converge on a valid board", async () => {
  const room = createFakeRoom(loro);
  const a = peerIn(room); const b = peerIn(room);
  await vi.advanceTimersByTimeAsync(10);
  expect([a.status, b.status]).toEqual(["open", "open"]);
  a.addNote("hello from a");
  await vi.advanceTimersByTimeAsync(LOCAL_BATCH_MS + 10);
  b.addNote("hello from b");
  await vi.advanceTimersByTimeAsync(LOCAL_BATCH_MS + 10);
  expect(a.text()).toBe(b.text());
  expect(a.text()).toContain('"hello from a"'); expect(a.text()).toContain('"hello from b"');
  expect(a.text().startsWith("qj-board 0\n")).toBe(true);
  expect([a.problems(), b.problems()]).toEqual([[], []]);
});

test("edits inside one 50 ms window travel as one UPDATE frame", async () => {
  const room = createFakeRoom(loro); const a = peerIn(room); peerIn(room);
  await vi.advanceTimersByTimeAsync(10);
  const before = room.updateFrames;
  a.addNote("one"); a.addNote("two"); a.addNote("three");
  await vi.advanceTimersByTimeAsync(LOCAL_BATCH_MS + 10);
  expect(room.updateFrames - before).toBe(1);
});

test("a peer that joins later receives the existing notes through SYNC", async () => {
  const room = createFakeRoom(loro); const a = peerIn(room);
  await vi.advanceTimersByTimeAsync(10);
  a.addNote("early"); await vi.advanceTimersByTimeAsync(LOCAL_BATCH_MS + 10);
  const late = peerIn(room); await vi.advanceTimersByTimeAsync(10);
  expect(late.text()).toBe(a.text());
});
```

The `./pkg/qj_doc_bg.wasm` export this resolves is part of `packages/doc-engine-wasm/package.json` since Plan 01 Task 8 (contract 3.1).

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/doc-engine-wasm build && pnpm --filter @quincejam/web exec vitest run --config vitest.app.config.ts peer`
Expected: FAIL, `Cannot find module './peer'`.

- [ ] **Step 3: Implement `peer.ts` and the fake room, then run**

Run: `pnpm --filter @quincejam/web exec vitest run --config vitest.app.config.ts peer`
Expected: PASS, 4 tests.

- [ ] **Step 4: Write the Playwright suite**

```ts
// login.spec.ts
test("magic-link sign-in lands on the workspace list", async ({ page }) => {
  const email = uniqueEmail();
  await signIn(page, email);
  await expect(page.getByTestId("user-menu")).toContainText(email);
  await expect(page.getByTestId("workspace-list").getByTestId("workspace-item")).toHaveCount(1);
});

// boards.spec.ts
test("the free plan allows three boards and then returns the standard error", async ({ page }) => {
  await signIn(page, uniqueEmail());
  for (let i = 1; i <= 3; i++) {
    await page.getByTestId("board-create").click();
    await expect(page.getByTestId("board-list").getByTestId("board-item")).toHaveCount(i);
  }
  await page.getByTestId("board-create").click();
  await expect(page.getByTestId("board-error")).toHaveText("ENTITLEMENT_EXCEEDED: boards.max_per_workspace 3/3");
  await expect(page.getByTestId("board-list").getByTestId("board-item")).toHaveCount(3);
});

// sync.spec.ts
test("two clients exchange Loro updates through the board room", async ({ page }) => {
  const wasm: string[] = [];
  const fallbacks: string[] = [];
  page.on("response", (r) => { if (r.headers()["content-type"]?.includes("application/wasm")) wasm.push(r.url()); });
  page.on("console", (m) => { if (m.text().includes("instantiateStreaming")) fallbacks.push(m.text()); });
  await signIn(page, uniqueEmail());
  await page.getByTestId("board-create").click();
  await page.getByTestId("board-item").first().click();
  await expect(page.getByTestId("sync-status")).toHaveText("connected");
  await page.getByTestId("sync-add-a").click();
  await expect(page.getByTestId("sync-peer-b")).toContainText('"a-1"');
  await page.getByTestId("sync-add-b").click();
  await expect(page.getByTestId("sync-peer-a")).toContainText('"b-1"');
  await expect(page.getByTestId("sync-converged")).toHaveText("true");
  await expect(page.getByTestId("sync-problems")).toHaveText("");
  expect(wasm.some((u) => u.includes("qj_doc_bg"))).toBe(true);
  expect(new Set(wasm).size).toBeGreaterThanOrEqual(2);        // qj-doc and loro-crdt, both fetched by URL as application/wasm
  expect(fallbacks).toEqual([]);                               // spec 16.8: streaming compile; the wasm-bindgen loader warns when it falls back
  await page.reload();                                         // a fresh pair of clients must get the state back by SYNC
  await expect(page.getByTestId("sync-status")).toHaveText("connected");
  await expect(page.getByTestId("sync-peer-a")).toContainText('"a-1"');
  await expect(page.getByTestId("sync-peer-a")).toContainText('"b-1"');
  await expect(page.getByTestId("sync-converged")).toHaveText("true");
});

// share.spec.ts
test("an anonymous guest opens a viewer link and cannot edit", async ({ page, browser, baseURL }) => {
  await signIn(page, uniqueEmail());
  await page.getByTestId("board-create").click();
  const boardId = (await page.getByTestId("board-item").first().getAttribute("href"))!.split("/").pop()!;
  const created = await page.evaluate(async (id) => {               // same-origin fetch, so the session cookie is sent
    const res = await fetch(`/api/v1/boards/${id}/share-links`, { method: "POST", credentials: "include",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ role: "viewer", allow_anonymous: true }) });
    return { status: res.status, body: await res.json() };
  }, boardId);
  expect(created.status).toBe(201);
  const token: string = created.body.token;
  const guest = await (await browser.newContext({ baseURL })).newPage();
  await guest.goto(`/s/${token}`);
  await expect(guest.getByTestId("share-board-title")).toHaveText("Untitled board");
  await expect(guest.getByTestId("share-role")).toHaveText("viewer");
  await guest.getByTestId("share-open").click();
  await expect(guest).toHaveURL(new RegExp(`/debug/sync/${boardId}\\?share=`));
  await expect(guest.getByTestId("sync-status")).toHaveText("connected");
  await guest.getByTestId("sync-add-a").click();
  await expect(guest.getByTestId("sync-error")).toContainText("READ_ONLY");
});
```

- [ ] **Step 5: Run the suite and see it fail**

Run: `pnpm db:up && pnpm db:migrate && pnpm db:seed && pnpm turbo run build --filter=@quincejam/web... && pnpm exec playwright install chromium && pnpm test:e2e`
Expected: `login` and `boards` pass; `sync` and `share` FAIL waiting for `sync-status` (the two pages do not exist yet). If `signIn` times out on the outbox poll, the api development variables lack `QJ_OUTBOX = "1"` or `INTERNAL_TOKEN` (contract 4.4, 4.8); that is a Plan 01 or 03 defect, report it instead of working around it.

- [ ] **Step 6: Implement `DebugSyncPage.tsx` and `ShareLandingPage.tsx`, route them in `App.tsx`**

- [ ] **Step 7: Run the suite and see it pass**

Run: `pnpm --filter @quincejam/web build && pnpm test:e2e`
Expected: `4 passed`.

- [ ] **Step 8: Commit**

```bash
git add apps/web
git commit -m "feat(web): two-client sync debug page, share landing and Playwright suite"
```

---

### Task 18: Verify the Done criterion end to end

Done for this plan: every generated SDK and the CLI can list boards, and the drift check passes.

**Files:** none created. Fix forward in the owning task if a step fails.

**Interfaces:**
- Consumes: everything above; `pnpm dev` (contract 4.9: wrangler on port 8787 and Vite on 5173 proxying to it; the development values of `PUBLIC_API_URL` and `PUBLIC_RT_URL` name port 5173, so every client below enters there); `/internal/outbox` with `INTERNAL_TOKEN=dev-internal-token`.

- [ ] **Step 1: Static gates**

Run: `pnpm db:up && pnpm db:migrate && pnpm db:seed && pnpm turbo run lint check test build`
Expected: every task succeeds, including `qj-doc#test`, `qj-sdk#test`, `qj-cli#test`, `sdk#test`, `loadgen#test`, `@quincejam/sdk#test`, `@quincejam/gen#test` (which runs the Python tests), `@quincejam/api#test`, `@quincejam/web#test`.

- [ ] **Step 2: Drift check**

Run: `pnpm gen:check`
Expected: the last line is `check-drift: clean (13 paths)` and the exit code is 0. Then prove the gate bites:

Run: `echo "// drift" >> go/sdk/client.gen.go; bash tools/gen/check-drift.sh; echo "exit=$?"; git checkout go/sdk/client.gen.go`
Expected: `DRIFT: go/sdk/client.gen.go`, `Run pnpm gen and commit the result.`, `exit=1`.

- [ ] **Step 3: Browser suite**

Run: `pnpm test:e2e`
Expected: `4 passed`.

- [ ] **Step 4: Start the stack and create a user, a key and a board**

Run in a second terminal: `pnpm dev`. Then:

```bash
export QJ_CONFIG=$(mktemp -d)/config.toml
API=http://localhost:5173/api
EMAIL=done-$(date +%s)@example.test
curl -fsS -X POST "$API/auth/email-otp/send-verification-otp" -H 'content-type: application/json' \
  -H 'origin: http://localhost:5173' -d "{\"email\":\"$EMAIL\",\"type\":\"sign-in\"}" >/dev/null
CODE=$(curl -fsS -H 'X-QJ-Internal-Token: dev-internal-token' "$API/internal/outbox?to=$EMAIL" | jq -r .tags.code)
cargo run -q -p qj-cli -- login --api "$API" --email "$EMAIL" --code "$CODE"
SESSION=$(sed -n 's/^token = "\(.*\)"$/\1/p' "$QJ_CONFIG")
KEY=$(curl -fsS -X POST "$API/v1/api-keys" -H "authorization: Bearer $SESSION" -H 'content-type: application/json' \
  -d '{"name":"done","scopes":["boards:read","boards:write","mcp"]}' | jq -r .key)
curl -fsS -X POST "$API/v1/boards" -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"title":"Done criterion"}' | jq -r .id
export QJ_API_URL=$API QJ_TOKEN=$KEY
```

Expected: `Logged in as done-<n>@example.test`, then one UUID. `$KEY` starts with `qj_live_`. Each run signs up a new user, so its personal workspace starts with no boards.

- [ ] **Step 5: List boards with the CLI and all four SDKs**

```bash
cargo run -q -p qj-cli -- boards list
pnpm --filter @quincejam/sdk exec tsx examples/list-boards.ts
(cd go/sdk && go run ./examples/list-boards)
cargo run -q -p qj-sdk --example list_boards
uv run --directory sdks/python python examples/list_boards.py
```

Expected: the CLI prints `ID	TITLE	UPDATED` and one row whose second column is `Done criterion`. Each of the four SDK programs prints exactly one line, `<the UUID from Step 4>	Done criterion`, and exits 0.

- [ ] **Step 6: The same list through MCP and a live watch**

```bash
curl -fsS -X POST "$API/mcp" -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"boards_list","arguments":{}}}' \
  | jq -r '.result.structuredContent.items[].title'
BOARD=$(cargo run -q -p qj-cli -- boards list --json | jq -r '.[0].id')
cargo run -q -p qj-cli -- board watch "$BOARD" --once --text
```

Expected: `Done criterion`; then `hello seq=0 peers=0 codec=loro-v1 role=owner` followed by `qj-board 0` when `--text` prints the empty board (a board nobody edited sends an empty reply, so no `update` line appears), exit code 0.

- [ ] **Step 7: Load generator smoke, the same shape Plan 08 runs against staging**

Run: `(cd go/loadgen && go run . --api "$API" --api-key "$KEY" --boards 2 --clients 10 --seconds 20 --json) | jq '{ok, failed_clients, sent, p99_ms}'`
Expected: `"ok": true`, `"failed_clients": 0`, `"sent": 2000`, `p99_ms` below 2000. The workspace holds 1 board plus 2 loadgen boards, which is the free limit of 3, with 5 editors per board, which is the free editor limit.

- [ ] **Step 8: Commit anything Step 1 to 7 forced you to fix, with the owning package as scope**

```bash
git status --short
```

Expected: empty. If not, commit each fix as `fix(<package>): ...` and rerun Steps 1 and 2.
