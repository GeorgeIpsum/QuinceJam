import type { TestProject } from "vitest/node";
import { seedPlans } from "../plans";
import { createTestDatabase } from "../testing";

/** Vitest globalSetup: one migrated and seeded database per run, provided to tests as `databaseUrl`. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const { url, db, close, drop } = await createTestDatabase();
  try {
    await seedPlans(db);
  } catch (err) {
    await drop();
    throw err;
  }
  project.provide("databaseUrl", url);
  await close();
  return drop;
}
