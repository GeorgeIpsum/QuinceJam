import type { Hono } from "hono";
import type { AppEnv } from "../app-env";
import { externalAuthUrl } from "../lib/http";

/** Better Auth answers everything under `/auth`, with its own bodies. */
export function registerAuth(app: Hono<AppEnv>): void {
  app.all("/auth/*", (c) => {
    const url = externalAuthUrl(c.req.url, c.env.PUBLIC_API_URL);
    return c.var.auth.handler(new Request(url, c.req.raw));
  });
}
