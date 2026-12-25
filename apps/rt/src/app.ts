import { getBlobs } from "@quincejam/adapters";
import { blobKeys } from "@quincejam/db/keys";
import { createLogger, healthz, type Logger } from "@quincejam/log";
import { MAX_FRAME_BYTES, REQUEST_ID_HEADER } from "@quincejam/protocol/constants";
import { isQjError, QjError } from "@quincejam/protocol/errors";
import { type EventsMessage, makeMessage } from "@quincejam/protocol/queue";
import { workspaceMeterStub } from "@quincejam/protocol/rpc";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { createMiddleware } from "hono/factory";
import type { RtEnv } from "./env";
import { errorResponse, requestIdOf, upgradeRequired } from "./http";
import { registerInternal } from "./internal";
import { authenticate } from "./ticket";

export type RtAppEnv = { Bindings: RtEnv; Variables: { reqId: string; log: Logger } };

/** The router in front of the Durable Objects: a request without a valid ticket reaches none. */
export function createRtApp(opts?: { sink?: (line: string) => void }): Hono<RtAppEnv> {
  const app = new Hono<RtAppEnv>();

  app.use(requestLog(opts?.sink));
  app.onError((err, c) => {
    if (!isQjError(err)) c.var.log.error("request failed", { err });
    return errorResponse(err);
  });
  app.notFound(() => errorResponse(new QjError("NOT_FOUND", "Not found")));

  app.get("/healthz", (c) =>
    healthz(c.req.raw, c.env, {
      blobs: check(c, "blobs", () => checkBlobs(c.env)),
      queue: check(c, "queue", () => checkQueue(c)),
      do: check(c, "do", () => checkDurableObject(c.env)),
    }),
  );

  // Never on the upgrade routes: the headers of a 101 are immutable.
  const restCors = cors({
    origin: (origin, c: Context<RtAppEnv>) => (origin === c.env.PUBLIC_WEB_URL ? origin : null),
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Authorization", "Content-Type", REQUEST_ID_HEADER],
    maxAge: 600,
  });
  app.use("/v1/boards/:boardId/snapshot", restCors);
  app.use("/v1/boards/:boardId/updates", restCors);

  app.get("/v1/boards/:boardId/ws", async (c) => {
    const id = c.req.param("boardId");
    upgradeRequired(c.req.raw);
    await authenticate(c.req.raw, c.env, { id, modes: ["hosted"] });
    return forward(c, c.env.BOARD_ROOM, id);
  });

  app.get("/v1/boards/:boardId/snapshot", async (c) => {
    const id = c.req.param("boardId");
    await authenticate(c.req.raw, c.env, { id, modes: ["hosted"] });
    return forward(c, c.env.BOARD_ROOM, id);
  });

  app.post("/v1/boards/:boardId/updates", async (c) => {
    const id = c.req.param("boardId");
    await authenticate(c.req.raw, c.env, { id, modes: ["hosted"] });
    // A body without the header is measured by the object.
    if (Number(c.req.header("Content-Length")) > MAX_FRAME_BYTES) {
      throw new QjError("PAYLOAD_TOO_LARGE");
    }
    return forward(c, c.env.BOARD_ROOM, id);
  });

  app.get("/v1/rooms/:roomId/signal", async (c) => {
    const id = c.req.param("roomId");
    upgradeRequired(c.req.raw);
    await authenticate(c.req.raw, c.env, { id, modes: ["peer"] });
    return forward(c, c.env.SIGNALING, id);
  });

  registerInternal(app);
  return app;
}

/**
 * Stands in for `requestId()` of `@quincejam/log`, which writes a header onto every response and
 * ignores `rid`. The logged path has no query string, because that may carry a ticket.
 */
function requestLog(sink?: (line: string) => void) {
  return createMiddleware<RtAppEnv>(async (c, next) => {
    const start = Date.now();
    const reqId = requestIdOf(c.req.raw);
    const log = createLogger({ svc: "rt", reqId }, { sink });
    c.set("reqId", reqId);
    c.set("log", log);

    await next();

    log.info("request", {
      method: c.req.method,
      path: new URL(c.req.url).pathname,
      status: c.res.status,
      ms: Date.now() - start,
    });
    if (c.res.status === 101) return;
    c.res = new Response(c.res.body, c.res); // the headers of a stub's response are immutable
    c.res.headers.set(REQUEST_ID_HEADER, reqId);
  });
}

/** Hands the request to the object named `id`, which verifies the ticket again. */
function forward(c: Context<RtAppEnv>, ns: DurableObjectNamespace, id: string): Promise<Response> {
  const headers = new Headers(c.req.raw.headers);
  headers.set(REQUEST_ID_HEADER, c.var.reqId);
  return ns.get(ns.idFromName(id)).fetch(new Request(c.req.raw, { headers }));
}

/** A health check that logs why it failed. */
function check(c: Context<RtAppEnv>, name: string, run: () => Promise<void>) {
  return async (): Promise<boolean> => {
    try {
      await run();
      return true;
    } catch (err) {
      c.var.log.warn("health check failed", { check: name, err });
      return false;
    }
  };
}

async function checkBlobs(env: RtEnv): Promise<void> {
  const blobs = getBlobs(env);
  const key = blobKeys.health("rt");
  await blobs.put(key, "ok", { contentType: "text/plain" });
  if (!(await blobs.get(key))) throw new Error("the blob just written is missing");
  await blobs.delete(key);
}

async function checkQueue(c: Context<RtAppEnv>): Promise<void> {
  await c.env.EVENTS.send(makeMessage<EventsMessage>({ type: "health.ping", reqId: c.var.reqId }));
}

async function checkDurableObject(env: RtEnv): Promise<void> {
  await workspaceMeterStub(env.WORKSPACE_METER, "_health").stats();
}
