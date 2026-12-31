import type { MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";
import { uuidv7 } from "uuidv7";
import { createLogger, type Logger } from "./logger";

export const REQUEST_ID_HEADER = "X-QJ-Request-Id";

const WELL_FORMED_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** The inbound id when it is well formed, otherwise a new UUIDv7. */
export function getRequestId(request: Request): string {
  const inbound = request.headers.get(REQUEST_ID_HEADER);
  return inbound !== null && WELL_FORMED_ID.test(inbound) ? inbound : uuidv7();
}

/** Headers that carry the request id on outbound fetches. */
export function requestHeaders(reqId: string): Record<string, string> {
  return { [REQUEST_ID_HEADER]: reqId };
}

/** The path of the URL without the share token of `/v1/share/:token`, which is a credential. */
function loggedPath(url: string): string {
  return new URL(url).pathname.replace(/^(\/v1\/share\/)[^/]+/, "$1[redacted]");
}

/** Hono middleware: sets c.var.reqId and c.var.log, echoes the header on the response, logs one "request" line with ms. */
export function requestId(
  svc: string,
): MiddlewareHandler<{ Variables: { reqId: string; log: Logger } }> {
  return createMiddleware<{ Variables: { reqId: string; log: Logger } }>(async (c, next) => {
    const start = Date.now();
    const reqId = getRequestId(c.req.raw);
    const log = createLogger({ svc, reqId });
    c.set("reqId", reqId);
    c.set("log", log);

    await next();

    c.header(REQUEST_ID_HEADER, reqId);
    log.info("request", {
      method: c.req.method,
      path: loggedPath(c.req.url),
      status: c.res.status,
      ms: Date.now() - start,
    });
  });
}
