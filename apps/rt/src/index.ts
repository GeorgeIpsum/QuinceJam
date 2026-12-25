import { DurableObject } from "cloudflare:workers";
import { healthz, type Logger, requestId, sentryDurableObject, withSentry } from "@quincejam/log";
import { Hono } from "hono";
import type { RtEnv } from "./env";

const app = new Hono<{ Bindings: RtEnv; Variables: { reqId: string; log: Logger } }>();

app.use(requestId("rt"));
app.get("/healthz", (c) => healthz(c.req.raw, c.env));
app.notFound((c) => c.json({ code: "NOT_FOUND", message: "Not found" }, 404));

export const BoardRoom = sentryDurableObject(class BoardRoom extends DurableObject<RtEnv> {});
export const WorkspaceMeter = sentryDurableObject(
  class WorkspaceMeter extends DurableObject<RtEnv> {},
);
export const Signaling = sentryDurableObject(class Signaling extends DurableObject<RtEnv> {});

export default withSentry<RtEnv, ExportedHandler<RtEnv>>({
  fetch: app.fetch,
});
