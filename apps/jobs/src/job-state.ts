import { type DbOrTx, jobState } from "@quincejam/db";
import { eq, sql } from "drizzle-orm";

export type JobStateKey = "usage.rollup.watermark" | "cron.5m.last_run" | "cron.nightly.last_run";

export async function getJobState<T>(db: DbOrTx, key: JobStateKey): Promise<T | null> {
  const [row] = await db
    .select({ value: jobState.value })
    .from(jobState)
    .where(eq(jobState.key, key));
  return row ? (row.value as T) : null;
}

/** Upsert. `updated_at` is the database clock, the one column that does not take `deps.now()`. */
export async function setJobState(db: DbOrTx, key: JobStateKey, value: unknown): Promise<void> {
  const row = { value: value as Record<string, unknown>, updatedAt: sql`now()` };
  await db
    .insert(jobState)
    .values({ key, ...row })
    .onConflictDoUpdate({ target: jobState.key, set: row });
}
