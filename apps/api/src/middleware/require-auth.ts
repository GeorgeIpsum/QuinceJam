import type { ApiScope } from "@quincejam/auth";
import { QjError } from "@quincejam/protocol/errors";
import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../app-env";

/**
 * Refuses callers the route is not for. Guests and bare share links are refused unless allowed, and
 * an API key needs every scope in `scopes`.
 */
export function requireAuth(
  opts: { scopes?: ApiScope[]; allowAnonymous?: boolean; allowShareLink?: boolean } = {},
): MiddlewareHandler<AppEnv> {
  const { scopes = [], allowAnonymous = false, allowShareLink = false } = opts;
  return async (c, next) => {
    const { principal } = c.var;
    if (!principal) throw new QjError("UNAUTHENTICATED", "Sign in or send an API key");
    if (principal.type === "share_link" && !allowShareLink) {
      throw new QjError("UNAUTHENTICATED", "A share link alone is not enough here", {
        details: { hint: "anonymous_sign_in" },
      });
    }
    if (principal.type === "user" && principal.anonymous && !allowAnonymous) {
      throw new QjError("FORBIDDEN", "Guests cannot do this");
    }
    if (
      principal.type === "api_key" &&
      !scopes.every((scope) => principal.scopes.includes(scope))
    ) {
      throw new QjError("FORBIDDEN", "The API key lacks a required scope", {
        details: { required: scopes },
      });
    }
    await next();
  };
}
