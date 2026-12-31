import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createDb, entitlementOverrides, usageCounters } from "@quincejam/db";
import { makeUser, makeWorkspace } from "@quincejam/db/testing";
import { workspaceMeterStub } from "@quincejam/protocol/rpc";
import { eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterEach, expect, it, vi } from "vitest";
import { loadEntitlementInputs } from "../src/meter/load";
import { periodStart } from "../src/meter/period";
import { alarmIn, clockOf, expectAlarm, meterDo, settled, sqlAll } from "./helpers/room";

const clients: { close(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});
function pg() {
  const client = createDb(env, "nocache");
  clients.push(client);
  return client.db;
}
async function seed(planId?: "free" | "pro" | "team") {
  const db = pg();
  const owner = await makeUser(db);
  const ws = await makeWorkspace(db, { ownerId: owner.id, planId });
  const meter = workspaceMeterStub(env.WORKSPACE_METER, ws.id);
  const boards = { workspaceId: ws.id, feature: "boards.max_per_workspace" as const };
  return { db, owner, ws, meter, boards };
}
const counters = (wid: string) =>
  sqlAll(
    meterDo(wid),
    "SELECT feature_key, period_start, qty, dirty FROM counters ORDER BY feature_key, period_start",
  );
const pgCounters = (db: ReturnType<typeof pg>, wid: string) =>
  db
    .select({
      featureKey: usageCounters.featureKey,
      period: usageCounters.period,
      periodStart: usageCounters.periodStart,
      qty: usageCounters.qty,
    })
    .from(usageCounters)
    .where(eq(usageCounters.workspaceId, wid));

it("periodStart uses UTC day and month keys", () => {
  expect(periodStart("day", new Date("2026-12-31T23:59:59.999Z"))).toBe("2026-12-31");
  expect(periodStart("day", new Date("2027-01-01T00:00:00.000Z"))).toBe("2027-01-01");
  expect(periodStart("month", new Date("2026-12-31T23:59:59.999Z"))).toBe("2026-12-01");
  expect(periodStart("lifetime", new Date())).toBe("1970-01-01");
  expect(periodStart("none", new Date())).toBeNull();
});

it("resolves the default plan and reads Postgres once per 5 minutes", async () => {
  const { ws, meter } = await seed();
  const ents = await meter.getEntitlements({ workspaceId: ws.id });
  expect(ents["boards.max_per_workspace"]).toMatchObject({
    kind: "limit",
    limit: 3,
    used: 0,
    remaining: 3,
    source: "plan",
  });
  expect(ents["board.max_concurrent_editors"].limit).toBe(5);
  expect(ents["board.max_bytes"].limit).toBe(10_485_760);
  const loads = await runInDurableObject(meterDo(ws.id), (i) => vi.spyOn(i, "loader"));
  await meter.getEntitlements({ workspaceId: ws.id });
  expect(loads).toHaveBeenCalledTimes(0);
  await runInDurableObject(meterDo(ws.id), (_i, s) => {
    s.storage.sql.exec("UPDATE ent_cache SET fetched_at = fetched_at - 300000 WHERE k = 'ws'");
  });
  await meter.getEntitlements({ workspaceId: ws.id });
  expect(loads).toHaveBeenCalledTimes(1);
  expect((await meter.stats()).planId).toBe("free");
});

it("check counts to the limit, refuses beyond it, reads with delta 0, releases with a negative delta", async () => {
  const { ws, meter, boards } = await seed();
  expect(await meter.check({ ...boards, delta: 1 })).toEqual({ ok: true, used: 1, limit: 3 });
  expect(await meter.check({ ...boards, delta: 2 })).toEqual({ ok: true, used: 3, limit: 3 });
  expect(await meter.check({ ...boards, delta: 1 })).toEqual({ ok: false, used: 3, limit: 3 });
  expect(await meter.check({ ...boards, delta: 0 })).toEqual({ ok: true, used: 3, limit: 3 });
  expect(
    (await meter.getEntitlements({ workspaceId: ws.id }))["boards.max_per_workspace"],
  ).toMatchObject({ used: 3, remaining: 0 });
  expect(await meter.check({ ...boards, delta: -5 })).toEqual({ ok: true, used: 0, limit: 3 });
  expect(await counters(ws.id)).toEqual([
    { feature_key: "boards.max_per_workspace", period_start: "1970-01-01", qty: 0, dirty: 1 },
  ]);
});

