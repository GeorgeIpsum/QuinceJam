import { type FeatureKey, PLAN_DEFAULTS, type PlanId } from "@quincejam/entitlements";
import { and, eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { expect, test } from "vitest";
import { billingCustomers, planFeatures, plans, seedPlans, subscriptions } from "./index";
import { SEED_PLAN_FEATURES, SEED_PLANS } from "./seed";
import { describeTable, expectPgError, useTestDb } from "./test-helpers";
import { makeUser, makeWorkspace } from "./testing";

const db = useTestDb();
const T = "timestamptz";
const PLAN_ROWS = [
  ["free", "Free", 0, true, true],
  ["pro", "Pro", 10, false, true],
  ["team", "Team", 20, false, true],
  ["selfhost", "Self-hosted", 100, false, false],
];
const workspaceId = async (planId?: PlanId) =>
  (await makeWorkspace(db(), { ownerId: (await makeUser(db())).id, planId })).id;
const sub = (ws: string, status: (typeof subscriptions.$inferInsert)["status"]) =>
  db()
    .insert(subscriptions)
    .values({ id: uuidv7(), workspaceId: ws, planId: "pro", status })
    .returning();

test("columns", async () => {
  expect(await describeTable(db(), "plans")).toEqual({
    id: "text",
    name: "text",
    is_default: "boolean",
    is_public: "boolean",
    rank: "integer",
    created_at: T,
  });
  expect(await describeTable(db(), "plan_features")).toEqual({
    plan_id: "text",
    feature_key: "text",
    value: "jsonb",
  });
  expect(await describeTable(db(), "subscriptions")).toEqual({
    id: "uuid",
    workspace_id: "uuid",
    plan_id: "text",
    status: "subscription_status",
    provider: "billing_provider",
    provider_customer_id: "text?",
    provider_subscription_id: "text?",
    provider_price_id: "text?",
    current_period_start: `${T}?`,
    current_period_end: `${T}?`,
    cancel_at: `${T}?`,
    trial_end: `${T}?`,
    metadata: "jsonb",
    created_at: T,
    updated_at: T,
  });
  expect(await describeTable(db(), "entitlement_overrides")).toEqual({
    id: "uuid",
    scope_type: "scope_type",
    scope_id: "uuid",
    feature_key: "text",
    value: "jsonb",
    reason: "text",
    expires_at: `${T}?`,
    created_by: "uuid",
    created_at: T,
  });
  expect(await describeTable(db(), "billing_customers")).toEqual({
    scope_type: "scope_type",
    scope_id: "uuid",
    provider: "billing_provider",
    provider_customer_id: "text",
    created_at: T,
  });
  const [i] = await db().execute(
    sql`select pg_get_indexdef('entitlement_overrides_scope_idx'::regclass) as d`,
  );
  expect(i?.d).toBe(
    "CREATE INDEX entitlement_overrides_scope_idx ON public.entitlement_overrides USING btree (scope_type, scope_id)",
  );
});

test("generated seed data matches features.yaml", () => {
  expect(SEED_PLANS.map((p) => [p.id, p.name, p.rank, p.isDefault, p.isPublic])).toEqual(PLAN_ROWS);
  expect(SEED_PLAN_FEATURES).toHaveLength(60);
});

test("seedPlans loads 4 plans and 60 features, is idempotent, and restores edited values", async () => {
  await seedPlans(db());
  const [before] = await db().select().from(plans).where(eq(plans.id, "free"));
  const freeBoards = and(
    eq(planFeatures.planId, "free"),
    eq(planFeatures.featureKey, "boards.max_per_workspace"),
  );
  await db()
    .update(planFeatures)
    .set({ value: { kind: "limit", value: 999 } })
    .where(freeBoards);
  await seedPlans(db());
  const rows = await db().select().from(plans).orderBy(plans.rank);
  expect(rows.map((p) => [p.id, p.name, p.rank, p.isDefault, p.isPublic])).toEqual(PLAN_ROWS);
  expect(rows[0]?.createdAt).toEqual(before?.createdAt);
  const features = await db().select().from(planFeatures);
  expect(features).toHaveLength(60);
  for (const f of features)
    expect(f.value, `${f.planId}/${f.featureKey}`).toEqual(
      PLAN_DEFAULTS[f.planId as PlanId][f.featureKey as FeatureKey],
    );
  expect((await db().select().from(planFeatures).where(freeBoards))[0]?.value).toEqual({
    kind: "limit",
    value: 3,
  });
});

test.each(["active", "trialing", "past_due", "comped"] as const)(
  "one live subscription per workspace: %s blocks a second",
  async (status) => {
    const ws = await workspaceId();
    const [first] = await sub(ws, status);
    expect(first).toMatchObject({
      provider: "none",
      metadata: {},
      providerCustomerId: null,
      currentPeriodEnd: null,
    });
    await expectPgError(sub(ws, "active"), "23505");
  },
);

test("canceled and paused subscriptions do not count as live", async () => {
  const ws = await workspaceId();
  await sub(ws, "canceled");
  await sub(ws, "paused");
  await sub(ws, "canceled");
  await sub(ws, "active");
});

test("makeWorkspace with planId adds a comped subscription; unknown plans are rejected", async () => {
  const ws = await workspaceId("pro");
  expect(
    await db()
      .select({ planId: subscriptions.planId, status: subscriptions.status })
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, ws)),
  ).toEqual([{ planId: "pro", status: "comped" }]);
  await expectPgError(
    db()
      .insert(subscriptions)
      .values({ id: uuidv7(), workspaceId: await workspaceId(), planId: "gold", status: "active" }),
    "23503",
  );
});

test("billing_customers primary key is (scope_type, scope_id, provider)", async () => {
  const row = {
    scopeType: "workspace",
    scopeId: await workspaceId(),
    provider: "stripe",
    providerCustomerId: "cus_1",
  } as const;
  await db().insert(billingCustomers).values(row);
  await expectPgError(db().insert(billingCustomers).values(row), "23505");
  await db()
    .insert(billingCustomers)
    .values({ ...row, provider: "polar" });
});
