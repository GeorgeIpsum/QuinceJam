import {
  createDb,
  entitlementOverrides,
  planFeatures,
  plans,
  subscriptions,
  usageCounters,
  withWorkspace,
} from "@quincejam/db";
import {
  FEATURE_KEYS,
  type FeatureKey,
  type FeatureValue,
  type OverrideInput,
  PLAN_IDS,
  type PlanId,
  selectPlanId,
} from "@quincejam/entitlements";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { LIFETIME_PERIOD_START } from "../constants";
import type { RtEnv } from "../env";
import { periodStart } from "./period";

export interface EntitlementInputs {
  planId: PlanId;
  features: Partial<Record<FeatureKey, FeatureValue>>;
  overrides: OverrideInput[];
  /** usage_counters rows for today's day key and the lifetime key, for seeding a meter that has no row yet. */
  counters: { featureKey: string; periodStart: string; qty: number }[];
}

export interface CounterRow {
  featureKey: string;
  period: "day" | "month" | "lifetime";
  periodStart: string;
  qty: number;
}

export async function loadEntitlementInputs(
  env: RtEnv,
  input: { workspaceId: string; userId?: string; now: Date },
): Promise<EntitlementInputs> {
  const { workspaceId, userId, now } = input;
  const today = periodStart("day", now);
  const { db, close } = createDb(env, "nocache");
  try {
    const [[subscription], [defaultPlan]] = await Promise.all([
      db
        .select({ planId: subscriptions.planId, status: subscriptions.status })
        .from(subscriptions)
        .where(
          and(
            eq(subscriptions.workspaceId, workspaceId),
            // A partial unique index allows one row with these statuses per workspace.
            inArray(subscriptions.status, ["active", "trialing", "past_due", "comped"]),
          ),
        ),
      db.select({ id: plans.id }).from(plans).where(eq(plans.isDefault, true)),
    ]);
    const defaultPlanId = PLAN_IDS.find((id) => id === defaultPlan?.id);
    if (!defaultPlanId) throw new Error("The plans table has no known default plan");
    const planId = selectPlanId({
      selfhost: env.SELFHOST === "1",
      selfhostPlan: env.SELFHOST_PLAN,
      subscription,
      defaultPlanId,
    });

    const inScope = (scopeType: "workspace" | "user", scopeId: string) =>
      and(eq(entitlementOverrides.scopeType, scopeType), eq(entitlementOverrides.scopeId, scopeId));
    const [features, overrides, counters] = await Promise.all([
      db
        .select({ key: planFeatures.featureKey, value: planFeatures.value })
        .from(planFeatures)
        .where(eq(planFeatures.planId, planId)),
      db
        .select({
          scopeType: entitlementOverrides.scopeType,
          featureKey: entitlementOverrides.featureKey,
          value: entitlementOverrides.value,
          expiresAt: entitlementOverrides.expiresAt,
          createdAt: entitlementOverrides.createdAt,
        })
        .from(entitlementOverrides)
        .where(
          or(
            inScope("workspace", workspaceId),
            userId === undefined ? undefined : inScope("user", userId),
          ),
        ),
      withWorkspace(db, { workspaceId }, (tx) =>
        tx
          .select({
            featureKey: usageCounters.featureKey,
            periodStart: usageCounters.periodStart,
            qty: usageCounters.qty,
          })
          .from(usageCounters)
          .where(
            and(
              eq(usageCounters.workspaceId, workspaceId),
              // The table also holds the rollup of USAGE_KEYS, which no meter counts.
              inArray(usageCounters.featureKey, [...FEATURE_KEYS]),
              or(
                and(eq(usageCounters.period, "day"), eq(usageCounters.periodStart, today)),
                and(
                  eq(usageCounters.period, "lifetime"),
                  eq(usageCounters.periodStart, LIFETIME_PERIOD_START),
                ),
              ),
            ),
          ),
      ),
    ]);
    return {
      planId,
      features: Object.fromEntries(features.map(({ key, value }) => [key, value])),
      overrides,
      counters,
    };
  } finally {
    await close();
  }
}

/** Upserts absolute values on (workspace_id, feature_key, period, period_start) inside withWorkspace. */
export async function writeUsageCounters(
  env: RtEnv,
  workspaceId: string,
  rows: CounterRow[],
  now: Date,
): Promise<void> {
  const { db, close } = createDb(env, "nocache");
  try {
    await withWorkspace(db, { workspaceId }, (tx) =>
      tx
        .insert(usageCounters)
        .values(rows.map((row) => ({ ...row, workspaceId, updatedAt: now })))
        .onConflictDoUpdate({
          target: [
            usageCounters.workspaceId,
            usageCounters.featureKey,
            usageCounters.period,
            usageCounters.periodStart,
          ],
          set: { qty: sql`excluded.qty`, updatedAt: sql`excluded.updated_at` },
        }),
    );
  } finally {
    await close();
  }
}
