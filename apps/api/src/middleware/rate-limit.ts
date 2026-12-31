import type { Principal } from "@quincejam/auth";
import { EntitlementExceededError } from "@quincejam/entitlements";
import { QjError } from "@quincejam/protocol/errors";
import { workspaceMeterStub } from "@quincejam/protocol/rpc";
import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv } from "../app-env";
import { clientIp } from "../lib/http";

type Tier = "free" | "pro";

const TIER_TTL_MS = 300_000;

/**
 * `api.rpm_tier` by workspace id, then by user id, per isolate. A user's overrides can change the
 * tier, so no caller gets the tier of another. A caller without a user has the key "".
 */
const tiers = new Map<string, Map<string, { tier: Tier; expiresAt: number }>>();

/**
 * "auth" limits by IP. "api" limits by API key, user or IP with the budget of the caller's
 * `api.rpm_tier`, and counts the daily quota of API keys against the limit of the key's owner. It also works on routes that run before `principal()`.
 */
export function rateLimit(tier: "auth" | "api"): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (tier === "auth") {
      await consume(c.env.RL_AUTH, ipKey(c));
    } else {
      const principal: Principal | null = c.get("principal") ?? null;
      const isPro = (await tierOf(c, principal)) === "pro";
      await consume(isPro ? c.env.RL_API_PRO : c.env.RL_API_FREE, callerKey(c, principal));
      if (principal?.type === "api_key") await countDailyRequest(c, principal);
    }
    await next();
  };
}

/** Drops the cached tiers of every caller of one workspace, in this isolate only. */
export function forgetTier(workspaceId: string): void {
  tiers.delete(workspaceId);
}

/** Charges a request that `principal()` refuses to its IP: it never reaches `rateLimit("api")`. */
export async function limitRefusal(c: Context<AppEnv>): Promise<void> {
  await consume(c.env.RL_API_FREE, ipKey(c));
}

/**
 * Charges one password attempt on a share link. Call it before the password is checked: a caller
 * past the budget must get the same answer for a right and a wrong password.
 */
export async function limitSharePassword(c: Context<AppEnv>, shareLinkId: string): Promise<void> {
  await consume(c.env.RL_API_FREE, `sp:${shareLinkId}:${ipKey(c)}`);
}

async function consume(limiter: RateLimit, key: string): Promise<void> {
  const { success } = await limiter.limit({ key });
  if (!success) throw new QjError("RATE_LIMITED", "Too many requests");
}

function ipKey(c: Context<AppEnv>): string {
  return `ip:${clientIp(c)}`;
}

function callerKey(c: Context<AppEnv>, principal: Principal | null): string {
  if (principal?.apiKeyPrefix) return `k:${principal.apiKeyPrefix}`;
  if (principal?.userId) return `u:${principal.userId}`;
  return ipKey(c);
}

async function tierOf(c: Context<AppEnv>, principal: Principal | null): Promise<Tier> {
  const workspaceId = principal?.workspaceId;
  if (!workspaceId) return "free";
  const userKey = principal.userId ?? "";
  // Taken before the call: an answer that arrives after `forgetTier` lands in a map nobody reads.
  let ofWorkspace = tiers.get(workspaceId);
  if (!ofWorkspace) {
    ofWorkspace = new Map();
    tiers.set(workspaceId, ofWorkspace);
  }
  const now = Date.now();
  const cached = ofWorkspace.get(userKey);
  if (cached && cached.expiresAt > now) return cached.tier;
  // One entry per caller would otherwise stay for the life of the isolate.
  for (const [key, entry] of ofWorkspace) if (entry.expiresAt <= now) ofWorkspace.delete(key);

  const entitlements = await workspaceMeterStub(c.env.WORKSPACE_METER, workspaceId).getEntitlements(
    { workspaceId, userId: principal.userId ?? undefined },
    { reqId: c.var.reqId },
  );
  const tier = entitlements["api.rpm_tier"].value === "pro" ? "pro" : "free";
  ofWorkspace.set(userKey, { tier, expiresAt: Date.now() + TIER_TTL_MS });
  return tier;
}

async function countDailyRequest(c: Context<AppEnv>, principal: Principal): Promise<void> {
  const { workspaceId } = principal;
  if (!workspaceId) return;
  const feature = "api.requests_per_day";
  const { ok, used, limit } = await workspaceMeterStub(c.env.WORKSPACE_METER, workspaceId).check(
    { workspaceId, feature, delta: 1, userId: principal.userId ?? undefined },
    { reqId: c.var.reqId },
  );
  // A refusal always has a limit; `null` means unlimited.
  if (!ok) throw new EntitlementExceededError(feature, used, limit ?? 0);
}
