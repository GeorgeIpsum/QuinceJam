import { getBlobs } from "@quincejam/adapters";
import { sha256Hex, timingSafeEqual } from "@quincejam/auth";
import { blobKeys } from "@quincejam/db/keys";
import { INTERNAL_TOKEN_HEADER } from "@quincejam/protocol/constants";
import { QjError } from "@quincejam/protocol/errors";
import type { Hono } from "hono";
import type { AppEnv } from "../app-env";

/**
 * The last message sent to a recipient, so smoke tests can read codes and links. It has no `op()`,
 * which keeps it out of the OpenAPI document, and needs no database, so it is registered before
 * `context()`. Where the outbox is off the route answers as if it did not exist.
 */
export function registerInternal(app: Hono<AppEnv>): void {
  app.get("/internal/outbox", async (c) => {
    const { QJ_OUTBOX, QJ_ENV, INTERNAL_TOKEN } = c.env;
    if (QJ_OUTBOX !== "1" || QJ_ENV === "production" || !INTERNAL_TOKEN) {
      throw new QjError("NOT_FOUND");
    }
    if (!timingSafeEqual(c.req.header(INTERNAL_TOKEN_HEADER) ?? "", INTERNAL_TOKEN)) {
      throw new QjError("UNAUTHENTICATED");
    }
    const to = c.req.query("to") ?? "";
    const message = await getBlobs(c.env).get(blobKeys.outbox(await sha256Hex(to.toLowerCase())));
    if (!message) throw new QjError("NOT_FOUND", "No message for this recipient");
    return c.body(await message.text(), 200, { "Content-Type": "application/json" });
  });
}
