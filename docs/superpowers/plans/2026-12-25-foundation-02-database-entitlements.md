# Foundation Plan 02: Database and Entitlements Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver the Postgres 18 metadata schema (every table of spec 5.1 plus `job_state`), its migrations, row-level security, the Hyperdrive client factory, seed data, blob key helpers, the `spec/features.yaml` catalogue with its generator, and the pure entitlement resolver that every later Foundation plan imports.

**Architecture:** `spec/features.yaml` is the single source for plans and feature keys; `tools/gen/gen-features.ts` turns it into `@quincejam/entitlements` types and `@quincejam/db` seed data. `@quincejam/entitlements` is a dependency-free pure package (plan selection, resolution, assert helpers, the `ENTITLEMENT_EXCEEDED` error). `@quincejam/db` declares tables with Drizzle, keeps one migration stream in which generated SQL and hand-written SQL (extensions, role, partitioned ledger, grants) alternate, and exposes a per-request client plus a transaction helper that scopes a request to one workspace through `set_config` and `SET LOCAL ROLE app_user`.

**Tech Stack:** Postgres 18 with pg_partman, pgvector, pg_stat_statements; `drizzle-orm` 0.45.4; `drizzle-kit` 0.31.11; `postgres` (Postgres.js) 3.4.11; `uuidv7` 1.2.1; `yaml` 2.9.1; `vitest` 4.1.12; `tsx`; TypeScript 5.9.3; Docker Compose.

**Spec:** `/Users/g1n/lib/QuinceJam/docs/superpowers/specs/2026-10-31-foundation-design.md` (sections 5.1, 5.3, 7) and the shared contract `/Users/g1n/lib/QuinceJam/docs/superpowers/plans/2026-12-25-foundation-00-index.md` (sections 5.1, 5.2, 8.2, 8.3; called "the index" below). The index is binding: names, signatures and file paths in it are copied exactly.

**Order and stubs:** Plan 01 (monorepo tooling) must be merged first. This plan consumes its `@quincejam/config` presets (`nodeProject`, `dbProject`), the root scripts (`db:up`, `db:down`, `db:generate`, `db:migrate`, `db:seed`, `db:studio`, `gen`), the pnpm catalog, and the scaffolds of `packages/db`, `packages/entitlements` and `tools/gen`. Nothing is stubbed: this plan has no code dependency on Plans 03 to 08. If a scaffold is missing when a task starts, create it exactly as index section 3.1 describes (package name, `exports` map pointing at `./src/*.ts`, the script names of index section 7) before continuing.

## Global Constraints

