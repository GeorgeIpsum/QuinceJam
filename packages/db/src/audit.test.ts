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
  recordAudit(db(), {
    workspaceId,
    actorType: "user",
    actorId,
    action: "board.create",
    targetType: "board",
    targetId: "b1",
    ...extra,
  });
const trail = (workspaceId: string) =>
  db().select().from(auditEvents).where(eq(auditEvents.workspaceId, workspaceId));

test("columns", async () => {
  expect(await describeTable(db(), "usage_counters")).toEqual({
    workspace_id: "uuid",
    feature_key: "text",
    period: "usage_period",
    period_start: "date",
    qty: "bigint",
    updated_at: T,
  });
  expect(await describeTable(db(), "audit_events")).toEqual({
    id: "uuid",
    workspace_id: "uuid",
    actor_type: "audit_actor_type",
    actor_id: "text",
    action: "text",
    target_type: "text",
    target_id: "text",
    ip: "inet?",
    user_agent: "text?",
    meta: "jsonb",
    created_at: T,
  });
  expect(await describeTable(db(), "job_state")).toEqual({
    key: "text",
    value: "jsonb",
    updated_at: T,
  });
  const [i] = await db().execute(
    sql`select pg_get_indexdef('audit_events_workspace_created_idx'::regclass) as d`,
  );
  expect(i?.d).toBe(
    "CREATE INDEX audit_events_workspace_created_idx ON public.audit_events USING btree (workspace_id, created_at DESC)",
  );
});

test("usage_counters: key is (workspace, feature, period, period_start); dates are YYYY-MM-DD strings", async () => {
  const { ws } = await tenant();
  const row = {
    workspaceId: ws.id,
    featureKey: "api.requests_per_day",
    period: "day",
    periodStart: "2026-12-25",
  } as const;
  const [inserted] = await db().insert(usageCounters).values(row).returning();
  expect(inserted).toMatchObject({ qty: 0, periodStart: "2026-12-25" });
  await expectPgError(db().insert(usageCounters).values(row), "23505");
  await db()
    .insert(usageCounters)
    .values({ ...row, period: "lifetime", periodStart: "1970-01-01", qty: 4 });
});

test("recordAudit writes one row with a UUIDv7 id and defaults", async () => {
  const { owner, ws } = await tenant();
  await audit(ws.id, owner.id, { ip: "203.0.113.7", userAgent: "vitest", meta: { title: "x" } });
  const [row] = await trail(ws.id);
  expect(row).toMatchObject({
    actorType: "user",
    actorId: owner.id,
    action: "board.create",
    targetType: "board",
    targetId: "b1",
    ip: "203.0.113.7",
    userAgent: "vitest",
    meta: { title: "x" },
  });
  expect(row?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  expect(row?.createdAt).toBeInstanceOf(Date);
  await recordAudit(db(), {
    workspaceId: ws.id,
    actorType: "system",
    actorId: "cron.nightly",
    action: "audit.export",
    targetType: "workspace",
    targetId: ws.id,
  });
  expect((await trail(ws.id)).map((r) => [r.actorId, r.ip, r.meta])).toContainEqual([
    "cron.nightly",
    null,
    {},
  ]);
});

test("recordAudit with an explicit id is idempotent on that id", async () => {
  const { owner, ws } = await tenant();
  const id = crypto.randomUUID(); // any UUID; a fixed literal would collide on a database that is not truncated
  expect(
    await audit(ws.id, owner.id, { id, createdAt: new Date("2026-12-25T10:00:00.000Z") }),
  ).toEqual({ inserted: true });
  expect(await audit(ws.id, owner.id, { id, action: "board.delete" })).toEqual({ inserted: false });
  expect((await trail(ws.id)).map((r) => [r.id, r.action, r.createdAt.toISOString()])).toEqual([
    [id, "board.create", "2026-12-25T10:00:00.000Z"],
  ]);
  expect(await audit(ws.id, owner.id)).toEqual({ inserted: true }); // no id: a fresh UUIDv7 every call
});

test("a malformed client IP keeps the audit row with ip NULL", async () => {
  const { owner, ws } = await tenant();
  for (const ip of ["unknown", "", "203.0.113.7, 10.0.0.1", "999.1.1.1"])
    await audit(ws.id, owner.id, { ip });
  await audit(ws.id, owner.id, { ip: "2001:db8::1" });
  expect((await trail(ws.id)).map((r) => r.ip).sort()).toEqual(
    ["2001:db8::1", null, null, null, null].sort(),
  );
});

test("recordAudit joins the caller's transaction; the trail outlives its workspace", async () => {
  const { owner, ws } = await tenant();
  await expect(
    db().transaction(async (tx) => {
      await recordAudit(tx, {
        workspaceId: ws.id,
        actorType: "user",
        actorId: owner.id,
        action: "board.delete",
        targetType: "board",
        targetId: "b1",
      });
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  expect(await trail(ws.id)).toEqual([]);
  await audit(ws.id, owner.id);
  await db().delete(workspace).where(eq(workspace.id, ws.id));
  expect(await trail(ws.id)).toHaveLength(1);
});

test("job_state holds the keys of index 5.2", async () => {
  const key = `test.${Date.now()}.usage.rollup.watermark`;
  await db()
    .insert(jobState)
    .values({ key, value: { lastId: 42 }, updatedAt: new Date() });
  expect((await db().select().from(jobState).where(eq(jobState.key, key)))[0]?.value).toEqual({
    lastId: 42,
  });
  await expectPgError(
    db().insert(jobState).values({ key, value: {}, updatedAt: new Date() }),
    "23505",
  );
});
