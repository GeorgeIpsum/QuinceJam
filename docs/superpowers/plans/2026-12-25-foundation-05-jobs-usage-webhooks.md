# Foundation 05: Jobs, Usage Ledger and Webhooks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fill in the `qj-jobs` Worker: idempotent consumers for `qj-events`, `qj-webhooks` and `qj-dlq`, the five-minute cron (usage rollup, meter flush sweep) and the nightly cron (partition maintenance, snapshot GC, audit export, DLQ drain, anonymous purge).

**Architecture:** One Worker with three entry points (`fetch` for `/healthz`, `queue`, `scheduled`) that all build a small dependency object (`JobsDeps`: database, blobs, webhook producer, meter stub, `fetch`, clock, logger) and hand it to plain functions. Every consumer effect is safe to repeat: guarded updates, deterministic ids and `ON CONFLICT DO NOTHING` stand in for a dedupe table. Webhook delivery state lives in `webhook_deliveries`; the queue only carries the delivery id and the retry delay.

**Tech Stack:** TypeScript on Cloudflare Workers (wrangler 4.116.0, compatibility date `2026-07-30`), Cloudflare Queues and Cron Triggers, Drizzle ORM 0.45.4 over postgres.js through Hyperdrive, zod 4, `@cloudflare/vitest-pool-workers` 0.19.1 with vitest 4.1.12, Postgres 18 with pg_partman.

**Spec:** `/Users/g1n/lib/QuinceJam/docs/superpowers/specs/2026-10-31-foundation-design.md` (sections 4 `qj-jobs` row, 6 anonymous purge, 7 usage ledger, 14 queue and webhook conventions) and the binding contract `/Users/g1n/lib/QuinceJam/docs/superpowers/plans/2026-12-25-foundation-00-index.md` (called "the index" below). Read both before starting.

## Plan order and stubs

Plans 01, 02 and 03 must be merged before this plan starts: 01 gives the `apps/jobs` skeleton and `apps/jobs/wrangler.jsonc`, 02 gives `@quincejam/db`, 03 gives `@quincejam/protocol/{queue,webhooks,rpc,errors,constants,testing}` and `@quincejam/adapters`. Plan 04 is listed as a dependency in the index but nothing here imports `apps/rt`; this plan can run before 04 lands.

Stubbed meanwhile, per index section 1.2:

- The WorkspaceMeter: tests bind `WORKSPACE_METER` and `BOARD_ROOM` to `FakeWorkspaceMeter` and `FakeBoardRoom` from `@quincejam/protocol/testing`, and unit tests inject a recording `deps.meter`.
- Producers (BoardRoom, api): tests build messages with `makeMessage` and feed them through `createMessageBatch` from `cloudflare:test` or a fake `Message`.
- Webhook receivers: tests inject `deps.fetch`.

If a consumed declaration is missing when a task starts, apply index rule 4 (create the file with exactly the index declarations, bodies `throw new Error("not implemented: plan NN")`). This plan never edits `apps/jobs/wrangler.jsonc` (owner: Plan 01); a mismatch found by Task 1 is reported against Plan 01, not patched here.

## Global Constraints

- Postgres is the only system of record for metadata. D1, KV, Pages, Workflows, Vectorize, Browser Rendering and Email Service are not used.
- No advisory locks, no session-level `SET`, no `LISTEN/NOTIFY`, no prepared-statement session state (Hyperdrive rejects them). Transaction-scoped statements (`SET LOCAL`, `LOCK TABLE` inside a transaction) are allowed.
- `qj-jobs` opens connections with `createDb(env, "nocache")` only (index D8), one client per queue batch or cron run, closed through `ctx.waitUntil`.
- Workspace dependency direction: `jobs -> db, protocol, adapters, entitlements, log`. No import of `@quincejam/auth` or `apps/rt`.
- All npm versions are `"catalog:"`. This plan adds no catalog entry.
- Binding names, queue names, crons and consumer settings are exactly those of index section 4.6. Queue names carry a `-staging` suffix in `env.staging`.
- Blob keys come only from `blobKeys` in `@quincejam/db/keys`: `boards/{board_id}/snap/{seq}.loro`, `usage/{workspace_id}/{yyyy-mm}.ndjson`, `audit/{workspace_id}/{yyyy-mm-dd}.ndjson`, `dlq/{queue}/{yyyy-mm-dd}/{message_id}.json`, `_health/{worker}.txt`.
- Queue consumers are idempotent (keyed on event id); failures retry with backoff and land in `qj-dlq`.
- Webhook deliveries follow `pending -> ok | failed -> dead` with exponential backoff `min(30 * 2^(attempts-1), 3600)` seconds; a webhook auto-disables after 8 consecutive failures; a delivery is dead at 8 attempts.
- Files written to blobs (NDJSON lines, dead-letter records) use snake_case keys and never contain `null`. Queue messages and log fields are camelCase.
- ESM, TypeScript `strict`, `noUncheckedIndexedAccess`, extensionless relative imports, Biome formatting (2 spaces, double quotes, semicolons, trailing commas, width 100). Ids from `uuidv7()`.
- Default export is `withSentry({ fetch, queue, scheduled })` from `@quincejam/log`. Every log line goes through `createLogger`; a message's `reqId` is on every line about that message.
- Conventional Commits with scope `jobs`. No em dashes in docs or comments.

## Review Focus

Failure modes the spec implies but does not spell out, most likely first. Each is pinned by a test in the task named.

1. Staging queue names. `batch.queue` is `qj-events-staging` on staging; a consumer that switches on `qj-events` would retry every staging message into the DLQ. Expected: the suffix is stripped before dispatch. Pinned in Task 2 (`baseQueueName`) and Task 3 (staging batch is acked).
2. Poison messages. A body that fails the schema, an unknown usage key, or a snapshot key that does not belong to the board can never succeed. Expected: it is archived to the dead-letter prefix and acked at once, and the rest of the batch is still processed. Pinned in Task 2 and Task 3.
3. Usage events that commit out of id order. A watermark over an identity column skips a row whose transaction commits after a higher id was read, and the customer's usage is under-counted forever. Expected: the rollup waits for in-flight inserts before it reads its upper bound. Pinned in Task 7.
4. A webhook receiver that hangs, redirects or fails at the socket. Expected: the request is cut at 10 s, a 3xx is a failed attempt and is not followed (a public URL must not bounce the Worker to an internal one in self-host), a thrown `fetch` is a failed attempt with no response code, and the batch is never blocked. Pinned in Task 5.
5. One broken cron step. A blob-store outage must not stop usage counters, partition maintenance or the health heartbeat. Expected: every step runs, `last_run` is written, then the run fails loudly. Pinned in Task 8.

## Decisions made in this plan

The spec and the index leave these open. Each is used by exactly the task named; the reasons are here so a reviewer can disagree in one place.

| # | Decision | Reason |
|---|---|---|
| P1 | Dispatch on `batch.queue` with one trailing `-staging` removed. | Review Focus 1. |
| P2 | A message that can never succeed is written to `blobKeys.deadLetter(queue, day, id)` with `reason: "invalid"` and acked. It is not retried. | Retrying a schema failure five times only delays the same archive. |
| P3 | `qj-events` retry delay: `min(5 * 2^(attempts-1), 300)` seconds. | Spec says "backoff" without numbers. |
| P4 | `audit.record` goes through `recordAudit` with `id = message.id` and `createdAt` from the message; `recordAudit` inserts with `ON CONFLICT (id) DO NOTHING` and returns `{ inserted }` (index 5.2). No direct insert into `audit_events`. | One writer for the audit trail: the IP validation of Plan 02 applies to queued rows too, and a redelivery is a no-op (spec section 14). |
| P5 | `webhook_deliveries.id` is derived from `(source message id, webhook id)`: SHA-256 of `"{sourceId}:{webhookId}"`, first 16 bytes, version nibble 8, variant `10`. | Makes fan-out repeatable without a dedupe table. |
| P6 | Webhook request: `POST`, `redirect: "manual"`, `AbortSignal.timeout(10_000)`, `Content-Type: application/json`, `User-Agent: QuinceJam-Webhooks/1`; only 2xx is success; the response body is cancelled unread. | Review Focus 4. |
| P7 | An infrastructure error during delivery (database down) retries at the consumer's `retry_delay` (30 s) and does not count an attempt. If such a message reaches `qj-dlq`, the DLQ consumer marks the delivery `dead`. | The 8-attempt budget is for the receiver's failures, not ours. |
| P8 | The rollup establishes its upper bound under `LOCK TABLE usage_events IN SHARE MODE` with `SET LOCAL lock_timeout = '5s'`, in a transaction that only reads `max(id)`. Chunk 5,000 events, at most 20 chunks per run. | Review Focus 3. A table lock is transaction-scoped; it is not an advisory lock. |
| P9 | Ledger and audit files are rewritten whole (object stores have no append). A ledger append skips ids at or below the file's last id. | Makes the blob write repeatable when the watermark commit fails. |
| P10 | The meter sweep calls `flush` on workspaces with an `audit_events` or `usage_events` row in the last 15 minutes, at most 200 per run, 10 at a time. | Spec does not say which meters. A meter flushes itself by alarm; the sweep is a net for recently active ones. |
| P11 | Snapshot GC deletes superseded snapshot blobs only: for boards edited in the last 2 days, keep every `seq >= boards.snapshot_seq` and the 2 highest below it; delete the rest once older than 24 h. Shallow-snapshot history trimming is not built (no BoardRoom RPC exists for it). | Smallest GC that stops unbounded blob growth. |
| P12 | Audit export rewrites the two UTC days before the run. Rows stay in Postgres. | Covers one missed night and late `audit.record` messages. |
| P13 | A stale anonymous user: `is_anonymous`, created more than 30 days ago, no session with `expires_at` in the future, and not `created_by` of any board. | Spec says "stale" without a number. |
| P14 | Dead-letter archive: `queue` is the origin queue inferred from `body.type` (`webhook.deliver` is `qj-webhooks`, any other known type `qj-events`, otherwise `unknown`); `message_id` is `body.id` when it is a UUID, else the queue message id; `day` is the UTC archive date. Archives older than 30 days are purged nightly (index D11). | `batch.queue` in the DLQ consumer is the DLQ itself. |
| P15 | Cron steps run in order, each in its own try/catch; `last_run` is written after the last step; the invocation then throws if any step failed. | Review Focus 5. |
| P16 | `qj-jobs` writes no Analytics Engine data points. | `MetricName` has no jobs metric, and `hyperdrive_ms` has no service dimension. |
| P17 | All time comparisons use `deps.now()` passed as a parameter, never SQL `now()` (except `updated_at`). | Deterministic tests. |
| P18 | The `BOARD_ROOM` and `AI` bindings stay declared and unused. Soft-deleted boards and their blobs are not hard-deleted. | No Foundation job needs them; the spec defines no deletion retention. |

## File structure

```
apps/jobs/
  package.json               test script runs both vitest configs
  tsconfig.json              excludes test-node
  vitest.config.ts           workers pool, database, fake DO classes
  vitest.node.config.ts      node project for the wrangler contract check
  test-node/wrangler.contract.ts
  test/entry.ts  test/env.d.ts  test/helpers.ts
  src/env.ts                 JobsEnv (index 4.6, verbatim)
  src/deps.ts                JobsDeps, createDeps
  src/job-state.ts           job_state read and upsert
  src/dead-letter.ts         archive record, key parsing, origin queue
  src/index.ts               default export
  src/health.ts              deep health checks
  src/queues/runner.ts       per-message ack / retry / dead-letter loop
  src/queues/dispatch.ts     baseQueueName, handleQueue
  src/queues/events.ts       qj-events consumer
  src/queues/event-handlers.ts   board.snapshotted, usage.record, audit.record
  src/queues/webhooks.ts     qj-webhooks consumer
  src/queues/dlq.ts          qj-dlq consumer
  src/webhooks/fanout.ts     deliveryIdFor, fanOutWebhookEvent
  src/webhooks/backoff.ts    webhookRetryDelaySeconds
  src/webhooks/deliver.ts    deliverWebhook
  src/crons/index.ts         step lists, runSteps, handleScheduled
  src/crons/usage-rollup.ts  src/crons/meter-sweep.ts
  src/crons/snapshot-gc.ts   src/crons/audit-export.ts
  src/crons/partitions.ts    src/crons/anonymous-purge.ts  src/crons/dlq-drain.ts
```

Tests mirror `src` under `test/` (`test/queues/runner.test.ts` and so on). Test listings omit imports: every name is in the task's Interfaces block, or is an export of `vitest`, `drizzle-orm` (`eq`, `sql`), `uuidv7`, `cloudflare:test` or `cloudflare:workers` (`env`); `worker` is the default export of `src/index`. Every test command below assumes `pnpm db:up` has been run once.

---

### Task 1: Test harness, dependency seam, job state, wrangler contract check

