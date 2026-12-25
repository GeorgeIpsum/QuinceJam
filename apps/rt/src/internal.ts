import { INTERNAL_TOKEN_HEADER } from "@quincejam/protocol/constants";
import { QjError } from "@quincejam/protocol/errors";
import type { Hono } from "hono";
import { z } from "zod";
import type { RtAppEnv } from "./app";
import type { RtEnv } from "./env";

const INTERNAL_ENVS = ["staging", "development", "test"];

/** The abort reason. The caller of an aborted object sees it as the message of the rejection. */
const EVICT_REASON = "evicted by /internal/evict";

const NAMESPACES = {
  board: "BOARD_ROOM",
  meter: "WORKSPACE_METER",
  signaling: "SIGNALING",
} as const satisfies Record<string, keyof RtEnv>;

const EvictBodySchema = z.object({
  kind: z.enum(["board", "meter", "signaling"]),
  id: z.string().min(1),
});

/** Whether routes that exist only for tests and smoke checks are available. */
export function isInternalEnv(env: { QJ_ENV: string }): boolean {
  return INTERNAL_ENVS.includes(env.QJ_ENV);
}

/** The body of `evictForTest` in every Durable Object class. Never returns normally. */
export function abortObject(ctx: DurableObjectState, env: { QJ_ENV: string }): void {
  if (!isInternalEnv(env)) throw new QjError("NOT_FOUND", "NOT_FOUND: eviction is off");
  ctx.abort(EVICT_REASON);
}

/**
 * Aborts one Durable Object, so that its next request reloads it from storage. Where the route is
 * off it answers as if it did not exist.
 */
export function registerInternal(app: Hono<RtAppEnv>): void {
  app.post("/internal/evict", async (c) => {
    const { INTERNAL_TOKEN } = c.env;
    if (!isInternalEnv(c.env) || !INTERNAL_TOKEN) throw new QjError("NOT_FOUND", "Not found");
    if (!(await sameToken(c.req.header(INTERNAL_TOKEN_HEADER) ?? "", INTERNAL_TOKEN))) {
      throw new QjError("UNAUTHENTICATED");
    }
    const body = EvictBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      const { issues } = body.error;
      throw new QjError("VALIDATION_FAILED", "Request validation failed", { details: { issues } });
    }

    const { kind, id } = body.data;
    const ns = c.env[NAMESPACES[kind]];
    const stub = ns.get(ns.idFromName(id)) as unknown as { evictForTest(): Promise<void> };
    // The call dies with the object. Any other outcome does not prove an eviction, so it fails.
    const err = await stub.evictForTest().then(
      () => new Error("evictForTest() returned without an abort"),
      (reason: unknown) => reason,
    );
    if (!(err instanceof Error && err.message.includes(EVICT_REASON))) throw err;
    c.var.log.info("object evicted", { kind, id });
    return c.json({ evicted: true }, 202);
  });
}

/** In constant time. The digests have equal length, and hide the length of the token. */
async function sameToken(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

function sha256(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}
