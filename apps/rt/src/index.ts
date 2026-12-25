import { healthz, type Logger, requestId, sentryDurableObject, withSentry } from "@quincejam/log";
import { Hono } from "hono";
import { BoardRoom as BoardRoomClass } from "./board/room";
import type { RtEnv } from "./env";
import { WorkspaceMeter as WorkspaceMeterClass } from "./meter/meter";
import { Signaling as SignalingClass } from "./signaling/signaling";

const app = new Hono<{ Bindings: RtEnv; Variables: { reqId: string; log: Logger } }>();

app.use(requestId("rt"));
app.get("/healthz", (c) => healthz(c.req.raw, c.env));
app.notFound((c) => c.json({ code: "NOT_FOUND", message: "Not found" }, 404));

export const BoardRoom = sentryDurableObject(BoardRoomClass);
export const WorkspaceMeter = sentryDurableObject(WorkspaceMeterClass);
export const Signaling = sentryDurableObject(SignalingClass);

export default withSentry<RtEnv, ExportedHandler<RtEnv>>({
  fetch: app.fetch,
});