**Files:**
- Modify: `apps/jobs/package.json`, `apps/jobs/tsconfig.json`
- Create: `apps/jobs/vitest.config.ts`, `apps/jobs/vitest.node.config.ts`, `apps/jobs/test-node/wrangler.contract.ts`, `apps/jobs/test/entry.ts`, `apps/jobs/test/env.d.ts`, `apps/jobs/test/helpers.ts`, `apps/jobs/src/deps.ts`, `apps/jobs/src/job-state.ts`
- Verify or create: `apps/jobs/src/env.ts`
- Test: `apps/jobs/test/job-state.test.ts`, `apps/jobs/test-node/wrangler.contract.ts`

**Interfaces:**
- Consumes: `workersProject`, `nodeProject` (index 8.1); `createDb(env, mode): DbClient`, `Db`, `DbOrTx`, `jobState`, `truncateAll`, `makeUser`, `makeWorkspace`, `makeBoard` (`@quincejam/db`, `@quincejam/db/testing`); `getBlobs(env): Blobs` (`@quincejam/adapters`); `workspaceMeterStub(ns, workspaceId): WorkspaceMeterRpc` (`@quincejam/protocol/rpc`); `WebhooksMessage` (`@quincejam/protocol/queue`); `createLogger`, `Logger` (`@quincejam/log`); `FakeBoardRoom`, `FakeWorkspaceMeter` (`@quincejam/protocol/testing`).
- Produces:

```ts
// src/env.ts
export interface JobsEnv extends CommonVars { /* exactly index section 4.6 */ }

// src/deps.ts
export interface WebhooksProducer {
  send(message: WebhooksMessage): Promise<unknown>;
  sendBatch(messages: Iterable<{ body: WebhooksMessage }>): Promise<unknown>;
}
export interface JobsDeps {
  env: JobsEnv;
  db: Db;
  blobs: Blobs;
  webhooks: WebhooksProducer;                                   // env.WEBHOOKS
  meter(workspaceId: string): Pick<WorkspaceMeterRpc, "flush">; // workspaceMeterStub(env.WORKSPACE_METER, id)
  fetch(input: string, init: RequestInit): Promise<Response>;   // (i, init) => fetch(i, init), late bound
  now(): Date;
  log: Logger;                                                  // createLogger({ svc: "jobs", reqId })
  reqId: string;                                                // uuidv7() per batch or cron run
}
export type DepsOverrides = Partial<Omit<JobsDeps, "env" | "db">>;
export function createDeps(env: JobsEnv, overrides?: DepsOverrides): { deps: JobsDeps; close(): Promise<void> };

// src/job-state.ts
export type JobStateKey = "usage.rollup.watermark" | "cron.5m.last_run" | "cron.nightly.last_run";
export function getJobState<T>(db: DbOrTx, key: JobStateKey): Promise<T | null>;
export function setJobState(db: DbOrTx, key: JobStateKey, value: unknown): Promise<void>; // upsert, updated_at = now()

// test/helpers.ts
export const NOW: Date; // new Date("2026-12-25T12:00:00.000Z")
export interface Harness {
  deps: JobsDeps; db: Db;
  sent: WebhooksMessage[];                 // everything passed to deps.webhooks.send or sendBatch
  lines: Record<string, unknown>[];        // parsed log lines
  close(): Promise<void>;
}
/** Closes the harness it returned last time (tests may call it again with overrides), then: truncateAll(db),
 *  DELETE FROM job_state, empties the bucket, and createDeps(env, { reqId, now: () => NOW, webhooks: recorder,
 *  log: createLogger({ svc: "jobs", reqId }, { sink }), fetch: rejects "unexpected fetch",
 *  meter: () => ({ flush: async () => ({ flushed: 0 }) }), ...overrides }). Seed after calling it, never before. */
export function harness(overrides?: DepsOverrides): Promise<Harness>;
export function fakeMessage<T>(body: T, opts?: { id?: string; attempts?: number }):
  Message<T> & { ack: Mock<() => void>; retry: Mock<(o?: QueueRetryOptions) => void> }; // id default uuidv7(), attempts default 1
export function seedWorkspace(db: Db): Promise<{ userId: string; workspaceId: string; boardId: string }>;
export function readBlobText(deps: JobsDeps, key: string): Promise<string | null>;
export function listKeys(deps: JobsDeps, prefix: string): Promise<string[]>; // sorted, follows the cursor
```

- [ ] **Step 1: Write the failing tests**

`apps/jobs/test-node/wrangler.contract.ts` (Node, reads the file Plan 01 owns):

```ts
import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";

const text = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const { config, error } = ts.parseConfigFileTextToJson("wrangler.jsonc", text);
const consumer = (c: any, queue: string) => c.queues.consumers.find((x: any) => x.queue === queue);

it("declares the consumers, producer and crons of index 4.6", () => {
  expect(error).toBeUndefined();
  expect(consumer(config, "qj-events")).toMatchObject({
    queue: "qj-events", max_batch_size: 100, max_batch_timeout: 5, max_retries: 5, dead_letter_queue: "qj-dlq",
  });
  expect(consumer(config, "qj-webhooks")).toMatchObject({
    queue: "qj-webhooks", max_batch_size: 10, max_retries: 8, retry_delay: 30, dead_letter_queue: "qj-dlq",
  });
  expect(consumer(config, "qj-dlq")).toMatchObject({
    queue: "qj-dlq", max_batch_size: 100, max_batch_timeout: 30, max_retries: 3,
  });
  expect(config.queues.producers).toEqual([{ binding: "WEBHOOKS", queue: "qj-webhooks" }]);
  expect(config.triggers.crons).toEqual(["*/5 * * * *", "0 3 * * *"]);
  expect(config.workers_dev).toBe(false);
  expect(config.compatibility_date).toBe("2026-07-30");
});

it("suffixes every queue name on staging, including the dead letter queue", () => {
  const staging = config.env.staging;
  expect(consumer(staging, "qj-events-staging").dead_letter_queue).toBe("qj-dlq-staging");
  expect(consumer(staging, "qj-webhooks-staging").dead_letter_queue).toBe("qj-dlq-staging");
  expect(consumer(staging, "qj-dlq-staging").max_retries).toBe(3);
  expect(staging.queues.producers).toEqual([{ binding: "WEBHOOKS", queue: "qj-webhooks-staging" }]);
});
```

`apps/jobs/test/job-state.test.ts`:

```ts
it("upserts and reads job_state values", async () => {
  expect(await getJobState(h.db, "usage.rollup.watermark")).toBeNull();
  await setJobState(h.db, "usage.rollup.watermark", { lastId: 7 });
  await setJobState(h.db, "usage.rollup.watermark", { lastId: 9 });
  expect(await getJobState<{ lastId: number }>(h.db, "usage.rollup.watermark")).toEqual({ lastId: 9 });
});

it("builds deps on the nocache client with a late-bound fetch and a jobs logger", async () => {
  const { deps, close } = createDeps(env);
  expect(deps.reqId).toMatch(/^[0-9a-f-]{36}$/);
  expect((await deps.db.execute(sql`select 1 as one`))[0]).toEqual({ one: 1 });
  await close();
  h.deps.log.info("hello", { wid: "w" });
  expect(h.lines.at(-1)).toMatchObject({ svc: "jobs", msg: "hello", wid: "w", reqId: h.deps.reqId });
});
```

Both workers-pool test files start with `let h: Harness; beforeEach(async () => { h = await harness(); }); afterEach(() => h.close());`. Every later test file does the same; it is not repeated below.

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/job-state.test.ts`
Expected: FAIL, cannot resolve `../src/job-state` (or no vitest config found).

- [ ] **Step 3: Implement**

- `package.json`: `"test": "vitest run && vitest run --config vitest.node.config.ts"`. Dependencies `@quincejam/{db,protocol,adapters,entitlements,log}` as `workspace:*`; `drizzle-orm`, `zod`, `uuidv7` as `catalog:`. Dev dependencies `@quincejam/config` (`workspace:*`), `@cloudflare/vitest-pool-workers`, `@cloudflare/workers-types`, `@types/node`, `typescript`, `vitest`, `wrangler` as `catalog:`. `tsconfig.json`: add `"exclude": ["test-node", "vitest.node.config.ts"]`.
- `vitest.config.ts`:

```ts
import { workersProject } from "@quincejam/config/vitest/workers";
import { mergeConfig } from "vitest/config";

export default mergeConfig(
  workersProject({
    wranglerConfigPath: "./wrangler.jsonc",
    main: "./test/entry.ts",
    database: true,
    miniflare: { durableObjects: { BOARD_ROOM: "FakeBoardRoom", WORKSPACE_METER: "FakeWorkspaceMeter" } },
  }),
  { test: { include: ["test/**/*.test.ts"], fileParallelism: false } },
);
```

  `fileParallelism: false` because the rollup watermark, the anonymous purge and the dead-letter prefix are global state. Do not pass `miniflare.bindings`: the preset merges `miniflare` shallowly and would lose `QJ_ENV: "test"`.
- `vitest.node.config.ts`: `export default nodeProject({ test: { include: ["test-node/**/*.contract.ts"] } });`.
- `test/entry.ts`: `export { default } from "../src/index";` and `export { FakeBoardRoom, FakeWorkspaceMeter } from "@quincejam/protocol/testing";`. `test/env.d.ts`: `declare global { namespace Cloudflare { interface Env extends JobsEnv {} } }`.
- `src/env.ts`: compare with index 4.6 field by field; create it verbatim if Plan 01 left it empty.
- `src/deps.ts`, `src/job-state.ts`, `test/helpers.ts` by the signatures above. `close()` ends the database client. `seedWorkspace` is `makeUser`, `makeWorkspace({ ownerId })`, `makeBoard({ workspaceId, createdBy })`.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/jobs test`
Expected: PASS, 2 tests in the workers run and 2 in the node run. If `wrangler.contract.ts` fails, the file deviates from index 4.6: stop and report it against Plan 01. Do not edit `wrangler.jsonc` and do not weaken the assertion.

- [ ] **Step 5: Commit**

```bash
git add apps/jobs
git commit -m "test(jobs): harness, deps seam, job state and wrangler contract check"
```

---

### Task 2: Message runner and dead-letter archive

**Files:**
- Create: `apps/jobs/src/queues/runner.ts`, `apps/jobs/src/dead-letter.ts`, `apps/jobs/src/queues/dispatch.ts` (only `baseQueueName` in this task)
- Test: `apps/jobs/test/queues/runner.test.ts`

**Interfaces:**
- Consumes: `JobsDeps`, `harness`, `fakeMessage`, `readBlobText` (Task 1); `blobKeys.deadLetter(queue, day, messageId)` (`@quincejam/db/keys`); `QUEUE_NAMES` (`@quincejam/protocol/constants`).
- Produces:

```ts
// src/queues/dispatch.ts
export type BaseQueue = "qj-events" | "qj-webhooks" | "qj-dlq";
export function baseQueueName(name: string): BaseQueue | null;   // strips one trailing "-staging"; null if unknown

// src/dead-letter.ts
export const DLQ_PREFIX = "dlq/";
export const DLQ_ARCHIVE_RETENTION_DAYS = 30;
export interface DeadLetterRecord {
  queue: string; message_id: string; reason: "invalid" | "max_retries";
  attempts: number; body: unknown; archived_at: string;          // ISO, deps.now()
}
export function originQueue(body: unknown): "qj-events" | "qj-webhooks" | "unknown";       // P14
export function deadLetterMessageId(body: unknown, fallbackId: string): string;            // P14
export function utcDay(d: Date): string;                                                   // "2026-12-25"
export function archiveDeadLetter(deps: JobsDeps, input: {
  queue: string; messageId: string; reason: DeadLetterRecord["reason"]; attempts: number; body: unknown;
}): Promise<string>;                                             // returns the key; contentType application/json
export function parseDeadLetterKey(key: string): { queue: string; day: string; messageId: string } | null;

// src/queues/runner.ts
export type Outcome = "ack" | "retry" | "dead";
export class InvalidMessageError extends Error {}                // thrown by a handler for a message that can never succeed
export function eventsRetryDelaySeconds(attempts: number): number;   // min(5 * 2 ** (attempts - 1), 300)
export function runMessages<T extends { id: string }>(
  deps: JobsDeps,
  batch: { queue: string; messages: readonly Message<unknown>[] },
  opts: {
    schema: z.ZodType<T>;
    concurrency: "serial" | "parallel";
    handle(msg: T, deps: JobsDeps): Promise<void | { retryAfterSeconds: number }>;
    retryDelaySeconds?: (attempts: number) => number;            // absent: message.retry() with the consumer's retry_delay
  },
): Promise<Record<Outcome, number>>;
```

`runMessages` per message: schema failure or `InvalidMessageError` archives (`queue` = `baseQueueName(batch.queue)`, `messageId` = `deadLetterMessageId(body, message.id)`, `reason: "invalid"`, `attempts: message.attempts`) and acks, outcome `dead`; a returned `{ retryAfterSeconds }` calls `message.retry({ delaySeconds })`, outcome `retry`; any other throw calls `message.retry(...)` with the configured delay and logs at `error`; otherwise `message.ack()`. A failure of the archive write itself is a plain `message.retry()`. One log line per message: `msg: "queue.message"` with `queue` (the base name), `type`, `id`, `outcome`, `ms`, and `reqId`, `wid`, `bid` taken from the body's `reqId`, `workspaceId`, `boardId` when present. It never throws.

- [ ] **Step 1: Write the failing test**

