import type { FeaturePeriod } from "@quincejam/entitlements";
import { LIFETIME_PERIOD_START } from "../constants";

/** "day" -> "YYYY-MM-DD" (UTC); "month" -> "YYYY-MM-01" (UTC); "lifetime" -> "1970-01-01"; "none" -> null. */
export function periodStart(period: Exclude<FeaturePeriod, "none">, now: Date): string;
export function periodStart(period: FeaturePeriod, now: Date): string | null;
export function periodStart(period: FeaturePeriod, now: Date): string | null {
  const day = now.toISOString().slice(0, 10);
  switch (period) {
    case "day":
      return day;
    case "month":
      return `${day.slice(0, 7)}-01`;
    case "lifetime":
      return LIFETIME_PERIOD_START;
    case "none":
      return null;
  }
}
