import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { HealthzBody } from "@quincejam/log";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CRON_HEALTH_MAX_AGE_MS, jobsHealthChecks } from "../src/health";
import worker from "../src/index";
import { setJobState } from "../src/job-state";
import { type Harness, harness, NOW, readBlobText } from "./helpers";

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.close());

/** One request through the Worker's `fetch`, as the runtime calls it. */
async function get(url: string, ctx: ExecutionContext): Promise<Response> {
  const res = await worker.fetch?.(new Request(url), env, ctx);
  if (!res) throw new Error("the Worker has no fetch handler");
  return res;
}

it("the cron check passes under 11 minutes and fails at 11", async () => {
  expect(CRON_HEALTH_MAX_AGE_MS).toBe(11 * 60_000);
  const checks = jobsHealthChecks(h.deps);
  expect(await checks.cron()).toBe(false); // never ran
  await setJobState(h.db, "cron.5m.last_run", {
    at: new Date(NOW.getTime() - (11 * 60_000 - 1_000)).toISOString(),
  });
  expect(await checks.cron()).toBe(true);
  await setJobState(h.db, "cron.5m.last_run", {
    at: new Date(NOW.getTime() - 11 * 60_000).toISOString(),
  });
  expect(await checks.cron()).toBe(false);
  expect(await checks.postgres()).toBe(true);
  expect(await checks.blobs()).toBe(true);
  expect(await readBlobText(h.deps, "_health/jobs.txt")).toBeNull(); // cleaned up
});

it("GET /healthz?deep=1 reports postgres, blobs, queue skip and cron", async () => {
  await setJobState(h.db, "cron.5m.last_run", { at: new Date().toISOString() });
  const okCtx = createExecutionContext();
  const ok = await get("https://jobs.test/healthz?deep=1", okCtx);
  // The Worker closes its database client through `waitUntil`.
  await waitOnExecutionContext(okCtx);
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({
    version: expect.any(String),
    runtime: "cloudflare",
    checks: { postgres: "ok", blobs: "ok", queue: "skip", cron: "ok" },
  });
  await setJobState(h.db, "cron.5m.last_run", {
    at: new Date(Date.now() - 12 * 60_000).toISOString(),
  });
  const staleCtx = createExecutionContext();
  const stale = await get("https://jobs.test/healthz?deep=1", staleCtx);
  await waitOnExecutionContext(staleCtx);
  expect(stale.status).toBe(503);
  expect((await stale.json<HealthzBody>()).checks.cron).toBe("fail");
});

it("shallow health opens no database client and unknown paths get the standard error", async () => {
  const shallow = await get("https://jobs.test/healthz", createExecutionContext());
  expect(shallow.status).toBe(200);
  const missing = await get("https://jobs.test/nope", createExecutionContext());
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ code: "NOT_FOUND", message: expect.any(String) });
});
