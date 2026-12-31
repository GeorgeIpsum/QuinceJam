import type {
  Entitlement,
  Entitlements,
  OverrideInput,
  PlanInput,
  SubscriptionStatus,
  UsageInput,
} from "./model";
import {
  FEATURE_KEYS,
  FEATURES,
  type FeatureKey,
  type FeatureValue,
  PLAN_DEFAULTS,
  PLAN_IDS,
  type PlanId,
} from "./types";

const LIVE_STATUSES: readonly SubscriptionStatus[] = ["active", "trialing", "past_due", "comped"];

function isPlanId(id: string | null | undefined): id is PlanId {
  return (PLAN_IDS as readonly (string | null | undefined)[]).includes(id);
}

export function selectPlanId(input: {
  selfhost: boolean;
  selfhostPlan?: string | null;
  subscription?: { planId: string; status: SubscriptionStatus } | null;
  defaultPlanId: PlanId;
}): PlanId {
  if (input.selfhost) return isPlanId(input.selfhostPlan) ? input.selfhostPlan : "selfhost";
  const { subscription } = input;
  if (
    subscription &&
    LIVE_STATUSES.includes(subscription.status) &&
    isPlanId(subscription.planId)
  ) {
    return subscription.planId;
  }
  return input.defaultPlanId;
}

function toCount(n: number): number {
  return Math.max(0, Math.floor(n));
}

/** Values come from unvalidated JSON columns: returns null when `raw` does not fit the key. */
function parseValue(key: FeatureKey, raw: unknown): FeatureValue | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { kind, value } = raw as { kind?: unknown; value?: unknown };
  if (kind !== FEATURES[key].kind) return null;
  switch (kind) {
    case "limit":
      if (value === null) return { kind, value };
      return Number.isFinite(value) ? { kind, value: toCount(value as number) } : null;
    case "flag":
      return typeof value === "boolean" ? { kind, value } : null;
    case "enum":
      if (typeof value === "string") return { kind, value };
      return Array.isArray(value) && value.every((v) => typeof v === "string")
        ? { kind, value }
        : null;
    default:
      return null;
  }
}

/** Unexpired overrides in application order: workspace before user, oldest first; the last wins. */
function orderOverrides(overrides: OverrideInput[], now: Date): OverrideInput[] {
  const live = overrides
    .filter((o) => o.expiresAt === null || o.expiresAt > now)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  return [
    ...live.filter((o) => o.scopeType === "workspace"),
    ...live.filter((o) => o.scopeType === "user"),
  ];
}

function toEntitlement(
  feature: FeatureValue,
  usage: number | undefined,
  source: Entitlement["source"],
): Entitlement {
  const base = { kind: feature.kind, limit: null, used: 0, remaining: null, value: null, source };
  switch (feature.kind) {
    case "limit": {
      const limit = feature.value;
      const used = usage !== undefined && Number.isFinite(usage) ? toCount(usage) : 0;
      return {
        ...base,
        limit,
        used,
        remaining: limit === null ? null : Math.max(0, limit - used),
        enabled: limit === null || limit > 0,
      };
    }
    case "flag":
      return { ...base, enabled: feature.value };
    case "enum":
      return { ...base, enabled: true, value: feature.value };
  }
}

export function resolveEntitlements(input: {
  plan: PlanInput;
  overrides?: OverrideInput[];
  usage?: UsageInput;
  now?: Date;
}): Entitlements {
  const { plan, overrides = [], usage = {}, now = new Date() } = input;
  const ordered = orderOverrides(overrides, now);
  const resolved = {} as Entitlements;
  for (const key of FEATURE_KEYS) {
    let feature = parseValue(key, plan.features[key]) ?? PLAN_DEFAULTS[plan.id][key];
    let source: Entitlement["source"] = "plan";
    for (const override of ordered) {
      if (override.featureKey !== key) continue;
      const value = parseValue(key, override.value);
      if (value === null) continue;
      feature = value;
      source = "override";
    }
    resolved[key] = toEntitlement(feature, usage[key], source);
  }
  return resolved;
}
