import { healthz, type Logger, requestId, withSentry } from "@quincejam/log";
import { QjError, toErrorBody } from "@quincejam/protocol/errors";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { handleScheduled } from "./crons/index";
import { createDeps } from "./deps";
import type { JobsEnv } from "./env";
import { jobsHealthChecks } from "./health";
import { handleQueue } from "./queues/dispatch";

const app = new Hono<{ Bindings: JobsEnv; Variables: { reqId: string; log: Logger } }>();

app.use(requestId("jobs"));

/**
 * Shallow unless the URL has `deep=1`, read exactly as `healthz` reads it. Only the deep answer
 * opens a database client, which is closed through `waitUntil` after the checks have settled.
 */
app.get("/healthz", async (c) => {
  if (new URL(c.req.url).searchParams.get("deep") !== "1") return healthz(c.req.raw, c.env);
  const { deps, close } = createDeps(c.env, { reqId: c.var.reqId, log: c.var.log });
  try {
    return await healthz(c.req.raw, c.env, jobsHealthChecks(deps));
  } finally {
    c.executionCtx.waitUntil(close());
  }
});

app.notFound((c) => {
  const { status, body } = toErrorBody(new QjError("NOT_FOUND", "Not found"));
  return c.json(body, status as ContentfulStatusCode);
});

export default withSentry<JobsEnv, ExportedHandler<JobsEnv>>({
  fetch: app.fetch,
  queue: (batch, env, ctx) => handleQueue(batch, env, ctx),
  scheduled: (controller, env, ctx) => handleScheduled(controller, env, ctx),
});
