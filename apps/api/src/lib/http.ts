import type { Context } from "hono";
import type { ApiEnv } from "../env";

export function clientIp(c: Context): string {
  const forwarded = c.req.header("X-Forwarded-For")?.split(",", 1)[0]?.trim();
  return c.req.header("CF-Connecting-IP") || forwarded || "unknown";
}

/**
 * The URL the client called. The Worker may see another origin, and never sees the path prefix of a
 * front door such as `/api`.
 */
export function externalAuthUrl(requestUrl: string, publicApiUrl: string): string {
  const { pathname, search } = new URL(requestUrl);
  const { origin, pathname: prefix } = new URL(publicApiUrl);
  return `${origin}${prefix.replace(/\/+$/, "")}${pathname}${search}`;
}

/** The version `/healthz` reports. `VERSION.id` is empty in local development. */
export function versionOf(env: ApiEnv): string {
  return env.VERSION?.id || env.QJ_VERSION || "dev";
}