```ts
const Schema = z.object({ id: z.uuid(), type: z.literal("t"), n: z.number(), reqId: z.string().optional() });
const body = (n: number) => ({ id: uuidv7(), type: "t" as const, n, reqId: `req-${n}` });

it.each([
  ["qj-events", "qj-events"], ["qj-events-staging", "qj-events"], ["qj-webhooks-staging", "qj-webhooks"],
  ["qj-dlq", "qj-dlq"], ["qj-dlq-staging", "qj-dlq"], ["other", null], ["qj-events-staging-staging", null],
])("baseQueueName(%s) is %s", (name, base) => expect(baseQueueName(name)).toBe(base));

it("backs off 5, 10, 80 and caps at 300 seconds", () => {
  expect([1, 2, 5, 10].map(eventsRetryDelaySeconds)).toEqual([5, 10, 80, 300]);
});

it("acks, retries with backoff, archives poison messages and keeps going", async () => {
  const good = fakeMessage(body(1));
  const boom = fakeMessage(body(2), { attempts: 3 });
  const poison = fakeMessage({ hello: "world" }, { id: "raw-1" });
  const invalid = fakeMessage(body(4));
  const later = fakeMessage(body(5));
  const counts = await runMessages(h.deps, { queue: "qj-events-staging", messages: [good, boom, poison, invalid, later] }, {
    schema: Schema, concurrency: "serial", retryDelaySeconds: eventsRetryDelaySeconds,
    handle: async (m) => {
      if (m.n === 2) throw new Error("db down");
      if (m.n === 4) throw new InvalidMessageError("never valid");
      if (m.n === 5) return { retryAfterSeconds: 60 };
    },
  });
  expect(counts).toEqual({ ack: 1, retry: 2, dead: 2 });
  expect(good.ack).toHaveBeenCalledOnce();
  expect(boom.retry).toHaveBeenCalledWith({ delaySeconds: 20 });
  expect(later.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
  expect(poison.ack).toHaveBeenCalledOnce();
  expect(invalid.ack).toHaveBeenCalledOnce();
  expect(JSON.parse((await readBlobText(h.deps, "dlq/qj-events/2026-12-25/raw-1.json"))!)).toEqual({
    queue: "qj-events", message_id: "raw-1", reason: "invalid", attempts: 1,
    body: { hello: "world" }, archived_at: "2026-12-25T12:00:00.000Z",
  });
  expect(await readBlobText(h.deps, `dlq/qj-events/2026-12-25/${invalid.body.id}.json`)).not.toBeNull();
  const logged = h.lines.filter((l) => l.msg === "queue.message");
  expect(logged.map((l) => l.outcome)).toEqual(["ack", "retry", "dead", "dead", "retry"]);
  expect(logged[0]).toMatchObject({ queue: "qj-events", type: "t", id: good.body.id, reqId: "req-1" });
});

it("uses the consumer default delay when no backoff is configured", async () => {
  const boom = fakeMessage(body(2));
  await runMessages(h.deps, { queue: "qj-webhooks", messages: [boom] }, {
    schema: Schema, concurrency: "parallel", handle: async () => { throw new Error("db down"); },
  });
  expect(boom.retry).toHaveBeenCalledWith();
});

it("parses and classifies dead-letter keys", () => {
  expect(parseDeadLetterKey("dlq/qj-webhooks/2026-11-24/abc.json")).toEqual({ queue: "qj-webhooks", day: "2026-11-24", messageId: "abc" });
  expect(parseDeadLetterKey("usage/x/2026-11.ndjson")).toBeNull();
  expect(originQueue({ type: "webhook.deliver" })).toBe("qj-webhooks");
  expect(originQueue({ type: "board.snapshotted" })).toBe("qj-events");
  expect(originQueue("garbage")).toBe("unknown");
  expect(deadLetterMessageId({ id: "not-a-uuid" }, "m-9")).toBe("m-9");
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/queues/runner.test.ts`
Expected: FAIL, cannot resolve `../../src/queues/runner`.

- [ ] **Step 3: Implement `baseQueueName`, `src/dead-letter.ts` and `runMessages` by the signatures and the per-message rules above**

`originQueue` knows the `type` literals of `EventsMessageSchema` and `WebhooksMessageSchema`; `"parallel"` is `Promise.all` over the batch, `"serial"` a `for` loop.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/queues/runner.test.ts`
Expected: PASS, 11 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/jobs
git commit -m "feat(jobs): message runner with backoff and dead-letter archive"
```

---

### Task 3: `qj-events` consumer (board.snapshotted, usage.record, audit.record, health.ping)

**Files:**
- Create: `apps/jobs/src/queues/events.ts`, `apps/jobs/src/queues/event-handlers.ts`
- Modify: `apps/jobs/src/queues/dispatch.ts` (add `handleQueue`), `apps/jobs/src/index.ts` (wire `queue`)
- Test: `apps/jobs/test/queues/events.test.ts`

**Interfaces:**
- Consumes: `runMessages`, `InvalidMessageError`, `eventsRetryDelaySeconds`, `baseQueueName` (Task 2); `EventsMessageSchema`, `EventsMessage`, `makeMessage` (`@quincejam/protocol/queue`); `boards`, `auditEvents`, `usageEvents`, `recordUsage(db, input): Promise<{ inserted: boolean }>`, `recordAudit(db, input): Promise<{ inserted: boolean }>` with `RecordAuditInput.id` (`@quincejam/db`, index 5.2); `blobKeys.boardSnapshot(boardId, seq)`; `USAGE_KEYS` (`@quincejam/entitlements`); `withSentry` (`@quincejam/log`).
- Produces:

```ts
// src/queues/event-handlers.ts
export type EventOf<K extends EventsMessage["type"]> = Extract<EventsMessage, { type: K }>;
/** applied: this call changed the row. current: boards.snapshot_seq equals msg.seq afterwards. */
export function applyBoardSnapshotted(deps: JobsDeps, msg: EventOf<"board.snapshotted">): Promise<{ applied: boolean; current: boolean }>;
export function applyUsageRecord(deps: JobsDeps, msg: EventOf<"usage.record">): Promise<{ inserted: boolean }>;
export function applyAuditRecord(deps: JobsDeps, msg: EventOf<"audit.record">): Promise<{ inserted: boolean }>;

// src/queues/events.ts
export function handleEvent(msg: EventsMessage, deps: JobsDeps): Promise<void>;
export function consumeEvents(deps: JobsDeps, batch: { queue: string; messages: readonly Message<unknown>[] }): Promise<Record<Outcome, number>>;
// runMessages with EventsMessageSchema, concurrency "serial", retryDelaySeconds eventsRetryDelaySeconds

// src/queues/dispatch.ts
export function handleQueue(batch: MessageBatch<unknown>, env: JobsEnv, ctx: ExecutionContext, overrides?: DepsOverrides): Promise<void>;
```

Rules:
- `applyBoardSnapshotted`: throw `InvalidMessageError` unless `msg.key === blobKeys.boardSnapshot(msg.boardId, msg.seq)`. Then one statement: `UPDATE boards SET snapshot_key, snapshot_seq, size_bytes, doc_frontiers, last_edited_at = <msg.editedAt as a Date> WHERE id = boardId AND workspace_id = workspaceId AND snapshot_seq < seq RETURNING id`. Exactly these five columns; `updated_at` is not touched. `current` comes from a read of `snapshot_seq` when nothing was updated. A missing board is `{ applied: false, current: false }`.
- `applyUsageRecord`: `InvalidMessageError` when `msg.featureKey` is not in `USAGE_KEYS`; else `recordUsage` with `occurredAt: new Date(msg.occurredAt)` and the message's `idempotencyKey`, `userId`, `boardId`, `meta`.
- `applyAuditRecord` (P4): `return recordAudit(deps.db, { id: msg.id, workspaceId, actorType, actorId, action, targetType, targetId, ip, userAgent, meta, createdAt: new Date(msg.createdAt) })`, every field taken from the message. Never insert into `auditEvents` directly: `recordAudit` owns the IP validation and the conflict rule.
- `handleEvent`: `health.ping` does nothing; `domain.event` and the fan-out after a snapshot arrive in Task 4.
- `handleQueue`: `createDeps(env, overrides)`; `baseQueueName(batch.queue)` picks the consumer; an unknown queue logs `queue.unknown` at `error` and calls `batch.retryAll()`; `finally { ctx.waitUntil(close()) }`.
- `src/index.ts`: `export default withSentry<JobsEnv, ExportedHandler<JobsEnv>>({ fetch, queue: (b, e, c) => handleQueue(b, e, c), scheduled })`, keeping Plan 01's `fetch`; `scheduled` stays the skeleton's until Task 8.

- [ ] **Step 1: Write the failing test**

`snap` goes into `test/helpers.ts` (Tasks 4 and 12 reuse it); the rest is `test/queues/events.test.ts`.

```ts
export const snap = (boardId: string, workspaceId: string, seq: number, sizeBytes = 4096) =>
  makeMessage<EventOf<"board.snapshotted">>({
    type: "board.snapshotted", boardId, workspaceId, key: blobKeys.boardSnapshot(boardId, seq), seq, sizeBytes,
    frontiers: [{ peer: "1", counter: seq }], editedAt: 1798192800000, // 2026-12-25T10:00:00.000Z
  });
const board = (id: string) => h.db.select().from(boards).where(eq(boards.id, id)).then((r) => r[0]!);

it("board.snapshotted writes the five snapshot columns, is repeatable, and never moves backwards", async () => {
  const { workspaceId, boardId } = await seedWorkspace(h.db);
  const msg = snap(boardId, workspaceId, 3);
  expect(msg.key).toBe(`boards/${boardId}/snap/3.loro`);
  expect(await applyBoardSnapshotted(h.deps, msg)).toEqual({ applied: true, current: true });
  const row = await board(boardId);
  expect(row).toMatchObject({
    snapshotKey: msg.key, snapshotSeq: 3, sizeBytes: 4096, docFrontiers: [{ peer: "1", counter: 3 }],
    lastEditedAt: new Date("2026-12-25T10:00:00.000Z"),
  });
  expect(await applyBoardSnapshotted(h.deps, msg)).toEqual({ applied: false, current: true });
  expect(await applyBoardSnapshotted(h.deps, snap(boardId, workspaceId, 2, 1))).toEqual({ applied: false, current: false });
  expect(await board(boardId)).toEqual(row);
});

it("rejects a snapshot key of another board and ignores a wrong workspace or unknown board", async () => {
  const { workspaceId, boardId } = await seedWorkspace(h.db);
  const foreign = { ...snap(boardId, workspaceId, 1), key: blobKeys.boardSnapshot(uuidv7(), 1) };
  await expect(applyBoardSnapshotted(h.deps, foreign)).rejects.toBeInstanceOf(InvalidMessageError);
  expect(await applyBoardSnapshotted(h.deps, snap(boardId, uuidv7(), 1))).toEqual({ applied: false, current: false });
  expect(await applyBoardSnapshotted(h.deps, snap(uuidv7(), workspaceId, 1))).toEqual({ applied: false, current: false });
  expect((await board(boardId)).snapshotSeq).toBe(0);
});

it("usage.record inserts once per idempotency key and rejects unknown keys", async () => {
  const { workspaceId, userId, boardId } = await seedWorkspace(h.db);
  const msg = makeMessage<EventOf<"usage.record">>({
    type: "usage.record", workspaceId, userId, boardId, featureKey: "board.session", qty: 1,
    occurredAt: 1798192800000, idempotencyKey: "jti-1",
  });
  expect(await applyUsageRecord(h.deps, msg)).toEqual({ inserted: true });
  expect(await applyUsageRecord(h.deps, msg)).toEqual({ inserted: false });
  const rows = await h.db.select().from(usageEvents).where(eq(usageEvents.workspaceId, workspaceId));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ featureKey: "board.session", qty: 1, idempotencyKey: "jti-1", occurredAt: new Date(1798192800000) });
  await expect(applyUsageRecord(h.deps, { ...msg, featureKey: "boards.max_per_workspace" })).rejects.toBeInstanceOf(InvalidMessageError);
});

it("audit.record is keyed on the message id", async () => {
  const { workspaceId, userId, boardId } = await seedWorkspace(h.db);
  const msg = makeMessage<EventOf<"audit.record">>({
    type: "audit.record", workspaceId, actorType: "user", actorId: userId, action: "board.create",
    targetType: "board", targetId: boardId, createdAt: 1798192800000,
  });
  expect(await applyAuditRecord(h.deps, msg)).toEqual({ inserted: true });
  expect(await applyAuditRecord(h.deps, msg)).toEqual({ inserted: false });
  const rows = await h.db.select().from(auditEvents).where(eq(auditEvents.workspaceId, workspaceId));
  expect(rows.map((r) => [r.id, r.action, r.createdAt.toISOString()])).toEqual([[msg.id, "board.create", "2026-12-25T10:00:00.000Z"]]);
});

it("the Worker acks a staging batch, archives a poison message and still handles the rest", async () => {
  const { workspaceId, boardId } = await seedWorkspace(h.db);
  const batch = createMessageBatch("qj-events-staging", [
    { id: "m1", timestamp: new Date(), attempts: 1, body: makeMessage<EventOf<"health.ping">>({ type: "health.ping" }) },
    { id: "m2", timestamp: new Date(), attempts: 1, body: { type: "nonsense" } },
    { id: "m3", timestamp: new Date(), attempts: 1, body: snap(boardId, workspaceId, 1) },
  ]);
  const ctx = createExecutionContext();
  await worker.queue!(batch, env, ctx);
  const result = await getQueueResult(batch, ctx);
  expect(result.explicitAcks).toEqual(["m1", "m2", "m3"]);
  expect(result.retryMessages).toEqual([]);
  expect((await board(boardId)).snapshotSeq).toBe(1);
  expect((await listKeys(h.deps, "dlq/qj-events/")).some((k) => k.endsWith("/m2.json"))).toBe(true);
});

it("retries the whole batch for a queue it does not know", async () => {
  const batch = createMessageBatch("qj-mystery", [{ id: "m1", timestamp: new Date(), attempts: 1, body: {} }]);
  const ctx = createExecutionContext();
  await handleQueue(batch, env, ctx);
  expect((await getQueueResult(batch, ctx)).retryBatch).toMatchObject({ retry: true });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/queues/events.test.ts`
