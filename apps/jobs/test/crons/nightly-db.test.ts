import { boardAcl, recordUsage, session, usageEvents, user } from "@quincejam/db";
import { makeBoard, makeUser } from "@quincejam/db/testing";
import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  ANON_PURGE_BATCH,
  ANON_PURGE_MAX_BATCHES,
  ANON_STALE_DAYS,
  purgeAnonymousUsers,
} from "../../src/crons/anonymous-purge";
import { NIGHTLY_STEPS } from "../../src/crons/index";
import { missingHorizonPartition, runPartitionMaintenance } from "../../src/crons/partitions";
import { type Harness, harness, NOW, seedWorkspace } from "../helpers";

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.close());

const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
const addSession = (userId: string, expiresAt: Date) =>
  h.db.insert(session).values({
    id: uuidv7(),
    userId,
    token: uuidv7(),
    expiresAt,
    createdAt: daysAgo(40),
    updatedAt: daysAgo(40),
  });
const exists = (id: string) =>
  h.db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.id, id))
    .then((r) => r.length === 1);

it("purges only stale anonymous users and keeps their usage events", async () => {
  const { workspaceId, boardId, userId: ownerId } = await seedWorkspace(h.db);
  const stale = await makeUser(h.db, { isAnonymous: true, createdAt: daysAgo(31) });
  const live = await makeUser(h.db, { isAnonymous: true, createdAt: daysAgo(31) });
  const young = await makeUser(h.db, { isAnonymous: true, createdAt: daysAgo(29) });
  const author = await makeUser(h.db, { isAnonymous: true, createdAt: daysAgo(31) });
  const granter = await makeUser(h.db, { isAnonymous: true, createdAt: daysAgo(31) });
  const regular = await makeUser(h.db, { isAnonymous: false, createdAt: daysAgo(400) });
  await addSession(stale.id, daysAgo(1));
  await addSession(live.id, new Date(NOW.getTime() + 60_000));
  await makeBoard(h.db, { workspaceId, createdBy: author.id });
  await h.db.insert(boardAcl).values({
    boardId,
    principalType: "user",
    principalId: stale.id,
    role: "viewer",
    grantedBy: ownerId,
  });
  // A grant made by an anonymous user: the row belongs to a board that lives on.
  await h.db.insert(boardAcl).values({
    boardId,
    principalType: "user",
    principalId: regular.id,
    role: "viewer",
    grantedBy: granter.id,
  });
  await recordUsage(h.db, {
    workspaceId,
    featureKey: "board.session",
    qty: 1,
    idempotencyKey: "anon-1",
    userId: stale.id,
  });

  expect(await purgeAnonymousUsers(h.deps)).toEqual({ purged: 1 });
  expect(
    await Promise.all([stale, live, young, author, granter, regular].map((u) => exists(u.id))),
  ).toEqual([false, true, true, true, true, true]);
  expect(await h.db.select().from(session).where(eq(session.userId, stale.id))).toEqual([]);
  expect(await h.db.select().from(boardAcl).where(eq(boardAcl.principalId, stale.id))).toEqual([]);
  expect(await h.db.select().from(boardAcl).where(eq(boardAcl.grantedBy, granter.id))).toHaveLength(
    1,
  );
  const [event] = await h.db
    .select()
    .from(usageEvents)
    .where(eq(usageEvents.idempotencyKey, "anon-1"));
  expect(event).toMatchObject({ userId: null, qty: 1 });
  expect(await purgeAnonymousUsers(h.deps)).toEqual({ purged: 0 });
  expect([ANON_STALE_DAYS, ANON_PURGE_BATCH, ANON_PURGE_MAX_BATCHES]).toEqual([30, 500, 10]);
});

it("partition maintenance runs through postgres.js and today's events land in a real partition", async () => {
  await expect(runPartitionMaintenance(h.deps)).resolves.toBeUndefined();
  const { workspaceId } = await seedWorkspace(h.db);
  await recordUsage(h.db, {
    workspaceId,
    featureKey: "board.session",
    qty: 1,
    idempotencyKey: "p-1",
  });
  const [row] = await h.db.execute(
    sql`select tableoid::regclass::text as part from usage_events where idempotency_key = 'p-1'`,
  );
  expect(row?.part).not.toMatch(/default/);
  const [cfg] = await h.db.execute(
    sql`select count(*)::int as n from partman.part_config where parent_table = 'public.usage_events'`,
  );
  expect(cfg?.n).toBe(1);
});

it("reports the partition at the premake horizon when it is missing", async () => {
  await runPartitionMaintenance(h.deps);
  expect(await missingHorizonPartition(h.db)).toBeNull();
  expect(h.lines.filter((line) => line.msg === "partitions.behind")).toEqual([]);

  // Four months (the premake of migration 0006) after the current month of the real clock, which
  // is the clock pg_partman premakes from.
  const today = new Date();
  const horizon = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 4, 1));
  const expected = `usage_events_p${horizon.toISOString().slice(0, 10).replaceAll("-", "")}`;

  const rolledBack = new Error("roll back");
  let seen: string | null | undefined;
  await expect(
    h.db.transaction(async (tx) => {
      await tx.execute(sql`drop table ${sql.identifier(expected)}`);
      seen = await missingHorizonPartition(tx);
      throw rolledBack;
    }),
  ).rejects.toBe(rolledBack);
  expect(seen).toBe(expected);
  expect(await missingHorizonPartition(h.db)).toBeNull();
});

it("the nightly cron runs its five steps in order, the unbounded one last", () => {
  expect(NIGHTLY_STEPS.map((s) => s.name)).toEqual([
    "partition_maintenance",
    "audit_export",
    "dlq_drain",
    "anonymous_purge",
    "snapshot_gc",
  ]);
});
