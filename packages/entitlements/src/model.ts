import type { FeatureKey, FeatureKind, FeatureValue, PlanId } from "./types";

export interface Entitlement {
  kind: FeatureKind;
  /** Limit kind: the cap, null means unlimited. Flag and enum: null. */
  limit: number | null;
  /** 0 for flag and enum. */
  used: number;
  /** null means unlimited or not applicable; never negative. */
  remaining: number | null;
  /** Flag: its value. Limit: unlimited or above 0. Enum: true. */
  enabled: boolean;
  /** Enum: the value. Otherwise null. */
  value: string | string[] | null;
  source: "plan" | "override";
}

export type Entitlements = Record<FeatureKey, Entitlement>;

export type SubscriptionStatus =
  "active" | "trialing" | "past_due" | "canceled" | "paused" | "comped";

export interface PlanInput {
  id: PlanId;
  features: Partial<Record<FeatureKey, FeatureValue>>;
}

export interface OverrideInput {
  scopeType: "workspace" | "user";
  featureKey: string;
  value: FeatureValue;
  expiresAt: Date | null;
  createdAt: Date;
}

export type UsageInput = Partial<Record<FeatureKey, number>>;
