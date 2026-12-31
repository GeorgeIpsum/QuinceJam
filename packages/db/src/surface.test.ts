import { readFileSync } from "node:fs";
import { is, sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { expect, test } from "vitest";
import * as api from "./index";
import * as schemaModule from "./schema";
import { describeTable, normalizeType, useTestDb } from "./test-helpers";
import * as testing from "./testing";

const db = useTestDb();
const TABLES = [
  "user",
  "session",
  "account",
  "verification",
  "passkey",
  "workspace",
  "member",
  "invitation",
  "boards",
  "boardAcl",
  "shareLinks",
  "boardVersions",
  "apiKeys",
  "webhooks",
  "webhookDeliveries",
  "plans",
  "planFeatures",
  "subscriptions",
  "entitlementOverrides",
  "billingCustomers",
  "usageEvents",
  "usageCounters",
  "auditEvents",
  "jobState",
];
const ENUMS = [
  "boardVisibility",
  "roomMode",
  "aclPrincipalType",
  "boardRole",
  "shareLinkRole",
  "webhookDeliveryStatus",
  "subscriptionStatus",
  "billingProvider",
  "scopeType",
  "usagePeriod",
  "auditActorType",
];
const FUNCTIONS = [
  "createDb",
  "createDbFromUrl",
  "withWorkspace",
  "recordUsage",
  "recordAudit",
  "seedPlans",
];

test("export surfaces are exactly the contract's", () => {
  expect(Object.keys(schemaModule).sort()).toEqual([...TABLES, ...ENUMS, "appUser"].sort());
  expect(Object.keys(api).sort()).toEqual(
    [...TABLES, ...ENUMS, "appUser", "schema", "authSchema", ...FUNCTIONS].sort(),
  );
  expect(Object.keys(testing).sort()).toEqual([
    "createTestDatabase",
    "makeApiKey",
    "makeBoard",
    "makeMember",
    "makeShareLink",
    "makeUser",
    "makeWebhook",
    "makeWorkspace",
    "truncateAll",
  ]);
});

test("every Drizzle table matches the migrated database, column for column", async () => {
  const tables = Object.values<unknown>(schemaModule).filter((v): v is PgTable => is(v, PgTable));
  expect(tables).toHaveLength(24);
  for (const table of tables) {
    const config = getTableConfig(table);
    const declared = Object.fromEntries(
      config.columns.map((c) => [c.name, normalizeType(c.getSQLType()) + (c.notNull ? "" : "?")]),
    );
    expect(declared, config.name).toEqual(await describeTable(db(), config.name));
  }
  const [row] =
    await db().execute(sql`select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace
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
    await api.recordUsage(scratch.db, {
      workspaceId: ws.id,
      featureKey: "board.session",
      qty: 1,
      idempotencyKey: "k1",
    });
    await testing.truncateAll(scratch.db);
    const n = async (table: string) =>
      (
        (
          await scratch.db.execute(sql`select count(*)::int as n from ${sql.identifier(table)}`)
        )[0] as { n: number }
      ).n;
    for (const t of ["user", "workspace", "member", "boards", "subscriptions", "usage_events"])
      expect(await n(t), t).toBe(0);
    expect([await n("plans"), await n("plan_features")]).toEqual([4, 60]);
    await api.recordUsage(scratch.db, {
      workspaceId: ws.id,
      featureKey: "board.session",
      qty: 1,
      idempotencyKey: "k2",
    });
    expect((await scratch.db.select().from(api.usageEvents))[0]?.id).toBe(1);
  } finally {
    await scratch.drop();
  }
});
