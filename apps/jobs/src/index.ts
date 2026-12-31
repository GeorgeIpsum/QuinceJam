import { healthz, type Logger, requestId, withSentry } from "@quincejam/log";
import { Hono } from "hono";
import { handleScheduled } from "./crons/index";
import type { JobsEnv } from "./env";
import { handleQueue } from "./queues/dispatch";

const app = new Hono<{ Bindings: JobsEnv; Variables: { reqId: string; log: Logger } }>();

app.use(requestId("jobs"));
app.get("/healthz", (c) => healthz(c.req.raw, c.env));
app.notFound((c) => c.json({ code: "NOT_FOUND", message: "Not found" }, 404));

export default withSentry<JobsEnv, ExportedHandler<JobsEnv>>({
  fetch: app.fetch,
  queue: (batch, env, ctx) => handleQueue(batch, env, ctx),
  scheduled: (controller, env, ctx) => handleScheduled(controller, env, ctx),
});
