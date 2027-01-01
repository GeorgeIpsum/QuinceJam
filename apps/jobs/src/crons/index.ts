import { createDeps, type DepsOverrides, type JobsDeps } from "../deps";
import type { JobsEnv } from "../env";
import { type JobStateKey, setJobState } from "../job-state";
import { purgeAnonymousUsers } from "./anonymous-purge";
import { exportAudit } from "./audit-export";
import { drainDeadLetters } from "./dlq-drain";
import { sweepMeters } from "./meter-sweep";
import { runPartitionMaintenance } from "./partitions";
import { gcSnapshots } from "./snapshot-gc";
import { rollupUsage } from "./usage-rollup";

export const CRON_FIVE_MINUTE = "*/5 * * * *";
export const CRON_NIGHTLY = "0 3 * * *";

export interface CronStep {
  name: string;
  run(deps: JobsDeps): Promise<unknown>;
}

export const FIVE_MINUTE_STEPS: CronStep[] = [
  { name: "usage_rollup", run: rollupUsage },
  { name: "meter_sweep", run: sweepMeters },
];

/**
 * `snapshot_gc` is last: it lists the blobs of every recently edited board with no bound on one
 * run, and a step that uses up the invocation (subrequests or wall time) takes the steps after
 * it down with it, which the try/catch around each step cannot prevent.
 */
export const NIGHTLY_STEPS: CronStep[] = [
  { name: "partition_maintenance", run: runPartitionMaintenance },
  { name: "audit_export", run: exportAudit },
  { name: "dlq_drain", run: drainDeadLetters },
  { name: "anonymous_purge", run: purgeAnonymousUsers },
  { name: "snapshot_gc", run: gcSnapshots },
];

const SCHEDULES: Record<string, { lastRun: JobStateKey; steps: CronStep[] }> = {
  [CRON_FIVE_MINUTE]: { lastRun: "cron.5m.last_run", steps: FIVE_MINUTE_STEPS },
  [CRON_NIGHTLY]: { lastRun: "cron.nightly.last_run", steps: NIGHTLY_STEPS },
};

function scheduleOf(cron: string) {
  const schedule = Object.hasOwn(SCHEDULES, cron) ? SCHEDULES[cron] : undefined;
  if (!schedule) throw new Error(`unknown cron: ${cron}`);
  return schedule;
}

/**
 * Runs every step in order, each on its own: a step that throws is logged and the next one still
 * runs. `last_run` is then written as `{ at }` of `deps.now()`, whether or not a step failed (it
 * says the cron ran, not that it worked), and only after that does the run reject, naming the
 * steps that threw.
 */
export async function runSteps(
  deps: JobsDeps,
  cron: string,
  steps: CronStep[],
): Promise<{ ok: string[] }> {
  const { lastRun } = scheduleOf(cron);
  const ok: string[] = [];
  const failed: string[] = [];

  for (const step of steps) {
    const started = Date.now();
    try {
      const result = await step.run(deps);
      const line = { cron, step: step.name, ok: true, ms: Date.now() - started };
      deps.log.info("cron.step", result === undefined ? line : { ...line, result });
      ok.push(step.name);
    } catch (err) {
      deps.log.error("cron.step", {
        cron,
        step: step.name,
        ok: false,
        ms: Date.now() - started,
        err,
      });
      failed.push(step.name);
    }
  }

  await setJobState(deps.db, lastRun, { at: deps.now().toISOString() });
  if (failed.length > 0) throw new Error(`cron ${cron} failed: ${failed.join(", ")}`);
  return { ok };
}

/**
 * The `scheduled` entry point. The step list is resolved first, so an unknown cron is refused
 * before a database client exists; one client per run, closed through `ctx.waitUntil`.
 */
export async function handleScheduled(
  controller: ScheduledController,
  env: JobsEnv,
  ctx: ExecutionContext,
  overrides?: DepsOverrides,
): Promise<void> {
  const { steps } = scheduleOf(controller.cron);
  const { deps, close } = createDeps(env, overrides);
  try {
    await runSteps(deps, controller.cron, steps);
  } finally {
    ctx.waitUntil(close());
  }
}
