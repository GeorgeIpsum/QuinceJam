import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { expect, test, vi } from "vitest";
import {
  boardAcl,
  boards,
  boardVersions,
  recordAudit,
  recordUsage,
  usageCounters,
  webhookDeliveries,
  withWorkspace,
} from "./index";
import { blobKeys } from "./keys";
import { expectPgError, useTestDb } from "./test-helpers";
import {
  makeApiKey,
  makeBoard,
  makeShareLink,
  makeUser,
  makeWebhook,
  makeWorkspace,
} from "./testing";

const db = useTestDb({ max: 1 }); // a single connection, so reuse after a transaction is observable
const RLS_TABLES = [
  "api_keys",
  "audit_events",
  "board_acl",
  "board_versions",
  "boards",
  "share_links",
  "usage_counters",
  "webhook_deliveries",
  "webhooks",
];
const count = async (
  tx: { execute: (q: ReturnType<typeof sql>) => PromiseLike<unknown> },
  table: string,
) =>
  (
    (await tx.execute(sql`select count(*)::int as n from ${sql.identifier(table)}`)) as {
      n: number;
    }[]
  )[0]?.n;

async function tenant() {
  const owner = await makeUser(db());
  const ws = await makeWorkspace(db(), { ownerId: owner.id });
  const board = await makeBoard(db(), { workspaceId: ws.id, createdBy: owner.id });
  await db().insert(boardAcl).values({
    boardId: board.id,
    principalType: "user",
    principalId: owner.id,
    role: "owner",
    grantedBy: owner.id,
  });
  await makeShareLink(db(), { boardId: board.id, createdBy: owner.id });
  await db()
    .insert(boardVersions)
    .values({
      id: uuidv7(),
      boardId: board.id,
      label: "v1",
      frontiers: [],
      snapshotKey: blobKeys.boardVersion(board.id, "v1"),
      authorId: owner.id,
    });
  await makeApiKey(db(), { workspaceId: ws.id, userId: owner.id });
  const hook = await makeWebhook(db(), { workspaceId: ws.id });
  await db()
    .insert(webhookDeliveries)
    .values({ id: uuidv7(), webhookId: hook.row.id, eventType: "ping", payload: {} });
  await db().insert(usageCounters).values({
    workspaceId: ws.id,
    featureKey: "webhooks.max",
    period: "lifetime",
    periodStart: "1970-01-01",
    qty: 1,
  });
  await recordAudit(db(), {
    workspaceId: ws.id,
    actorType: "user",
    actorId: owner.id,
    action: "board.create",
    targetType: "board",
    targetId: board.id,
  });
  return { owner, ws, board };
}

test("exactly the nine contract tables have row-level security", async () => {
  const [row] = await db().execute(
    sql`select string_agg(tablename, ',' order by tablename) as t from pg_tables where schemaname = 'public' and rowsecurity`,
  );
  expect(row?.t).toBe(RLS_TABLES.join(","));
});

test("app_user holds SELECT, INSERT, UPDATE, DELETE on every table, including ones created later", async () => {
  const [row] = await db().execute(sql`
    select count(*)::int as tables, bool_and(has_table_privilege('app_user', c.oid, p)) as ok
    from pg_class c join pg_namespace n on n.oid = c.relnamespace, unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p
    where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition`);
  expect(row).toEqual({ tables: 24 * 4, ok: true });
  let later: unknown;
  await db()
    .transaction(async (tx) => {
      await tx.execute(sql`create table later_table (id int)`);
      later = (
        await tx.execute(
          sql`select has_table_privilege('app_user', 'public.later_table', 'DELETE') as ok`,
        )
      )[0]?.ok;
      tx.rollback(); // throws; nothing of later_table survives
    })
    .catch(() => undefined);
  expect(later).toBe(true);
});

test("inside withWorkspace each RLS table shows only that workspace; other tables are unrestricted", async () => {
  const a = await tenant();
  await tenant();
  await withWorkspace(db(), { workspaceId: a.ws.id, userId: a.owner.id }, async (tx) => {
    for (const table of RLS_TABLES) expect(await count(tx, table), table).toBe(1);
    expect((await tx.select({ id: boards.id }).from(boards))[0]?.id).toBe(a.board.id);
    expect(await count(tx, "member")).toBeGreaterThanOrEqual(2);
    const [ctx] = await tx.execute(
      sql`select current_user as role, current_setting('app.workspace_id') as ws, current_setting('app.user_id') as uid`,
    );
    expect(ctx).toEqual({ role: "app_user", ws: a.ws.id, uid: a.owner.id });
  });
  for (const table of RLS_TABLES) expect(await count(db(), table), table).toBeGreaterThanOrEqual(2);
});

test("writes to another workspace are rejected or touch nothing", async () => {
  const a = await tenant();
  const b = await tenant();
  const inA = <T>(fn: Parameters<typeof withWorkspace<T>>[2]) =>
    withWorkspace(db(), { workspaceId: a.ws.id }, fn);
  await expectPgError(
    inA((tx) =>
      tx.insert(boards).values({
        id: uuidv7(),
        workspaceId: b.ws.id,
        title: "x",
        slug: "x",
        createdBy: a.owner.id,
      }),
    ),
    "42501",
  );
  await expectPgError(
    inA((tx) =>
      tx.insert(boardAcl).values({
        boardId: b.board.id,
        principalType: "user",
        principalId: a.owner.id,
        role: "owner",
        grantedBy: a.owner.id,
      }),
    ),
    "42501",
  );
  expect(
    await inA((tx) =>
      tx.update(boards).set({ title: "hacked" }).where(eq(boards.id, b.board.id)).returning(),
    ),
  ).toEqual([]);
  expect(await inA((tx) => tx.delete(boards).where(eq(boards.id, b.board.id)).returning())).toEqual(
    [],
  );
  expect((await db().select().from(boards).where(eq(boards.id, b.board.id)))[0]?.title).toBe(
    "Board",
  );
  expect(
    (await inA((tx) => makeBoard(tx, { workspaceId: a.ws.id, createdBy: a.owner.id }))).workspaceId,
  ).toBe(a.ws.id);
  expect(
    await inA((tx) =>
      recordUsage(tx, {
        workspaceId: a.ws.id,
        featureKey: "board.session",
        qty: 1,
        idempotencyKey: uuidv7(),
      }),
    ),
  ).toEqual({ inserted: true });
});

test("the role and settings end with the transaction; an error rolls back", async () => {
  const a = await tenant();
  await expect(
    withWorkspace(db(), { workspaceId: a.ws.id }, async (tx) => {
      await makeBoard(tx, { workspaceId: a.ws.id, createdBy: a.owner.id, title: "doomed" });
      throw new Error("boom");
    }),
  ).rejects.toThrow("boom");
  expect(await db().select().from(boards).where(eq(boards.title, "doomed"))).toEqual([]);
  const [after] = await db().execute(
    sql`select current_user as role, current_setting('app.workspace_id', true) as ws`,
  );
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