it("a release goes through while usage is above a lowered limit", async () => {
  const { db, owner, ws, meter, boards } = await seed();
  await meter.check({ ...boards, delta: 3 });
  await db.insert(entitlementOverrides).values({
    id: uuidv7(),
    scopeType: "workspace",
    scopeId: ws.id,
    featureKey: "boards.max_per_workspace",
    value: { kind: "limit", value: 1 },
    reason: "downgrade",
    createdBy: owner.id,
  });
  await meter.invalidate({ workspaceId: ws.id });
  expect(await meter.check({ ...boards, delta: -1 })).toEqual({ ok: true, used: 2, limit: 1 });
  expect(await meter.check({ ...boards, delta: 0 })).toEqual({ ok: true, used: 2, limit: 1 });
  expect(await meter.check({ ...boards, delta: 1 })).toEqual({ ok: false, used: 2, limit: 1 });
});

it("daily features use today's UTC key; static caps are not counted; flags answer from their value", async () => {
  const { ws, meter } = await seed();
  const f = (feature: string, delta: number) =>
    meter.check({ workspaceId: ws.id, feature: feature as never, delta });
  // Midnight UTC may pass while the check runs, so its day is the one before it or the one after.
  const utcDay = () => new Date().toISOString().slice(0, 10);
  const days = [utcDay()];
  expect(await f("api.requests_per_day", 1)).toEqual({ ok: true, used: 1, limit: 10_000 });
  days.push(utcDay());
  expect(await f("board.max_bytes", 1)).toEqual({ ok: true, used: 0, limit: 10_485_760 });
  expect(await f("board.max_bytes", 10_485_761)).toEqual({ ok: false, used: 0, limit: 10_485_760 });
  expect(await f("sharelinks.enabled", 1)).toEqual({ ok: true, used: 0, limit: null });
  expect(await f("sharelinks.password", 1)).toEqual({ ok: false, used: 0, limit: null });
  const counted = await counters(ws.id);
  expect(counted).toEqual([
    { feature_key: "api.requests_per_day", period_start: expect.any(String), qty: 1, dirty: 1 },
  ]);
  expect(days).toContain(counted[0]?.period_start);
});

it("a subscription selects the plan and null limits always pass", async () => {
  const { meter, boards } = await seed("team");
  expect(await meter.check({ ...boards, delta: 500 })).toEqual({
    ok: true,
    used: 500,
    limit: null,
  });
  expect((await meter.stats()).planId).toBe("team");
});

it("overrides apply after invalidate(), per workspace and per user", async () => {
  const { db, owner, ws, meter } = await seed();
  const limitOf = async (userId?: string) =>
    (await meter.getEntitlements({ workspaceId: ws.id, userId }))["boards.max_per_workspace"];
  expect((await limitOf()).limit).toBe(3);
  const base = { featureKey: "boards.max_per_workspace", reason: "test", createdBy: owner.id };
  await db.insert(entitlementOverrides).values([
    {
      id: uuidv7(),
      scopeType: "workspace",
      scopeId: ws.id,
      value: { kind: "limit", value: 50 },
      ...base,
    },
    {
      id: uuidv7(),
      scopeType: "user",
      scopeId: owner.id,
      value: { kind: "limit", value: 70 },
      ...base,
    },
  ]);
  expect((await limitOf()).limit).toBe(3); // still cached
  await meter.invalidate({ workspaceId: ws.id });
  expect(await limitOf()).toMatchObject({ limit: 50, source: "override" });
  expect((await limitOf(owner.id)).limit).toBe(70);
  expect((await limitOf(uuidv7())).limit).toBe(50);
});