Expected: FAIL, cannot resolve `../../src/queues/event-handlers`.

- [ ] **Step 3: Implement the three handlers, `handleEvent`, `consumeEvents`, `handleQueue` and the `queue` wiring by the rules above**

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/queues/events.test.ts`
Expected: PASS, 6 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/jobs
git commit -m "feat(jobs): idempotent qj-events consumer for snapshots, usage and audit"
```

---

### Task 4: Webhook fan-out

**Files:**
- Create: `apps/jobs/src/webhooks/fanout.ts`
- Modify: `apps/jobs/src/queues/events.ts` (`handleEvent`: `domain.event`, and `board.snapshotted` when `current`)
- Test: `apps/jobs/test/webhooks/fanout.test.ts`

**Interfaces:**
- Consumes: `webhooks`, `webhookDeliveries` (`@quincejam/db`); `makeWebhook(db, { workspaceId, events?, ...overrides }): Promise<{ row; secret: string }>` (`@quincejam/db/testing`); `WebhookEventType`, `WebhookPayload`, `WebhookPayloadSchema` (`@quincejam/protocol/webhooks`); `WebhookDeliverMessageSchema`, `makeMessage` (`@quincejam/protocol/queue`); `applyBoardSnapshotted` (Task 3); `deps.webhooks`.
- Produces:

```ts
export function deliveryIdFor(sourceId: string, webhookId: string): Promise<string>;   // P5
export function fanOutWebhookEvent(deps: JobsDeps, input: {
  sourceId: string;                 // the queue message id
  workspaceId: string;
  type: WebhookEventType;
  data: Record<string, unknown>;
  createdAt: Date;                  // new Date(message.ts)
  reqId?: string;
}): Promise<{ matched: number; enqueued: number }>;
```

Algorithm of `fanOutWebhookEvent` (the signature does not determine it):
1. Select webhooks with `workspace_id = workspaceId AND active AND events @> ARRAY[type]` (`arrayContains(webhooks.events, [type])`).
2. For each, insert `webhook_deliveries { id: deliveryIdFor(sourceId, webhook.id), webhookId, eventType: type, payload, status: "pending", attempts: 0, createdAt }` with `onConflictDoNothing({ target: webhookDeliveries.id })`. `payload` is the `WebhookPayload` `{ id: <delivery id>, type, created_at: createdAt.toISOString(), workspace_id, data }`.
3. Re-select those ids `WHERE status = 'pending' AND attempts = 0` and send one `makeMessage({ type: "webhook.deliver", deliveryId, reqId })` each through `deps.webhooks.sendBatch` in chunks of 100 (the Queues batch limit), and no call at all when nothing is left to send. A repeat of the same source message therefore re-sends only what has not been attempted yet.

`handleEvent` wiring: `domain.event` calls it with `type: msg.eventType`, `data: msg.data`; `board.snapshotted` calls it when `applyBoardSnapshotted` returned `current: true` (so a redelivery after a crash between the update and the send still fans out) with `data: { board_id, seq, size_bytes }`.

- [ ] **Step 1: Write the failing test**

```ts
const deliveries = (workspaceId: string) =>
  h.db.select({ d: webhookDeliveries }).from(webhookDeliveries)
    .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
    .where(eq(webhooks.workspaceId, workspaceId)).then((r) => r.map((x) => x.d));

it("derives a stable, valid UUID per (message, webhook)", async () => {
  const [src, hookA, hookB] = [uuidv7(), uuidv7(), uuidv7()];
  const id = await deliveryIdFor(src, hookA);
  expect(id).toBe(await deliveryIdFor(src, hookA));
  expect(id).not.toBe(await deliveryIdFor(src, hookB));
  expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(WebhookDeliverMessageSchema.safeParse(makeMessage<WebhooksMessage>({ type: "webhook.deliver", deliveryId: id })).success).toBe(true);
});

it("creates one pending delivery per active subscribed webhook and enqueues it", async () => {
  const { workspaceId } = await seedWorkspace(h.db);
  const { row: hook } = await makeWebhook(h.db, { workspaceId, events: ["board.created"] });
  await makeWebhook(h.db, { workspaceId, events: ["board.deleted"] });
  await makeWebhook(h.db, { workspaceId, events: ["board.created"], active: false });
  const input = { sourceId: uuidv7(), workspaceId, type: "board.created" as const, data: { board: { id: "b" } }, createdAt: NOW, reqId: "req-7" };

  expect(await fanOutWebhookEvent(h.deps, input)).toEqual({ matched: 1, enqueued: 1 });
  const [row] = await deliveries(workspaceId);
  expect(row).toMatchObject({ id: await deliveryIdFor(input.sourceId, hook.id), webhookId: hook.id, eventType: "board.created", status: "pending", attempts: 0 });
  expect(WebhookPayloadSchema.parse(row!.payload)).toEqual({
    id: row!.id, type: "board.created", created_at: "2026-12-25T12:00:00.000Z", workspace_id: workspaceId, data: { board: { id: "b" } },
  });
  expect(h.sent).toMatchObject([{ type: "webhook.deliver", v: 1, deliveryId: row!.id, reqId: "req-7" }]);

  expect(await fanOutWebhookEvent(h.deps, input)).toEqual({ matched: 1, enqueued: 1 });   // redelivery before any attempt
  expect(await deliveries(workspaceId)).toHaveLength(1);
  await h.db.update(webhookDeliveries).set({ status: "ok", attempts: 1 }).where(eq(webhookDeliveries.id, row!.id));
  expect(await fanOutWebhookEvent(h.deps, input)).toEqual({ matched: 1, enqueued: 0 });   // redelivery after it
  expect(h.sent).toHaveLength(2);
});

it("a snapshot event fans out board.snapshotted, also on a redelivery, but not when stale", async () => {
  const { workspaceId, boardId } = await seedWorkspace(h.db);
  await makeWebhook(h.db, { workspaceId, events: ["board.snapshotted"] });
  const msg = snap(boardId, workspaceId, 3);
  await handleEvent(msg, h.deps);
  await handleEvent(msg, h.deps);
  await handleEvent(snap(boardId, workspaceId, 2), h.deps);
  const rows = await deliveries(workspaceId);
  expect(rows).toHaveLength(1);
  expect((rows[0]!.payload as WebhookPayload).data).toEqual({ board_id: boardId, seq: 3, size_bytes: 4096 });
});

it("a domain event fans out with its event type and data", async () => {
  const { workspaceId } = await seedWorkspace(h.db);
  await makeWebhook(h.db, { workspaceId, events: ["board.deleted"] });
  await handleEvent(makeMessage<EventOf<"domain.event">>({ type: "domain.event", workspaceId, eventType: "board.deleted", data: { board: { id: "b" } } }), h.deps);
  expect((await deliveries(workspaceId)).map((d) => d.eventType)).toEqual(["board.deleted"]);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/webhooks/fanout.test.ts`
Expected: FAIL, cannot resolve `../../src/webhooks/fanout`.

- [ ] **Step 3: Implement `deliveryIdFor` and `fanOutWebhookEvent`, then wire `handleEvent`**

`deliveryIdFor`: `crypto.subtle.digest("SHA-256", utf8("{sourceId}:{webhookId}"))`, take bytes 0 to 15, `b[6] = (b[6] & 0x0f) | 0x80`, `b[8] = (b[8] & 0x3f) | 0x80`, format as lowercase 8-4-4-4-12 hex.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/webhooks test/queues`
Expected: PASS (Task 3 tests still green with fan-out wired).

- [ ] **Step 5: Commit**

```bash
git add apps/jobs
git commit -m "feat(jobs): repeatable webhook fan-out from domain and snapshot events"
```

---

### Task 5: Signed webhook delivery (`qj-webhooks` consumer)

**Files:**
- Create: `apps/jobs/src/webhooks/backoff.ts`, `apps/jobs/src/webhooks/deliver.ts`, `apps/jobs/src/queues/webhooks.ts`
- Modify: `apps/jobs/src/queues/dispatch.ts` (route `qj-webhooks`)
- Test: `apps/jobs/test/webhooks/deliver.test.ts`

**Interfaces:**
- Consumes: `signWebhook(secretHashHex, timestampSeconds, body): Promise<string>`, `verifyWebhookSignature(secret, header, body, toleranceSeconds?): Promise<boolean>`, `WEBHOOK_HEADERS`, `WEBHOOK_MAX_ATTEMPTS` (8), `WEBHOOK_DISABLE_AFTER_FAILURES` (8) (`@quincejam/protocol/webhooks`); `WebhooksMessageSchema`; `REQUEST_ID_HEADER`; `webhooks`, `webhookDeliveries`; `runMessages` (Task 2); `deps.fetch`, `deps.now`.
- Produces:

```ts
// src/webhooks/backoff.ts
export function webhookRetryDelaySeconds(attempts: number): number;   // min(30 * 2 ** (attempts - 1), 3600)

// src/webhooks/deliver.ts
export const WEBHOOK_TIMEOUT_MS = 10_000;
export const WEBHOOK_USER_AGENT = "QuinceJam-Webhooks/1";
export type DeliveryResult =
  | { status: "ok"; attempts: number; responseCode: number }
  | { status: "failed"; attempts: number; responseCode: number | null; retryAfterSeconds: number }
  | { status: "dead"; attempts: number; responseCode: number | null; reason: "max_attempts" | "webhook_disabled" | "webhook_inactive" }
  | { status: "skipped"; reason: "not_found" | "already_final" };
export function deliverWebhook(deps: JobsDeps, deliveryId: string, reqId?: string): Promise<DeliveryResult>;

// src/queues/webhooks.ts
export function consumeWebhooks(deps: JobsDeps, batch: { queue: string; messages: readonly Message<unknown>[] }): Promise<Record<Outcome, number>>;
// runMessages with WebhooksMessageSchema, concurrency "parallel", no retryDelaySeconds (P7);
// handle returns { retryAfterSeconds } for a "failed" result and nothing otherwise
```

State machine of `deliverWebhook`:
1. Load the delivery joined to its webhook. No row: `skipped/not_found`. Status `ok` or `dead`: `skipped/already_final`.
2. Webhook `active = false`: set the delivery `dead` (attempts unchanged, `next_attempt_at` null), return `dead/webhook_inactive` with `responseCode: null`. No request is made.
3. `body = JSON.stringify(delivery.payload)`; `t = Math.floor(deps.now() / 1000)`; request per P6 with headers `X-QJ-Signature: await signWebhook(webhook.secretHash, t, body)`, `X-QJ-Event: delivery.eventType`, `X-QJ-Delivery: delivery.id`, and `X-QJ-Request-Id` when `reqId` is given. Then `await res.body?.cancel()`.
4. 2xx: delivery `status = 'ok'`, `attempts + 1`, `response_code`, `next_attempt_at = NULL`; webhook `failure_count = 0`.
5. Anything else, including a thrown `fetch` (`responseCode: null`): one statement `UPDATE webhooks SET failure_count = failure_count + 1, active = (failure_count + 1 < 8) WHERE id = ... RETURNING active`. With `n = attempts + 1`: `n >= 8` is `dead/max_attempts`; else a webhook that just became inactive is `dead/webhook_disabled`; else `failed` with `next_attempt_at = now + webhookRetryDelaySeconds(n)` seconds and `retryAfterSeconds` the same number.
6. Every delivery update is guarded with `AND status IN ('pending', 'failed')`. One log line `webhook.delivery` with `deliveryId`, `webhookId`, `wid`, `status`, `attempts`, `code`, `ms`, `reqId`.

- [ ] **Step 1: Write the failing test**

```ts
const answers = (status: number) => vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status }));
async function seedDelivery(hook: Record<string, unknown> = {}, delivery: Record<string, unknown> = {}) {
  const { workspaceId } = await seedWorkspace(h.db);
  const { row, secret } = await makeWebhook(h.db, { workspaceId, events: ["board.created"], url: "https://hooks.example.test/in", ...hook });
  const id = uuidv7();
  const payload = { id, type: "board.created", created_at: NOW.toISOString(), workspace_id: workspaceId, data: {} };
  await h.db.insert(webhookDeliveries).values({ id, webhookId: row.id, eventType: "board.created", payload, status: "pending", attempts: 0, ...delivery });
  return { id, hookId: row.id, secret };
}
const delivery = (id: string) => h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, id)).then((r) => r[0]!);
const hook = (id: string) => h.db.select().from(webhooks).where(eq(webhooks.id, id)).then((r) => r[0]!);

