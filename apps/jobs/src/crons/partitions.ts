import type { DbOrTx } from "@quincejam/db";
import { sql } from "drizzle-orm";
import type { JobsDeps } from "../deps";

/** The premake of migration 0006, used to name the expected partition when the config row is gone. */
const DEFAULT_PREMAKE_MONTHS = 4;

/**
 * The name of the monthly `usage_events` partition that should exist and does not, or null when
 * maintenance is up to date. After a run, pg_partman has made the partition `premake` months
 * after the current month; when that one is missing, the set was skipped (a future-dated row in
 * the default partition, a run that returned early) and events will pile up in the default
 * partition once the existing months run out. The name is also returned when `usage_events` has
 * no row in `partman.part_config`, because nothing maintains the table then.
 *
 * Reads the database clock, not `deps.now()`: pg_partman premakes from it, and names partitions
 * by the month start in the time zone of the session.
 */
export async function missingHorizonPartition(db: DbOrTx): Promise<string | null> {
  const [row] = await db.execute<{ name: string; ok: boolean }>(sql`
    WITH cfg AS (
      SELECT (
        SELECT premake FROM partman.part_config WHERE parent_table = 'public.usage_events'
      ) AS premake
    ), expected AS (
      SELECT premake, 'usage_events_p' || to_char(
        date_trunc('month', now())
          + make_interval(months => coalesce(premake, ${DEFAULT_PREMAKE_MONTHS})::int),
        'YYYYMMDD'
      ) AS name
      FROM cfg
    )
    SELECT name, (premake IS NOT NULL AND to_regclass('public.' || name) IS NOT NULL) AS ok
    FROM expected
  `);
  if (!row) throw new Error("partition check returned no row");
  return row.ok ? null : row.name;
}

/**
 * Nightly: lets pg_partman create the coming monthly partitions of `usage_events`. The procedure
 * commits per partition set, so the call is made outside any transaction. pg_partman skips a set
 * it cannot extend with a warning only, and the call still succeeds; the check after it writes
 * `partitions.behind` in that case. The step resolves either way.
 */
export async function runPartitionMaintenance(deps: JobsDeps): Promise<void> {
  await deps.db.execute(sql`CALL partman.run_maintenance_proc()`);
  const missing = await missingHorizonPartition(deps.db);
  if (missing !== null) deps.log.error("partitions.behind", { expected: missing });
}