it("a user override of api.requests_per_day changes the limit, not the workspace's counter", async () => {
  const { db, owner, ws, meter } = await seed();
  await db.insert(entitlementOverrides).values({
    id: uuidv7(),
    scopeType: "user",
    scopeId: owner.id,
    featureKey: "api.requests_per_day",
    value: { kind: "limit", value: 1 },
    reason: "test",
    createdBy: owner.id,
  });
  const request = { workspaceId: ws.id, feature: "api.requests_per_day" as const, delta: 1 };
  expect(await meter.check({ ...request, userId: owner.id })).toEqual({
    ok: true,
    used: 1,
    limit: 1,
  });
  // Another member's request counts on the same counter, against that member's limit.
  expect(await meter.check(request)).toEqual({ ok: true, used: 2, limit: 10_000 });
  expect(await meter.check({ ...request, userId: owner.id })).toEqual({
    ok: false,
    used: 2,
    limit: 1,
  });
});

it("the 60 s alarm writes absolute values to usage_counters and clears itself when clean", async () => {
  const { db, ws, meter, boards } = await seed();
  const before = await clockOf(meterDo(ws.id));
  await meter.check({ ...boards, delta: 2 });
  await expectAlarm(meterDo(ws.id), 60_000, before);
  await runInDurableObject(meterDo(ws.id), (_i, s) => {
    s.storage.sql.exec(
      "INSERT INTO counters (feature_key, period_start, qty, dirty) VALUES ('api.requests_per_day', '2000-01-01', 5, 0)",
    );
  });
  expect(await runDurableObjectAlarm(meterDo(ws.id))).toBe(true);
  expect(await pgCounters(db, ws.id)).toEqual([
    {
      featureKey: "boards.max_per_workspace",
      period: "lifetime",
      periodStart: "1970-01-01",
      qty: 2,
    },
  ]);
  expect(await counters(ws.id)).toEqual([
    { feature_key: "boards.max_per_workspace", period_start: "1970-01-01", qty: 2, dirty: 0 },
  ]);
  expect(await alarmIn(meterDo(ws.id))).toBeNull();
  await meter.check({ ...boards, delta: 1 });
  expect(await meter.flush()).toEqual({ flushed: 1 });
  expect((await pgCounters(db, ws.id))[0]?.qty).toBe(3); // absolute, not 2 + 3
  expect(await meter.flush()).toEqual({ flushed: 0 });
});

it("a fresh meter seeds its counters from usage_counters", async () => {
  const { db, ws, meter, boards } = await seed();
  await db.insert(usageCounters).values({
    workspaceId: ws.id,
    featureKey: "boards.max_per_workspace",
    period: "lifetime",
    periodStart: "1970-01-01",
    qty: 3,
    updatedAt: new Date(),
  });
  expect(await meter.check({ ...boards, delta: 1 })).toEqual({ ok: false, used: 3, limit: 3 });
});

it("SELFHOST=1 selects the selfhost plan, or SELFHOST_PLAN when valid", async () => {
  const { ws } = await seed();
  const now = new Date();
  expect(
    (await loadEntitlementInputs({ ...env, SELFHOST: "1" }, { workspaceId: ws.id, now })).planId,
  ).toBe("selfhost");
  expect(
    (
      await loadEntitlementInputs(
        { ...env, SELFHOST: "1", SELFHOST_PLAN: "pro" },
        { workspaceId: ws.id, now },
      )
    ).planId,
  ).toBe("pro");
  expect((await loadEntitlementInputs(env, { workspaceId: ws.id, now })).planId).toBe("free");
});

it("Postgres down: serves the stale cache; with no cache the check fails and counts nothing (Review Focus 4)", async () => {
  const { ws, meter, boards } = await seed();
  await meter.getEntitlements({ workspaceId: ws.id });
  await runInDurableObject(meterDo(ws.id), (i, s) => {
    s.storage.sql.exec("UPDATE ent_cache SET fetched_at = 0 WHERE k = 'ws'");
    i.loader = async () => {
      throw new Error("connection refused");
    };
  });
  expect(await meter.check({ ...boards, delta: 1 })).toEqual({ ok: true, used: 1, limit: 3 });
  const cold = uuidv7();
  await runInDurableObject(meterDo(cold), (i) => {
    i.loader = async () => {
      throw new Error("connection refused");
    };
  });
  await expect(
    settled(
      workspaceMeterStub(env.WORKSPACE_METER, cold).check({
        workspaceId: cold,
        feature: "boards.max_per_workspace",
        delta: 1,
      }),
    ),
  ).rejects.toThrow(/UPSTREAM_FAILED/);
  expect(await counters(cold)).toEqual([]);
});

