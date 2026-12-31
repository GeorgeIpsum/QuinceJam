import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { recordAudit, recordUsage } from "@quincejam/db";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  CRON_FIVE_MINUTE,
  CRON_NIGHTLY,
  type CronStep,
  FIVE_MINUTE_STEPS,
  handleScheduled,
  runSteps,
} from "../../src/crons/index";
import {
  METER_SWEEP_CONCURRENCY,
  METER_SWEEP_MAX_WORKSPACES,
  METER_SWEEP_WINDOW_MINUTES,
  sweepMeters,
} from "../../src/crons/meter-sweep";
import worker from "../../src/index";
import { getJobState } from "../../src/job-state";
import { type Harness, harness, NOW, seedWorkspace } from "../helpers";

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.close());

it("runs every step, records last_run, then fails the invocation", async () => {
  const ran: string[] = [];
  const a: CronStep = {
    name: "a",
    run: async () => {
      ran.push("a");
      throw new Error("blobs down");
    },
  };
  const b: CronStep = {
    name: "b",
    run: async () => {
      ran.push("b");
    },
  };
  await expect(runSteps(h.deps, CRON_FIVE_MINUTE, [a, b])).rejects.toThrow(
    "cron */5 * * * * failed: a",
  );
  expect(ran).toEqual(["a", "b"]);
  expect(await getJobState(h.db, "cron.5m.last_run")).toEqual({ at: "2026-12-25T12:00:00.000Z" });
  expect(h.lines.filter((l) => l.msg === "cron.step").map((l) => [l.step, l.ok])).toEqual([
    ["a", false],
    ["b", true],
  ]);
  expect(await runSteps(h.deps, CRON_NIGHTLY, [b])).toEqual({ ok: ["b"] });
  expect(await getJobState(h.db, "cron.nightly.last_run")).toEqual({
    at: "2026-12-25T12:00:00.000Z",
  });
});

it("pins the schedules and the five-minute steps", () => {
  expect([CRON_FIVE_MINUTE, CRON_NIGHTLY]).toEqual(["*/5 * * * *", "0 3 * * *"]);
  expect(FIVE_MINUTE_STEPS.map((s) => s.name)).toEqual(["usage_rollup", "meter_sweep"]);
});

it("the Worker runs the five-minute cron and rejects an unknown one", async () => {
  const ctx = createExecutionContext();
  await worker.scheduled?.(
    createScheduledController({ cron: "*/5 * * * *", scheduledTime: new Date() }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  expect(await getJobState<{ at: string }>(h.db, "cron.5m.last_run")).toEqual({
    at: expect.any(String),
  });
  await expect(
    handleScheduled(
      createScheduledController({ cron: "1 1 1 1 1", scheduledTime: new Date() }),
      env,
      createExecutionContext(),
    ),
  ).rejects.toThrow("unknown cron: 1 1 1 1 1");
});

it("sweeps only workspaces active in the last 15 minutes and survives a failing meter", async () => {
  const calls: [string, unknown][] = [];
  let failing = "";
  h = await harness({
    meter: (workspaceId) => ({
      flush: async (meta) => {
        calls.push([workspaceId, meta]);
        if (workspaceId === failing) throw new Error("meter unavailable");
        return { flushed: 3 };
      },
    }),
  });
  const [a, b, c] = [
    await seedWorkspace(h.db),
    await seedWorkspace(h.db),
    await seedWorkspace(h.db),
  ];
  failing = b.workspaceId;
  const audit = (w: typeof a, minutesAgo: number) =>
    recordAudit(h.db, {
      workspaceId: w.workspaceId,
      actorType: "user",
      actorId: w.userId,
      action: "board.create",
      targetType: "board",
      targetId: w.boardId,
      createdAt: new Date(NOW.getTime() - minutesAgo * 60_000),
    });
  await audit(a, 5);
  await recordUsage(h.db, {
    workspaceId: b.workspaceId,
    featureKey: "board.session",
    qty: 1,
    idempotencyKey: "k",
    occurredAt: new Date(NOW.getTime() - 14 * 60_000),
  });
  await audit(c, 16);
  expect(await sweepMeters(h.deps)).toEqual({ swept: 1, failed: 1, flushed: 3 });
  expect(calls.map((x) => x[0]).sort()).toEqual([a.workspaceId, b.workspaceId].sort());
  expect(calls[0]?.[1]).toEqual({ reqId: h.deps.reqId });
  expect([METER_SWEEP_WINDOW_MINUTES, METER_SWEEP_MAX_WORKSPACES, METER_SWEEP_CONCURRENCY]).toEqual(
    [15, 200, 10],
  );
});