- Postgres 18. "Postgres 18 on Neon, reached through Hyperdrive with `postgres.js` over `cloudflare:sockets`, Drizzle ORM, SQL migrations committed under `packages/db/migrations`."
- "ids are UUIDv7 generated in the Worker and stored as native `uuid`"; generate with `uuidv7()` from the `uuidv7` package, no wrapper. No database-side id defaults except the `usage_events` identity column.
- "timestamps are `timestamptz`"; Drizzle `timestamp({ withTimezone: true, mode: "date" })`.
- "emails get a unique index on `lower(email)` (no citext)".
- "JSONB columns get GIN `jsonb_path_ops` indexes where queried". No Foundation query filters on a JSONB column, so this plan creates none.
- "generated columns are `STORED`". None exist in this milestone.
- "quota checks use atomic `UPDATE ... RETURNING`, never advisory locks, and nothing uses session-level `SET`, `LISTEN/NOTIFY` or prepared-statement session state, because Hyperdrive rejects them." The only `SET` in this plan is `SET LOCAL ROLE` inside a transaction.
- "Partitioned tables are hand-written SQL migrations (Drizzle cannot model `PARTITION BY`); partition maintenance is called from the nightly Workers cron via `partman.run_maintenance_proc()`."
- "each request transaction sets `app.workspace_id` via `set_config(..., true)` and `SET LOCAL ROLE app_user`; policies are declared with Drizzle `pgPolicy`. The primary ACL gate stays in the Worker. pg_stat_statements is enabled from day one. pgvector is installed but no vector columns exist yet."
- "Two Hyperdrive configs per environment: the default (cached) for plans and the boards index, and a caching-disabled one for sessions, ACLs and share links."
- Denials: "`ENTITLEMENT_EXCEEDED` with `feature_key`, `current`, `limit`, HTTP 429 with a 402-style body."
- "D1 and KV are not used anywhere."
- Dependency versions come only from the pnpm catalog as `"catalog:"`. `@quincejam/entitlements` has no runtime dependencies and imports no workspace package. `@quincejam/db` may import `@quincejam/entitlements` only. `packages/db/src/keys.ts` imports nothing.
- Migrations must use only pg_partman calls present from 5.1 on (Neon's extension table lists 5.5.0 for Postgres 18 on 2026-12-25, but its `pg_partman_bgw` library still reports 5.1.0; the local image has 5.5.1): `partman.create_parent` with named arguments and `partman.run_maintenance_proc`. Never `partman.create_partition`.
- Code style: ESM, TypeScript `strict`, extensionless relative imports, Biome (2 spaces, double quotes, semicolons, trailing commas, width 100). Commits are Conventional Commits with the package as scope. No em dashes in code comments or docs.
- This plan edits only: `dev/**`, `packages/db/**`, `packages/entitlements/**`, `spec/features.yaml`, `tools/gen/gen-features.ts`, and (append only) the `devDependencies` of `tools/gen/package.json`.

## Review Focus

1. A pooled connection reused after a workspace transaction reports `app.workspace_id` as an empty string, not NULL. A query that then runs as `app_user` without a workspace must see zero rows, not fail with `invalid input syntax for type uuid`. Pinned in Task 13.
2. A usage event that arrives late or with a skewed clock (an `occurredAt` outside the premade monthly partitions) must still be stored and stay idempotent. Pinned in Task 12.
3. Override and plan-feature JSON read from the database is unvalidated: an unknown feature key, a value of the wrong kind, a negative or fractional limit, or negative usage must never crash resolution or widen access. Pinned in Task 2.
4. A feature added to `spec/features.yaml` with a default missing for one plan must fail generation with a message naming the key and the plan, instead of silently becoming unlimited. Pinned in Task 1.
5. An audit write whose client IP is garbage (a proxy header such as `unknown`) must keep the audit row with `ip` NULL instead of losing the trail entry. Pinned in Task 11.

---

## File Structure

```
dev/postgres/Dockerfile              postgres:18 plus pg_partman and pgvector
dev/compose.yml                      local Postgres on 127.0.0.1:54329; optional MinIO on 127.0.0.1:9000
spec/features.yaml                   plans, usage keys, feature keys, defaults
tools/gen/gen-features.ts            parse, validate, render; CLI entry
packages/entitlements/src/
  types.ts                           GENERATED
  model.ts                           Entitlement, PlanInput, OverrideInput, ... (interfaces only)
  resolve.ts                         selectPlanId, resolveEntitlements
  assert.ts                          EntitlementExceededError, assertEntitlement, hasFeature, ticketLimits
  index.ts                           re-exports types, model, resolve, assert
packages/db/
  drizzle.config.ts  vitest.config.ts
  migrations/                        0000 to 0007 plus meta/ (journal and snapshots)
  src/index.ts                       public surface (index section 5.2)
  src/schema.ts                      barrel: 24 tables, 11 enums, appUser, nothing else
  src/schema/columns.ts              shared column builders, jsonText custom type
  src/schema/enums.ts                the 11 pgEnums and appUser
  src/schema/policies.ts             RLS policy builders
  src/schema/auth.ts                 user, session, account, verification, passkey, workspace, member, invitation
  src/schema/boards.ts               boards, boardAcl, shareLinks, boardVersions
  src/schema/programmatic.ts         apiKeys, webhooks, webhookDeliveries
  src/schema/billing.ts              plans, planFeatures, subscriptions, entitlementOverrides, billingCustomers
  src/schema/usage.ts                usageCounters, auditEvents, jobState
  src/partitioned.ts                 usageEvents (typed mirror of hand-written DDL; outside drizzle-kit's glob)
  src/client.ts                      createDb, createDbFromUrl, Db, Tx, DbOrTx, DbEnv, DbMode, DbClient
  src/rls.ts                         withWorkspace
  src/usage.ts                       recordUsage
  src/audit.ts                       recordAudit
  src/plans.ts                       seedPlans
  src/seed.ts                        GENERATED
  src/keys.ts                        blobKeys, parseBoardSnapshotKey
  src/hash.ts                        sha256Hex (internal)
  src/testing.ts                     fixtures, createTestDatabase, truncateAll
  src/testing/global-setup.ts        vitest globalSetup
  src/test-helpers.ts                internal helpers for this package's own tests
  src/scripts/seed.ts                pnpm db:seed entry
```

## Conventions for every database task

- Start Postgres once with `pnpm db:up`. Tests run with `pnpm --filter @quincejam/db exec vitest run <file>`.
- Test files live in `packages/db/src/*.test.ts`, never in `src/schema/` (drizzle-kit loads every file there).
- Schema files import from `@quincejam/entitlements` with `import type` only, because drizzle-kit loads them outside the workspace resolver.
- Generate a table migration with `pnpm --filter @quincejam/db db:generate --name=<name>`. Create a hand-written one with `pnpm --filter @quincejam/db db:generate --custom --name=<name>`, then replace the file body. Both write `migrations/NNNN_<name>.sql` and update `migrations/meta/`; commit all of it.
- In hand-written SQL, separate every statement with a line containing only `--> statement-breakpoint`.
- The migrator applies all pending files in one transaction, so nothing in a migration may require running outside a transaction.
- Drizzle wraps driver errors: the SQLSTATE is on `err.cause.code`. Codes used below: `23505` unique, `23503` foreign key, `23514` check, `22P02` invalid enum or uuid text, `42501` row-level security.
- Raw `db.execute` results do not parse Postgres arrays (the clients run with `fetch_types: false`); aggregate with `string_agg` or `json_agg` in catalog queries.
- The test listings below are compressed. Run `pnpm exec biome check --write packages/db packages/entitlements` before each commit and let Biome reflow them.
- Verified on 2026-12-25 against the pinned packages and a `postgres:18` container with partman 5.5.1: every SQL statement and Drizzle construct this plan prescribes.

---

### Task 1: Feature catalogue and generator

**Files:**
- Create: `spec/features.yaml`, `tools/gen/gen-features.ts`
- Create (generated, committed): `packages/entitlements/src/types.ts`, `packages/db/src/seed.ts`
- Modify: `packages/entitlements/package.json` (script `"gen": "tsx ../../tools/gen/gen-features.ts"`; `dependencies` absent or empty), `tools/gen/package.json` (ensure `devDependencies` contain `"yaml": "catalog:"` and `"tsx": "catalog:"`; append only)
- Test: `packages/entitlements/src/gen-features.test.ts`

**Interfaces:**
- Consumes: `nodeProject()` from `@quincejam/config/vitest/node` (Plan 01) in `packages/entitlements/vitest.config.ts`.
- Produces:

```ts
// tools/gen/gen-features.ts
export interface FeaturesSpec {
  version: 1;
  plans: Record<string, { name: string; rank: number; is_default: boolean; is_public: boolean }>;
  usage_keys: string[];
  features: Record<string, {
    kind: "limit" | "flag" | "enum";
    period: "day" | "month" | "lifetime" | "none";
    defaults: Record<string, number | boolean | string | string[] | null>;
  }>;
}
export function parseFeaturesSpec(yamlText: string): FeaturesSpec; // throws Error("features.yaml: <path>: <problem>")
export function renderTypes(spec: FeaturesSpec): string;           // source text of packages/entitlements/src/types.ts
export function renderSeed(spec: FeaturesSpec): string;            // source text of packages/db/src/seed.ts

// packages/entitlements/src/types.ts: exactly the declarations of index section 5.1
// (PLAN_IDS, PlanId, FEATURE_KEYS, FeatureKey, FeatureKind, FeaturePeriod, FEATURES, USAGE_KEYS, UsageKey, FeatureValue, PLAN_DEFAULTS)

// packages/db/src/seed.ts
import type { FeatureKey, FeatureValue, PlanId } from "@quincejam/entitlements";
export const SEED_PLANS: readonly { id: PlanId; name: string; rank: number; isDefault: boolean; isPublic: boolean }[];
export const SEED_PLAN_FEATURES: readonly { planId: PlanId; featureKey: FeatureKey; value: FeatureValue }[];
```

- [ ] **Step 1: Write `spec/features.yaml`** with exactly this content (values from index section 5.1; `null` means unlimited):

```yaml
version: 1
plans:
  free:     { name: Free,        rank: 0,   is_default: true,  is_public: true }
  pro:      { name: Pro,         rank: 10,  is_default: false, is_public: true }
  team:     { name: Team,        rank: 20,  is_default: false, is_public: true }
  selfhost: { name: Self-hosted, rank: 100, is_default: false, is_public: false }
usage_keys: [board.session]
features:
  boards.max_per_workspace:     { kind: limit, period: lifetime, defaults: { free: 3,         pro: 100,         team: null,         selfhost: null } }
  board.max_bytes:              { kind: limit, period: none,     defaults: { free: 10485760,  pro: 104857600,   team: 524288000,    selfhost: null } }
  board.max_concurrent_editors: { kind: limit, period: none,     defaults: { free: 5,         pro: 25,          team: 100,          selfhost: null } }
  workspace.max_members:        { kind: limit, period: lifetime, defaults: { free: 5,         pro: 25,          team: 250,          selfhost: null } }
  history.retention_days:       { kind: limit, period: none,     defaults: { free: 7,         pro: 90,          team: 365,          selfhost: null } }
  storage.max_bytes:            { kind: limit, period: lifetime, defaults: { free: 104857600, pro: 10737418240, team: 107374182400, selfhost: null } }
  api.rpm_tier:                 { kind: enum,  period: none,     defaults: { free: free,      pro: pro,         team: pro,          selfhost: pro } }
  api.requests_per_day:         { kind: limit, period: day,      defaults: { free: 10000,     pro: 250000,      team: 1000000,      selfhost: null } }
  ai.units_per_day:             { kind: limit, period: day,      defaults: { free: 50,        pro: 1000,        team: 5000,         selfhost: null } }
  webhooks.max:                 { kind: limit, period: lifetime, defaults: { free: 2,         pro: 20,          team: 100,          selfhost: null } }
  sharelinks.enabled:           { kind: flag,  period: none,     defaults: { free: true,      pro: true,        team: true,         selfhost: true } }
  sharelinks.password:          { kind: flag,  period: none,     defaults: { free: false,     pro: true,        team: true,         selfhost: true } }
  guests.allowed:               { kind: flag,  period: none,     defaults: { free: true,      pro: true,        team: true,         selfhost: true } }
  rooms.peer_enabled:           { kind: flag,  period: none,     defaults: { free: true,      pro: true,        team: true,         selfhost: true } }
  export.formats:
    kind: enum
    period: none
    defaults:
      free: [png, pdf, csv]
      pro: [png, pdf, csv, svg, md, json]
      team: [png, pdf, csv, svg, md, json]
      selfhost: [png, pdf, csv, svg, md, json]
```

- [ ] **Step 2: Write the failing test** `packages/entitlements/src/gen-features.test.ts`

```ts
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parseFeaturesSpec, renderSeed, renderTypes } from "../../../tools/gen/gen-features";
import * as generated from "./types";

const spec = parseFeaturesSpec(readFileSync(new URL("../../../spec/features.yaml", import.meta.url), "utf8"));
const L = (value: number | null) => ({ kind: "limit", value });
const F = (value: boolean) => ({ kind: "flag", value });
const E = (value: string | string[]) => ({ kind: "enum", value });
const ALL = ["png", "pdf", "csv", "svg", "md", "json"];

test("plan ids, usage keys and the 15 feature keys with kind and period", () => {
  expect(generated.PLAN_IDS).toEqual(["free", "pro", "team", "selfhost"]);
  expect(generated.USAGE_KEYS).toEqual(["board.session"]);
  expect(generated.FEATURE_KEYS).toEqual(Object.keys(spec.features));
  expect(Object.fromEntries(Object.entries(generated.FEATURES).map(([k, f]) => [k, `${f.kind}/${f.period}`]))).toEqual({
    "boards.max_per_workspace": "limit/lifetime", "board.max_bytes": "limit/none",
    "board.max_concurrent_editors": "limit/none", "workspace.max_members": "limit/lifetime",
    "history.retention_days": "limit/none", "storage.max_bytes": "limit/lifetime",
    "api.rpm_tier": "enum/none", "api.requests_per_day": "limit/day", "ai.units_per_day": "limit/day",
    "webhooks.max": "limit/lifetime", "sharelinks.enabled": "flag/none", "sharelinks.password": "flag/none",
    "guests.allowed": "flag/none", "rooms.peer_enabled": "flag/none", "export.formats": "enum/none",
  });
});

test("plan defaults carry the contract values in key order", () => {
  const d = generated.PLAN_DEFAULTS;
  expect(Object.values(d.free)).toEqual([L(3), L(10485760), L(5), L(5), L(7), L(104857600), E("free"),
    L(10000), L(50), L(2), F(true), F(false), F(true), F(true), E(["png", "pdf", "csv"])]);
  expect(Object.values(d.pro)).toEqual([L(100), L(104857600), L(25), L(25), L(90), L(10737418240), E("pro"),
    L(250000), L(1000), L(20), F(true), F(true), F(true), F(true), E(ALL)]);
  expect(Object.values(d.team)).toEqual([L(null), L(524288000), L(100), L(250), L(365), L(107374182400), E("pro"),
    L(1000000), L(5000), L(100), F(true), F(true), F(true), F(true), E(ALL)]);
  expect(Object.values(d.selfhost)).toEqual([L(null), L(null), L(null), L(null), L(null), L(null), E("pro"),
    L(null), L(null), L(null), F(true), F(true), F(true), F(true), E(ALL)]);
});

test("rendered sources carry the header and are deterministic", () => {
  const header = "// GENERATED by tools/gen/gen-features.ts. Do not edit.\n";
  expect(renderTypes(spec).startsWith(header)).toBe(true);
  expect(renderSeed(spec).startsWith(header)).toBe(true);
  expect(renderTypes(spec)).toBe(renderTypes(spec));
  expect(renderSeed(spec).match(/planId: "/g)).toHaveLength(60);
});

const mini = (features: string, plans = "  free: { name: Free, rank: 0, is_default: true, is_public: true }\n  pro: { name: Pro, rank: 10, is_default: false, is_public: true }") =>
  `version: 1\nplans:\n${plans}\nusage_keys: [board.session]\nfeatures:\n${features}\n`;

test.each([
  ["  a.max: { kind: limit, period: lifetime, defaults: { free: 1 } }", /features\.a\.max\.defaults\.pro: missing/],
  ["  a.max: { kind: limit, period: lifetime, defaults: { free: 1, pro: 2, gold: 3 } }", /features\.a\.max\.defaults\.gold: unknown plan/],
  ["  a.max: { kind: limit, period: lifetime, defaults: { free: -1, pro: 2 } }", /features\.a\.max\.defaults\.free/],
  ["  a.max: { kind: limit, period: lifetime, defaults: { free: 1.5, pro: 2 } }", /features\.a\.max\.defaults\.free/],
  ["  a.on: { kind: flag, period: none, defaults: { free: 1, pro: true } }", /features\.a\.on\.defaults\.free/],
  ["  a.on: { kind: flag, period: day, defaults: { free: true, pro: true } }", /features\.a\.on\.period/],
  ["  a.max: { kind: quota, period: none, defaults: { free: 1, pro: 2 } }", /features\.a\.max\.kind/],
  ["  board.session: { kind: limit, period: day, defaults: { free: 1, pro: 2 } }", /usage_keys/],
])("rejects %s", (features, message) => {
  expect(() => parseFeaturesSpec(mini(features))).toThrow(message);
});

test("rejects zero or two default plans and a wrong version", () => {
  const ok = "  a.max: { kind: limit, period: none, defaults: { free: 1, pro: null } }";
  const two = "  free: { name: Free, rank: 0, is_default: true, is_public: true }\n  pro: { name: Pro, rank: 10, is_default: true, is_public: true }";
  expect(() => parseFeaturesSpec(mini(ok, two))).toThrow(/plans: exactly one plan must have is_default: true/);
  expect(() => parseFeaturesSpec(mini(ok, two.replaceAll("is_default: true", "is_default: false")))).toThrow(/exactly one plan/);
  expect(() => parseFeaturesSpec(mini(ok).replace("version: 1", "version: 2"))).toThrow(/version/);
  expect(parseFeaturesSpec(mini(ok)).features["a.max"]?.defaults.pro).toBeNull();
});
```

- [ ] **Step 3: Run it and see it fail**

Run: `pnpm --filter @quincejam/entitlements exec vitest run src/gen-features.test.ts`
Expected: FAIL, cannot resolve `../../../tools/gen/gen-features`.

- [ ] **Step 4: Implement `tools/gen/gen-features.ts`** with the three exported functions above, parsing with `import { parse } from "yaml"`. Validation rules, each reported as `features.yaml: <dotted path>: <problem>`:
  1. `version` is `1`.
  2. `plans` is non-empty; exactly one plan has `is_default: true` (message `plans: exactly one plan must have is_default: true`); `rank` is an integer.
  3. `kind` is `limit`, `flag` or `enum`; `period` is `day`, `month`, `lifetime` or `none`; `flag` and `enum` require `period: none`.
  4. `defaults` has exactly the plan ids as keys: an absent plan is `missing (use null for unlimited)`, an extra key is `unknown plan`.
  5. `limit` defaults are `null` or a non-negative safe integer; `flag` defaults are booleans; `enum` defaults are a non-empty string or a non-empty array of non-empty strings.
  6. `usage_keys` is an array of strings that shares no entry with the feature keys (message contains `usage_keys`), because `usage_counters` has one writer per key set.

  `renderTypes` emits the header line, then the declarations of index section 5.1 with `FEATURE_KEYS` in YAML order and every value wrapped as a `FeatureValue`. `renderSeed` emits the header, the type import, `SEED_PLANS` in YAML order and `SEED_PLAN_FEATURES` as plans by features (60 rows). The CLI entry runs only when the file is executed directly (`import.meta.url === pathToFileURL(process.argv[1] ?? "").href`): it resolves the repo root from `import.meta.url`, writes both files, runs `pnpm exec biome format --write` on them from the repo root so the committed text is canonical, and prints `gen-features: wrote packages/entitlements/src/types.ts, packages/db/src/seed.ts`.

- [ ] **Step 5: Generate and re-run**

Run: `pnpm --filter @quincejam/entitlements gen && pnpm --filter @quincejam/entitlements exec vitest run src/gen-features.test.ts`
Expected: the `gen-features: wrote ...` line, then PASS (12 tests). A second `gen` leaves `git status` unchanged for both files.

- [ ] **Step 6: Commit**

```bash
git add spec/features.yaml tools/gen/gen-features.ts tools/gen/package.json packages/entitlements packages/db/src/seed.ts pnpm-lock.yaml
git commit -m "feat(entitlements): features.yaml catalogue and gen-features generator"
```

---

### Task 2: Plan selection and entitlement resolver

**Files:**
- Create: `packages/entitlements/src/model.ts`, `packages/entitlements/src/resolve.ts`
- Modify: `packages/entitlements/src/index.ts`
- Test: `packages/entitlements/src/resolve.test.ts`

**Interfaces:**
- Consumes: `FEATURE_KEYS`, `FEATURES`, `PLAN_IDS`, `PLAN_DEFAULTS`, `FeatureKey`, `FeatureValue`, `PlanId` from `./types` (Task 1).
- Produces (copied from index section 5.1): interfaces `Entitlement`, `Entitlements`, `SubscriptionStatus`, `PlanInput`, `OverrideInput`, `UsageInput` in `model.ts`; in `resolve.ts`:

```ts
export function selectPlanId(input: {
  selfhost: boolean;
  selfhostPlan?: string | null;
  subscription?: { planId: string; status: SubscriptionStatus } | null;
  defaultPlanId: PlanId;
}): PlanId;
export function resolveEntitlements(input: {
  plan: PlanInput; overrides?: OverrideInput[]; usage?: UsageInput; now?: Date;
}): Entitlements;
```

- [ ] **Step 1: Write the failing test** `packages/entitlements/src/resolve.test.ts`

```ts
import { describe, expect, test } from "vitest";
import { FEATURE_KEYS, type OverrideInput, type PlanInput, resolveEntitlements, selectPlanId } from "./index";

const now = new Date("2026-12-25T00:00:00.000Z");
const free: PlanInput = { id: "free", features: {} };
const BOARDS = "boards.max_per_workspace";
const limit = (value: number | null) => ({ kind: "limit", value }) as const;
const ov = (o: Partial<OverrideInput> & Pick<OverrideInput, "value">): OverrideInput => ({
  scopeType: "workspace", featureKey: BOARDS, expiresAt: null, createdAt: new Date("2026-01-01T00:00:00.000Z"), ...o,
});
const boards = (overrides: OverrideInput[], usage = {}) =>
  resolveEntitlements({ plan: free, overrides, usage, now })[BOARDS];

describe("selectPlanId", () => {
  const sub = (status: string, planId = "pro") => ({ planId, status }) as never;
  test.each([
    [{ selfhost: true, defaultPlanId: "free" }, "selfhost"],
    [{ selfhost: true, selfhostPlan: "team", defaultPlanId: "free" }, "team"],
    [{ selfhost: true, selfhostPlan: "enterprise", defaultPlanId: "free" }, "selfhost"],
    [{ selfhost: true, subscription: sub("active"), defaultPlanId: "free" }, "selfhost"],
    [{ selfhost: false, subscription: sub("active"), defaultPlanId: "free" }, "pro"],
    [{ selfhost: false, subscription: sub("trialing"), defaultPlanId: "free" }, "pro"],
    [{ selfhost: false, subscription: sub("past_due"), defaultPlanId: "free" }, "pro"],
    [{ selfhost: false, subscription: sub("comped"), defaultPlanId: "free" }, "pro"],
    [{ selfhost: false, subscription: sub("canceled"), defaultPlanId: "free" }, "free"],
    [{ selfhost: false, subscription: sub("paused"), defaultPlanId: "free" }, "free"],
    [{ selfhost: false, subscription: sub("active", "gold"), defaultPlanId: "free" }, "free"],
    [{ selfhost: false, subscription: null, defaultPlanId: "free" }, "free"],
    [{ selfhost: false, selfhostPlan: "team", defaultPlanId: "free" }, "free"],
  ] as const)("%j selects %s", (input, expected) => {
    expect(selectPlanId(input)).toBe(expected);
  });
});

describe("resolveEntitlements", () => {
  test("plan defaults fill every key, one shape per kind", () => {
    const e = resolveEntitlements({ plan: free, now });
    expect(Object.keys(e)).toEqual([...FEATURE_KEYS]);
    expect(e[BOARDS]).toEqual({ kind: "limit", limit: 3, used: 0, remaining: 3, enabled: true, value: null, source: "plan" });
    expect(e["sharelinks.password"]).toEqual({ kind: "flag", limit: null, used: 0, remaining: null, enabled: false, value: null, source: "plan" });
    expect(e["export.formats"]).toEqual({ kind: "enum", limit: null, used: 0, remaining: null, enabled: true, value: ["png", "pdf", "csv"], source: "plan" });
    expect(e["api.rpm_tier"].value).toBe("free");
  });

  test("plan.features beats PLAN_DEFAULTS per key, null is unlimited", () => {
    const e = resolveEntitlements({ plan: { id: "free", features: { [BOARDS]: limit(9), "webhooks.max": limit(null) } }, now });
    expect(e[BOARDS]).toMatchObject({ limit: 9, source: "plan" });
    expect(e["webhooks.max"]).toMatchObject({ limit: null, remaining: null, enabled: true });
    expect(e["board.max_bytes"].limit).toBe(10485760);
  });

  test("usage fills used and remaining, remaining never negative", () => {
    expect(boards([], { [BOARDS]: 2 })).toMatchObject({ used: 2, remaining: 1 });
    expect(boards([], { [BOARDS]: 7 })).toMatchObject({ used: 7, remaining: 0 });
    expect(resolveEntitlements({ plan: { id: "selfhost", features: {} }, usage: { [BOARDS]: 7 }, now })[BOARDS])
      .toMatchObject({ limit: null, used: 7, remaining: null });
  });

  test("override precedence: workspace then user, later-created wins inside a scope", () => {
    const early = new Date("2026-02-01T00:00:00.000Z");
    const late = new Date("2026-03-01T00:00:00.000Z");
    expect(boards([ov({ value: limit(10) })])).toMatchObject({ limit: 10, source: "override" });
    expect(boards([ov({ value: limit(20), createdAt: late }), ov({ value: limit(10), createdAt: early })]).limit).toBe(20);
    expect(boards([ov({ value: limit(50), scopeType: "user", createdAt: early }), ov({ value: limit(20), createdAt: late })]).limit).toBe(50);
    expect(boards([ov({ value: limit(0) })])).toMatchObject({ limit: 0, remaining: 0, enabled: false });
    expect(boards([ov({ value: limit(null) })])).toMatchObject({ limit: null, remaining: null, enabled: true });
  });

  test("expired overrides are ignored; expiry equal to now is expired", () => {
    expect(boards([ov({ value: limit(10), expiresAt: new Date(now.getTime() - 1) })])).toMatchObject({ limit: 3, source: "plan" });
    expect(boards([ov({ value: limit(10), expiresAt: now })]).limit).toBe(3);
    expect(boards([ov({ value: limit(10), expiresAt: new Date(now.getTime() + 1) })]).limit).toBe(10);
  });

  test("flag and enum overrides", () => {
    const e = resolveEntitlements({ plan: free, now, overrides: [
      ov({ featureKey: "sharelinks.password", value: { kind: "flag", value: true } }),
      ov({ featureKey: "api.rpm_tier", value: { kind: "enum", value: "pro" } }),
    ] });
    expect(e["sharelinks.password"]).toMatchObject({ enabled: true, source: "override" });
    expect(e["api.rpm_tier"]).toMatchObject({ value: "pro", source: "override" });
  });

  test("malformed database values never crash or widen access", () => {
    const bad = (value: unknown, featureKey = BOARDS) => ov({ featureKey, value: value as never });
    expect(boards([bad(limit(10), "no.such_key")])).toMatchObject({ limit: 3, source: "plan" });
    expect(boards([bad({ kind: "flag", value: true })]).limit).toBe(3);
    expect(boards([bad({ kind: "limit", value: "10" })]).limit).toBe(3);
    expect(boards([bad(null)]).limit).toBe(3);
    expect(boards([bad(limit(-5))])).toMatchObject({ limit: 0, enabled: false });
    expect(boards([bad(limit(2.9))]).limit).toBe(2);
    expect(boards([], { [BOARDS]: -4 })).toMatchObject({ used: 0, remaining: 3 });
    expect(boards([], { [BOARDS]: Number.NaN }).used).toBe(0);
    const e = resolveEntitlements({ plan: { id: "free", features: { [BOARDS]: { kind: "flag", value: true } as never } }, now });
    expect(e[BOARDS].limit).toBe(3);
  });
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/entitlements exec vitest run src/resolve.test.ts`
Expected: FAIL, `selectPlanId` and `resolveEntitlements` are not exported.

- [ ] **Step 3: Implement `model.ts`, `resolve.ts` and the re-exports in `index.ts`** (`export * from "./types"; export * from "./model"; export * from "./resolve";`). Decisions:
  - `selectPlanId`: `selfhost` true returns `selfhostPlan` when it is in `PLAN_IDS`, otherwise `"selfhost"`, and ignores the subscription. Otherwise a subscription whose status is `active`, `trialing`, `past_due` or `comped` and whose `planId` is in `PLAN_IDS` selects that plan. Otherwise `defaultPlanId`.
  - `resolveEntitlements` iterates `FEATURE_KEYS`. Base value: `plan.features[key]` if it is a valid value for that key, else `PLAN_DEFAULTS[plan.id][key]`; `source: "plan"`.
  - A value is valid for a key when its `kind` equals `FEATURES[key].kind` and: limit is `null` or a finite number (then clamped to `Math.max(0, Math.floor(n))`); flag is a boolean; enum is a string or an array of strings. Invalid values are skipped.
  - Overrides: keep those with a known `featureKey`, a valid value, and `expiresAt === null || expiresAt > now` (`now` defaults to `new Date()`). Apply in this order with the last applied winning: all `workspace` scope by ascending `createdAt`, then all `user` scope by ascending `createdAt` (stable sort). An applied override sets `source: "override"`.
  - Shape per kind: limit gives `limit`, `used = max(0, floor(usage[key]))` (0 when absent or not finite), `remaining = limit === null ? null : max(0, limit - used)`, `enabled = limit === null || limit > 0`, `value: null`. Flag gives `limit: null, used: 0, remaining: null, enabled: <value>, value: null`. Enum gives `limit: null, used: 0, remaining: null, enabled: true, value: <value>`.

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/entitlements exec vitest run src/resolve.test.ts`
Expected: PASS (20 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/entitlements/src
git commit -m "feat(entitlements): selectPlanId and resolveEntitlements with override precedence"
```

---

### Task 3: Assert helpers and the ENTITLEMENT_EXCEEDED error

**Files:**
- Create: `packages/entitlements/src/assert.ts`
- Modify: `packages/entitlements/src/index.ts` (add `export * from "./assert";`)
- Test: `packages/entitlements/src/assert.test.ts`

**Interfaces:**
- Consumes: `Entitlements`, `resolveEntitlements` (Task 2); `FeatureKey` (Task 1).
- Produces (index section 5.1):

```ts
export interface EntitlementExceededBody { code: "ENTITLEMENT_EXCEEDED"; message: string; feature_key: string; current: number; limit: number }
export class EntitlementExceededError extends Error {
  readonly code: "ENTITLEMENT_EXCEEDED"; readonly status: 429;
  readonly featureKey: string; readonly current: number; readonly limit: number;
  constructor(featureKey: string, current: number, limit: number);
  toBody(): EntitlementExceededBody;
}
export function assertEntitlement(ents: Entitlements, key: FeatureKey, delta?: number): void;
export function hasFeature(ents: Entitlements, key: FeatureKey): boolean;
export function ticketLimits(ents: Entitlements): { editors: number | null; bytes: number | null };
```

- [ ] **Step 1: Write the failing test** `packages/entitlements/src/assert.test.ts`

```ts
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { assertEntitlement, EntitlementExceededError, hasFeature, resolveEntitlements, ticketLimits } from "./index";

const BOARDS = "boards.max_per_workspace";
const now = new Date("2026-12-25T00:00:00.000Z");
const free = (used = 0) => resolveEntitlements({ plan: { id: "free", features: {} }, usage: { [BOARDS]: used }, now });
const selfhost = resolveEntitlements({ plan: { id: "selfhost", features: {} }, usage: { [BOARDS]: 5000 }, now });
const caught = (fn: () => void) => { try { fn(); } catch (e) { return e as EntitlementExceededError; } throw new Error("did not throw"); };

test("error shape: 429, stable code, snake_case body", () => {
  const err = new EntitlementExceededError(BOARDS, 3, 3);
  expect(err).toBeInstanceOf(Error);
  expect(err.name).toBe("EntitlementExceededError");
  expect([err.code, err.status, err.featureKey, err.current, err.limit]).toEqual(["ENTITLEMENT_EXCEEDED", 429, BOARDS, 3, 3]);
  expect(err.toBody()).toEqual({
    code: "ENTITLEMENT_EXCEEDED",
    message: "Entitlement exceeded for boards.max_per_workspace: 3 of 3 used.",
    feature_key: BOARDS, current: 3, limit: 3,
  });
  expect(typeof err.toBody).toBe("function"); // isQjError (index 5.5) matches by shape: string code, numeric status, toBody()
});

test("assertEntitlement on limits: default delta is 1", () => {
  expect(() => assertEntitlement(free(2), BOARDS)).not.toThrow();
  expect(caught(() => assertEntitlement(free(3), BOARDS))).toMatchObject({ featureKey: BOARDS, current: 3, limit: 3, status: 429 });
  expect(caught(() => assertEntitlement(free(2), BOARDS, 2))).toMatchObject({ current: 2, limit: 3 });
  expect(() => assertEntitlement(free(3), BOARDS, 0)).not.toThrow();
  expect(() => assertEntitlement(free(3), BOARDS, -1)).not.toThrow();
  expect(() => assertEntitlement(selfhost, BOARDS, 1e12)).not.toThrow();
});

test("assertEntitlement on flags and enums", () => {
  expect(caught(() => assertEntitlement(free(), "sharelinks.password"))).toMatchObject({ featureKey: "sharelinks.password", current: 0, limit: 0 });
  expect(() => assertEntitlement(free(), "sharelinks.enabled")).not.toThrow();
  expect(() => assertEntitlement(free(), "export.formats")).not.toThrow();
});

test("hasFeature and ticketLimits", () => {
  expect([hasFeature(free(), "sharelinks.password"), hasFeature(free(), "guests.allowed"), hasFeature(free(), "export.formats"), hasFeature(free(), BOARDS)])
    .toEqual([false, true, true, true]);
  expect(ticketLimits(free())).toEqual({ editors: 5, bytes: 10485760 });
  expect(ticketLimits(selfhost)).toEqual({ editors: null, bytes: null });
});

test("the package has no runtime dependencies", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/entitlements exec vitest run src/assert.test.ts`
Expected: FAIL, `EntitlementExceededError` is not exported.

- [ ] **Step 3: Implement `assert.ts`.** Decisions: message is exactly `Entitlement exceeded for ${featureKey}: ${current} of ${limit} used.`; `name` is `"EntitlementExceededError"`. `assertEntitlement`: `delta` defaults to `1`; limit kind throws `new EntitlementExceededError(key, used, limit)` when `limit !== null && used + delta > limit`; flag kind throws `new EntitlementExceededError(key, 0, 0)` when not enabled; enum kind never throws. `hasFeature` returns `ents[key].enabled`. `ticketLimits` returns the `limit` of `board.max_concurrent_editors` as `editors` and of `board.max_bytes` as `bytes`.

- [ ] **Step 4: Run the package suite**

Run: `pnpm --filter @quincejam/entitlements exec vitest run && pnpm --filter @quincejam/entitlements check`
Expected: PASS for `gen-features.test.ts`, `resolve.test.ts`, `assert.test.ts`; `tsc` exits 0.

- [ ] **Step 5: Commit**

```bash
git add packages/entitlements
git commit -m "feat(entitlements): assert helpers and ENTITLEMENT_EXCEEDED error"
```

---

### Task 4: Local Postgres 18, package wiring, test harness, bootstrap migration

**Files:**
- Create: `dev/postgres/Dockerfile`, `dev/compose.yml`
- Create: `packages/db/drizzle.config.ts`, `packages/db/vitest.config.ts`, `packages/db/migrations/0000_extensions_roles.sql` (plus `migrations/meta/`)
- Create: `packages/db/src/client.ts`, `packages/db/src/schema.ts`, `packages/db/src/index.ts`, `packages/db/src/testing.ts`, `packages/db/src/testing/global-setup.ts`, `packages/db/src/test-helpers.ts`
- Modify: `packages/db/package.json`
- Test: `packages/db/src/bootstrap.test.ts`

**Interfaces:**
- Consumes: `dbProject()` from `@quincejam/config/vitest/db` (Plan 01), which registers `@quincejam/db/testing/global-setup`; root script `db:up`.
- Produces:

```ts
// src/client.ts (re-exported from src/index.ts)
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import * as schema from "./schema";
export type Db = PostgresJsDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbOrTx = Db | Tx;
export interface DbClient { db: Db; close(): Promise<void> }
export function createDbFromUrl(url: string, opts?: { max?: number }): DbClient;

// src/testing.ts
declare module "vitest" { export interface ProvidedContext { databaseUrl: string } }
export function createTestDatabase(): Promise<{ url: string; db: Db; close(): Promise<void>; drop(): Promise<void> }>;

// src/testing/global-setup.ts
export default function setup(project: import("vitest/node").TestProject): Promise<() => Promise<void>>;

// src/test-helpers.ts (internal, not in the exports map)
export function useTestDb(opts?: { max?: number }): () => Db;            // beforeAll/afterAll around createDbFromUrl(inject("databaseUrl"))
export function describeTable(db: Db, table: string): Promise<Record<string, string>>; // column -> type, "?" suffix when nullable
export function normalizeType(sqlType: string): string;                  // "timestamp with time zone" -> "timestamptz", "character(8)" -> "char(8)"
export function pgCode(err: unknown): string | undefined;                // err.cause.code, else err.code
export function expectPgError(promise: PromiseLike<unknown>, code: string): Promise<void>;
```

- [ ] **Step 1: Write the image and compose file, then start Postgres.**

`dev/postgres/Dockerfile`:

```dockerfile
FROM postgres:18
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-18-partman postgresql-18-pgvector \
 && rm -rf /var/lib/apt/lists/*
```

`dev/compose.yml` (the `postgres:18` image keeps its data under `/var/lib/postgresql`, not `/var/lib/postgresql/data`):

```yaml
name: quincejam-dev
services:
  postgres:
    build: ./postgres
    image: quincejam-postgres:18
    command: postgres -c shared_preload_libraries=pg_stat_statements
    environment:
      POSTGRES_USER: qj
      POSTGRES_PASSWORD: qj
      POSTGRES_DB: quincejam
    ports:
      - "127.0.0.1:54329:5432"
    volumes:
      - qj-pg:/var/lib/postgresql
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U qj -d quincejam"]
      interval: 2s
      timeout: 3s
      retries: 30
  minio:
    image: ${QJ_MINIO_IMAGE:-pgsty/minio:RELEASE.2026-08-04T00-00-00Z}
    command: server /data --console-address ":9001"
    environment:
      MINIO_ROOT_USER: minioadmin
      MINIO_ROOT_PASSWORD: minioadmin
    ports:
      - "127.0.0.1:9000:9000"
      - "127.0.0.1:9001:9001"
    volumes:
      - qj-minio:/data
volumes:
  qj-pg:
  qj-minio:
```

The `minio` service is the "local MinIO" of spec section 13 and the optional second service of contract 8.2 (ports 9000 and 9001). `pnpm db:up` names `postgres`, so it never starts MinIO; whoever needs an S3 store in development runs `docker compose -f dev/compose.yml up -d minio`, and `pnpm db:down` stops both. Two consumers depend on these exact values: Plan 07's `apps/selfhost/.env.dev` (`S3_ENDPOINT=http://127.0.0.1:9000`, key and secret `minioadmin`, used by `pnpm selfhost:dev`, which creates its bucket itself) and Plan 01's `CONTRIBUTING.md` (`BLOB_DRIVER=s3` for `wrangler dev`). The image is the one Plan 07 pins for the self-host stack (`minio/minio` is no longer on Docker Hub). No test of this plan uses MinIO.

Run: `docker compose -f dev/compose.yml up -d minio && sleep 3 && curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9000/minio/health/live && docker compose -f dev/compose.yml stop minio`
Expected: `200`.

Run: `pnpm db:up && docker compose -f dev/compose.yml exec -T postgres psql -U qj -d quincejam -Atc "select current_setting('server_version_num')::int / 10000; select name from pg_available_extensions where name in ('pg_partman','vector','pg_stat_statements') order by 1"`
Expected: `18`, then `pg_partman`, `pg_stat_statements`, `vector`.

- [ ] **Step 2: Wire the package.** `packages/db/package.json` must contain: `exports` `{ ".": "./src/index.ts", "./schema": "./src/schema.ts", "./keys": "./src/keys.ts", "./testing": "./src/testing.ts", "./testing/global-setup": "./src/testing/global-setup.ts" }`; scripts `lint` (`biome check .`), `check` (`tsc --noEmit`), `test` (`vitest run`), `db:generate` (`drizzle-kit generate`), `db:migrate` (`drizzle-kit migrate`), `db:seed` (`tsx src/scripts/seed.ts`), `db:studio` (`drizzle-kit studio`); dependencies `@quincejam/entitlements` (`workspace:*`), `drizzle-orm`, `postgres`, `uuidv7` (all `catalog:`); devDependencies `@quincejam/config` (`workspace:*`), `drizzle-kit`, `tsx`, `typescript`, `vitest`, `@types/node` (all `catalog:`). `vitest.config.ts` is `export default dbProject();`. `drizzle.config.ts`:

```ts
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema/*.ts",
  out: "./migrations",
  dbCredentials: { url: process.env.DATABASE_URL ?? "postgres://qj:qj@127.0.0.1:54329/quincejam" },
});
```

No `entities.roles`: the role is managed by hand-written SQL. `src/schema.ts` starts as `export {};`. Run `pnpm install`.

- [ ] **Step 3: Write the failing test** `packages/db/src/bootstrap.test.ts`

```ts
import { sql } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { useTestDb } from "./test-helpers";
import { createTestDatabase } from "./testing";

const db = useTestDb();
const one = async <T>(q: ReturnType<typeof sql>) => (await db().execute(q))[0] as T;

test("server is Postgres 18", async () => {
  const { v } = await one<{ v: number }>(sql`select current_setting('server_version_num')::int / 10000 as v`);
  expect(v).toBe(18);
});

test("extensions: pg_partman in schema partman, vector, pg_stat_statements; no vector columns", async () => {
  const { exts } = await one<{ exts: string }>(sql`
    select string_agg(e.extname || '@' || n.nspname, ',' order by e.extname) as exts
    from pg_extension e join pg_namespace n on n.oid = e.extnamespace
    where e.extname in ('pg_partman', 'vector', 'pg_stat_statements')`);
  expect(exts).toBe("pg_partman@partman,pg_stat_statements@public,vector@public");
  await expect(db().execute(sql`select 1 from pg_stat_statements limit 1`)).resolves.toBeDefined();
  const { n } = await one<{ n: number }>(sql`select count(*)::int as n from information_schema.columns where udt_name = 'vector'`);
  expect(n).toBe(0);
});

test("role app_user exists, cannot log in, and the migrating role may SET ROLE to it", async () => {
  const row = await one<{ login: boolean; can_set: boolean }>(sql`
    select rolcanlogin as login, pg_has_role(current_user, 'app_user', 'SET') as can_set from pg_roles where rolname = 'app_user'`);
  expect(row).toEqual({ login: false, can_set: true });
});

test("createTestDatabase gives isolated migrated databases, concurrently, and drop removes them", async () => {
  const [a, b] = await Promise.all([createTestDatabase(), createTestDatabase()]);
  expect(a.url).toMatch(/\/qj_test_[0-9a-f]{12}$/);
  expect(a.url).not.toBe(b.url);
  const name = a.url.split("/").pop();
  expect((await a.db.execute(sql`select count(*)::int as n from drizzle.__drizzle_migrations`))[0]?.n).toBeGreaterThan(0);
  await a.drop();
  await b.drop();
  const { n } = await one<{ n: number }>(sql`select count(*)::int as n from pg_database where datname = ${name}`);
  expect(n).toBe(0);
});

test("an unreachable Postgres fails fast and names the fix", async () => {
  vi.stubEnv("TEST_DATABASE_URL", "postgres://qj:qj@127.0.0.1:1/postgres");
  await expect(createTestDatabase()).rejects.toThrow(/pnpm db:up/);
  vi.unstubAllEnvs();
});
```

- [ ] **Step 4: Run it and see it fail**

Run: `pnpm --filter @quincejam/db exec vitest run src/bootstrap.test.ts`
Expected: FAIL, the global setup module `@quincejam/db/testing/global-setup` cannot be loaded.

- [ ] **Step 5: Create the bootstrap migration.** Run `pnpm --filter @quincejam/db db:generate --custom --name=extensions_roles` and replace the body of `migrations/0000_extensions_roles.sql` with:

```sql
CREATE SCHEMA IF NOT EXISTS partman;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_partman SCHEMA partman;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
--> statement-breakpoint
DO $$ BEGIN
  CREATE ROLE app_user NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT pg_has_role(current_user, 'app_user', 'SET') THEN
    EXECUTE format('GRANT app_user TO %I WITH SET TRUE', current_user);
  END IF;
END $$;
```

Roles are cluster-wide while every test run migrates its own database, hence the exception handler; the grant is needed on Neon, where the migrating role is not a superuser.

- [ ] **Step 6: Implement the client, harness and helpers.**
  - `createDbFromUrl(url, opts)`: `postgres(url, { max: opts?.max ?? 4, fetch_types: false, onnotice: () => {} })` wrapped with `drizzle(client, { schema })`; `close()` is `client.end({ timeout: 5 })`.
  - `createTestDatabase()`: admin URL is `process.env.TEST_DATABASE_URL ?? "postgres://qj:qj@127.0.0.1:54329/postgres"` (always the `postgres` database, never `template1`); connect with `connect_timeout: 3`; on a connection error throw `new Error('Postgres is not reachable at <host>:<port>. Run "pnpm db:up" first.')`; `CREATE DATABASE qj_test_<12 hex chars>`; apply migrations with `migrate(db, { migrationsFolder })` from `drizzle-orm/postgres-js/migrator`, the folder resolved from `new URL("../migrations", import.meta.url)`; `drop()` closes the client and runs `DROP DATABASE IF EXISTS ... WITH (FORCE)`.
  - `testing.ts` is imported inside workerd by other plans' tests, so it has no static import of `node:*` modules or of the migrator: `createTestDatabase` loads them with `await import(...)`.
  - `global-setup.ts`: `createTestDatabase()`, `project.provide("databaseUrl", url)`, close its client, return a teardown that calls `drop()`. Task 10 adds the `seedPlans` call.
  - `src/index.ts` starts as `export * from "./schema"; export * as schema from "./schema"; export * from "./client";` and grows in later tasks.

- [ ] **Step 7: Run it and see it pass**

Run: `pnpm --filter @quincejam/db exec vitest run src/bootstrap.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 8: Commit**

```bash
git add dev packages/db pnpm-lock.yaml
git commit -m "feat(db): Postgres 18 dev image, test harness, extensions and app_user role"
```

---

### Task 5: Blob key helpers

**Files:**
- Create: `packages/db/src/keys.ts`
- Test: `packages/db/src/keys.test.ts`

**Interfaces:**
- Consumes: the test harness of Task 4 (the package's vitest project needs Postgres up). `keys.ts` itself has no import statements.
- Produces: `blobKeys` and `parseBoardSnapshotKey` exactly as declared in index section 5.2, exported from `@quincejam/db/keys`.

- [ ] **Step 1: Write the failing test** `packages/db/src/keys.test.ts`

```ts
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { blobKeys, parseBoardSnapshotKey } from "./keys";

test("key formats from spec 5.3 and index 5.2", () => {
  expect(blobKeys.boardSnapshot("b1", 42)).toBe("boards/b1/snap/42.loro");
  expect(blobKeys.boardSnapshotPrefix("b1")).toBe("boards/b1/snap/");
  expect(blobKeys.boardVersion("b1", "v1")).toBe("boards/b1/versions/v1.loro");
  expect(blobKeys.boardThumb("b1")).toBe("boards/b1/thumb.png");
  expect(blobKeys.upload("w1", "u1", "png")).toBe("uploads/w1/u1.png");
  expect(blobKeys.usageLedger("w1", "2026-12")).toBe("usage/w1/2026-12.ndjson");
  expect(blobKeys.auditExport("w1", "2026-12-25")).toBe("audit/w1/2026-12-25.ndjson");
  expect(blobKeys.exportZip("j1")).toBe("exports/j1.zip");
  expect(blobKeys.deadLetter("qj-events", "2026-12-25", "m1")).toBe("dlq/qj-events/2026-12-25/m1.json");
  expect(blobKeys.outbox("ab12")).toBe("outbox/ab12.json");
  expect(blobKeys.health("api")).toBe("_health/api.txt");
});

test("inputs that would produce a wrong key are rejected", () => {
  expect(blobKeys.upload("w1", "u1", ".PNG")).toBe("uploads/w1/u1.png");
  for (const ext of ["", "../x", "a/b", "tar.gz", "x".repeat(17)]) expect(() => blobKeys.upload("w1", "u1", ext)).toThrow(RangeError);
  for (const seq of [-1, 1.5, Number.NaN]) expect(() => blobKeys.boardSnapshot("b1", seq)).toThrow(RangeError);
  expect(() => blobKeys.usageLedger("w1", "2026-12-25")).toThrow(RangeError);
  expect(() => blobKeys.auditExport("w1", "2026-12")).toThrow(RangeError);
  expect(() => blobKeys.deadLetter("qj-events", "yesterday", "m1")).toThrow(RangeError);
});

test("parseBoardSnapshotKey round-trips and returns null for anything else", () => {
  expect(parseBoardSnapshotKey(blobKeys.boardSnapshot("0193c1a0-7b1e-7000-8000-000000000001", 7)))
    .toEqual({ boardId: "0193c1a0-7b1e-7000-8000-000000000001", seq: 7 });
  for (const key of ["boards/b1/thumb.png", "boards/b1/snap/x.loro", "boards/b1/snap/-1.loro", "boards/b1/snap/7.loro.tmp",
    "boards/b1/versions/7.loro", "x/boards/b1/snap/7.loro", "boards//snap/7.loro"]) {
    expect(parseBoardSnapshotKey(key)).toBeNull();
  }
});

test("keys.ts stays a pure module", () => {
  expect(readFileSync(new URL("./keys.ts", import.meta.url), "utf8")).not.toMatch(/^\s*import\s/m);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/db exec vitest run src/keys.test.ts`
Expected: FAIL, cannot resolve `./keys`.

- [ ] **Step 3: Implement `keys.ts`.** Decisions: ids are not validated (they are server-generated). `upload` strips one leading dot from `ext`, lowercases it, and requires `/^[a-z0-9]{1,16}$/`. `boardSnapshot` requires a non-negative safe integer `seq` and writes it undecorated. Months must match `/^\d{4}-\d{2}$/` and days `/^\d{4}-\d{2}-\d{2}$/`. Violations throw `RangeError`. `parseBoardSnapshotKey` matches `/^boards\/([^/]+)\/snap\/(\d+)\.loro$/`.

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/db exec vitest run src/keys.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/db/src/keys.ts packages/db/src/keys.test.ts
git commit -m "feat(db): blob key helpers"
```

---

### Task 6: Client factory over Hyperdrive bindings

**Files:**
- Modify: `packages/db/src/client.ts`
- Test: `packages/db/src/client.test.ts`

**Interfaces:**
- Consumes: `Db`, `DbClient`, `schema` (Task 4).
- Produces (index section 5.2):

```ts
export interface HyperdriveLike { connectionString: string }
export interface DbEnv { HYPERDRIVE: HyperdriveLike; HYPERDRIVE_NOCACHE?: HyperdriveLike }
export type DbMode = "cached" | "nocache";
export function createDb(env: DbEnv, mode: DbMode): DbClient;
```

- [ ] **Step 1: Write the failing test** `packages/db/src/client.test.ts`

```ts
import { sql } from "drizzle-orm";
import { expect, inject, test } from "vitest";
import { createDb, type DbClient } from "./index";

const url = inject("databaseUrl");
const env = {
  HYPERDRIVE: { connectionString: `${url}?application_name=qj-cached` },
  HYPERDRIVE_NOCACHE: { connectionString: `${url}?application_name=qj-nocache` },
};
const appName = async (c: DbClient) => {
  try { return (await c.db.execute(sql`select current_setting('application_name') as n`))[0]?.n; } finally { await c.close(); }
};

test("mode picks the binding", async () => {
  expect(await appName(createDb(env, "cached"))).toBe("qj-cached");
  expect(await appName(createDb(env, "nocache"))).toBe("qj-nocache");
});

test("nocache falls back to HYPERDRIVE when HYPERDRIVE_NOCACHE is absent", async () => {
  expect(await appName(createDb({ HYPERDRIVE: env.HYPERDRIVE }, "nocache"))).toBe("qj-cached");
});

test("uses the options Hyperdrive requires", async () => {
  const c = createDb(env, "cached");
  const options = (c.db as unknown as { $client: { options: Record<string, unknown> } }).$client.options;
  expect([options.max, options.fetch_types, options.prepare]).toEqual([5, false, true]);
  await c.close();
});

test("close ends the client", async () => {
  const c = createDb(env, "cached");
  await c.db.execute(sql`select 1`);
  await c.close();
  await expect(c.db.execute(sql`select 1`)).rejects.toThrow();
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/db exec vitest run src/client.test.ts`
Expected: FAIL, `createDb` is not a function.

- [ ] **Step 3: Implement `createDb`.** `postgres(connectionString, { max: 5, fetch_types: false, prepare: true })`, where the connection string is `env.HYPERDRIVE_NOCACHE?.connectionString ?? env.HYPERDRIVE.connectionString` for `"nocache"` and `env.HYPERDRIVE.connectionString` for `"cached"`. These are the options of Cloudflare's Hyperdrive guide for Postgres.js; `prepare: false` must never be used through Hyperdrive, and no `connection` options that set session state are passed. `close()` is `client.end({ timeout: 5 })`.

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/db exec vitest run src/client.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/db/src
git commit -m "feat(db): createDb client factory over cached and nocache Hyperdrive bindings"
```

---

### Task 7: Auth and workspace tables

**Files:**
- Create: `packages/db/src/schema/columns.ts`, `src/schema/enums.ts`, `src/schema/policies.ts`, `src/schema/auth.ts`, `src/hash.ts`, `migrations/0001_auth.sql` (generated)
- Modify: `packages/db/src/schema.ts`, `src/index.ts`, `src/testing.ts`
- Test: `packages/db/src/schema-auth.test.ts`

**Interfaces:**
- Consumes: `Db`, `DbOrTx`, `useTestDb`, `describeTable`, `expectPgError` (Task 4).
- Produces:

```ts
// src/schema/enums.ts (SQL type names and labels are asserted in the test below)
export const boardVisibility, roomMode, aclPrincipalType, boardRole, shareLinkRole, webhookDeliveryStatus,
  subscriptionStatus, billingProvider, scopeType, usagePeriod, auditActorType; // pgEnum
export const appUser = pgRole("app_user").existing();

// src/schema/columns.ts
export const tstz: (name: string) => /* timestamp(name, { withTimezone: true, mode: "date" }) */;
export const jsonText: /* customType<{ data: string; driverData: unknown }>: dataType "jsonb", toDriver: (v) => v, fromDriver: (v) => JSON.stringify(v) */;

// src/schema/policies.ts
export const currentWorkspaceId: SQL; // sql`nullif(current_setting('app.workspace_id', true), '')::uuid`
export function workspacePolicy(table: string, workspaceIdColumn: AnyPgColumn): PgPolicy;
export function boardChildPolicy(table: string, boardIdColumn: AnyPgColumn): PgPolicy;
export function webhookChildPolicy(table: string, webhookIdColumn: AnyPgColumn): PgPolicy;

// src/schema/auth.ts
export const user, session, account, verification, passkey, workspace, member, invitation; // pgTable

// src/index.ts
export const authSchema: { user; session; account; verification; passkey; workspace; member; invitation };

// src/hash.ts (internal)
export function sha256Hex(input: string): Promise<string>; // WebCrypto, lowercase hex

// src/testing.ts
export function makeUser(db: DbOrTx, overrides?: Partial<typeof user.$inferInsert>): Promise<typeof user.$inferSelect>;
export function makeWorkspace(db: DbOrTx, input: { ownerId: string; planId?: PlanId } & Partial<typeof workspace.$inferInsert>): Promise<typeof workspace.$inferSelect>;
export function makeMember(db: DbOrTx, input: { workspaceId: string; userId: string; role?: "owner" | "admin" | "member" }): Promise<typeof member.$inferSelect>;
```

- [ ] **Step 1: Write the failing test** `packages/db/src/schema-auth.test.ts`

```ts
import { eq, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { uuidv7 } from "uuidv7";
import { account, authSchema, member, passkey, session, user, workspace } from "./index";
import { describeTable, expectPgError, useTestDb } from "./test-helpers";
import { makeMember, makeUser, makeWorkspace } from "./testing";

const db = useTestDb();
const T = "timestamptz";

test("enum types and labels", async () => {
  const expected: Record<string, string[]> = {
    board_visibility: ["private", "workspace", "link"],
    room_mode: ["hosted", "e2e"],
    acl_principal_type: ["user", "workspace"],
    board_role: ["owner", "editor", "commenter", "viewer"],
    share_link_role: ["editor", "commenter", "viewer"],
    webhook_delivery_status: ["pending", "ok", "failed", "dead"],
    subscription_status: ["active", "trialing", "past_due", "canceled", "paused", "comped"],
    billing_provider: ["none", "stripe", "polar"],
    scope_type: ["workspace", "user"],
    usage_period: ["day", "month", "lifetime"],
    audit_actor_type: ["user", "api_key", "system", "share_link"],
  };
  for (const [name, labels] of Object.entries(expected)) {
    const [row] = await db().execute(sql`
      select string_agg(e.enumlabel, ',' order by e.enumsortorder) as labels
      from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = ${name}`);
    expect(row?.labels, name).toBe(labels.join(","));
  }
});

test("columns", async () => {
  expect(await describeTable(db(), "user")).toEqual({ id: "uuid", name: "text", email: "text", email_verified: "boolean",
    image: "text?", is_anonymous: "boolean", handle: "text?", created_at: T, updated_at: T });
  expect(await describeTable(db(), "session")).toEqual({ id: "uuid", user_id: "uuid", token: "text", expires_at: T,
    ip_address: "text?", user_agent: "text?", active_organization_id: "uuid?", created_at: T, updated_at: T });
  expect(await describeTable(db(), "account")).toEqual({ id: "uuid", user_id: "uuid", provider_id: "text", account_id: "text",
    access_token: "text?", refresh_token: "text?", id_token: "text?", access_token_expires_at: `${T}?`,
    refresh_token_expires_at: `${T}?`, scope: "text?", password: "text?", created_at: T, updated_at: T });
  expect(await describeTable(db(), "verification")).toEqual({ id: "uuid", identifier: "text", value: "text", expires_at: T,
    created_at: T, updated_at: T });
  expect(await describeTable(db(), "passkey")).toEqual({ id: "uuid", user_id: "uuid", name: "text?", public_key: "text",
    credential_id: "text", counter: "integer", device_type: "text", backed_up: "boolean", transports: "text?",
    aaguid: "text?", created_at: T });
  expect(await describeTable(db(), "workspace")).toEqual({ id: "uuid", name: "text", slug: "text", logo: "text?",
    metadata: "jsonb?", created_at: T });
  expect(await describeTable(db(), "member")).toEqual({ id: "uuid", workspace_id: "uuid", user_id: "uuid", role: "text", created_at: T });
  expect(await describeTable(db(), "invitation")).toEqual({ id: "uuid", workspace_id: "uuid", email: "text", role: "text?",
    status: "text", expires_at: T, inviter_id: "uuid", created_at: T });
});

test("authSchema exposes the property names Better Auth looks up", () => {
  expect(Object.keys(authSchema)).toEqual(["user", "session", "account", "verification", "passkey", "workspace", "member", "invitation"]);
  for (const [table, props] of Object.entries({
    user: ["emailVerified", "isAnonymous", "handle"], session: ["activeOrganizationId", "ipAddress", "userAgent", "expiresAt"],
    account: ["providerId", "accountId", "accessTokenExpiresAt", "refreshTokenExpiresAt", "idToken"],
    passkey: ["credentialID", "publicKey", "deviceType", "backedUp"], member: ["workspaceId", "userId"],
    invitation: ["workspaceId", "inviterId", "expiresAt"],
  })) for (const p of props) expect(authSchema[table as keyof typeof authSchema], `${table}.${p}`).toHaveProperty(p);
});

test("email is unique case-insensitively; handle, slug, token and credential id are unique", async () => {
  const u = await makeUser(db(), { email: `Case-${uuidv7()}@Example.test`, handle: `h-${uuidv7()}` });
  await expectPgError(makeUser(db(), { email: u.email.toLowerCase() }), "23505");
  await expectPgError(makeUser(db(), { handle: u.handle }), "23505");
  const ws = await makeWorkspace(db(), { ownerId: u.id });
  await expectPgError(makeWorkspace(db(), { ownerId: u.id, slug: ws.slug }), "23505");
  const s = { userId: u.id, token: `t-${uuidv7()}`, expiresAt: new Date(Date.now() + 60_000) };
  await db().insert(session).values({ id: uuidv7(), ...s });
  await expectPgError(db().insert(session).values({ id: uuidv7(), ...s }), "23505");
  const pk = { userId: u.id, publicKey: "pk", credentialID: `c-${uuidv7()}`, counter: 0, deviceType: "singleDevice", backedUp: false };
  await db().insert(passkey).values({ id: uuidv7(), ...pk });
  await expectPgError(db().insert(passkey).values({ id: uuidv7(), ...pk }), "23505");
});

test("member: role check, one row per workspace and user, owner row from makeWorkspace", async () => {
  const owner = await makeUser(db());
  const other = await makeUser(db());
  const ws = await makeWorkspace(db(), { ownerId: owner.id });
  expect(owner.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(await db().select({ userId: member.userId, role: member.role }).from(member).where(eq(member.workspaceId, ws.id)))
    .toEqual([{ userId: owner.id, role: "owner" }]);
  expect((await makeMember(db(), { workspaceId: ws.id, userId: other.id })).role).toBe("member");
  await expectPgError(makeMember(db(), { workspaceId: ws.id, userId: other.id }), "23505");
  await expectPgError(db().insert(member).values({ id: uuidv7(), workspaceId: ws.id, userId: (await makeUser(db())).id, role: "guest" }), "23514");
});

test("workspace.metadata is jsonb in SQL and a JSON string in TypeScript", async () => {
  const owner = await makeUser(db());
  const ws = await makeWorkspace(db(), { ownerId: owner.id, metadata: '{"a":1}' });
  const [row] = await db().select({ metadata: workspace.metadata }).from(workspace).where(eq(workspace.id, ws.id));
  expect(JSON.parse(row?.metadata ?? "null")).toEqual({ a: 1 });
  const [raw] = await db().execute(sql`select metadata->>'a' as a, jsonb_typeof(metadata) as t from workspace where id = ${ws.id}`);
  expect(raw).toEqual({ a: "1", t: "object" });
  expect((await makeWorkspace(db(), { ownerId: owner.id })).metadata).toBeNull();
});

test("deleting a user cascades to sessions, accounts, passkeys and memberships", async () => {
  const owner = await makeUser(db());
  const u = await makeUser(db());
  const ws = await makeWorkspace(db(), { ownerId: owner.id });
  await makeMember(db(), { workspaceId: ws.id, userId: u.id });
  await db().insert(session).values({ id: uuidv7(), userId: u.id, token: `t-${uuidv7()}`, expiresAt: new Date(), activeOrganizationId: ws.id });
  await db().insert(account).values({ id: uuidv7(), userId: u.id, providerId: "credential", accountId: u.id });
  await db().delete(user).where(eq(user.id, u.id));
  expect(await db().select().from(session).where(eq(session.userId, u.id))).toEqual([]);
  expect(await db().select().from(account).where(eq(account.userId, u.id))).toEqual([]);
  expect(await db().select().from(member).where(eq(member.userId, u.id))).toEqual([]);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/db exec vitest run src/schema-auth.test.ts`
Expected: FAIL, `authSchema` and `makeUser` are not exported.

- [ ] **Step 3: Declare enums, helpers and the eight tables.** Property names are the camelCase of the column, except the Better Auth names `emailVerified`, `isAnonymous`, `activeOrganizationId` (column `active_organization_id`), `credentialID` (column `credential_id`). Types and nullability are the test's column maps. Further decisions:

  | Table | Defaults, constraints, indexes, foreign keys |
  |---|---|
  | `user` | `email_verified` default false; `is_anonymous` default false; unique index `user_email_lower_key` on `lower(email)`; `handle` unique; `created_at` and `updated_at` default `now()`, `updated_at` with `$onUpdate(() => new Date())` (same pair on every table that has both) |
  | `session` | `token` unique; `user_id` references `user` on delete cascade; `active_organization_id` references `workspace` on delete set null; index on `user_id` |
  | `account` | `user_id` references `user` on delete cascade; index on `user_id` |
  | `verification` | index on `identifier` |
  | `passkey` | `credential_id` unique; `user_id` references `user` on delete cascade; `created_at` default `now()`; index on `user_id` |
  | `workspace` | `slug` unique; `metadata` uses `jsonText` |
  | `member` | `role` default `'member'`, check `member_role_check`: `role in ('owner','admin','member')`; unique `member_workspace_user_key (workspace_id, user_id)`; both foreign keys on delete cascade; index on `user_id` |
  | `invitation` | `status` default `'pending'`; `workspace_id` and `inviter_id` on delete cascade; indexes on `workspace_id` and on `email` |

  Policy builders: each returns `pgPolicy(\`${table}_workspace_isolation\`, { as: "permissive", for: "all", to: appUser, using: X, withCheck: X })` where X is `${col} = ${currentWorkspaceId}` for `workspacePolicy`, `exists (select 1 from boards b where b.id = ${col} and b.workspace_id = ${currentWorkspaceId})` for `boardChildPolicy`, and the same through `webhooks w` for `webhookChildPolicy`. The `nullif` is deliberate (Review Focus 1). A table with a policy gets `ENABLE ROW LEVEL SECURITY` from drizzle-kit automatically; do not call `.enableRLS()`.

  `src/schema.ts` re-exports the enums, `appUser` and the tables by name (never `columns.ts` or `policies.ts`). Fixture defaults: `makeUser` gives `name: "Test User"`, `email: user-<id>@example.test`, `emailVerified: true`; `makeWorkspace` gives `name: "Workspace"`, `slug: ws-<id>`, inserts the owner `member` row with role `owner`, and ignores `planId` until Task 10; `makeMember` defaults `role` to `member`. All ids come from `uuidv7()`.

- [ ] **Step 4: Generate the migration**

Run: `pnpm --filter @quincejam/db db:generate --name=auth`
Expected: `migrations/0001_auth.sql` containing 11 `CREATE TYPE` and 8 `CREATE TABLE` statements and `CREATE UNIQUE INDEX "user_email_lower_key" ON "user" USING btree (lower("email"))`.

- [ ] **Step 5: Run it and see it pass**

Run: `pnpm --filter @quincejam/db exec vitest run src/schema-auth.test.ts`
Expected: PASS (7 tests).

- [ ] **Step 6: Commit**

```bash
git add packages/db
git commit -m "feat(db): Better Auth core and workspace tables, enums, fixtures"
```

---

### Task 8: Boards and access tables

**Files:**
- Create: `packages/db/src/schema/boards.ts`, `migrations/0002_boards.sql` (generated)
- Modify: `packages/db/src/schema.ts`, `src/testing.ts`
- Test: `packages/db/src/schema-boards.test.ts`

**Interfaces:**
- Consumes: `tstz`, enums, `workspacePolicy`, `boardChildPolicy`, `user`, `workspace`, `sha256Hex`, `makeUser`, `makeWorkspace` (Task 7).
- Produces: tables `boards`, `boardAcl`, `shareLinks`, `boardVersions`; fixtures

```ts
export function makeBoard(db: DbOrTx, input: { workspaceId: string; createdBy: string } & Partial<typeof boards.$inferInsert>): Promise<typeof boards.$inferSelect>;
export function makeShareLink(db: DbOrTx, input: { boardId: string; createdBy: string; role?: "editor" | "commenter" | "viewer" } & Partial<typeof shareLinks.$inferInsert>): Promise<{ row: typeof shareLinks.$inferSelect; token: string }>;
```

- [ ] **Step 1: Write the failing test** `packages/db/src/schema-boards.test.ts`

```ts
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { boardAcl } from "./index";
import { sha256Hex } from "./hash";
import { describeTable, expectPgError, useTestDb } from "./test-helpers";
import { makeBoard, makeShareLink, makeUser, makeWorkspace } from "./testing";

const db = useTestDb();
const T = "timestamptz";
const indexDef = async (name: string) => (await db().execute(sql`select pg_get_indexdef(${name}::regclass) as d`))[0]?.d;
const tenant = async () => {
  const owner = await makeUser(db());
  const ws = await makeWorkspace(db(), { ownerId: owner.id });
  return { owner, ws, board: await makeBoard(db(), { workspaceId: ws.id, createdBy: owner.id }) };
};

test("columns", async () => {
  expect(await describeTable(db(), "boards")).toEqual({ id: "uuid", workspace_id: "uuid", title: "text", slug: "text",
    created_by: "uuid", visibility: "board_visibility", room_mode: "room_mode", doc_codec: "text",
    doc_schema_version: "integer", snapshot_key: "text?", snapshot_seq: "bigint", doc_frontiers: "jsonb?",
    size_bytes: "bigint", thumbnail_key: "text?", last_edited_at: `${T}?`, archived_at: `${T}?`, deleted_at: `${T}?`,
    created_at: T, updated_at: T });
  expect(await describeTable(db(), "board_acl")).toEqual({ board_id: "uuid", principal_type: "acl_principal_type",
    principal_id: "uuid", role: "board_role", granted_by: "uuid", created_at: T });
  expect(await describeTable(db(), "share_links")).toEqual({ id: "uuid", board_id: "uuid", token_hash: "text",
    role: "share_link_role", password_hash: "text?", allow_anonymous: "boolean", expires_at: `${T}?`, max_uses: "integer?",
    use_count: "integer", created_by: "uuid", revoked_at: `${T}?`, created_at: T });
  expect(await describeTable(db(), "board_versions")).toEqual({ id: "uuid", board_id: "uuid", label: "text", message: "text?",
    frontiers: "jsonb", snapshot_key: "text", author_id: "uuid", parent_version_id: "uuid?", created_at: T });
});

test("board defaults", async () => {
  const { board } = await tenant();
  expect(board).toMatchObject({ visibility: "private", roomMode: "hosted", docCodec: "loro-v1", docSchemaVersion: 0,
    snapshotKey: null, snapshotSeq: 0, docFrontiers: null, sizeBytes: 0, thumbnailKey: null, lastEditedAt: null,
    archivedAt: null, deletedAt: null });
  expect(board.createdAt).toBeInstanceOf(Date);
});

test("boards.room_mode accepts hosted and e2e only", async () => {
  const { owner, ws } = await tenant();
  expect((await makeBoard(db(), { workspaceId: ws.id, createdBy: owner.id, roomMode: "e2e" })).roomMode).toBe("e2e");
  await expectPgError(makeBoard(db(), { workspaceId: ws.id, createdBy: owner.id, roomMode: "peer" as never }), "22P02");
});

test("indexes match a plain ORDER BY ... DESC", async () => {
  expect(await indexDef("boards_workspace_updated_idx"))
    .toBe("CREATE INDEX boards_workspace_updated_idx ON public.boards USING btree (workspace_id, updated_at DESC)");
  expect(await indexDef("board_versions_board_created_idx"))
    .toBe("CREATE INDEX board_versions_board_created_idx ON public.board_versions USING btree (board_id, created_at DESC)");
});

test("board_acl primary key is (board_id, principal_type, principal_id)", async () => {
  const { owner, board } = await tenant();
  const row = { boardId: board.id, principalType: "user", principalId: owner.id, role: "owner", grantedBy: owner.id } as const;
  await db().insert(boardAcl).values(row);
  await expectPgError(db().insert(boardAcl).values({ ...row, role: "viewer" }), "23505");
  await db().insert(boardAcl).values({ ...row, principalType: "workspace" });
});

test("share links: 32-byte base64url token stored as SHA-256 hex, unique hash, defaults", async () => {
  const { owner, board } = await tenant();
  const { row, token } = await makeShareLink(db(), { boardId: board.id, createdBy: owner.id });
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(row.tokenHash).toBe(await sha256Hex(token));
  expect(row).toMatchObject({ role: "viewer", allowAnonymous: false, useCount: 0, passwordHash: null, expiresAt: null, maxUses: null, revokedAt: null });
  await expectPgError(makeShareLink(db(), { boardId: board.id, createdBy: owner.id, tokenHash: row.tokenHash }), "23505");
});

test("row-level security is on with one policy per table for app_user", async () => {
  const [row] = await db().execute(sql`
    select string_agg(tablename || ':' || policyname || ':' || cmd || ':' || array_to_string(roles, '+'), ',' order by tablename) as p
    from pg_policies where tablename in ('boards', 'board_acl', 'share_links', 'board_versions')`);
  expect(row?.p).toBe(["board_acl", "board_versions", "boards", "share_links"]
    .map((t) => `${t}:${t}_workspace_isolation:ALL:app_user`).join(","));
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/db exec vitest run src/schema-boards.test.ts`
Expected: FAIL, `makeBoard` is not exported.

- [ ] **Step 3: Declare the four tables and two fixtures.** Types and nullability are the test's column maps; `bigint` columns use `mode: "number"`; `doc_frontiers` and `frontiers` are `$type<{ peer: string; counter: number }[]>()`. Further decisions:

  | Table | Defaults, constraints, indexes, foreign keys, policy |
  |---|---|
  | `boards` | defaults: `visibility` `'private'`, `room_mode` `'hosted'`, `doc_codec` `'loro-v1'`, `doc_schema_version` `0`, `snapshot_seq` `0`, `size_bytes` `0`; `workspace_id` references `workspace` on delete cascade; `created_by` references `user` (no action); index `boards_workspace_updated_idx` on `(workspaceId, updatedAt.desc().nullsFirst())`; `workspacePolicy("boards", t.workspaceId)`. `slug` is not unique (the spec does not ask for it) |
  | `board_acl` | all columns `.notNull()`; primary key `(board_id, principal_type, principal_id)`; `board_id` references `boards` on delete cascade; `granted_by` references `user`; `principal_id` has no foreign key (it is a user or a workspace); index `board_acl_principal_idx` on `(principal_type, principal_id)`; `boardChildPolicy` |
  | `share_links` | `token_hash` unique; defaults `allow_anonymous` false, `use_count` 0; `board_id` on delete cascade; `created_by` references `user`; index on `board_id`; `boardChildPolicy` |
  | `board_versions` | `board_id` on delete cascade; `author_id` references `user`; `parent_version_id` references `board_versions` on delete set null; index `board_versions_board_created_idx` on `(boardId, createdAt.desc().nullsFirst())`; `boardChildPolicy` |

  `.desc()` alone makes drizzle-kit emit `DESC NULLS LAST`, which a plain `ORDER BY x DESC` cannot use; `.desc().nullsFirst()` yields Postgres's default `DESC`. Fixtures: `makeBoard` defaults `title: "Board"`, `slug: board-<id>` and inserts only the board row (no `board_acl` row). `makeShareLink` generates 32 random bytes with `crypto.getRandomValues`, encodes them as unpadded base64url, stores `tokenHash = sha256Hex(token)` unless overridden, and defaults `role` to `viewer`.

- [ ] **Step 4: Generate the migration**

Run: `pnpm --filter @quincejam/db db:generate --name=boards`
Expected: `migrations/0002_boards.sql` with 4 `CREATE TABLE`, 4 `ENABLE ROW LEVEL SECURITY` and 4 `CREATE POLICY ... TO "app_user"` statements.

- [ ] **Step 5: Run it and see it pass**

Run: `pnpm --filter @quincejam/db exec vitest run src/schema-boards.test.ts`
Expected: PASS (7 tests).

- [ ] **Step 6: Commit**

```bash
git add packages/db
git commit -m "feat(db): boards, board_acl, share_links, board_versions with RLS policies"
```

---

### Task 9: Programmatic surface tables

**Files:**
- Create: `packages/db/src/schema/programmatic.ts`, `migrations/0003_programmatic.sql` (generated)
- Modify: `packages/db/src/schema.ts`, `src/testing.ts`
- Test: `packages/db/src/schema-programmatic.test.ts`

**Interfaces:**
- Consumes: `workspacePolicy`, `webhookChildPolicy`, `sha256Hex`, `createDb`, fixtures of Tasks 7 and 8.
- Produces: tables `apiKeys`, `webhooks`, `webhookDeliveries`; fixtures

```ts
export function makeApiKey(db: DbOrTx, input: { workspaceId: string; userId: string; scopes?: string[] }): Promise<{ row: typeof apiKeys.$inferSelect; key: string }>;
export function makeWebhook(db: DbOrTx, input: { workspaceId: string; events?: string[] } & Partial<typeof webhooks.$inferInsert>): Promise<{ row: typeof webhooks.$inferSelect; secret: string }>;
```

- [ ] **Step 1: Write the failing test** `packages/db/src/schema-programmatic.test.ts`

```ts
import { eq, sql } from "drizzle-orm";
import { expect, inject, test } from "vitest";
import { uuidv7 } from "uuidv7";
import { apiKeys, createDb, webhookDeliveries } from "./index";
import { sha256Hex } from "./hash";
import { describeTable, expectPgError, useTestDb } from "./test-helpers";
import { makeApiKey, makeUser, makeWebhook, makeWorkspace } from "./testing";

const db = useTestDb();
const T = "timestamptz";
const tenant = async () => {
  const owner = await makeUser(db());
  return { owner, ws: await makeWorkspace(db(), { ownerId: owner.id }) };
};

test("columns", async () => {
  expect(await describeTable(db(), "api_keys")).toEqual({ id: "uuid", workspace_id: "uuid", user_id: "uuid", name: "text",
    prefix: "char(8)", key_hash: "text", scopes: "text[]", last_used_at: `${T}?`, expires_at: `${T}?`, revoked_at: `${T}?`, created_at: T });
  expect(await describeTable(db(), "webhooks")).toEqual({ id: "uuid", workspace_id: "uuid", url: "text", secret_hash: "text",
    events: "text[]", active: "boolean", failure_count: "integer", created_at: T });
  expect(await describeTable(db(), "webhook_deliveries")).toEqual({ id: "uuid", webhook_id: "uuid", event_type: "text",
    payload: "jsonb", status: "webhook_delivery_status", attempts: "integer", next_attempt_at: `${T}?`,
    response_code: "integer?", created_at: T });
});

test("API key fixture follows the credential format and hashes the whole key", async () => {
  const { owner, ws } = await tenant();
  const { row, key } = await makeApiKey(db(), { workspaceId: ws.id, userId: owner.id });
  expect(key).toMatch(/^qj_test_[a-z0-9]{8}_[0-9a-f]{64}$/);
  expect(row.prefix).toBe(key.split("_")[2]);
  expect(row.keyHash).toBe(await sha256Hex(key));
  expect(row).toMatchObject({ scopes: ["boards:read", "boards:write"], lastUsedAt: null, expiresAt: null, revokedAt: null });
  await expectPgError(db().insert(apiKeys).values({ ...row, id: uuidv7() }), "23505");
});

test("text[] round-trips through the Hyperdrive client options", async () => {
  const { owner, ws } = await tenant();
  const { row } = await makeApiKey(db(), { workspaceId: ws.id, userId: owner.id, scopes: ["boards:read", "workspace:admin", "mcp"] });
  const hyper = createDb({ HYPERDRIVE: { connectionString: inject("databaseUrl") } }, "cached");
  const [read] = await hyper.db.select({ scopes: apiKeys.scopes }).from(apiKeys).where(eq(apiKeys.id, row.id));
  await hyper.close();
  expect(read?.scopes).toEqual(["boards:read", "workspace:admin", "mcp"]);
});

test("webhook fixture, defaults and delivery defaults", async () => {
  const { ws } = await tenant();
  const { row, secret } = await makeWebhook(db(), { workspaceId: ws.id });
  expect(secret).toMatch(/^whsec_[0-9a-f]{64}$/);
  expect(row.secretHash).toBe(await sha256Hex(secret));
  expect(row).toMatchObject({ active: true, failureCount: 0, url: "https://example.test/hook",
    events: ["ping", "board.created", "board.updated", "board.deleted", "board.snapshotted"] });
  const [d] = await db().insert(webhookDeliveries).values({ id: uuidv7(), webhookId: row.id, eventType: "ping", payload: {} }).returning();
  expect(d).toMatchObject({ status: "pending", attempts: 0, nextAttemptAt: null, responseCode: null });
});

test("delivery index and RLS policies", async () => {
  const [i] = await db().execute(sql`select pg_get_indexdef('webhook_deliveries_webhook_created_idx'::regclass) as d`);
  expect(i?.d).toBe("CREATE INDEX webhook_deliveries_webhook_created_idx ON public.webhook_deliveries USING btree (webhook_id, created_at DESC)");
  const [p] = await db().execute(sql`
    select string_agg(tablename || ':' || policyname, ',' order by tablename) as p
    from pg_policies where tablename in ('api_keys', 'webhooks', 'webhook_deliveries')`);
  expect(p?.p).toBe("api_keys:api_keys_workspace_isolation,webhook_deliveries:webhook_deliveries_workspace_isolation,webhooks:webhooks_workspace_isolation");
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/db exec vitest run src/schema-programmatic.test.ts`
Expected: FAIL, `makeApiKey` is not exported.

- [ ] **Step 3: Declare the three tables and two fixtures.**

  | Table | Defaults, constraints, indexes, foreign keys, policy |
  |---|---|
  | `api_keys` | `prefix` is `char({ length: 8 })`, unique; `scopes` is `text().array().notNull()`; `workspace_id` and `user_id` on delete cascade; index on `workspace_id`; `workspacePolicy` |
  | `webhooks` | `events` is `text().array().notNull()`; defaults `active` true, `failure_count` 0; `workspace_id` on delete cascade; index on `workspace_id`; `workspacePolicy` |
  | `webhook_deliveries` | defaults `status` `'pending'`, `attempts` 0; `payload` is `jsonb().$type<Record<string, unknown>>().notNull()`; `webhook_id` on delete cascade; index `webhook_deliveries_webhook_created_idx` on `(webhookId, createdAt.desc().nullsFirst())`; `webhookChildPolicy` |

  Fixtures: `makeApiKey` builds `qj_test_<8 chars of [a-z0-9]>_<64 lowercase hex>` from `crypto.getRandomValues`, stores `prefix` and `keyHash = sha256Hex(key)`, `name: "Test key"`, default scopes `["boards:read", "boards:write"]`. `makeWebhook` builds `whsec_<64 lowercase hex>`, stores `secretHash = sha256Hex(secret)`, default `url: "https://example.test/hook"` and the five event types asserted above.

- [ ] **Step 4: Generate and run**

Run: `pnpm --filter @quincejam/db db:generate --name=programmatic && pnpm --filter @quincejam/db exec vitest run src/schema-programmatic.test.ts`
Expected: `migrations/0003_programmatic.sql` written; PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/db
git commit -m "feat(db): api_keys, webhooks, webhook_deliveries"
```

---

### Task 10: Plans, subscriptions, overrides and seed

**Files:**
- Create: `packages/db/src/schema/billing.ts`, `src/plans.ts`, `src/scripts/seed.ts`, `migrations/0004_billing.sql` (generated)
- Modify: `packages/db/src/schema.ts`, `src/index.ts`, `src/testing.ts` (`makeWorkspace` honours `planId`), `src/testing/global-setup.ts` (calls `seedPlans`)
- Test: `packages/db/src/schema-billing.test.ts`

**Interfaces:**
- Consumes: `SEED_PLANS`, `SEED_PLAN_FEATURES` (Task 1, `./seed`); `PLAN_DEFAULTS`, `FeatureValue`, `PlanId`, `FeatureKey` from `@quincejam/entitlements`.
- Produces: tables `plans`, `planFeatures`, `subscriptions`, `entitlementOverrides`, `billingCustomers`; `export function seedPlans(db: Db): Promise<void>` (index section 5.2); the `db:seed` entry.

- [ ] **Step 1: Write the failing test** `packages/db/src/schema-billing.test.ts`

```ts
import { and, eq, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { uuidv7 } from "uuidv7";
import { type FeatureKey, PLAN_DEFAULTS, type PlanId } from "@quincejam/entitlements";
import { billingCustomers, planFeatures, plans, seedPlans, subscriptions } from "./index";
import { SEED_PLAN_FEATURES, SEED_PLANS } from "./seed";
import { describeTable, expectPgError, useTestDb } from "./test-helpers";
import { makeUser, makeWorkspace } from "./testing";

const db = useTestDb();
const T = "timestamptz";
const PLAN_ROWS = [["free", "Free", 0, true, true], ["pro", "Pro", 10, false, true], ["team", "Team", 20, false, true],
  ["selfhost", "Self-hosted", 100, false, false]];
const workspaceId = async (planId?: PlanId) => (await makeWorkspace(db(), { ownerId: (await makeUser(db())).id, planId })).id;
const sub = (ws: string, status: (typeof subscriptions.$inferInsert)["status"]) =>
  db().insert(subscriptions).values({ id: uuidv7(), workspaceId: ws, planId: "pro", status }).returning();

test("columns", async () => {
  expect(await describeTable(db(), "plans")).toEqual({ id: "text", name: "text", is_default: "boolean", is_public: "boolean",
    rank: "integer", created_at: T });
  expect(await describeTable(db(), "plan_features")).toEqual({ plan_id: "text", feature_key: "text", value: "jsonb" });
  expect(await describeTable(db(), "subscriptions")).toEqual({ id: "uuid", workspace_id: "uuid", plan_id: "text",
    status: "subscription_status", provider: "billing_provider", provider_customer_id: "text?",
    provider_subscription_id: "text?", provider_price_id: "text?", current_period_start: `${T}?`,
    current_period_end: `${T}?`, cancel_at: `${T}?`, trial_end: `${T}?`, metadata: "jsonb", created_at: T, updated_at: T });
  expect(await describeTable(db(), "entitlement_overrides")).toEqual({ id: "uuid", scope_type: "scope_type", scope_id: "uuid",
    feature_key: "text", value: "jsonb", reason: "text", expires_at: `${T}?`, created_by: "uuid", created_at: T });
  expect(await describeTable(db(), "billing_customers")).toEqual({ scope_type: "scope_type", scope_id: "uuid",
    provider: "billing_provider", provider_customer_id: "text", created_at: T });
  const [i] = await db().execute(sql`select pg_get_indexdef('entitlement_overrides_scope_idx'::regclass) as d`);
  expect(i?.d).toBe("CREATE INDEX entitlement_overrides_scope_idx ON public.entitlement_overrides USING btree (scope_type, scope_id)");
});

test("generated seed data matches features.yaml", () => {
  expect(SEED_PLANS.map((p) => [p.id, p.name, p.rank, p.isDefault, p.isPublic])).toEqual(PLAN_ROWS);
  expect(SEED_PLAN_FEATURES).toHaveLength(60);
});

test("seedPlans loads 4 plans and 60 features, is idempotent, and restores edited values", async () => {
  await seedPlans(db());
  const [before] = await db().select().from(plans).where(eq(plans.id, "free"));
  const freeBoards = and(eq(planFeatures.planId, "free"), eq(planFeatures.featureKey, "boards.max_per_workspace"));
  await db().update(planFeatures).set({ value: { kind: "limit", value: 999 } }).where(freeBoards);
  await seedPlans(db());
  const rows = await db().select().from(plans).orderBy(plans.rank);
  expect(rows.map((p) => [p.id, p.name, p.rank, p.isDefault, p.isPublic])).toEqual(PLAN_ROWS);
  expect(rows[0]?.createdAt).toEqual(before?.createdAt);
  const features = await db().select().from(planFeatures);
  expect(features).toHaveLength(60);
  for (const f of features) expect(f.value, `${f.planId}/${f.featureKey}`).toEqual(PLAN_DEFAULTS[f.planId as PlanId][f.featureKey as FeatureKey]);
  expect((await db().select().from(planFeatures).where(freeBoards))[0]?.value).toEqual({ kind: "limit", value: 3 });
});

test.each(["active", "trialing", "past_due", "comped"] as const)("one live subscription per workspace: %s blocks a second", async (status) => {
  const ws = await workspaceId();
  const [first] = await sub(ws, status);
  expect(first).toMatchObject({ provider: "none", metadata: {}, providerCustomerId: null, currentPeriodEnd: null });
  await expectPgError(sub(ws, "active"), "23505");
});

test("canceled and paused subscriptions do not count as live", async () => {
  const ws = await workspaceId();
  await sub(ws, "canceled");
  await sub(ws, "paused");
  await sub(ws, "canceled");
  await sub(ws, "active");
});

test("makeWorkspace with planId adds a comped subscription; unknown plans are rejected", async () => {
  const ws = await workspaceId("pro");
  expect(await db().select({ planId: subscriptions.planId, status: subscriptions.status }).from(subscriptions)
    .where(eq(subscriptions.workspaceId, ws))).toEqual([{ planId: "pro", status: "comped" }]);
  await expectPgError(db().insert(subscriptions).values({ id: uuidv7(), workspaceId: await workspaceId(), planId: "gold", status: "active" }), "23503");
});

test("billing_customers primary key is (scope_type, scope_id, provider)", async () => {
  const row = { scopeType: "workspace", scopeId: await workspaceId(), provider: "stripe", providerCustomerId: "cus_1" } as const;
  await db().insert(billingCustomers).values(row);
  await expectPgError(db().insert(billingCustomers).values(row), "23505");
  await db().insert(billingCustomers).values({ ...row, provider: "polar" });
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/db exec vitest run src/schema-billing.test.ts`
Expected: FAIL, `seedPlans` is not exported.

- [ ] **Step 3: Declare the five tables, `seedPlans`, the seed script, and extend the fixture and global setup.**

  | Table | Defaults, constraints, indexes, foreign keys |
  |---|---|
  | `plans` | `id` text primary key; defaults `is_default` false, `is_public` true |
  | `plan_features` | primary key `(plan_id, feature_key)`, both `.notNull()`; `plan_id` references `plans` on delete cascade; `value` is `jsonb().$type<FeatureValue>().notNull()` |
  | `subscriptions` | `provider` default `'none'`; `metadata` is `jsonb().$type<Record<string, unknown>>().notNull().default({})`; `workspace_id` on delete cascade; `plan_id` references `plans` (no action); unique index `subscriptions_live_workspace_key` on `(workspace_id)` with `.where(sql\`${t.status} in ('active','trialing','past_due','comped')\`)` |
  | `entitlement_overrides` | `value` is `jsonb().$type<FeatureValue>().notNull()`; index `entitlement_overrides_scope_idx` on `(scope_type, scope_id)`; no foreign keys (`scope_id` is a user or a workspace, `created_by` may be an operator tool) |
  | `billing_customers` | all columns `.notNull()`; primary key `(scope_type, scope_id, provider)` |

  `seedPlans(db)`: one transaction; upsert every `SEED_PLANS` row with `onConflictDoUpdate` on `plans.id` setting `name`, `rank`, `isDefault`, `isPublic` (never `createdAt`); upsert every `SEED_PLAN_FEATURES` row on `(plan_id, feature_key)` setting `value`. It deletes nothing: rows for keys later removed from `features.yaml` stay and the resolver ignores them. `src/scripts/seed.ts`: `createDbFromUrl(process.env.DATABASE_URL ?? "postgres://qj:qj@127.0.0.1:54329/quincejam")`, `seedPlans`, print `seeded ${SEED_PLANS.length} plans, ${SEED_PLAN_FEATURES.length} plan features`, close. `makeWorkspace` with `planId` also inserts `{ id: uuidv7(), workspaceId, planId, status: "comped" }`. `global-setup.ts` calls `seedPlans(db)` after `createTestDatabase()` and before `provide`.

- [ ] **Step 4: Generate and run**

Run: `pnpm --filter @quincejam/db db:generate --name=billing && pnpm --filter @quincejam/db exec vitest run src/schema-billing.test.ts`
Expected: `migrations/0004_billing.sql` containing `CREATE UNIQUE INDEX "subscriptions_live_workspace_key" ON "subscriptions" USING btree ("workspace_id") WHERE "subscriptions"."status" in ('active','trialing','past_due','comped')`; PASS (10 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/db
git commit -m "feat(db): plans, plan_features, subscriptions, overrides, billing_customers, seedPlans"
```

---

### Task 11: Usage counters, audit trail, job state

**Files:**
- Create: `packages/db/src/schema/usage.ts`, `src/audit.ts`, `migrations/0005_usage.sql` (generated)
- Modify: `packages/db/src/schema.ts`, `src/index.ts`
- Test: `packages/db/src/audit.test.ts`

**Interfaces:**
- Consumes: `workspacePolicy`, `usagePeriod`, `auditActorType`, `DbOrTx`, fixtures.
- Produces: tables `usageCounters`, `auditEvents`, `jobState`; from index section 5.2:

```ts
export interface RecordAuditInput {
  id?: string;                          // default: uuidv7(); the jobs consumer passes the queue message id
  workspaceId: string; actorType: "user" | "api_key" | "system" | "share_link"; actorId: string;
  action: string; targetType: string; targetId: string;
  ip?: string | null; userAgent?: string | null; meta?: Record<string, unknown>; createdAt?: Date;
}
/** One insert with ON CONFLICT (id) DO NOTHING. inserted is false when a row with that id already exists. */
export function recordAudit(db: DbOrTx, input: RecordAuditInput): Promise<{ inserted: boolean }>;
```

- [ ] **Step 1: Write the failing test** `packages/db/src/audit.test.ts`

```ts
import { eq, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { auditEvents, jobState, recordAudit, usageCounters, workspace } from "./index";
import { describeTable, expectPgError, useTestDb } from "./test-helpers";
import { makeUser, makeWorkspace } from "./testing";

const db = useTestDb();
const T = "timestamptz";
const tenant = async () => {
  const owner = await makeUser(db());
  return { owner, ws: await makeWorkspace(db(), { ownerId: owner.id }) };
};
const audit = (workspaceId: string, actorId: string, extra = {}) =>
  recordAudit(db(), { workspaceId, actorType: "user", actorId, action: "board.create", targetType: "board", targetId: "b1", ...extra });
const trail = (workspaceId: string) => db().select().from(auditEvents).where(eq(auditEvents.workspaceId, workspaceId));

test("columns", async () => {
  expect(await describeTable(db(), "usage_counters")).toEqual({ workspace_id: "uuid", feature_key: "text", period: "usage_period",
    period_start: "date", qty: "bigint", updated_at: T });
  expect(await describeTable(db(), "audit_events")).toEqual({ id: "uuid", workspace_id: "uuid", actor_type: "audit_actor_type",
    actor_id: "text", action: "text", target_type: "text", target_id: "text", ip: "inet?", user_agent: "text?", meta: "jsonb", created_at: T });
  expect(await describeTable(db(), "job_state")).toEqual({ key: "text", value: "jsonb", updated_at: T });
  const [i] = await db().execute(sql`select pg_get_indexdef('audit_events_workspace_created_idx'::regclass) as d`);
  expect(i?.d).toBe("CREATE INDEX audit_events_workspace_created_idx ON public.audit_events USING btree (workspace_id, created_at DESC)");
});

test("usage_counters: key is (workspace, feature, period, period_start); dates are YYYY-MM-DD strings", async () => {
  const { ws } = await tenant();
  const row = { workspaceId: ws.id, featureKey: "api.requests_per_day", period: "day", periodStart: "2026-12-25" } as const;
  const [inserted] = await db().insert(usageCounters).values(row).returning();
  expect(inserted).toMatchObject({ qty: 0, periodStart: "2026-12-25" });
  await expectPgError(db().insert(usageCounters).values(row), "23505");
  await db().insert(usageCounters).values({ ...row, period: "lifetime", periodStart: "1970-01-01", qty: 4 });
});

test("recordAudit writes one row with a UUIDv7 id and defaults", async () => {
  const { owner, ws } = await tenant();
  await audit(ws.id, owner.id, { ip: "203.0.113.7", userAgent: "vitest", meta: { title: "x" } });
  const [row] = await trail(ws.id);
  expect(row).toMatchObject({ actorType: "user", actorId: owner.id, action: "board.create", targetType: "board", targetId: "b1",
    ip: "203.0.113.7", userAgent: "vitest", meta: { title: "x" } });
  expect(row?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  expect(row?.createdAt).toBeInstanceOf(Date);
  await recordAudit(db(), { workspaceId: ws.id, actorType: "system", actorId: "cron.nightly", action: "audit.export", targetType: "workspace", targetId: ws.id });
  expect((await trail(ws.id)).map((r) => [r.actorId, r.ip, r.meta])).toContainEqual(["cron.nightly", null, {}]);
});

test("recordAudit with an explicit id is idempotent on that id", async () => {
  const { owner, ws } = await tenant();
  const id = crypto.randomUUID();   // any UUID; a fixed literal would collide on a database that is not truncated
  expect(await audit(ws.id, owner.id, { id, createdAt: new Date("2026-12-25T10:00:00.000Z") })).toEqual({ inserted: true });
  expect(await audit(ws.id, owner.id, { id, action: "board.delete" })).toEqual({ inserted: false });
  expect((await trail(ws.id)).map((r) => [r.id, r.action, r.createdAt.toISOString()])).toEqual([[id, "board.create", "2026-12-25T10:00:00.000Z"]]);
  expect(await audit(ws.id, owner.id)).toEqual({ inserted: true });   // no id: a fresh UUIDv7 every call
});

test("a malformed client IP keeps the audit row with ip NULL", async () => {
  const { owner, ws } = await tenant();
  for (const ip of ["unknown", "", "203.0.113.7, 10.0.0.1", "999.1.1.1"]) await audit(ws.id, owner.id, { ip });
  await audit(ws.id, owner.id, { ip: "2001:db8::1" });
  expect((await trail(ws.id)).map((r) => r.ip).sort()).toEqual(["2001:db8::1", null, null, null, null].sort());
});

test("recordAudit joins the caller's transaction; the trail outlives its workspace", async () => {
  const { owner, ws } = await tenant();
  await expect(db().transaction(async (tx) => {
    await recordAudit(tx, { workspaceId: ws.id, actorType: "user", actorId: owner.id, action: "board.delete", targetType: "board", targetId: "b1" });
    throw new Error("rollback");
  })).rejects.toThrow("rollback");
  expect(await trail(ws.id)).toEqual([]);
  await audit(ws.id, owner.id);
  await db().delete(workspace).where(eq(workspace.id, ws.id));
  expect(await trail(ws.id)).toHaveLength(1);
});

test("job_state holds the keys of index 5.2", async () => {
  const key = `test.${Date.now()}.usage.rollup.watermark`;
  await db().insert(jobState).values({ key, value: { lastId: 42 }, updatedAt: new Date() });
  expect((await db().select().from(jobState).where(eq(jobState.key, key)))[0]?.value).toEqual({ lastId: 42 });
  await expectPgError(db().insert(jobState).values({ key, value: {}, updatedAt: new Date() }), "23505");
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/db exec vitest run src/audit.test.ts`
Expected: FAIL, `recordAudit` is not exported.

- [ ] **Step 3: Declare the three tables and `recordAudit`.**

  | Table | Defaults, constraints, indexes, foreign keys, policy |
  |---|---|
  | `usage_counters` | all key columns `.notNull()`; `period_start` is `date("period_start", { mode: "string" })`; `qty` is `bigint({ mode: "number" })` default 0; `updated_at` default `now()` with `$onUpdate`; primary key `(workspace_id, feature_key, period, period_start)`; `workspace_id` on delete cascade; `workspacePolicy` |
  | `audit_events` | `actor_id` is `text` (a user id, key id, link id or a system name); `ip` is `inet()`; `meta` is `jsonb().$type<Record<string, unknown>>().notNull().default({})`; no foreign keys (the trail outlives users and workspaces); index `audit_events_workspace_created_idx` on `(workspaceId, createdAt.desc().nullsFirst())`; `workspacePolicy` |
  | `job_state` | `key` text primary key; `value` is `jsonb().$type<Record<string, unknown>>().notNull()`; `updated_at` not null, no default; no policy |

  `recordAudit`: one insert with `id: input.id ?? uuidv7()`, `createdAt: input.createdAt ?? new Date()`, `meta: input.meta ?? {}`, then `.onConflictDoNothing({ target: auditEvents.id }).returning({ id: auditEvents.id })`; the result is `{ inserted: rows.length === 1 }`. `audit_events.id` is the primary key, so the conflict target exists. Plan 05's `audit.record` consumer passes the queue message id, which makes a redelivery a no-op (spec section 14). The IP is validated by Postgres, not by a JavaScript regex: when `input.ip` is a non-empty string the inserted value is exactly

  ```ts
  sql`(with v as materialized (select ${ip}::text as ip) select case when pg_input_is_valid(v.ip, 'inet') then v.ip::inet end from v)`
  ```

  otherwise `null`. The materialized CTE is required: the shorter `case when pg_input_is_valid(${ip}, 'inet') then ${ip}::inet end` (also with `::text::inet`) fails with `22P02`, because the bound parameter is cast while the statement is bound and planned, before the `CASE` runs.

- [ ] **Step 4: Generate and run**

Run: `pnpm --filter @quincejam/db db:generate --name=usage && pnpm --filter @quincejam/db exec vitest run src/audit.test.ts`
Expected: `migrations/0005_usage.sql` written; PASS (7 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/db
git commit -m "feat(db): usage_counters, audit_events, job_state, recordAudit"
```

---

### Task 12: Partitioned usage ledger

**Files:**
- Create: `packages/db/migrations/0006_usage_events.sql` (hand-written), `src/partitioned.ts`, `src/usage.ts`
- Modify: `packages/db/src/schema.ts`, `src/index.ts`
- Test: `packages/db/src/usage-events.test.ts`

**Interfaces:**
- Consumes: `DbOrTx`, `tstz`; `USAGE_KEYS`, `UsageKey` from `@quincejam/entitlements`.
- Produces: table `usageEvents` (exported from the schema barrel like every other table); from index section 5.2:

```ts
export interface RecordUsageInput {
  workspaceId: string; featureKey: UsageKey; qty: number; idempotencyKey: string;
  userId?: string | null; boardId?: string | null; occurredAt?: Date; meta?: Record<string, unknown>;
}
export function recordUsage(db: DbOrTx, input: RecordUsageInput): Promise<{ inserted: boolean }>;
```

- [ ] **Step 1: Write the failing test** `packages/db/src/usage-events.test.ts`

```ts
import { eq, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { uuidv7 } from "uuidv7";
import { recordUsage, usageEvents } from "./index";
import { describeTable, useTestDb } from "./test-helpers";

const db = useTestDb();
const T = "timestamptz";
const one = async (q: ReturnType<typeof sql>) => (await db().execute(q))[0] as Record<string, unknown>;
const partitionOf = async (key: string) =>
  (await one(sql`select tableoid::regclass::text as p from usage_events where idempotency_key = ${key}`)).p;
const event = (extra: Partial<Parameters<typeof recordUsage>[1]> = {}) =>
  ({ workspaceId: uuidv7(), featureKey: "board.session", qty: 1, idempotencyKey: uuidv7(), ...extra }) as const;

test("columns, partition key and keys that include the partition column", async () => {
  expect(await describeTable(db(), "usage_events")).toEqual({ id: "bigint", workspace_id: "uuid", user_id: "uuid?", board_id: "uuid?",
    feature_key: "text", qty: "bigint", occurred_at: T, idempotency_key: "text", meta: "jsonb" });
  expect((await one(sql`select pg_get_partkeydef('public.usage_events'::regclass) as k`)).k).toBe("RANGE (occurred_at)");
  expect((await one(sql`select string_agg(conname || '=' || pg_get_constraintdef(oid), '; ' order by conname) as c
    from pg_constraint where conrelid = 'public.usage_events'::regclass and contype in ('p', 'u')`)).c)
    .toBe("usage_events_idempotency_key=UNIQUE (idempotency_key, occurred_at); usage_events_pkey=PRIMARY KEY (id, occurred_at)");
});

test("pg_partman manages monthly partitions, 4 ahead, with a default partition", async () => {
  expect(await one(sql`select control, premake, partition_type, partition_interval::interval = interval '1 month' as monthly
    from partman.part_config where parent_table = 'public.usage_events'`))
    .toEqual({ control: "occurred_at", premake: 4, partition_type: "range", monthly: true });
  expect((await one(sql`select count(*)::int as n from pg_inherits where inhparent = 'public.usage_events'::regclass`)).n).toBeGreaterThanOrEqual(6);
  await db().execute(sql`call partman.run_maintenance_proc()`); // the nightly cron's call
});

test("recordUsage is idempotent on (idempotencyKey, occurredAt) and stores every field", async () => {
  const e = event({ userId: uuidv7(), boardId: uuidv7(), occurredAt: new Date(), meta: { jti: "j1" } });
  expect(await recordUsage(db(), e)).toEqual({ inserted: true });
  expect(await recordUsage(db(), e)).toEqual({ inserted: false });
  const rows = await db().select().from(usageEvents).where(eq(usageEvents.idempotencyKey, e.idempotencyKey));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ workspaceId: e.workspaceId, userId: e.userId, boardId: e.boardId, featureKey: "board.session",
    qty: 1, occurredAt: e.occurredAt, meta: { jti: "j1" } });
  expect(await partitionOf(e.idempotencyKey)).toMatch(/^usage_events_p\d{8}$/);
});

test("defaults: occurredAt is now, ids grow, events three months ahead have a partition", async () => {
  const a = event();
  const b = event({ occurredAt: new Date(Date.now() + 90 * 86_400_000) });
  await recordUsage(db(), a);
  await recordUsage(db(), b);
  const [ra] = await db().select().from(usageEvents).where(eq(usageEvents.idempotencyKey, a.idempotencyKey));
  const [rb] = await db().select().from(usageEvents).where(eq(usageEvents.idempotencyKey, b.idempotencyKey));
  expect(Math.abs((ra?.occurredAt.getTime() ?? 0) - Date.now())).toBeLessThan(60_000);
  expect(ra).toMatchObject({ userId: null, boardId: null, meta: {} });
  expect(rb?.id).toBeGreaterThan(ra?.id ?? Number.MAX_SAFE_INTEGER);
  expect(await partitionOf(b.idempotencyKey)).toMatch(/^usage_events_p\d{8}$/);
});

test("a late event outside the premade range is stored in the default partition and stays idempotent", async () => {
  const late = event({ occurredAt: new Date("2024-01-15T12:00:00.000Z") });
  expect(await recordUsage(db(), late)).toEqual({ inserted: true });
  expect(await recordUsage(db(), late)).toEqual({ inserted: false });
  expect(await partitionOf(late.idempotencyKey)).toBe("usage_events_default");
});

test("only usage keys and whole quantities are accepted", async () => {
  const bad = event({ featureKey: "boards.max_per_workspace" as never });
  await expect(recordUsage(db(), bad)).rejects.toThrow(RangeError);
  await expect(recordUsage(db(), event({ qty: 1.5 }))).rejects.toThrow(RangeError);
  expect(await db().select().from(usageEvents).where(eq(usageEvents.idempotencyKey, bad.idempotencyKey))).toEqual([]);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/db exec vitest run src/usage-events.test.ts`
Expected: FAIL, `recordUsage` is not exported.

- [ ] **Step 3: Write the hand-written migration.** Run `pnpm --filter @quincejam/db db:generate --custom --name=usage_events` and replace the body of `migrations/0006_usage_events.sql` with:

```sql
CREATE TABLE "usage_events" (
	"id" bigint GENERATED ALWAYS AS IDENTITY,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid,
	"board_id" uuid,
	"feature_key" text NOT NULL,
	"qty" bigint NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"idempotency_key" text NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "usage_events_pkey" PRIMARY KEY ("id", "occurred_at"),
	CONSTRAINT "usage_events_idempotency_key" UNIQUE ("idempotency_key", "occurred_at")
) PARTITION BY RANGE ("occurred_at");
--> statement-breakpoint
CREATE INDEX "usage_events_workspace_occurred_idx" ON "usage_events" ("workspace_id", "occurred_at" DESC);
--> statement-breakpoint
SELECT partman.create_parent(p_parent_table := 'public.usage_events', p_control := 'occurred_at', p_interval := '1 month', p_premake := 4);
```

There are no foreign keys: the ledger outlives users, boards and workspaces, and anonymous-account linking re-points `user_id`.

- [ ] **Step 4: Implement the mirror and `recordUsage`.** `src/partitioned.ts` declares `usageEvents = pgTable("usage_events", ...)` with the same nine columns (`id: bigint({ mode: "number" }).generatedAlwaysAsIdentity()`, `qty: bigint({ mode: "number" }).notNull()`, `occurredAt: tstz("occurred_at").notNull().defaultNow()`, `meta: jsonb().$type<Record<string, unknown>>().notNull().default({})`). It lives outside `src/schema/` so drizzle-kit never generates DDL for it; Task 14 adds the test that keeps it equal to the database. `recordUsage`: throw `RangeError` when `featureKey` is not in `USAGE_KEYS` or `qty` is not a safe integer; insert with `occurredAt: input.occurredAt ?? new Date()` and `.onConflictDoNothing({ target: [usageEvents.idempotencyKey, usageEvents.occurredAt] }).returning({ id: usageEvents.id })`; `inserted` is whether one row came back.

- [ ] **Step 5: Run it and see it pass**

Run: `pnpm --filter @quincejam/db exec vitest run src/usage-events.test.ts && pnpm --filter @quincejam/db db:generate --name=noop`
Expected: PASS (6 tests); drizzle-kit prints `No schema changes, nothing to migrate` and writes no file.

- [ ] **Step 6: Commit**

```bash
git add packages/db
git commit -m "feat(db): partitioned usage_events ledger with pg_partman and recordUsage"
```

---

### Task 13: Row-level security: grants and the workspace transaction

**Files:**
- Create: `packages/db/migrations/0007_app_user_grants.sql` (hand-written), `src/rls.ts`
- Modify: `packages/db/src/index.ts`
- Test: `packages/db/src/rls.test.ts`

**Interfaces:**
- Consumes: every table and fixture of Tasks 7 to 12; `recordAudit`, `recordUsage`; `blobKeys`.
- Produces (index section 5.2):

```ts
export interface RlsContext { workspaceId: string; userId?: string | null }
export function withWorkspace<T>(db: Db, ctx: RlsContext, fn: (tx: Tx) => Promise<T>): Promise<T>;
```

- [ ] **Step 1: Write the failing test** `packages/db/src/rls.test.ts`

```ts
import { eq, sql } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { uuidv7 } from "uuidv7";
import { boardAcl, boards, boardVersions, recordAudit, recordUsage, usageCounters, webhookDeliveries, withWorkspace } from "./index";
import { blobKeys } from "./keys";
import { expectPgError, useTestDb } from "./test-helpers";
import { makeApiKey, makeBoard, makeShareLink, makeUser, makeWebhook, makeWorkspace } from "./testing";

const db = useTestDb({ max: 1 }); // a single connection, so reuse after a transaction is observable
const RLS_TABLES = ["api_keys", "audit_events", "board_acl", "board_versions", "boards", "share_links", "usage_counters",
  "webhook_deliveries", "webhooks"];
const count = async (tx: { execute: (q: ReturnType<typeof sql>) => PromiseLike<unknown> }, table: string) =>
  ((await tx.execute(sql`select count(*)::int as n from ${sql.identifier(table)}`)) as { n: number }[])[0]?.n;

async function tenant() {
  const owner = await makeUser(db());
  const ws = await makeWorkspace(db(), { ownerId: owner.id });
  const board = await makeBoard(db(), { workspaceId: ws.id, createdBy: owner.id });
  await db().insert(boardAcl).values({ boardId: board.id, principalType: "user", principalId: owner.id, role: "owner", grantedBy: owner.id });
  await makeShareLink(db(), { boardId: board.id, createdBy: owner.id });
  await db().insert(boardVersions).values({ id: uuidv7(), boardId: board.id, label: "v1", frontiers: [],
    snapshotKey: blobKeys.boardVersion(board.id, "v1"), authorId: owner.id });
  await makeApiKey(db(), { workspaceId: ws.id, userId: owner.id });
  const hook = await makeWebhook(db(), { workspaceId: ws.id });
  await db().insert(webhookDeliveries).values({ id: uuidv7(), webhookId: hook.row.id, eventType: "ping", payload: {} });
  await db().insert(usageCounters).values({ workspaceId: ws.id, featureKey: "webhooks.max", period: "lifetime", periodStart: "1970-01-01", qty: 1 });
  await recordAudit(db(), { workspaceId: ws.id, actorType: "user", actorId: owner.id, action: "board.create", targetType: "board", targetId: board.id });
  return { owner, ws, board };
}

test("exactly the nine contract tables have row-level security", async () => {
  const [row] = await db().execute(sql`select string_agg(tablename, ',' order by tablename) as t from pg_tables where schemaname = 'public' and rowsecurity`);
  expect(row?.t).toBe(RLS_TABLES.join(","));
});

test("app_user holds SELECT, INSERT, UPDATE, DELETE on every table, including ones created later", async () => {
  const [row] = await db().execute(sql`
    select count(*)::int as tables, bool_and(has_table_privilege('app_user', c.oid, p)) as ok
    from pg_class c join pg_namespace n on n.oid = c.relnamespace, unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p
    where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition`);
  expect(row).toEqual({ tables: 24 * 4, ok: true });
  let later: unknown;
  await db().transaction(async (tx) => {
    await tx.execute(sql`create table later_table (id int)`);
    later = (await tx.execute(sql`select has_table_privilege('app_user', 'public.later_table', 'DELETE') as ok`))[0]?.ok;
    tx.rollback(); // throws; nothing of later_table survives
  }).catch(() => undefined);
  expect(later).toBe(true);
});

test("inside withWorkspace each RLS table shows only that workspace; other tables are unrestricted", async () => {
  const a = await tenant();
  await tenant();
  await withWorkspace(db(), { workspaceId: a.ws.id, userId: a.owner.id }, async (tx) => {
    for (const table of RLS_TABLES) expect(await count(tx, table), table).toBe(1);
    expect((await tx.select({ id: boards.id }).from(boards))[0]?.id).toBe(a.board.id);
    expect(await count(tx, "member")).toBeGreaterThanOrEqual(2);
    const [ctx] = await tx.execute(sql`select current_user as role, current_setting('app.workspace_id') as ws, current_setting('app.user_id') as uid`);
    expect(ctx).toEqual({ role: "app_user", ws: a.ws.id, uid: a.owner.id });
  });
  for (const table of RLS_TABLES) expect(await count(db(), table), table).toBeGreaterThanOrEqual(2);
});

test("writes to another workspace are rejected or touch nothing", async () => {
  const a = await tenant();
  const b = await tenant();
  const inA = <T>(fn: Parameters<typeof withWorkspace<T>>[2]) => withWorkspace(db(), { workspaceId: a.ws.id }, fn);
  await expectPgError(inA((tx) => tx.insert(boards).values({ id: uuidv7(), workspaceId: b.ws.id, title: "x", slug: "x", createdBy: a.owner.id })), "42501");
  await expectPgError(inA((tx) => tx.insert(boardAcl).values({ boardId: b.board.id, principalType: "user", principalId: a.owner.id, role: "owner", grantedBy: a.owner.id })), "42501");
  expect(await inA((tx) => tx.update(boards).set({ title: "hacked" }).where(eq(boards.id, b.board.id)).returning())).toEqual([]);
  expect(await inA((tx) => tx.delete(boards).where(eq(boards.id, b.board.id)).returning())).toEqual([]);
  expect((await db().select().from(boards).where(eq(boards.id, b.board.id)))[0]?.title).toBe("Board");
  expect((await inA((tx) => makeBoard(tx, { workspaceId: a.ws.id, createdBy: a.owner.id }))).workspaceId).toBe(a.ws.id);
  expect(await inA((tx) => recordUsage(tx, { workspaceId: a.ws.id, featureKey: "board.session", qty: 1, idempotencyKey: uuidv7() }))).toEqual({ inserted: true });
});

test("the role and settings end with the transaction; an error rolls back", async () => {
  const a = await tenant();
  await expect(withWorkspace(db(), { workspaceId: a.ws.id }, async (tx) => {
    await makeBoard(tx, { workspaceId: a.ws.id, createdBy: a.owner.id, title: "doomed" });
    throw new Error("boom");
  })).rejects.toThrow("boom");
  expect(await db().select().from(boards).where(eq(boards.title, "doomed"))).toEqual([]);
  const [after] = await db().execute(sql`select current_user as role, current_setting('app.workspace_id', true) as ws`);
  expect(after?.role).not.toBe("app_user");
  expect(after?.ws).toBe(""); // not NULL: this is what a pooled connection looks like after reuse
});

test("app_user without a workspace on a reused connection sees zero rows instead of failing", async () => {
  const a = await tenant();
  await withWorkspace(db(), { workspaceId: a.ws.id }, async () => undefined);
  await db().transaction(async (tx) => {
    await tx.execute(sql`set local role app_user`);
    for (const table of RLS_TABLES) expect(await count(tx, table), table).toBe(0);
  });
});

test("a workspace id that is not a UUID is rejected before any query", async () => {
  const fn = vi.fn(async () => 1);
  for (const workspaceId of ["", "not-a-uuid", "'; drop table boards; --"]) {
    await expect(withWorkspace(db(), { workspaceId }, fn)).rejects.toThrow(TypeError);
  }
  expect(fn).not.toHaveBeenCalled();
  await withWorkspace(db(), { workspaceId: uuidv7(), userId: null }, async (tx) => {
    expect((await tx.execute(sql`select current_setting('app.user_id') as uid`))[0]?.uid).toBe("");
  });
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/db exec vitest run src/rls.test.ts`
Expected: FAIL, `withWorkspace` is not exported.

- [ ] **Step 3: Write the grants migration.** Run `pnpm --filter @quincejam/db db:generate --custom --name=app_user_grants` and replace the body of `migrations/0007_app_user_grants.sql` with:

```sql
GRANT USAGE ON SCHEMA public TO app_user;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user;
--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO app_user;
```

- [ ] **Step 4: Implement `withWorkspace` in `src/rls.ts`.** Throw `TypeError` unless `ctx.workspaceId` matches `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`. Then `db.transaction(async (tx) => { ... })` running, in this order: `select set_config('app.workspace_id', ${ctx.workspaceId}, true), set_config('app.user_id', ${ctx.userId ?? ""}, true)` (bound parameters), `set local role app_user`, `return fn(tx)`. Code outside `withWorkspace` runs as the owner role and is not restricted.

- [ ] **Step 5: Run it and see it pass**

Run: `pnpm --filter @quincejam/db exec vitest run src/rls.test.ts`
Expected: PASS (7 tests).

- [ ] **Step 6: Commit**

```bash
git add packages/db
git commit -m "feat(db): app_user grants and withWorkspace transaction helper"
```

---

### Task 14: Fixture completion, public surface and schema drift guard

**Files:**
- Modify: `packages/db/src/testing.ts` (`truncateAll`), `src/index.ts` (final check of the surface)
- Test: `packages/db/src/surface.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces: `export function truncateAll(db: Db): Promise<void>`; the final export lists of `@quincejam/db` and `@quincejam/db/schema`, which Plans 03, 04, 05 and 07 import.

- [ ] **Step 1: Write the failing test** `packages/db/src/surface.test.ts`

```ts
import { readFileSync } from "node:fs";
import { is, sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { expect, test } from "vitest";
import * as api from "./index";
import * as schemaModule from "./schema";
import { describeTable, normalizeType, useTestDb } from "./test-helpers";
import * as testing from "./testing";

const db = useTestDb();
const TABLES = ["user", "session", "account", "verification", "passkey", "workspace", "member", "invitation", "boards", "boardAcl",
  "shareLinks", "boardVersions", "apiKeys", "webhooks", "webhookDeliveries", "plans", "planFeatures", "subscriptions",
  "entitlementOverrides", "billingCustomers", "usageEvents", "usageCounters", "auditEvents", "jobState"];
const ENUMS = ["boardVisibility", "roomMode", "aclPrincipalType", "boardRole", "shareLinkRole", "webhookDeliveryStatus",
  "subscriptionStatus", "billingProvider", "scopeType", "usagePeriod", "auditActorType"];
const FUNCTIONS = ["createDb", "createDbFromUrl", "withWorkspace", "recordUsage", "recordAudit", "seedPlans"];

test("export surfaces are exactly the contract's", () => {
  expect(Object.keys(schemaModule).sort()).toEqual([...TABLES, ...ENUMS, "appUser"].sort());
  expect(Object.keys(api).sort()).toEqual([...TABLES, ...ENUMS, "appUser", "schema", "authSchema", ...FUNCTIONS].sort());
  expect(Object.keys(testing).sort()).toEqual(["createTestDatabase", "makeApiKey", "makeBoard", "makeMember", "makeShareLink",
    "makeUser", "makeWebhook", "makeWorkspace", "truncateAll"]);
});

test("every Drizzle table matches the migrated database, column for column", async () => {
  const tables = Object.values(schemaModule).filter((v): v is PgTable => is(v, PgTable));
  expect(tables).toHaveLength(24);
  for (const table of tables) {
    const config = getTableConfig(table);
    const declared = Object.fromEntries(config.columns.map((c) => [c.name, normalizeType(c.getSQLType()) + (c.notNull ? "" : "?")]));
    expect(declared, config.name).toEqual(await describeTable(db(), config.name));
  }
  const [row] = await db().execute(sql`select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition`);
  expect(row?.n).toBe(24);
});

test("testing.ts is safe to import inside workerd", () => {
  const source = readFileSync(new URL("./testing.ts", import.meta.url), "utf8");
  expect(source).not.toMatch(/^import[^;]*from "node:/m);
  expect(source).not.toMatch(/^import[^;]*migrator"/m);
});

test("truncateAll empties tenant data, restarts the ledger, and keeps the seeded plans", async () => {
  const scratch = await testing.createTestDatabase();
  try {
    await api.seedPlans(scratch.db);
    const owner = await testing.makeUser(scratch.db);
    const ws = await testing.makeWorkspace(scratch.db, { ownerId: owner.id, planId: "free" });
    await testing.makeBoard(scratch.db, { workspaceId: ws.id, createdBy: owner.id });
    await api.recordUsage(scratch.db, { workspaceId: ws.id, featureKey: "board.session", qty: 1, idempotencyKey: "k1" });
    await testing.truncateAll(scratch.db);
    const n = async (table: string) => ((await scratch.db.execute(sql`select count(*)::int as n from ${sql.identifier(table)}`))[0] as { n: number }).n;
    for (const t of ["user", "workspace", "member", "boards", "subscriptions", "usage_events"]) expect(await n(t), t).toBe(0);
    expect([await n("plans"), await n("plan_features")]).toEqual([4, 60]);
    await api.recordUsage(scratch.db, { workspaceId: ws.id, featureKey: "board.session", qty: 1, idempotencyKey: "k2" });
    expect((await scratch.db.select().from(api.usageEvents))[0]?.id).toBe(1);
  } finally {
    await scratch.drop();
  }
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/db exec vitest run src/surface.test.ts`
Expected: FAIL, `truncateAll` is not exported (and the surface test lists whatever name is missing or extra).

- [ ] **Step 3: Implement `truncateAll` and tidy the surface.** `truncateAll(db)`: read the names of every table in schema `public` that is not a partition (`relkind in ('r','p') and not relispartition`), drop `plans` and `plan_features` from the list, and run one `TRUNCATE <quoted names> RESTART IDENTITY CASCADE`. Make `src/index.ts` export exactly: the schema barrel, `schema`, the types and functions of `client.ts`, `withWorkspace` and `RlsContext`, `recordUsage` and `RecordUsageInput`, `recordAudit` and `RecordAuditInput`, `seedPlans`, `authSchema`.

- [ ] **Step 4: Run the whole package**

Run: `pnpm --filter @quincejam/db exec vitest run && pnpm --filter @quincejam/db check && pnpm --filter @quincejam/db lint`
Expected: PASS for all 11 test files (`keys`, `bootstrap`, `client`, `schema-auth`, `schema-boards`, `schema-programmatic`, `schema-billing`, `audit`, `usage-events`, `rls`, `surface`); `tsc` and `biome check` exit 0.

- [ ] **Step 5: Commit**

```bash
git add packages/db
git commit -m "feat(db): truncateAll, export surface and schema drift guard"
```

---

### Task 15: End-to-end verification of the Done criterion

Done means: migrations apply cleanly from empty, seed loads plans, resolver precedence is fully unit-tested. No new files.

- [ ] **Step 1: Migrate an empty database twice**

Run:

```bash
docker compose -f dev/compose.yml down -v
pnpm db:up
pnpm db:migrate
pnpm db:migrate
```

`down -v` deletes the local development database volume `qj-pg`; that is the point of a from-empty check. Expected: `db:up` returns once the container is healthy; each `db:migrate` ends with `migrations applied successfully!` and exits 0 (the second run applies nothing).

- [ ] **Step 2: Seed twice**

Run: `pnpm db:seed && pnpm db:seed`
Expected: both print `seeded 4 plans, 60 plan features`.

- [ ] **Step 3: Inspect the database**

Run:

```bash
docker compose -f dev/compose.yml exec -T postgres psql -U qj -d quincejam -At <<'SQL'
select count(*) from drizzle.__drizzle_migrations;
select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','p') and not c.relispartition;
select id, rank, is_default, is_public from plans order by rank;
select count(*) from plan_features;
select value from plan_features where plan_id = 'free' and feature_key = 'boards.max_per_workspace';
select value from plan_features where plan_id = 'team' and feature_key = 'boards.max_per_workspace';
select count(*) from pg_inherits where inhparent = 'public.usage_events'::regclass;
select string_agg(tablename, ',' order by tablename) from pg_tables where schemaname = 'public' and rowsecurity;
select rolcanlogin from pg_roles where rolname = 'app_user';
SQL
```

Expected output, line by line:

```
8
24
free|0|t|t
pro|10|f|t
team|20|f|t
selfhost|100|f|f
60
{"kind": "limit", "value": 3}
{"kind": "limit", "value": null}
10
api_keys,audit_events,board_acl,board_versions,boards,share_links,usage_counters,webhook_deliveries,webhooks
f
```

(`10` is the default partition plus nine monthly partitions on the local image with pg_partman 5.5.1.)

- [ ] **Step 4: Confirm nothing drifts**

Run: `pnpm --filter @quincejam/db db:generate --name=drift && pnpm --filter @quincejam/entitlements gen && git status --porcelain`
Expected: drizzle-kit prints `No schema changes, nothing to migrate`; `git status --porcelain` prints nothing.

- [ ] **Step 5: Run both packages through turbo**

Run: `pnpm turbo run lint check test --filter=@quincejam/entitlements --filter=@quincejam/db`
Expected: 6 tasks successful. `@quincejam/entitlements#test` reports 3 files passed (`gen-features`, `resolve`, `assert`), covering every `selectPlanId` branch (self-host, `SELFHOST_PLAN`, the four live statuses, canceled, paused, unknown plan, default) and every `resolveEntitlements` precedence rule (plan defaults, plan features, workspace then user overrides, later-created wins, expiry). `@quincejam/db#test` reports 11 files passed.

- [ ] **Step 6: Commit anything the verification changed**

Run: `git status --porcelain`
Expected: empty. If it is not, the change is a defect in an earlier task: fix it there, re-run this task, and commit with `fix(db): ...` or `fix(entitlements): ...`.
