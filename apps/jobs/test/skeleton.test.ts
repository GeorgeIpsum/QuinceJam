import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  getQueueResult,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { HealthzBody } from "@quincejam/log";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => vi.restoreAllMocks());
const logged = (spy: ReturnType<typeof vi.spyOn>) =>
  spy.mock.calls.map(([line]: unknown[]) => JSON.parse(String(line)));

describe("qj-jobs skeleton", () => {
  it("GET /healthz is shallow and reports the runtime and a version", async () => {
    const res = await exports.default.fetch("https://jobs.test/healthz");
    expect(res.status).toBe(200);
    const body = await res.json<HealthzBody>();
    expect(body.runtime).toBe("cloudflare");
    expect(body.version).toMatch(/\S/);
    expect(body.checks).toEqual({ postgres: "skip", blobs: "skip", queue: "skip" });
    expect(res.headers.get("X-QJ-Request-Id")).toMatch(UUID_V7);
  });

  it("answers any other path with the standard 404 body", async () => {
    const res = await exports.default.fetch("https://jobs.test/v1/nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: "NOT_FOUND", message: "Not found" });
  });

  it("retries a batch it cannot handle yet instead of dropping it", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const batch = createMessageBatch("qj-events", [
      { id: "m1", timestamp: new Date(), attempts: 1, body: { type: "health.ping" } },
    ]);
    const ctx = createExecutionContext();
    await worker.queue?.(batch, env, ctx);
    const result = await getQueueResult(batch, ctx);
    expect(result.retryBatch.retry).toBe(true);
    expect(result.ackAll).toBe(false);
    expect(result.explicitAcks).toEqual([]);
    expect(logged(spy)).toContainEqual(
      expect.objectContaining({
        lvl: "warn",
        svc: "jobs",
        msg: "jobs.queue.unhandled",
        queue: "qj-events",
        size: 1,
      }),
    );
  });

  it("logs each cron it does not handle yet", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const ctx = createExecutionContext();
    await worker.scheduled?.(
      createScheduledController({ cron: "*/5 * * * *", scheduledTime: Date.now() }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(logged(spy)).toContainEqual(
      expect.objectContaining({
        lvl: "warn",
        svc: "jobs",
        msg: "jobs.cron.unhandled",
        cron: "*/5 * * * *",
      }),
    );
  });
});
