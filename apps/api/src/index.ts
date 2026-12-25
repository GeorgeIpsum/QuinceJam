import { healthz, type Logger, requestId, withSentry } from "@quincejam/log";
import { Hono } from "hono";
import type { ApiEnv } from "./env";

const app = new Hono<{ Bindings: ApiEnv; Variables: { reqId: string; log: Logger } }>();

app.use(requestId("api"));
app.get("/healthz", (c) => healthz(c.req.raw, c.env));
app.notFound((c) => c.json({ code: "NOT_FOUND", message: "Not found" }, 404));

export default withSentry<ApiEnv, ExportedHandler<ApiEnv>>({
  fetch: app.fetch,
});
