import type { Entitlements } from "./model";
import type { FeatureKey } from "./types";

export interface EntitlementExceededBody {
  code: "ENTITLEMENT_EXCEEDED";
  message: string;
  feature_key: string;
  current: number;
  limit: number;
}

export class EntitlementExceededError extends Error {
  readonly code = "ENTITLEMENT_EXCEEDED";
  readonly status = 429;
  readonly featureKey: string;
  readonly current: number;
  readonly limit: number;

  constructor(featureKey: string, current: number, limit: number) {
    super(`Entitlement exceeded for ${featureKey}: ${current} of ${limit} used.`);
    this.name = "EntitlementExceededError";
    this.featureKey = featureKey;
    this.current = current;
    this.limit = limit;
  }

  toBody(): EntitlementExceededBody {
    return {
      code: this.code,
      message: this.message,
      feature_key: this.featureKey,
      current: this.current,
      limit: this.limit,
    };
  }
}

/** Throws when using `delta` more of a limit would pass its cap, or when a flag is off. */
export function assertEntitlement(ents: Entitlements, key: FeatureKey, delta = 1): void {
  const { kind, limit, used, enabled } = ents[key];
  if (kind === "limit" && limit !== null && used + delta > limit) {
    throw new EntitlementExceededError(key, used, limit);
  }
  if (kind === "flag" && !enabled) throw new EntitlementExceededError(key, 0, 0);
}

export function hasFeature(ents: Entitlements, key: FeatureKey): boolean {
  return ents[key].enabled;
}

export function ticketLimits(ents: Entitlements): { editors: number | null; bytes: number | null } {
  return {
    editors: ents["board.max_concurrent_editors"].limit,
    bytes: ents["board.max_bytes"].limit,
  };
}
