import {
  assertEntitlement,
  EntitlementExceededError,
  type Entitlements,
  FEATURES,
  type FeatureKey,
} from "@quincejam/entitlements";
import { QjError } from "@quincejam/protocol/errors";
import { type MeterCheckResult, workspaceMeterStub } from "@quincejam/protocol/rpc";
import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv } from "../app-env";
import { requireWorkspace } from "../lib/access";

/**
 * Refuses the request when the workspace it names is out of quota or lacks the feature. A counted
 * limit is reserved before the handler runs and given back when the handler fails. Place it after
 * `validate(...)`, so an invalid body reserves nothing.
 */
export function requireEntitlement(
  key: FeatureKey,
  { delta = 1 }: { delta?: number } = {},
): MiddlewareHandler<AppEnv> {
  const { kind, period } = FEATURES[key];
  const isCounted = kind === "limit" && period !== "none";
  return async (c, next) => {
    const { workspaceId } = await requireWorkspace(c, await requestedWorkspace(c), "member");
    if (!isCounted) {
      assertEntitlement(await entitlementsOf(c, workspaceId), key);
      return next();
    }

    const { ok, used, limit } = await checkMeter(c, workspaceId, key, delta);
    // A refusal always has a limit; `null` means unlimited.
    if (!ok) throw new EntitlementExceededError(key, used, limit ?? 0);

    // Hono turns an Error thrown by the handler into a response, so most failures show as a status.
    let failed = true;
    try {
      await next();
      failed = c.res.status >= 400;
    } finally {
      if (failed) await undoReservation(c, workspaceId, key, delta);
    }
  };
}

/** Gives back `delta` units of a counted limit. */
export async function releaseEntitlement(
  c: Context<AppEnv>,
  workspaceId: string,
  key: FeatureKey,
  delta = 1,
): Promise<void> {
  await checkMeter(c, workspaceId, key, -delta);
}

export function entitlementsOf(c: Context<AppEnv>, workspaceId: string): Promise<Entitlements> {
  return workspaceMeterStub(c.env.WORKSPACE_METER, workspaceId).getEntitlements(
    { workspaceId, userId: c.var.principal?.userId ?? undefined },
    { reqId: c.var.reqId },
  );
}

function checkMeter(
  c: Context<AppEnv>,
  workspaceId: string,
  feature: FeatureKey,
  delta: number,
): Promise<MeterCheckResult> {
  return workspaceMeterStub(c.env.WORKSPACE_METER, workspaceId).check(
    { workspaceId, feature, delta, userId: c.var.principal?.userId ?? undefined },
    { reqId: c.var.reqId },
  );
}

/** Logs its own failure, so the caller still gets the error that made the request fail. */
async function undoReservation(
  c: Context<AppEnv>,
  workspaceId: string,
  key: FeatureKey,
  delta: number,
): Promise<void> {
  try {
    await releaseEntitlement(c, workspaceId, key, delta);
  } catch (err) {
    c.var.log.error("could not release a reservation", { workspaceId, feature: key, delta, err });
  }
}

/**
 * `workspace_id` of the JSON body, or of the query when there is no JSON body. A handler reads the
 * body, so a query next to one must not decide which workspace is charged.
 */
async function requestedWorkspace(c: Context<AppEnv>): Promise<string | undefined> {
  if (!c.req.header("Content-Type")?.includes("json")) return c.req.query("workspace_id");
  let body: { workspace_id?: unknown } | null;
  try {
    body = await c.req.json();
  } catch {
    throw new QjError("BAD_REQUEST", "Malformed JSON in request body");
  }
  return typeof body?.workspace_id === "string" ? body.workspace_id : undefined;
}
