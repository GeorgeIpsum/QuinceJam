import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { expect, test } from "vitest";
import { recordUsage, usageEvents } from "./index";
import { describeTable, useTestDb } from "./test-helpers";
import { createTestDatabase } from "./testing";

const db = useTestDb();
const T = "timestamptz";
const one = async (q: ReturnType<typeof sql>) =>
  (await db().execute(q))[0] as Record<string, unknown>;
const partitionOf = async (key: string) =>
  (
    await one(
      sql`select tableoid::regclass::text as p from usage_events where idempotency_key = ${key}`,
    )
  ).p;
const event = (extra: Partial<Parameters<typeof recordUsage>[1]> = {}) =>
  ({
    workspaceId: uuidv7(),
    featureKey: "board.session",
    qty: 1,
    idempotencyKey: uuidv7(),
    ...extra,
  }) as const;

test("columns, partition key and keys that include the partition column", async () => {
  expect(await describeTable(db(), "usage_events")).toEqual({
    id: "bigint",
    workspace_id: "uuid",
    user_id: "uuid?",
    board_id: "uuid?",
    feature_key: "text",
    qty: "bigint",
    occurred_at: T,
    idempotency_key: "text",
    meta: "jsonb",
  });
  expect((await one(sql`select pg_get_partkeydef('public.usage_events'::regclass) as k`)).k).toBe(
    "RANGE (occurred_at)",
  );
  expect(
    (
      await one(sql`select string_agg(conname || '=' || pg_get_constraintdef(oid), '; ' order by conname) as c
    from pg_constraint where conrelid = 'public.usage_events'::regclass and contype in ('p', 'u')`)
    ).c,
  ).toBe(
    "usage_events_idempotency_key=UNIQUE (idempotency_key, occurred_at); usage_events_pkey=PRIMARY KEY (id, occurred_at)",
  );
});

test("pg_partman manages monthly partitions, 4 ahead, with a default partition", async () => {
  expect(
    await one(sql`select control, premake, partition_type, partition_interval::interval = interval '1 month' as monthly
    from partman.part_config where parent_table = 'public.usage_events'`),
  ).toEqual({ control: "occurred_at", premake: 4, partition_type: "range", monthly: true });
  expect(
    (
      await one(
        sql`select count(*)::int as n from pg_inherits where inhparent = 'public.usage_events'::regclass`,
      )
    ).n,
  ).toBeGreaterThanOrEqual(6);
  await db().execute(sql`call partman.run_maintenance_proc()`); // the nightly cron's call
});

test("maintenance keeps creating partitions while the ledger is empty", async () => {
  const own = await createTestDatabase(); // the shared database has events from other tests
  try {
    const partitions = async () =>
      (
        await own.db.execute<{ name: string }>(sql`select inhrelid::regclass::text as name
          from pg_inherits where inhparent = 'public.usage_events'::regclass order by name desc`)
      ).map((r) => r.name);
    const before = await partitions();
    const furthest = before.find((name) => /^usage_events_p\d{8}$/.test(name)) ?? "";
    expect(furthest).not.toBe("");
    // One premade month short of the target, as when a month passes without usage.
    await own.db.execute(sql`drop table ${sql.identifier(furthest)}`);
    expect(await partitions()).not.toContain(furthest);
    await own.db.execute(sql`call partman.run_maintenance_proc()`);
    // Not an exact list: late in a month pg_partman also creates one month more.
    expect(await partitions()).toEqual(expect.arrayContaining(before));
    expect(await own.db.select().from(usageEvents)).toEqual([]);
  } finally {
    await own.drop();
  }
});

test("recordUsage is idempotent on (idempotencyKey, occurredAt) and stores every field", async () => {
  const e = event({
    userId: uuidv7(),
    boardId: uuidv7(),
    occurredAt: new Date(),
    meta: { jti: "j1" },
  });
  expect(await recordUsage(db(), e)).toEqual({ inserted: true });
  expect(await recordUsage(db(), e)).toEqual({ inserted: false });
  const rows = await db()
    .select()
    .from(usageEvents)
    .where(eq(usageEvents.idempotencyKey, e.idempotencyKey));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    workspaceId: e.workspaceId,
    userId: e.userId,
    boardId: e.boardId,
    featureKey: "board.session",
    qty: 1,
    occurredAt: e.occurredAt,
    meta: { jti: "j1" },
  });
  expect(await partitionOf(e.idempotencyKey)).toMatch(/^usage_events_p\d{8}$/);
});

test("defaults: occurredAt is now, ids grow, events three months ahead have a partition", async () => {
  const a = event();
  const b = event({ occurredAt: new Date(Date.now() + 90 * 86_400_000) });
  await recordUsage(db(), a);
  await recordUsage(db(), b);
  const [ra] = await db()
    .select()
    .from(usageEvents)
    .where(eq(usageEvents.idempotencyKey, a.idempotencyKey));
  const [rb] = await db()
    .select()
    .from(usageEvents)
    .where(eq(usageEvents.idempotencyKey, b.idempotencyKey));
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

test("a far-future event is stored once, blocks maintenance, and can be moved out with its id kept", async () => {
  const own = await createTestDatabase(); // the event would block maintenance for the other tests
  try {
    const held = sql`from only usage_events_default where occurred_at > now()`;
    const heldCount = async () =>
      (await own.db.execute<{ n: number }>(sql`select count(*)::int as n ${held}`))[0]?.n;
    const stored = async () =>
      (
        await own.db.execute<{ id: string; p: string }>(
          sql`select id::text as id, tableoid::regclass::text as p from usage_events`,
        )
      ).map(({ id, p }) => ({ id, p }));
    const future = event({ occurredAt: new Date(Date.now() + 240 * 86_400_000) });
    expect(await recordUsage(own.db, future)).toEqual({ inserted: true });
    expect(await recordUsage(own.db, future)).toEqual({ inserted: false });
    const before = await stored();
    expect(before).toEqual([{ id: expect.any(String), p: "usage_events_default" }]);

    // A larger premake stands in for the months passing. The call succeeds, but the row stays put.
    await own.db.execute(sql`update partman.part_config set premake = 10`);
    await own.db.execute(sql`call partman.run_maintenance_proc()`);
    expect(await stored()).toEqual(before);
    expect(await heldCount()).toBe(1);

    // partman.partition_data_proc cannot do this: id is GENERATED ALWAYS, and a new id would make
    // a reader that tracks the last id count the event twice.
    await own.db.transaction(async (tx) => {
      await tx.execute(sql`create temp table held on commit drop as select * ${held}`);
      await tx.execute(sql`delete ${held}`);
      await tx.execute(sql`select partman.run_maintenance('public.usage_events')`);
      await tx.execute(sql`insert into usage_events overriding system value select * from held`);
    });
    expect(await stored()).toEqual([
      { id: before[0]?.id, p: expect.stringMatching(/^usage_events_p\d{8}$/) },
    ]);
    expect(await heldCount()).toBe(0);
    expect(await recordUsage(own.db, future)).toEqual({ inserted: false });
  } finally {
    await own.drop();
  }
});

test("only usage keys and whole quantities are accepted", async () => {
  const bad = event({ featureKey: "boards.max_per_workspace" as never });
  await expect(recordUsage(db(), bad)).rejects.toThrow(RangeError);
  await expect(recordUsage(db(), event({ qty: 1.5 }))).rejects.toThrow(RangeError);
  expect(
    await db().select().from(usageEvents).where(eq(usageEvents.idempotencyKey, bad.idempotencyKey)),
  ).toEqual([]);
});
