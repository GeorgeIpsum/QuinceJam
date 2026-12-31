import { getBlobs } from "@quincejam/adapters";
import { createDb } from "@quincejam/db";
import { blobKeys } from "@quincejam/db/keys";
import { healthz } from "@quincejam/log";
import { HealthzSchema } from "@quincejam/protocol/dto";
import { type EventsMessage, makeMessage } from "@quincejam/protocol/queue";
import { sql } from "drizzle-orm";
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { AppEnv } from "../app-env";
import { op } from "../lib/describe";
import { rateLimit } from "../middleware";

export function registerHealth(app: Hono<AppEnv>): void {
  app.get(
    "/healthz",
    op({
      operationId: "healthz",
      tag: "meta",
      public: true,
      ok: { status: 200, schema: HealthzSchema },
      errors: [429],
    }),
    limitDeep,
    (c) =>
      healthz(c.req.raw, c.env, {
        postgres: check(c, "postgres", () => checkPostgres(c)),
        blobs: check(c, "blobs", () => checkBlobs(c)),
        queue: check(c, "queue", () => checkQueue(c)),
      }),
  );
}

/**
 * The deep check opens a database connection, writes a blob and sends a queue message for anyone
 * who asks, so it shares the per-IP budget of the auth routes. Reads the query exactly as `healthz`
 * does: a second parser could disagree about which requests are deep.
 */
const limitDeep: MiddlewareHandler<AppEnv> = (c, next) =>
  new URL(c.req.url).searchParams.get("deep") === "1" ? rateLimit("auth")(c, next) : next();

/** A check that logs why it failed. */
function check(c: Context<AppEnv>, name: string, run: () => Promise<void>) {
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

async function checkPostgres(c: Context<AppEnv>): Promise<void> {
  const { db, close } = createDb(c.env, "nocache");
  try {
    await db.execute(sql`select 1`);
  } finally {
    await close();
  }
}

async function checkBlobs(c: Context<AppEnv>): Promise<void> {
  const blobs = getBlobs(c.env);
  const key = blobKeys.health("api");
  await blobs.put(key, "ok", { contentType: "text/plain" });
  if (!(await blobs.get(key))) throw new Error("the blob just written is missing");
  await blobs.delete(key);
}

async function checkQueue(c: Context<AppEnv>): Promise<void> {
  await c.env.EVENTS.send(makeMessage<EventsMessage>({ type: "health.ping", reqId: c.var.reqId }));
}
