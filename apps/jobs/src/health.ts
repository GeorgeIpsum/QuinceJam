import { blobKeys } from "@quincejam/db/keys";
import { sql } from "drizzle-orm";
import type { JobsDeps } from "./deps";
import { getJobState } from "./job-state";

/** Two missed runs of the five-minute cron, plus a minute for the run itself. */
export const CRON_HEALTH_MAX_AGE_MS = 11 * 60_000;

type Check = () => Promise<boolean>;

/**
 * postgres: select 1. blobs: put, get, delete `_health/jobs.txt`. cron: `cron.5m.last_run.at` is
 * younger than 11 minutes. There is no queue check: jobs consumes the queues, and the api and rt
 * checks are the ones that send to them.
 *
 * `last_run` is a heartbeat, written after the last step whether or not a step failed, so `cron`
 * says that the schedule fires, not that every step succeeds.
 */
export function jobsHealthChecks(deps: JobsDeps): Record<"postgres" | "blobs" | "cron", Check> {
  return {
    postgres: check(deps, "postgres", async () => {
      await deps.db.execute(sql`select 1`);
      return true;
    }),
    blobs: check(deps, "blobs", async () => {
      const key = blobKeys.health("jobs");
      await deps.blobs.put(key, "ok", { contentType: "text/plain" });
      const found = await deps.blobs.get(key);
      await deps.blobs.delete(key);
      return found !== null;
    }),
    cron: check(deps, "cron", async () => {
      const last = await getJobState<{ at?: unknown }>(deps.db, "cron.5m.last_run");
      if (typeof last?.at !== "string") return false;
      // An unreadable date gives NaN, and no comparison with NaN is true.
      return deps.now().getTime() - Date.parse(last.at) < CRON_HEALTH_MAX_AGE_MS;
    }),
  };
}

/** A check that logs why it failed: `healthz` reports only "fail". */
function check(deps: JobsDeps, name: string, run: Check): Check {
  return async () => {
    try {
      const ok = await run();
      if (!ok) deps.log.warn("health check failed", { check: name });
      return ok;
    } catch (err) {
      deps.log.warn("health check failed", { check: name, err });
      return false;
    }
  };
}
