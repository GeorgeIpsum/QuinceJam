import { env } from "cloudflare:workers";
import { createDb, recordUsage, usageEvents, workspace } from "@quincejam/db";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appendUsageLedger, rollupUsage } from "../../src/crons/usage-rollup";
import { getJobState } from "../../src/job-state";
import { type Harness, harness, listKeys, only, readBlobText, seedWorkspace } from "../helpers";

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.close());

const use = (workspaceId: string, key: string, qty: number, at: string) =>
  recordUsage(h.db, {
    workspaceId,
    featureKey: "board.session",
    qty,
    idempotencyKey: key,
    occurredAt: new Date(at),
  });

const counters = (workspaceId: string) =>
  h.db
    .execute(
      sql`select period::text as period, period_start::text as start, qty::int as qty
            from usage_counters where workspace_id = ${workspaceId} order by 1, 2`,
    )
    .then((r) => [...r]);

const ledger = async (workspaceId: string, month: string) =>
  ((await readBlobText(h.deps, `usage/${workspaceId}/${month}.ndjson`)) ?? "")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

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
    ["a", 1, "board.session", workspaceId],
    ["b", 2, "board.session", workspaceId],
  ]);
  expect(Object.keys(december[0]).sort()).toEqual([
    "feature_key",
    "id",
    "idempotency_key",
    "occurred_at",
    "qty",
    "workspace_id",
  ]);
  expect((await ledger(workspaceId, "2026-11")).map((l) => l.idempotency_key)).toEqual(["c"]);

  expect((await rollupUsage(h.deps)).events).toBe(0);
  await use(workspaceId, "d", 8, "2026-12-25T11:00:00.000Z");
  expect((await rollupUsage(h.deps)).events).toBe(1);
  expect((await counters(workspaceId))[0]).toEqual({
    period: "lifetime",
    start: "1970-01-01",
    qty: 15,
  });
  expect((await ledger(workspaceId, "2026-12")).map((l) => l.idempotency_key)).toEqual([
    "a",
    "b",
    "d",
  ]);
});

it("names the ledger file it cannot extend", async () => {
  const { workspaceId } = await seedWorkspace(h.db);
  const key = `usage/${workspaceId}/2026-12.ndjson`;
  await h.deps.blobs.put(key, '{"id":1}\n{"id":2,"qt');
  await use(workspaceId, "a", 1, "2026-12-01T00:00:00.000Z");
  const failure = await rollupUsage(h.deps).catch((err: unknown) => err);
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toContain(key);
  expect((failure as Error).cause).toBeInstanceOf(SyntaxError);
  // Nothing was committed: the run can be repeated once the file is repaired.
  expect(await getJobState(h.db, "usage.rollup.watermark")).toEqual({ lastId: 0 });
});

it("repairs a run that wrote the ledger but never advanced the watermark", async () => {
  const { workspaceId } = await seedWorkspace(h.db);
  await use(workspaceId, "a", 1, "2026-12-01T00:00:00.000Z");
  const [row] = await h.db
    .select()
    .from(usageEvents)
    .where(eq(usageEvents.workspaceId, workspaceId));
  if (!row) throw new Error("the event was not stored");
  const line = {
    id: row.id,
    workspace_id: workspaceId,
    feature_key: "board.session",
    qty: 1,
    occurred_at: "2026-12-01T00:00:00.000Z",
    idempotency_key: "a",
  };
  expect(await appendUsageLedger(h.deps, workspaceId, "2026-12", [line])).toEqual({ appended: 1 });
  expect(await appendUsageLedger(h.deps, workspaceId, "2026-12", [line])).toEqual({ appended: 0 });
  await rollupUsage(h.deps);
  expect(await ledger(workspaceId, "2026-12")).toHaveLength(1);
  expect((await counters(workspaceId))[0]).toEqual({
    period: "lifetime",
    start: "1970-01-01",
    qty: 1,
  });
});

it("does not skip an event that commits after a higher id", async () => {
  const { workspaceId } = await seedWorkspace(h.db);
  const other = createDb(env, "nocache");
  let inserted!: () => void;
  let release!: () => void;
  const insertedP = new Promise<void>((r) => {
    inserted = r;
  });
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const slow = other.db.transaction(async (tx) => {
    await recordUsage(tx, {
      workspaceId,
      featureKey: "board.session",
      qty: 1,
      idempotencyKey: "slow",
    });
    inserted();
    await gate; // lower id, still uncommitted
  });
  let run: ReturnType<typeof rollupUsage> | undefined;
  try {
    // A failed insert ends the race with its own error instead of a timeout.
    await Promise.race([insertedP, slow]);
    await use(workspaceId, "fast", 2, "2026-12-25T11:00:00.000Z"); // higher id, committed
    run = rollupUsage(h.deps); // must wait for the open insert
    // The wait itself is observed: the rollup's SHARE request queued behind the open insert.
    await vi.waitFor(
      async () => {
        const [row] = await h.db.execute<{ n: number }>(sql`
          select count(*)::int as n from pg_locks
           where relation = 'usage_events'::regclass and mode = 'ShareLock' and not granted`);
        expect(row?.n).toBe(1);
      },
      { timeout: 4_000, interval: 20 },
    );
    release();
    await slow;
    expect((await run).events).toBe(2);
    expect((await counters(workspaceId))[0]).toEqual({
      period: "lifetime",
      start: "1970-01-01",
      qty: 3,
    });
  } finally {
    release();
    await slow.catch(() => undefined);
    await run?.catch(() => undefined);
    await other.close();
  }
});

it("a ledger line carries user_id, board_id and meta when the event has them", async () => {
  const { workspaceId, userId, boardId } = await seedWorkspace(h.db);
  await recordUsage(h.db, {
    workspaceId,
    userId,
    boardId,
    featureKey: "board.session",
    qty: 1,
    idempotencyKey: "full",
    occurredAt: new Date("2026-12-01T00:00:00.000Z"),
    meta: { source: "ticket" },
  });
  await rollupUsage(h.deps);
  expect(only(await ledger(workspaceId, "2026-12"))).toMatchObject({
    user_id: userId,
    board_id: boardId,
    meta: { source: "ticket" },
  });
});

it("keeps rolling up when an event names a workspace that was deleted", async () => {
  const gone = await seedWorkspace(h.db);
  const kept = await seedWorkspace(h.db);
  await use(gone.workspaceId, "gone", 5, "2026-12-02T00:00:00.000Z");
  await use(kept.workspaceId, "kept", 2, "2026-12-03T00:00:00.000Z");
  await h.db.delete(workspace).where(eq(workspace.id, gone.workspaceId));

  const result = await rollupUsage(h.deps);
  expect(result.events).toBe(2);
  expect(await getJobState(h.db, "usage.rollup.watermark")).toEqual({ lastId: result.lastId });
  expect(result.lastId).toBe(2);
  expect(await counters(gone.workspaceId)).toEqual([]);
  expect(await counters(kept.workspaceId)).toEqual([
    { period: "lifetime", start: "1970-01-01", qty: 2 },
    { period: "month", start: "2026-12-01", qty: 2 },
  ]);
  // The ledger is the billing record: the deleted workspace's lines are written all the same.
  expect((await ledger(gone.workspaceId, "2026-12")).map((l) => l.idempotency_key)).toEqual([
    "gone",
  ]);
  expect(await listKeys(h.deps, "usage/")).toEqual(
    [`usage/${gone.workspaceId}/2026-12.ndjson`, `usage/${kept.workspaceId}/2026-12.ndjson`].sort(),
  );

  expect((await rollupUsage(h.deps)).events).toBe(0);
});
