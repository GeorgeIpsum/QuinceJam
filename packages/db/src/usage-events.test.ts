import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { expect, test, vi } from "vitest";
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
/** The last instant sure to have a partition: 0006 premakes 4 months, the 4th maybe a day late. */
const lastStorable = (now: number) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 4, 1) - 1;
};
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

test("an event past the premade partitions is stored once, at the last instant that has one", async () => {
  const claimed = new Date(Date.now() + 240 * 86_400_000);
  const future = event({ occurredAt: claimed, meta: { jti: "j2" } });
  const before = Date.now();
  // Raced on purpose: the unique key, not the lookup, is what holds within a month.
  const results = await Promise.all([1, 2, 3, 4].map(() => recordUsage(db(), future)));
  expect(results.filter((r) => r.inserted)).toHaveLength(1);
  expect(await recordUsage(db(), future)).toEqual({ inserted: false });
  const rows = await db()
    .select()
    .from(usageEvents)
    .where(eq(usageEvents.idempotencyKey, future.idempotencyKey));
  expect(rows).toHaveLength(1);
  expect([lastStorable(before), lastStorable(Date.now())]).toContain(rows[0]?.occurredAt.getTime());
  expect(rows[0]?.meta).toEqual({ jti: "j2", claimedOccurredAt: claimed.toISOString() });
  expect(await partitionOf(future.idempotencyKey)).toMatch(/^usage_events_p\d{8}$/);
});

test("the last instant with a partition is stored as sent, the next one is moved back to it", async () => {
  vi.setSystemTime(new Date()); // held still, so the month cannot change between the two calls
  try {
    const last = lastStorable(Date.now());
    const inside = event({ occurredAt: new Date(last) });
    const outside = event({ occurredAt: new Date(last + 1) });
    await recordUsage(db(), inside);
    await recordUsage(db(), outside);
    const stored = async (key: string) =>
      (await db().select().from(usageEvents).where(eq(usageEvents.idempotencyKey, key))).map(
        ({ occurredAt, meta }) => ({ at: occurredAt.getTime(), meta }),
      );
    expect(await stored(inside.idempotencyKey)).toEqual([{ at: last, meta: {} }]);
    expect(await stored(outside.idempotencyKey)).toEqual([
      { at: last, meta: { claimedOccurredAt: new Date(last + 1).toISOString() } },
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test("an event past the premade partitions that is retried in a later month is not stored twice", async () => {
  const future = event({ occurredAt: new Date(Date.now() + 240 * 86_400_000) });
  expect(await recordUsage(db(), future)).toEqual({ inserted: true });
  const now = new Date();
  vi.setSystemTime(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 12));
  try {
    expect(await recordUsage(db(), future)).toEqual({ inserted: false });
  } finally {
    vi.useRealTimers();
  }
  expect(
    await db()
      .select({ id: usageEvents.id })
      .from(usageEvents)
      .where(eq(usageEvents.idempotencyKey, future.idempotencyKey)),
  ).toHaveLength(1);
  expect(await partitionOf(future.idempotencyKey)).toMatch(/^usage_events_p\d{8}$/);
});

test.each([1, 3])(
  "an event moved back from the horizon month is not stored again when retried %i month(s) later",
  async (monthsLater) => {
    const start = new Date();
    vi.setSystemTime(start); // held still, so the first call's horizon is known
    try {
      const month = (ahead: number, day: number, hour = 0) =>
        Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + ahead, day, hour);
      // In the horizon month now, before the horizon once the month has turned: the retry is not moved.
      const claimed = new Date(month(4, 15));
      const e = event({ occurredAt: claimed });
      expect(await recordUsage(db(), e)).toEqual({ inserted: true });
      vi.setSystemTime(month(monthsLater, 1, 1));
      expect(await recordUsage(db(), e)).toEqual({ inserted: false });
      const rows = await db()
        .select({ occurredAt: usageEvents.occurredAt, meta: usageEvents.meta })
        .from(usageEvents)
        .where(eq(usageEvents.idempotencyKey, e.idempotencyKey));
      expect(rows).toEqual([
        {
          occurredAt: new Date(lastStorable(start.getTime())),
          meta: { claimedOccurredAt: claimed.toISOString() },
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  },
);

test("an event past the premade partitions does not stop maintenance creating its month", async () => {
  const own = await createTestDatabase(); // premake is changed below
  try {
    const claimed = new Date(Date.now() + 240 * 86_400_000);
    expect(await recordUsage(own.db, event({ occurredAt: claimed }))).toEqual({ inserted: true });
    expect(
      await own.db.execute(sql`select 1 from only usage_events_default where occurred_at > now()`),
    ).toHaveLength(0);

    // A larger premake stands in for the months passing.
    await own.db.execute(sql`update partman.part_config set premake = 10`);
    await own.db.execute(sql`call partman.run_maintenance_proc()`);
    const month = `usage_events_p${claimed.toISOString().slice(0, 7).replace("-", "")}01`;
    expect(
      await own.db.execute(sql`select 1 from pg_inherits
        where inhparent = 'public.usage_events'::regclass and inhrelid::regclass::text = ${month}`),
    ).toHaveLength(1);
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
