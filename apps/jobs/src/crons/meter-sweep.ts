import { sql } from "drizzle-orm";
import type { JobsDeps } from "../deps";

export const METER_SWEEP_WINDOW_MINUTES = 15;
export const METER_SWEEP_MAX_WORKSPACES = 200;
export const METER_SWEEP_CONCURRENCY = 10;

/**
 * A net under the meters' own alarms: asks the WorkspaceMeter of every workspace with an audit or
 * a usage row in the last 15 minutes to flush, at most 200 a run, 10 at a time. A meter that
 * fails is logged and counted; the sweep itself does not fail for it.
 */
export async function sweepMeters(
  deps: JobsDeps,
): Promise<{ swept: number; failed: number; flushed: number }> {
  const since = new Date(deps.now().getTime() - METER_SWEEP_WINDOW_MINUTES * 60_000).toISOString();
  const rows = await deps.db.execute<{ workspace_id: string }>(sql`
    SELECT workspace_id FROM audit_events WHERE created_at > ${since}::timestamptz
    UNION
    SELECT workspace_id FROM usage_events WHERE occurred_at > ${since}::timestamptz
    ORDER BY workspace_id
    LIMIT ${METER_SWEEP_MAX_WORKSPACES}
  `);
  const workspaceIds = [...rows].map((row) => row.workspace_id);

  const result = { swept: 0, failed: 0, flushed: 0 };
  for (let i = 0; i < workspaceIds.length; i += METER_SWEEP_CONCURRENCY) {
    const group = workspaceIds.slice(i, i + METER_SWEEP_CONCURRENCY);
    const settled = await Promise.allSettled(
      // The stub is made inside the promise, so a `meter` that throws is one failed workspace.
      group.map(async (workspaceId) => deps.meter(workspaceId).flush({ reqId: deps.reqId })),
    );
    settled.forEach((outcome, n) => {
      if (outcome.status === "fulfilled") {
        result.swept += 1;
        result.flushed += outcome.value.flushed;
      } else {
        result.failed += 1;
        deps.log.warn("meter.sweep.failed", { wid: group[n], err: outcome.reason });
      }
    });
  }
  return result;
}
