import { sql } from "drizzle-orm";
import type { Db } from "./client";
import { planFeatures, plans } from "./schema";
import { SEED_PLAN_FEATURES, SEED_PLANS } from "./seed";

/**
 * Makes the plan tables match `spec/features.yaml`. Safe to repeat. It deletes nothing: rows of
 * removed feature keys stay, and the entitlement resolver ignores them.
 */
export async function seedPlans(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .insert(plans)
      .values([...SEED_PLANS])
      .onConflictDoUpdate({
        target: plans.id,
        set: {
          name: sql`excluded.name`,
          rank: sql`excluded.rank`,
          isDefault: sql`excluded.is_default`,
          isPublic: sql`excluded.is_public`,
        },
      });
    await tx
      .insert(planFeatures)
      .values([...SEED_PLAN_FEATURES])
      .onConflictDoUpdate({
        target: [planFeatures.planId, planFeatures.featureKey],
        set: { value: sql`excluded.value` },
      });
  });
}