it("backs off 30, 60, 1920 seconds and caps at 3600", () => {
  expect([1, 2, 7, 8, 20].map(webhookRetryDelaySeconds)).toEqual([30, 60, 1920, 3600, 3600]);
  expect([WEBHOOK_MAX_ATTEMPTS, WEBHOOK_DISABLE_AFTER_FAILURES, WEBHOOK_TIMEOUT_MS]).toEqual([8, 8, 10_000]);
});

it("pending -> ok: signed POST, response code stored, failure_count reset", async () => {
  const fetch = answers(204);
  h = await harness({ fetch });
  const d = await seedDelivery({ failureCount: 5 });
  expect(await deliverWebhook(h.deps, d.id, "req-1")).toEqual({ status: "ok", attempts: 1, responseCode: 204 });
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe("https://hooks.example.test/in");
  expect(init).toMatchObject({ method: "POST", redirect: "manual" });
  expect(init.signal).toBeInstanceOf(AbortSignal);
  const headers = new Headers(init.headers);
  expect(headers.get("Content-Type")).toBe("application/json");
  expect(headers.get("User-Agent")).toBe("QuinceJam-Webhooks/1");
  expect(headers.get("X-QJ-Event")).toBe("board.created");
  expect(headers.get("X-QJ-Delivery")).toBe(d.id);
  expect(headers.get("X-QJ-Request-Id")).toBe("req-1");
  expect(headers.get("X-QJ-Signature")).toMatch(/^t=1798200000,v1=[0-9a-f]{64}$/);
  expect(JSON.parse(init.body as string).id).toBe(d.id);
  expect(await verifyWebhookSignature(d.secret, headers.get("X-QJ-Signature")!, init.body as string, 315_360_000)).toBe(true);
  expect(await delivery(d.id)).toMatchObject({ status: "ok", attempts: 1, responseCode: 204, nextAttemptAt: null });
  expect(await hook(d.hookId)).toMatchObject({ failureCount: 0, active: true });
});

it("pending -> failed: retry scheduled 30 s out and the failure counted", async () => {
  h = await harness({ fetch: answers(500) });
  const d = await seedDelivery();
  expect(await deliverWebhook(h.deps, d.id)).toEqual({ status: "failed", attempts: 1, responseCode: 500, retryAfterSeconds: 30 });
  expect(await delivery(d.id)).toMatchObject({ status: "failed", attempts: 1, responseCode: 500, nextAttemptAt: new Date("2026-12-25T12:00:30.000Z") });
  expect(await hook(d.hookId)).toMatchObject({ failureCount: 1, active: true });
});

it("failed -> dead on the 8th attempt", async () => {
  h = await harness({ fetch: answers(500) });
  const d = await seedDelivery({}, { status: "failed", attempts: 7 });
  expect(await deliverWebhook(h.deps, d.id)).toEqual({ status: "dead", attempts: 8, responseCode: 500, reason: "max_attempts" });
  expect(await delivery(d.id)).toMatchObject({ status: "dead", attempts: 8, nextAttemptAt: null });
});

it("disables the webhook at the 8th consecutive failure and kills the delivery in hand", async () => {
  h = await harness({ fetch: answers(503) });
  const d = await seedDelivery({ failureCount: 7 });
  expect(await deliverWebhook(h.deps, d.id)).toEqual({ status: "dead", attempts: 1, responseCode: 503, reason: "webhook_disabled" });
  expect(await hook(d.hookId)).toMatchObject({ failureCount: 8, active: false });
});

it("an inactive webhook kills the delivery without a request", async () => {
  const fetch = answers(200);
  h = await harness({ fetch });
  const d = await seedDelivery({ active: false });
  expect(await deliverWebhook(h.deps, d.id)).toEqual({ status: "dead", attempts: 0, responseCode: null, reason: "webhook_inactive" });
  expect(fetch).not.toHaveBeenCalled();
  expect((await delivery(d.id)).status).toBe("dead");
});

it.each([[302], [404]])("treats HTTP %i as a failed attempt", async (code) => {
  h = await harness({ fetch: answers(code) });
  const d = await seedDelivery();
  expect(await deliverWebhook(h.deps, d.id)).toMatchObject({ status: "failed", responseCode: code });
});

it("treats a timeout or socket error as a failed attempt with no response code", async () => {
  h = await harness({ fetch: vi.fn(async () => { throw new DOMException("timed out", "TimeoutError"); }) });
  const d = await seedDelivery();
  expect(await deliverWebhook(h.deps, d.id)).toEqual({ status: "failed", attempts: 1, responseCode: null, retryAfterSeconds: 30 });
  expect((await delivery(d.id)).responseCode).toBeNull();
});

it("skips final and missing deliveries", async () => {
  h = await harness({ fetch: answers(200) });
  const done = await seedDelivery({}, { status: "ok", attempts: 1 });
  expect(await deliverWebhook(h.deps, done.id)).toEqual({ status: "skipped", reason: "already_final" });
  expect(await deliverWebhook(h.deps, uuidv7())).toEqual({ status: "skipped", reason: "not_found" });
});

