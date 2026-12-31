import { plans, subscriptions } from "@quincejam/db";
import { type PlanId, selectPlanId } from "@quincejam/entitlements";
import { and, eq, inArray } from "drizzle-orm";
import type { Context } from "hono";
import type { AppEnv } from "../app-env";

/** The plan of each workspace. */
export async function planIds(
  c: Context<AppEnv>,
  workspaceIds: string[],
): Promise<Map<string, PlanId>> {
  if (workspaceIds.length === 0) return new Map();
  const [live, [defaultPlan]] = await Promise.all([
    c.var
      .db("nocache")
      .select({
        workspaceId: subscriptions.workspaceId,
        planId: subscriptions.planId,
        status: subscriptions.status,
      })
      .from(subscriptions)
      .where(
        and(
          inArray(subscriptions.workspaceId, workspaceIds),
          // A unique index allows one live subscription per workspace; the others are history.
          inArray(subscriptions.status, ["active", "trialing", "past_due", "comped"]),
        ),
      ),
    c.var.db("cached").select({ id: plans.id }).from(plans).where(eq(plans.isDefault, true)),
  ]);
  if (!defaultPlan) throw new Error("No default plan: the plan tables are not seeded");

  const byWorkspace = new Map(live.map((subscription) => [subscription.workspaceId, subscription]));
  return new Map(
    workspaceIds.map((id) => [
      id,
      selectPlanId({
        selfhost: c.env.SELFHOST === "1",
        selfhostPlan: c.env.SELFHOST_PLAN,
        subscription: byWorkspace.get(id),
        defaultPlanId: defaultPlan.id as PlanId,
      }),
    ]),
  );
}
