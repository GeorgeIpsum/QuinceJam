import type { TestProject } from "vitest/node";
import { createTestDatabase } from "../testing";

/** Vitest globalSetup: one migrated database per run, provided to tests as `databaseUrl`. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const { url, close, drop } = await createTestDatabase();
  project.provide("databaseUrl", url);
  await close();
  return drop;
}