it("the consumer retries a failed delivery with its backoff and acks every other result", async () => {
  h = await harness({ fetch: answers(500) });
  const failing = await seedDelivery();
  const dying = await seedDelivery({}, { status: "failed", attempts: 7 });
  const m1 = fakeMessage(makeMessage<WebhooksMessage>({ type: "webhook.deliver", deliveryId: failing.id }));
  const m2 = fakeMessage(makeMessage<WebhooksMessage>({ type: "webhook.deliver", deliveryId: dying.id }));
  const m3 = fakeMessage(makeMessage<WebhooksMessage>({ type: "webhook.deliver", deliveryId: uuidv7() }));
  expect(await consumeWebhooks(h.deps, { queue: "qj-webhooks", messages: [m1, m2, m3] })).toEqual({ ack: 2, retry: 1, dead: 0 });
  expect(m1.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
  expect(m2.ack).toHaveBeenCalledOnce();
  expect(m3.ack).toHaveBeenCalledOnce();
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/webhooks/deliver.test.ts`
Expected: FAIL, cannot resolve `../../src/webhooks/deliver`.

- [ ] **Step 3: Implement `webhookRetryDelaySeconds`, `deliverWebhook`, `consumeWebhooks`, and add `qj-webhooks` to `handleQueue`**

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/webhooks/deliver.test.ts`
Expected: PASS, 11 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/jobs
git commit -m "feat(jobs): signed webhook delivery with backoff and auto-disable"
```

---

### Task 6: `qj-dlq` consumer and the nightly dead-letter drain

**Files:**
- Create: `apps/jobs/src/queues/dlq.ts`, `apps/jobs/src/crons/dlq-drain.ts`
- Modify: `apps/jobs/src/queues/dispatch.ts` (route `qj-dlq`)
- Test: `apps/jobs/test/queues/dlq.test.ts`

**Interfaces:**
- Consumes: `archiveDeadLetter`, `originQueue`, `deadLetterMessageId`, `parseDeadLetterKey`, `DLQ_PREFIX`, `DLQ_ARCHIVE_RETENTION_DAYS`, `utcDay` (Task 2); `WebhookDeliverMessageSchema`; `webhookDeliveries`; `deps.blobs.list / delete`.
- Produces:

```ts
// src/queues/dlq.ts
export function consumeDlq(deps: JobsDeps, batch: { queue: string; messages: readonly Message<unknown>[] }): Promise<{ archived: number; retried: number }>;
// src/crons/dlq-drain.ts
export function drainDeadLetters(deps: JobsDeps): Promise<{ kept: number; purged: number; byQueue: Record<string, number> }>;
```

`consumeDlq` per message: archive with `queue: originQueue(body)`, `reason: "max_retries"`, `attempts: message.attempts`; if the body parses as `webhook.deliver`, `UPDATE webhook_deliveries SET status = 'dead', next_attempt_at = NULL WHERE id = deliveryId AND status IN ('pending', 'failed')` (P7); log `dlq.archived` at `error` with `queue`, `id`, `key`; `message.ack()`. Any throw: `message.retry()`.

`drainDeadLetters`: page through `deps.blobs.list({ prefix: DLQ_PREFIX })`; a key whose `day` is before `utcDay(now - 30 days)` is deleted; the rest are counted into `byQueue`; log `dlq.summary` (`warn` when `kept > 0`, else `info`) with the three numbers. Keys that do not parse are left alone.

- [ ] **Step 1: Write the failing test**

```ts
it("archives a dead message under its origin queue and acks it", async () => {
  const body = makeMessage<EventOf<"audit.record">>({ type: "audit.record", workspaceId: uuidv7(), actorType: "system", actorId: "x", action: "a.b", targetType: "t", targetId: "1", createdAt: 1 });
  const m = fakeMessage(body, { attempts: 6 });
  expect(await consumeDlq(h.deps, { queue: "qj-dlq-staging", messages: [m] })).toEqual({ archived: 1, retried: 0 });
  expect(m.ack).toHaveBeenCalledOnce();
  expect(JSON.parse((await readBlobText(h.deps, `dlq/qj-events/2026-12-25/${body.id}.json`))!)).toEqual({
    queue: "qj-events", message_id: body.id, reason: "max_retries", attempts: 6, body, archived_at: "2026-12-25T12:00:00.000Z",
  });
});

it("marks the delivery of a dead webhook.deliver message dead", async () => {
  const d = await seedDelivery({}, { status: "failed", attempts: 2 });      // helper from Task 5, now in test/helpers.ts
  const body = makeMessage<WebhooksMessage>({ type: "webhook.deliver", deliveryId: d.id });
  await consumeDlq(h.deps, { queue: "qj-dlq", messages: [fakeMessage(body)] });
  expect(await delivery(d.id)).toMatchObject({ status: "dead", attempts: 2, nextAttemptAt: null });
  expect(await listKeys(h.deps, "dlq/qj-webhooks/")).toEqual([`dlq/qj-webhooks/2026-12-25/${body.id}.json`]);
});

it("retries when the archive cannot be written", async () => {
  const blobs: Blobs = Object.create(h.deps.blobs);       // keeps the real driver's methods, replaces put
  blobs.put = async () => { throw new Error("blobs down"); };
  h = await harness({ blobs });
  const m = fakeMessage({ type: "health.ping", id: uuidv7() });
  expect(await consumeDlq(h.deps, { queue: "qj-dlq", messages: [m] })).toEqual({ archived: 0, retried: 1 });
  expect(m.retry).toHaveBeenCalledWith();
});

it("purges archives older than 30 days and reports the rest", async () => {
  for (const key of ["dlq/qj-events/2026-11-24/a.json", "dlq/qj-events/2026-11-25/b.json", "dlq/qj-webhooks/2026-12-25/c.json"]) {
    await h.deps.blobs.put(key, "{}");
  }
  expect(await drainDeadLetters(h.deps)).toEqual({ kept: 2, purged: 1, byQueue: { "qj-events": 1, "qj-webhooks": 1 } });
  expect(await listKeys(h.deps, "dlq/")).toEqual(["dlq/qj-events/2026-11-25/b.json", "dlq/qj-webhooks/2026-12-25/c.json"]);
  expect(h.lines.at(-1)).toMatchObject({ lvl: "warn", msg: "dlq.summary", kept: 2, purged: 1 });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/queues/dlq.test.ts`
Expected: FAIL, cannot resolve `../../src/queues/dlq`.

- [ ] **Step 3: Implement `consumeDlq`, `drainDeadLetters`, and add `qj-dlq` to `handleQueue`**

Move `seedDelivery`, `delivery` and `hook` from the Task 5 test file into `test/helpers.ts` (they read the current harness from a module variable that `harness()` sets) so both files share them.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/queues test/webhooks`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/jobs
git commit -m "feat(jobs): archive dead letters and purge archives after 30 days"
```

---

### Task 7: Usage rollup and NDJSON ledger

**Files:**
- Create: `apps/jobs/src/crons/usage-rollup.ts`
- Test: `apps/jobs/test/crons/usage-rollup.test.ts`

**Interfaces:**
- Consumes: `getJobState`, `setJobState` (Task 1); `usageEvents`, `usageCounters`, `jobState`, `recordUsage` (`@quincejam/db`); `blobKeys.usageLedger(workspaceId, month)`; `USAGE_KEYS`; `createDb` (test only, second connection).
- Produces:

```ts
export const ROLLUP_CHUNK = 5_000;
export const ROLLUP_MAX_CHUNKS = 20;
export const ROLLUP_LOCK_TIMEOUT = "5s";
export const LIFETIME_PERIOD_START = "1970-01-01";
export interface UsageLedgerLine {
  id: number; workspace_id: string; user_id?: string; board_id?: string;
  feature_key: string; qty: number; occurred_at: string; idempotency_key: string; meta?: Record<string, unknown>;
}
/** Read-modify-write of usage/{ws}/{yyyy-mm}.ndjson. Lines with id <= the file's last id are dropped (P9). */
export function appendUsageLedger(deps: JobsDeps, workspaceId: string, month: string, lines: UsageLedgerLine[]): Promise<{ appended: number }>;
export function rollupUsage(deps: JobsDeps): Promise<{ events: number; lastId: number }>;
```

Algorithm of `rollupUsage`, per chunk (P8; the signature does not determine it):
1. Ensure the watermark row: `INSERT INTO job_state (key, value, updated_at) VALUES ('usage.rollup.watermark', '{"lastId":0}', now()) ON CONFLICT (key) DO NOTHING`. Read `last`.
2. Transaction A: `SET LOCAL lock_timeout = '5s'`; `LOCK TABLE usage_events IN SHARE MODE`; `upper = SELECT max(id) FROM (SELECT id FROM usage_events WHERE id > last ORDER BY id LIMIT 5000) s`. Commit at once; the lock is held only for this read. `upper` null: stop. Every insert that started before the lock has finished, and every later insert gets an id above `upper`.
3. Select rows `id > last AND id <= upper AND feature_key IN (USAGE_KEYS)` ordered by `id`. Group by `(workspace_id, UTC yyyy-mm of occurred_at)` and call `appendUsageLedger` for each group. Absent `user_id`, `board_id` and empty `meta` are omitted from the line.
4. Transaction B: `UPDATE job_state SET value = jsonb_build_object('lastId', upper), updated_at = now() WHERE key = 'usage.rollup.watermark' AND (value->>'lastId')::bigint = last RETURNING key`. No row returned means another run got there first: roll back and stop. Otherwise, in the same transaction:

```sql
INSERT INTO usage_counters (workspace_id, feature_key, period, period_start, qty, updated_at)
SELECT workspace_id, feature_key, 'month'::usage_period,
       date_trunc('month', occurred_at AT TIME ZONE 'UTC')::date, sum(qty), now()
  FROM usage_events WHERE id > :last AND id <= :upper AND feature_key IN (:usage_keys) GROUP BY 1, 2, 4
UNION ALL
SELECT workspace_id, feature_key, 'lifetime'::usage_period, DATE '1970-01-01', sum(qty), now()
  FROM usage_events WHERE id > :last AND id <= :upper AND feature_key IN (:usage_keys) GROUP BY 1, 2
ON CONFLICT (workspace_id, feature_key, period, period_start)
DO UPDATE SET qty = usage_counters.qty + EXCLUDED.qty, updated_at = EXCLUDED.updated_at;
```

5. Repeat while the chunk was full, at most `ROLLUP_MAX_CHUNKS` times. Return the total event count and the final watermark.

The blob write comes before the watermark commit, and the append drops ids it already holds, so a failure between the two is repaired by the next run without duplicate lines or double counting.

- [ ] **Step 1: Write the failing test**

```ts
const use = (workspaceId: string, key: string, qty: number, at: string) =>
  recordUsage(h.db, { workspaceId, featureKey: "board.session", qty, idempotencyKey: key, occurredAt: new Date(at) });
const counters = (workspaceId: string) =>
  h.db.execute(sql`select period::text as period, period_start::text as start, qty::int as qty
                     from usage_counters where workspace_id = ${workspaceId} order by 1, 2`).then((r) => [...r]);
const ledger = async (workspaceId: string, month: string) =>
  ((await readBlobText(h.deps, `usage/${workspaceId}/${month}.ndjson`)) ?? "").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

it("rolls events into month and lifetime counters and appends the ledger exactly once", async () => {
  const { workspaceId } = await seedWorkspace(h.db);
  await use(workspaceId, "a", 1, "2026-12-01T00:00:00.000Z");
  await use(workspaceId, "b", 2, "2026-12-24T23:59:59.000Z");
  await use(workspaceId, "c", 4, "2026-11-30T23:59:59.000Z");

  const first = await rollupUsage(h.deps);
  expect(first.events).toBe(3);
  expect(await getJobState(h.db, "usage.rollup.watermark")).toEqual({ lastId: first.lastId });
  expect(await counters(workspaceId)).toEqual([
    { period: "lifetime", start: "1970-01-01", qty: 7 },
    { period: "month", start: "2026-11-01", qty: 4 },
    { period: "month", start: "2026-12-01", qty: 3 },
  ]);
  const december = await ledger(workspaceId, "2026-12");
  expect(december.map((l) => [l.idempotency_key, l.qty, l.feature_key, l.workspace_id])).toEqual([
    ["a", 1, "board.session", workspaceId], ["b", 2, "board.session", workspaceId],
  ]);
  expect(Object.keys(december[0]).sort()).toEqual(["feature_key", "id", "idempotency_key", "occurred_at", "qty", "workspace_id"]);
  expect((await ledger(workspaceId, "2026-11")).map((l) => l.idempotency_key)).toEqual(["c"]);

  expect((await rollupUsage(h.deps)).events).toBe(0);
  await use(workspaceId, "d", 8, "2026-12-25T11:00:00.000Z");
  expect((await rollupUsage(h.deps)).events).toBe(1);
  expect((await counters(workspaceId))[0]).toEqual({ period: "lifetime", start: "1970-01-01", qty: 15 });
  expect((await ledger(workspaceId, "2026-12")).map((l) => l.idempotency_key)).toEqual(["a", "b", "d"]);
});

it("repairs a run that wrote the ledger but never advanced the watermark", async () => {
  const { workspaceId } = await seedWorkspace(h.db);
  await use(workspaceId, "a", 1, "2026-12-01T00:00:00.000Z");
  const [row] = await h.db.select().from(usageEvents).where(eq(usageEvents.workspaceId, workspaceId));
  const line = { id: row!.id, workspace_id: workspaceId, feature_key: "board.session", qty: 1, occurred_at: "2026-12-01T00:00:00.000Z", idempotency_key: "a" };
  expect(await appendUsageLedger(h.deps, workspaceId, "2026-12", [line])).toEqual({ appended: 1 });
  expect(await appendUsageLedger(h.deps, workspaceId, "2026-12", [line])).toEqual({ appended: 0 });
  await rollupUsage(h.deps);
  expect(await ledger(workspaceId, "2026-12")).toHaveLength(1);
  expect((await counters(workspaceId))[0]).toEqual({ period: "lifetime", start: "1970-01-01", qty: 1 });
});

it("does not skip an event that commits after a higher id", async () => {
  const { workspaceId } = await seedWorkspace(h.db);
  const other = createDb(env, "nocache");
  let inserted!: () => void; let release!: () => void;
  const insertedP = new Promise<void>((r) => (inserted = r));
  const gate = new Promise<void>((r) => (release = r));
  const slow = other.db.transaction(async (tx) => {
    await recordUsage(tx, { workspaceId, featureKey: "board.session", qty: 1, idempotencyKey: "slow" });
    inserted();
    await gate;                                           // lower id, still uncommitted
  });
  await insertedP;
  await use(workspaceId, "fast", 2, "2026-12-25T11:00:00.000Z");   // higher id, committed
  const run = rollupUsage(h.deps);                        // must wait for the open insert
  await new Promise((r) => setTimeout(r, 200));
  release();
  await slow;
  expect((await run).events).toBe(2);
  expect((await counters(workspaceId))[0]).toEqual({ period: "lifetime", start: "1970-01-01", qty: 3 });
  await other.close();
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/crons/usage-rollup.test.ts`
Expected: FAIL, cannot resolve `../../src/crons/usage-rollup`.

- [ ] **Step 3: Implement `appendUsageLedger` and `rollupUsage` by the algorithm above**

Ledger objects are written with `contentType: "application/x-ndjson"`, one JSON object per line, trailing newline.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/crons/usage-rollup.test.ts`
Expected: PASS, 3 tests. A lock-timeout error in the third test means step 2 of the algorithm holds the lock past its transaction.

- [ ] **Step 5: Commit**

```bash
git add apps/jobs
git commit -m "feat(jobs): usage rollup into month and lifetime counters with ndjson ledger"
```

---

### Task 8: Cron dispatch, step isolation, meter flush sweep

**Files:**
- Create: `apps/jobs/src/crons/index.ts`, `apps/jobs/src/crons/meter-sweep.ts`
- Modify: `apps/jobs/src/index.ts` (wire `scheduled`)
- Test: `apps/jobs/test/crons/dispatch.test.ts`

**Interfaces:**
- Consumes: `rollupUsage` (Task 7); `drainDeadLetters` (Task 6); `setJobState`, `getJobState`; `deps.meter(workspaceId).flush(meta?: RpcMeta): Promise<{ flushed: number }>`; `auditEvents`, `usageEvents`; `recordAudit` (test only).
- Produces:

```ts
// src/crons/index.ts
export const CRON_FIVE_MINUTE = "*/5 * * * *";
export const CRON_NIGHTLY = "0 3 * * *";
export interface CronStep { name: string; run(deps: JobsDeps): Promise<unknown> }
export const FIVE_MINUTE_STEPS: CronStep[];   // usage_rollup, meter_sweep
export const NIGHTLY_STEPS: CronStep[];       // this task: dlq_drain. Tasks 9 and 10 complete the list.
/** Runs every step (P15), writes cron.5m.last_run or cron.nightly.last_run as { at: ISO of deps.now() },
 *  then throws Error(`cron ${cron} failed: ${names.join(", ")}`) if any step threw. */
export function runSteps(deps: JobsDeps, cron: string, steps: CronStep[]): Promise<{ ok: string[] }>;
export function handleScheduled(controller: ScheduledController, env: JobsEnv, ctx: ExecutionContext, overrides?: DepsOverrides): Promise<void>;

// src/crons/meter-sweep.ts
export const METER_SWEEP_WINDOW_MINUTES = 15;
export const METER_SWEEP_MAX_WORKSPACES = 200;
export const METER_SWEEP_CONCURRENCY = 10;
export function sweepMeters(deps: JobsDeps): Promise<{ swept: number; failed: number; flushed: number }>;
```

`runSteps` logs one `cron.step` line per step with `cron`, `step`, `ok`, `ms` (and `err` on failure). `handleScheduled` maps `controller.cron` to a step list, throws `Error("unknown cron: <value>")` otherwise, and closes the client through `ctx.waitUntil`. `sweepMeters` (P10): distinct `workspace_id` from `audit_events.created_at > now - 15 min` union `usage_events.occurred_at > now - 15 min`, ordered, limit 200; `flush({ reqId: deps.reqId })` in groups of 10 with `Promise.allSettled`; a rejection is logged at `warn` and counted, never thrown.

- [ ] **Step 1: Write the failing test**

```ts
it("runs every step, records last_run, then fails the invocation", async () => {
  const ran: string[] = [];
  const steps = [
    { name: "a", run: async () => { ran.push("a"); throw new Error("blobs down"); } },
    { name: "b", run: async () => { ran.push("b"); } },
  ];
  await expect(runSteps(h.deps, CRON_FIVE_MINUTE, steps)).rejects.toThrow("cron */5 * * * * failed: a");
  expect(ran).toEqual(["a", "b"]);
  expect(await getJobState(h.db, "cron.5m.last_run")).toEqual({ at: "2026-12-25T12:00:00.000Z" });
  expect(h.lines.filter((l) => l.msg === "cron.step").map((l) => [l.step, l.ok])).toEqual([["a", false], ["b", true]]);
  expect(await runSteps(h.deps, CRON_NIGHTLY, [steps[1]!])).toEqual({ ok: ["b"] });
  expect(await getJobState(h.db, "cron.nightly.last_run")).toEqual({ at: "2026-12-25T12:00:00.000Z" });
});

it("pins the schedules and the five-minute steps", () => {
  expect([CRON_FIVE_MINUTE, CRON_NIGHTLY]).toEqual(["*/5 * * * *", "0 3 * * *"]);
  expect(FIVE_MINUTE_STEPS.map((s) => s.name)).toEqual(["usage_rollup", "meter_sweep"]);
});

it("the Worker runs the five-minute cron and rejects an unknown one", async () => {
  const ctx = createExecutionContext();
  await worker.scheduled!(createScheduledController({ cron: "*/5 * * * *", scheduledTime: new Date() }), env, ctx);
  await waitOnExecutionContext(ctx);
  expect(await getJobState<{ at: string }>(h.db, "cron.5m.last_run")).toEqual({ at: expect.any(String) });
  await expect(handleScheduled(createScheduledController({ cron: "1 1 1 1 1", scheduledTime: new Date() }), env, createExecutionContext()))
    .rejects.toThrow("unknown cron: 1 1 1 1 1");
});

it("sweeps only workspaces active in the last 15 minutes and survives a failing meter", async () => {
  const calls: [string, unknown][] = [];
  let failing = "";
  h = await harness({
    meter: (workspaceId) => ({
      flush: async (meta) => {
        calls.push([workspaceId, meta]);
        if (workspaceId === failing) throw new Error("meter unavailable");
        return { flushed: 3 };
      },
    }),
  });
  const [a, b, c] = [await seedWorkspace(h.db), await seedWorkspace(h.db), await seedWorkspace(h.db)];
  failing = b.workspaceId;
  const audit = (w: typeof a, minutesAgo: number) => recordAudit(h.db, {
    workspaceId: w.workspaceId, actorType: "user", actorId: w.userId, action: "board.create", targetType: "board", targetId: w.boardId,
    createdAt: new Date(NOW.getTime() - minutesAgo * 60_000),
  });
  await audit(a, 5);
  await recordUsage(h.db, { workspaceId: b.workspaceId, featureKey: "board.session", qty: 1, idempotencyKey: "k", occurredAt: new Date(NOW.getTime() - 14 * 60_000) });
  await audit(c, 16);
  expect(await sweepMeters(h.deps)).toEqual({ swept: 1, failed: 1, flushed: 3 });
  expect(calls.map((x) => x[0]).sort()).toEqual([a.workspaceId, b.workspaceId].sort());
  expect(calls[0]![1]).toEqual({ reqId: h.deps.reqId });
  expect([METER_SWEEP_WINDOW_MINUTES, METER_SWEEP_MAX_WORKSPACES, METER_SWEEP_CONCURRENCY]).toEqual([15, 200, 10]);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/crons/dispatch.test.ts`
Expected: FAIL, cannot resolve `../../src/crons/index`.

- [ ] **Step 3: Implement `runSteps`, `handleScheduled`, the two step lists, `sweepMeters`, and set `scheduled: (c, e, x) => handleScheduled(c, e, x)` in `src/index.ts`**

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/crons/dispatch.test.ts`
Expected: PASS, 4 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/jobs
git commit -m "feat(jobs): cron dispatch with isolated steps and meter flush sweep"
```

---

### Task 9: Nightly snapshot GC and audit export

**Files:**
- Create: `apps/jobs/src/crons/snapshot-gc.ts`, `apps/jobs/src/crons/audit-export.ts`
- Modify: `apps/jobs/src/crons/index.ts` (`NIGHTLY_STEPS`: add `snapshot_gc`, `audit_export` before `dlq_drain`)
- Test: `apps/jobs/test/crons/nightly-blobs.test.ts`

**Interfaces:**
- Consumes: `blobKeys.boardSnapshot`, `blobKeys.boardSnapshotPrefix(boardId)`, `parseBoardSnapshotKey(key): { boardId; seq } | null`, `blobKeys.auditExport(workspaceId, day)`; `boards`, `auditEvents`, `recordAudit`; `deps.blobs`; `utcDay` (Task 2).
- Produces:

```ts
// src/crons/snapshot-gc.ts
export const SNAPSHOT_KEEP_PREVIOUS = 2;
export const SNAPSHOT_GC_GRACE_HOURS = 24;
export const SNAPSHOT_GC_LOOKBACK_DAYS = 2;
/** Pure (P11). Keeps seq >= currentSeq and the 2 highest below it; of the rest, returns keys whose uploadedAt
 *  is more than 24 h before now. A null uploadedAt or an unparseable key is never returned. */
export function snapshotKeysToDelete(objects: { key: string; uploadedAt: Date | null }[], currentSeq: number, now: Date): string[];
/** Boards with snapshot_seq > 0 and last_edited_at within 2 days of now. */
export function gcSnapshots(deps: JobsDeps): Promise<{ boards: number; deleted: number }>;

// src/crons/audit-export.ts
export const AUDIT_EXPORT_DAYS = 2;
export interface AuditExportLine {
  id: string; workspace_id: string; actor_type: string; actor_id: string; action: string;
  target_type: string; target_id: string; ip?: string; user_agent?: string; meta: Record<string, unknown>; created_at: string;
}
/** Rewrites audit/{ws}/{day}.ndjson for every workspace with rows in [day 00:00Z, next day), ordered by (created_at, id).
 *  `meta` is `{}` when the column is empty; absent `ip` and `user_agent` are omitted. */
export function exportAuditDay(deps: JobsDeps, day: string): Promise<{ workspaces: number; rows: number }>;
/** The AUDIT_EXPORT_DAYS UTC days before deps.now() (P12). */
export function exportAudit(deps: JobsDeps): Promise<{ days: string[]; rows: number }>;
```

- [ ] **Step 1: Write the failing test**

```ts
const old = new Date(NOW.getTime() - 25 * 3_600_000);
const fresh = new Date(NOW.getTime() - 23 * 3_600_000);
const key = (seq: number) => `boards/b1/snap/${seq}.loro`;

it("keeps the current snapshot, newer ones and two predecessors; honours the 24 h grace", () => {
  const objects = [1, 2, 3, 4, 5, 6].map((seq) => ({ key: key(seq), uploadedAt: old }));
  expect(snapshotKeysToDelete(objects, 5, NOW)).toEqual([key(1), key(2)]);
  expect(snapshotKeysToDelete([{ key: key(1), uploadedAt: fresh }, ...objects.slice(1)], 5, NOW)).toEqual([key(2)]);
  expect(snapshotKeysToDelete([{ key: key(1), uploadedAt: null }, { key: "boards/b1/thumb.png", uploadedAt: old }, ...objects.slice(1)], 5, NOW)).toEqual([key(2)]);
  expect([SNAPSHOT_KEEP_PREVIOUS, SNAPSHOT_GC_GRACE_HOURS, SNAPSHOT_GC_LOOKBACK_DAYS]).toEqual([2, 24, 2]);
});

it("deletes superseded snapshot blobs of recently edited boards only", async () => {
  const later = new Date(Date.now() + 48 * 3_600_000);          // makes blobs uploaded just now older than the grace
  h = await harness({ now: () => later });
  const active = await seedWorkspace(h.db);
  const idle = await seedWorkspace(h.db);
  for (const [w, edited] of [[active, new Date(later.getTime() - 3_600_000)], [idle, new Date(later.getTime() - 3 * 86_400_000)]] as const) {
    for (const seq of [1, 2, 3, 4]) await h.deps.blobs.put(blobKeys.boardSnapshot(w.boardId, seq), "x");
    await h.db.update(boards).set({ snapshotSeq: 4, snapshotKey: blobKeys.boardSnapshot(w.boardId, 4), lastEditedAt: edited }).where(eq(boards.id, w.boardId));
  }
  expect(await gcSnapshots(h.deps)).toEqual({ boards: 1, deleted: 1 });
  expect(await listKeys(h.deps, `boards/${active.boardId}/snap/`)).toEqual([2, 3, 4].map((s) => `boards/${active.boardId}/snap/${s}.loro`));
  expect(await listKeys(h.deps, `boards/${idle.boardId}/snap/`)).toHaveLength(4);
});

it("exports each workspace's audit day as ndjson and is repeatable", async () => {
  const a = await seedWorkspace(h.db);
  const b = await seedWorkspace(h.db);
  const audit = (w: typeof a, action: string, at: string) => recordAudit(h.db, {
    workspaceId: w.workspaceId, actorType: "user", actorId: w.userId, action, targetType: "board", targetId: w.boardId, createdAt: new Date(at),
  });
  await audit(a, "board.update", "2026-12-24T23:59:59.000Z");
  await audit(a, "board.create", "2026-12-24T00:00:00.000Z");
  await audit(b, "webhook.create", "2026-12-23T12:00:00.000Z");
  await audit(a, "board.delete", "2026-12-25T00:00:00.000Z");   // today: not exported

  expect(await exportAudit(h.deps)).toEqual({ days: ["2026-12-23", "2026-12-24"], rows: 3 });
  const lines = (await readBlobText(h.deps, `audit/${a.workspaceId}/2026-12-24.ndjson`))!.trim().split("\n").map((l) => JSON.parse(l));
  expect(lines.map((l) => [l.action, l.created_at])).toEqual([
    ["board.create", "2026-12-24T00:00:00.000Z"], ["board.update", "2026-12-24T23:59:59.000Z"],
  ]);
  expect(lines[0]).toMatchObject({ workspace_id: a.workspaceId, actor_type: "user", actor_id: a.userId, target_type: "board", target_id: a.boardId, meta: {} });
  expect(lines[0]).not.toHaveProperty("ip");
  expect(await listKeys(h.deps, "audit/")).toEqual([`audit/${a.workspaceId}/2026-12-24.ndjson`, `audit/${b.workspaceId}/2026-12-23.ndjson`].sort());

  const before = await readBlobText(h.deps, `audit/${a.workspaceId}/2026-12-24.ndjson`);
  await exportAudit(h.deps);
  expect(await readBlobText(h.deps, `audit/${a.workspaceId}/2026-12-24.ndjson`)).toBe(before);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/crons/nightly-blobs.test.ts`
Expected: FAIL, cannot resolve `../../src/crons/snapshot-gc`.

- [ ] **Step 3: Implement both modules and register the steps**

`gcSnapshots` lists `blobKeys.boardSnapshotPrefix(id)` with cursor paging and deletes `snapshotKeysToDelete(objects, board.snapshotSeq, deps.now())` in one `blobs.delete` call per board. `exportAuditDay` reads a workspace's rows in pages of 5,000 and writes one object with `contentType: "application/x-ndjson"`.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/crons/nightly-blobs.test.ts`
Expected: PASS, 3 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/jobs
git commit -m "feat(jobs): nightly snapshot blob gc and audit export"
```

---

### Task 10: Nightly partition maintenance and anonymous purge

**Files:**
- Create: `apps/jobs/src/crons/partitions.ts`, `apps/jobs/src/crons/anonymous-purge.ts`
- Modify: `apps/jobs/src/crons/index.ts` (`NIGHTLY_STEPS` final order)
- Test: `apps/jobs/test/crons/nightly-db.test.ts`

**Interfaces:**
- Consumes: `user`, `session`, `account`, `passkey`, `member`, `boards`, `boardAcl`, `usageEvents` (`@quincejam/db`); `makeUser(db, overrides?)`; `recordUsage`.
- Produces:

```ts
// src/crons/partitions.ts
/** db.execute(sql`CALL partman.run_maintenance_proc()`), outside any transaction (the procedure commits per partition set). */
export function runPartitionMaintenance(deps: JobsDeps): Promise<void>;

// src/crons/anonymous-purge.ts
export const ANON_STALE_DAYS = 30;
export const ANON_PURGE_BATCH = 500;
export const ANON_PURGE_MAX_BATCHES = 10;
export function purgeAnonymousUsers(deps: JobsDeps): Promise<{ purged: number }>;
```

`purgeAnonymousUsers` (P13), per batch: select up to 500 ids of users with `is_anonymous`, `created_at < now - 30 days`, no `session` row with `expires_at > now`, and no `boards.created_by` reference, oldest first. In one transaction: delete `board_acl` rows with `principal_type = 'user'` and `principal_id` in the ids; delete `session`, `account`, `passkey`, `member` rows by `user_id`; `UPDATE usage_events SET user_id = NULL` for those users (the ledger keeps the event); delete the `user` rows. The deletes are explicit so the step does not depend on which foreign keys cascade. Repeat while a batch was full, at most 10 batches.

- [ ] **Step 1: Write the failing test**

```ts
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
const addSession = (userId: string, expiresAt: Date) => h.db.insert(session).values({
  id: uuidv7(), userId, token: uuidv7(), expiresAt, createdAt: daysAgo(40), updatedAt: daysAgo(40),
});
const exists = (id: string) => h.db.select({ id: user.id }).from(user).where(eq(user.id, id)).then((r) => r.length === 1);

it("purges only stale anonymous users and keeps their usage events", async () => {
  const { workspaceId, boardId, userId: ownerId } = await seedWorkspace(h.db);
  const stale = await makeUser(h.db, { isAnonymous: true, createdAt: daysAgo(31) });
  const live = await makeUser(h.db, { isAnonymous: true, createdAt: daysAgo(31) });
  const young = await makeUser(h.db, { isAnonymous: true, createdAt: daysAgo(29) });
  const author = await makeUser(h.db, { isAnonymous: true, createdAt: daysAgo(31) });
  const regular = await makeUser(h.db, { isAnonymous: false, createdAt: daysAgo(400) });
  await addSession(stale.id, daysAgo(1));
  await addSession(live.id, new Date(NOW.getTime() + 60_000));
  await makeBoard(h.db, { workspaceId, createdBy: author.id });
  await h.db.insert(boardAcl).values({ boardId, principalType: "user", principalId: stale.id, role: "viewer", grantedBy: ownerId });
  await recordUsage(h.db, { workspaceId, featureKey: "board.session", qty: 1, idempotencyKey: "anon-1", userId: stale.id });

  expect(await purgeAnonymousUsers(h.deps)).toEqual({ purged: 1 });
  expect(await Promise.all([stale, live, young, author, regular].map((u) => exists(u.id)))).toEqual([false, true, true, true, true]);
  expect(await h.db.select().from(session).where(eq(session.userId, stale.id))).toEqual([]);
  expect(await h.db.select().from(boardAcl).where(eq(boardAcl.principalId, stale.id))).toEqual([]);
  const [event] = await h.db.select().from(usageEvents).where(eq(usageEvents.idempotencyKey, "anon-1"));
  expect(event).toMatchObject({ userId: null, qty: 1 });
  expect(await purgeAnonymousUsers(h.deps)).toEqual({ purged: 0 });
  expect([ANON_STALE_DAYS, ANON_PURGE_BATCH]).toEqual([30, 500]);
});

it("partition maintenance runs through postgres.js and today's events land in a real partition", async () => {
  await expect(runPartitionMaintenance(h.deps)).resolves.toBeUndefined();
  const { workspaceId } = await seedWorkspace(h.db);
  await recordUsage(h.db, { workspaceId, featureKey: "board.session", qty: 1, idempotencyKey: "p-1" });
  const [row] = await h.db.execute(sql`select tableoid::regclass::text as part from usage_events where idempotency_key = 'p-1'`);
  expect(row!.part).not.toMatch(/default/);
  const [cfg] = await h.db.execute(sql`select count(*)::int as n from partman.part_config where parent_table = 'public.usage_events'`);
  expect(cfg!.n).toBe(1);
});

it("the nightly cron runs its five steps in order", () => {
  expect(NIGHTLY_STEPS.map((s) => s.name)).toEqual(["partition_maintenance", "snapshot_gc", "audit_export", "dlq_drain", "anonymous_purge"]);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/crons/nightly-db.test.ts`
Expected: FAIL, cannot resolve `../../src/crons/partitions`.

- [ ] **Step 3: Implement both functions and put `NIGHTLY_STEPS` in its final order**

The local test proves the `CALL` works through postgres.js. Whether Hyperdrive forwards a procedure that commits internally can only be seen on staging (Plan 08's smoke). If it refuses, the documented alternative is `SELECT partman.run_maintenance()`; raise it to the owner rather than switching silently, because the spec names the procedure.

Known limit of `runPartitionMaintenance`, observed in Plan 02 on pg_partman 5.5.1 (index 5.2, the `usage_events` column rule):

- A row in `usage_events_default` whose `occurred_at` lies in a month that has no partition yet blocks maintenance silently. Once maintenance reaches that month, pg_partman prints `WARNING: pg_partman maintenance skipped partition set ... default partition "usage_events_default" would be violated by some row`, the `CALL` still succeeds, and no later month is created until the row is moved out. Events are still stored meanwhile, in the default partition. As specified above, this step resolves in that state: it does not detect it.
- `recordUsage` keeps its own events out of that state by storing an `occurredAt` four or more UTC months ahead at the last millisecond before that month. Nothing else is guarded: a direct SQL insert of a future-dated row into `usage_events` (a script, a backfill, a manual fix) lands in the default partition and blocks maintenance, and the database does not reject it. A clamped event can also land there when maintenance has not run for more than a month.
- Detection, if this task adds it: `select count(*)::int from only usage_events_default where occurred_at > now()` returned 1 for a blocking row and 0 for a harmless late row from 2024. It stops counting a row once its `occurred_at` has passed, although maintenance stays blocked; comparing with the upper bound of the newest monthly partition avoids that (not run). `partman.check_default()` also counts the harmless late rows.
- Recovery is manual and must keep the row ids, because the rollup (Task 7) reads by an id watermark. In one transaction, with `usage_events` locked against writers: copy the future rows of `usage_events_default` to a temporary table, delete them, `select partman.run_maintenance('public.usage_events')`, then `insert into usage_events overriding system value select * from` the temporary table. This ran in Plan 02 without concurrent writers (the test removed after commit 2e766e4); the lock was not tried. `partman.partition_data_proc` fails on the `GENERATED ALWAYS` id, and `partition_data_time` with `p_ignored_columns := array['id']` gives the rows new ids.
- `sweepMeters` (Task 8) selects workspaces by `usage_events.occurred_at > now - 15 min`, so a workspace with a clamped event matches every sweep until that instant has passed, up to four months.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/crons`
Expected: PASS, all cron test files.

- [ ] **Step 5: Commit**

```bash
git add apps/jobs
git commit -m "feat(jobs): nightly partition maintenance and anonymous user purge"
```

---

### Task 11: Deep health check

**Files:**
- Create: `apps/jobs/src/health.ts`
- Modify: `apps/jobs/src/index.ts` (`fetch`)
- Test: `apps/jobs/test/health.test.ts`

**Interfaces:**
- Consumes: `healthz(request, env, checks?): Promise<Response>`, `HealthzBody` (`@quincejam/log`; shallow unless `deep=1`; 200 when no check fails, else 503; `postgres`, `blobs`, `queue` always present, `skip` when no check is given); `blobKeys.health("jobs")`; `getJobState`; `toErrorBody`, `QjError` (`@quincejam/protocol/errors`).
- Produces:

```ts
export const CRON_HEALTH_MAX_AGE_MS = 11 * 60_000;
/** postgres: select 1. blobs: put, get, delete _health/jobs.txt. cron: cron.5m.last_run.at younger than 11 minutes.
 *  No queue check (index 5.12: skip). */
export function jobsHealthChecks(deps: JobsDeps): Record<"postgres" | "blobs" | "cron", () => Promise<boolean>>;
```

`fetch`: `GET /healthz` builds deps only when the URL has `deep=1`, returns `healthz(request, env, checks)` and closes the client through `ctx.waitUntil`; every other path returns `toErrorBody(new QjError("NOT_FOUND"))` as JSON with status 404.

- [ ] **Step 1: Write the failing test**

```ts
it("the cron check passes under 11 minutes and fails at 11", async () => {
  const checks = jobsHealthChecks(h.deps);
  expect(await checks.cron()).toBe(false);                                  // never ran
  await setJobState(h.db, "cron.5m.last_run", { at: new Date(NOW.getTime() - (11 * 60_000 - 1_000)).toISOString() });
  expect(await checks.cron()).toBe(true);
  await setJobState(h.db, "cron.5m.last_run", { at: new Date(NOW.getTime() - 11 * 60_000).toISOString() });
  expect(await checks.cron()).toBe(false);
  expect(await checks.postgres()).toBe(true);
  expect(await checks.blobs()).toBe(true);
  expect(await readBlobText(h.deps, "_health/jobs.txt")).toBeNull();         // cleaned up
});

it("GET /healthz?deep=1 reports postgres, blobs, queue skip and cron", async () => {
  await setJobState(h.db, "cron.5m.last_run", { at: new Date().toISOString() });
  const ok = await worker.fetch!(new Request("https://jobs.test/healthz?deep=1"), env, createExecutionContext());
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({
    version: expect.any(String), runtime: "cloudflare",
    checks: { postgres: "ok", blobs: "ok", queue: "skip", cron: "ok" },
  });
  await setJobState(h.db, "cron.5m.last_run", { at: new Date(Date.now() - 12 * 60_000).toISOString() });
  const stale = await worker.fetch!(new Request("https://jobs.test/healthz?deep=1"), env, createExecutionContext());
  expect(stale.status).toBe(503);
  expect(((await stale.json()) as HealthzBody).checks.cron).toBe("fail");
});

it("shallow health opens no database client and unknown paths get the standard error", async () => {
  const shallow = await worker.fetch!(new Request("https://jobs.test/healthz"), env, createExecutionContext());
  expect(shallow.status).toBe(200);
  const missing = await worker.fetch!(new Request("https://jobs.test/nope"), env, createExecutionContext());
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ code: "NOT_FOUND", message: expect.any(String) });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/health.test.ts`
Expected: FAIL, cannot resolve `../src/health`.

- [ ] **Step 3: Implement `jobsHealthChecks` and the `fetch` handler**

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @quincejam/jobs exec vitest run test/health.test.ts`
Expected: PASS, 3 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/jobs
git commit -m "feat(jobs): deep health with postgres, blobs and cron heartbeat"
```

---

### Task 12: End-to-end verification of the Done criterion

**Files:**
- Test: `apps/jobs/test/e2e/done.test.ts`

**Interfaces:**
- Consumes: `handleQueue(batch, env, ctx, overrides?)` (Task 3); `createMessageBatch`, `getQueueResult`, `createExecutionContext` (`cloudflare:test`); `env` (`cloudflare:workers`); `makeWebhook`, `seedWorkspace`; `makeMessage`; `verifyWebhookSignature`; `snap` builder (Task 3).
- Produces: nothing. This task adds no production code; a failure here is a defect in an earlier task.

- [ ] **Step 1: Write the test**

```ts
it("board.snapshotted updates the board idempotently and its webhook delivery walks pending -> failed -> ok, then -> dead", async () => {
  const { workspaceId, boardId } = await seedWorkspace(h.db);
  const { row: hook, secret } = await makeWebhook(h.db, { workspaceId, events: ["board.snapshotted"], url: "https://hooks.example.test/in" });
  const sent: WebhooksMessage[] = [];
  const webhooks = { send: async (m: WebhooksMessage) => void sent.push(m), sendBatch: async (ms: Iterable<{ body: WebhooksMessage }>) => { for (const m of ms) sent.push(m.body); } };
  let status = 500;
  const requests: RequestInit[] = [];
  const fetch = async (_url: string, init: RequestInit) => { requests.push(init); return new Response(null, { status }); };
  const run = async (queue: string, body: unknown, id: string) => {
    const batch = createMessageBatch(queue, [{ id, timestamp: new Date(), attempts: 1, body }]);
    const ctx = createExecutionContext();
    await handleQueue(batch, env, ctx, { webhooks, fetch });
    return getQueueResult(batch, ctx);
  };
  const board = () => h.db.select().from(boards).where(eq(boards.id, boardId)).then((r) => r[0]!);
  const all = () => h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.webhookId, hook.id));
  const row = (id: string) => h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, id)).then((r) => r[0]!);

  // 1. the snapshot event, delivered twice
  const event = snap(boardId, workspaceId, 3);
  expect((await run("qj-events", event, "e1")).explicitAcks).toEqual(["e1"]);
  const after = await board();
  expect(after).toMatchObject({ snapshotKey: `boards/${boardId}/snap/3.loro`, snapshotSeq: 3, sizeBytes: 4096, docFrontiers: [{ peer: "1", counter: 3 }] });
  expect((await run("qj-events", event, "e1-redelivered")).explicitAcks).toEqual(["e1-redelivered"]);
  expect(await board()).toEqual(after);
  expect(await all()).toMatchObject([{ status: "pending", attempts: 0, eventType: "board.snapshotted" }]);
  const deliver = sent[0]!;

  // 2. pending -> failed
  const failed = await run("qj-webhooks", deliver, "w1");
  expect(failed.retryMessages).toMatchObject([{ msgId: "w1" }]);
  expect(await row(deliver.deliveryId)).toMatchObject({ status: "failed", attempts: 1, responseCode: 500 });

  // 3. failed -> ok
  status = 204;
  expect((await run("qj-webhooks", deliver, "w1")).explicitAcks).toEqual(["w1"]);
  expect(await row(deliver.deliveryId)).toMatchObject({ status: "ok", attempts: 2, responseCode: 204, nextAttemptAt: null });
  const last = requests.at(-1)!;
  expect(await verifyWebhookSignature(secret, new Headers(last.headers).get("X-QJ-Signature")!, last.body as string, 315_360_000)).toBe(true);

  // 4. a second delivery that never succeeds: failed x7, then dead, and the webhook is disabled
  status = 500;
  await run("qj-events", snap(boardId, workspaceId, 4), "e2");
  const second = sent.at(-1)!;
  expect(second.deliveryId).not.toBe(deliver.deliveryId);
  const seen: string[] = [];
  for (let i = 0; i < 8; i++) {
    await run("qj-webhooks", second, "w2");
    seen.push((await row(second.deliveryId)).status);
  }
  expect(seen).toEqual([...Array(7).fill("failed"), "dead"]);
  expect(await row(second.deliveryId)).toMatchObject({ status: "dead", attempts: 8, responseCode: 500 });
  expect(await all()).toHaveLength(2);
  expect(await h.db.select().from(webhooks).where(eq(webhooks.id, hook.id)).then((r) => r[0])).toMatchObject({ failureCount: 8, active: false });
});
```

- [ ] **Step 2: Run the Done test**

Run: `pnpm db:up && pnpm --filter @quincejam/jobs exec vitest run test/e2e/done.test.ts`
Expected:

```
 ✓ test/e2e/done.test.ts (1 test)
 Test Files  1 passed (1)
      Tests  1 passed (1)
```

- [ ] **Step 3: Run the whole package and the repo gates**

Run: `pnpm --filter @quincejam/jobs test`
Expected: two vitest runs, both `passed`, 0 failed: the workers run (12 files: `job-state`, `queues/runner`, `queues/events`, `queues/dlq`, `webhooks/fanout`, `webhooks/deliver`, `crons/usage-rollup`, `crons/dispatch`, `crons/nightly-blobs`, `crons/nightly-db`, `health`, `e2e/done`) and the node run (`test-node/wrangler.contract.ts`, 2 tests).

Run: `pnpm turbo run lint check test build --filter=@quincejam/jobs`
Expected: `Tasks: 4 successful` for the package (plus its dependencies' builds), and `apps/jobs/dist/index.js` exists.

Run: `grep -rn "pg_advisory\|LISTEN \|NOTIFY \|SET SESSION" apps/jobs/src; echo "exit=$?"`
Expected: no matches, `exit=1`.

- [ ] **Step 4: Commit**

```bash
git add apps/jobs
git commit -m "test(jobs): end-to-end snapshot event and webhook delivery lifecycle"
```