it("a check that lands during a flush stays dirty; a failed flush re-arms (Review Focus 4)", async () => {
  const { db, ws, meter, boards } = await seed();
  await meter.check({ ...boards, delta: 1 });
  await runInDurableObject(meterDo(ws.id), async (i) => {
    const write = i.writer;
    i.writer = async (...args) => {
      await i.check({ ...boards, delta: 1 });
      return write(...args);
    };
    expect(await i.flush()).toEqual({ flushed: 1 });
    i.writer = write;
  });
  expect(await counters(ws.id)).toEqual([
    { feature_key: "boards.max_per_workspace", period_start: "1970-01-01", qty: 2, dirty: 1 },
  ]);
  expect((await pgCounters(db, ws.id))[0]?.qty).toBe(1);
  await runInDurableObject(meterDo(ws.id), (i) => {
    i.writer = async () => {
      throw new Error("down");
    };
  });
  const before = await clockOf(meterDo(ws.id));
  await runDurableObjectAlarm(meterDo(ws.id));
  await expectAlarm(meterDo(ws.id), 60_000, before);
  expect((await counters(ws.id))[0]).toMatchObject({ qty: 2, dirty: 1 });
});

it("stats reports the meter and refuses a foreign workspace id", async () => {
  const { ws, meter, boards } = await seed();
  expect(await workspaceMeterStub(env.WORKSPACE_METER, "_health").stats()).toEqual({
    workspaceId: null,
    planId: null,
    counters: [],
    entitlementsFetchedAt: null,
    alarmAt: null,
  });
  await meter.check({ ...boards, delta: 1 });
  expect(await meter.stats()).toMatchObject({
    workspaceId: ws.id,
    planId: "free",
    counters: [
      { featureKey: "boards.max_per_workspace", periodStart: "1970-01-01", qty: 1, dirty: true },
    ],
    entitlementsFetchedAt: expect.any(Number),
    alarmAt: expect.any(Number),
  });
  await expect(
    settled(meter.check({ ...boards, workspaceId: uuidv7(), delta: 1 })),
  ).rejects.toThrow(/BAD_REQUEST/);
});

it("concurrent calls share one load; an invalidate() during a load keeps the old rows out of the cache", async () => {
  const { ws } = await seed();
  await runInDurableObject(meterDo(ws.id), async (i) => {
    const load = i.loader;
    const loads = vi.fn(load);
    i.loader = loads;
    const call = () => i.getEntitlements({ workspaceId: ws.id });
    await Promise.all([call(), call(), call()]);
    expect(loads).toHaveBeenCalledTimes(1);

    await i.invalidate({ workspaceId: ws.id });
    const during = call();
    await i.invalidate({ workspaceId: ws.id });
    await during;
    expect((await i.stats()).planId).toBeNull();
    await call();
    expect(loads).toHaveBeenCalledTimes(3);
    expect((await i.stats()).planId).toBe("free");
  });
});

it("a slow flush does not overwrite the values of a later one", async () => {
  const { db, ws, meter, boards } = await seed();
  await meter.check({ ...boards, delta: 1 });
  await runInDurableObject(meterDo(ws.id), async (i) => {
    const write = i.writer;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    i.writer = async (...args) => {
      i.writer = write;
      await held;
      return write(...args);
    };
    const slow = i.flush();
    await i.check({ ...boards, delta: 1 });
    const later = i.flush();
    // Long enough for the later flush to finish first if nothing holds it back.
    await Promise.race([later, scheduler.wait(300)]);
    release();
    expect(await Promise.all([slow, later])).toEqual([{ flushed: 1 }, { flushed: 1 }]);
  });
  expect((await pgCounters(db, ws.id))[0]?.qty).toBe(2);
  expect((await counters(ws.id))[0]).toMatchObject({ qty: 2, dirty: 0 });
});

it("the rollup's usage keys do not seed the meter", async () => {
  const { db, ws, meter } = await seed();
  await db.insert(usageCounters).values({
    workspaceId: ws.id,
    featureKey: "board.session",
    period: "lifetime",
    periodStart: "1970-01-01",
    qty: 9,
  });
  await meter.getEntitlements({ workspaceId: ws.id });
  expect(await counters(ws.id)).toEqual([]);
});
