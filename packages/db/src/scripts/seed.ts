import { createDbFromUrl } from "../client";
import { seedPlans } from "../plans";
import { SEED_PLAN_FEATURES, SEED_PLANS } from "../seed";

const { db, close } = createDbFromUrl(
  process.env.DATABASE_URL ?? "postgres://qj:qj@127.0.0.1:54329/quincejam",
);
try {
  await seedPlans(db);
  console.log(`seeded ${SEED_PLANS.length} plans, ${SEED_PLAN_FEATURES.length} plan features`);
} finally {
  await close();
}
