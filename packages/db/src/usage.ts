import { USAGE_KEYS, type UsageKey } from "@quincejam/entitlements";
import { eq } from "drizzle-orm";
import type { DbOrTx } from "./client";
import { usageEvents } from "./schema";

export interface RecordUsageInput {
  workspaceId: string;
  featureKey: UsageKey;
  /** A whole number. */
  qty: number;
  idempotencyKey: string;
  userId?: string | null;
  boardId?: string | null;
  /**
   * Part of the conflict target, so a retry must send the same value. Defaults to now. A value at
   * or past the partition horizon is stored at the last instant before it, with the value sent
   * kept in meta.claimedOccurredAt. A value in a later UTC month than the current one is stored
   * only when no event has this idempotencyKey yet, whatever occurredAt that event has.
   */
  occurredAt?: Date;
  meta?: Record<string, unknown>;
}

/** Months of partitions that migration 0006 tells pg_partman to premake. */
const PREMAKE_MONTHS = 4;

/**
 * Start of the UTC month PREMAKE_MONTHS ahead. Every earlier month has a partition; this one may
 * not until the first nightly maintenance of the current month.
 */
function partitionHorizon(now: Date): number {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + PREMAKE_MONTHS, 1);
}

/**
 * One insert with ON CONFLICT (idempotency_key, occurred_at) DO NOTHING. inserted is false when that
 * event is already in the ledger. Throws RangeError for an unknown usage key or a fractional qty.
 *
 * An occurredAt at or past the partition horizon would go to usage_events_default, where one such
 * row stops pg_partman creating any further partition. It is stored at the last instant before the
 * horizon instead. That instant is the same all month, so the unique key catches a retry in the
 * same month. In a later month the horizon has moved: the same event is stored at another instant,
 * or as sent once the horizon has passed it, and the unique key no longer matches. A lookup by
 * idempotency key alone therefore runs first for every occurredAt that a call in the last three
 * months could have moved, which is any time from the start of the next UTC month. An event dated
 * up to the end of the current month costs one statement, as before.
 *
 * Such an event can still be stored twice in two cases: the two calls overlap while a UTC month
 * ends, or the retry comes more than three calendar months after the first call.
 */
export async function recordUsage(
  db: DbOrTx,
  input: RecordUsageInput,
): Promise<{ inserted: boolean }> {
  if (!(USAGE_KEYS as readonly string[]).includes(input.featureKey)) {
    throw new RangeError(`recordUsage: unknown usage key "${input.featureKey}"`);
  }
  if (!Number.isSafeInteger(input.qty)) {
    throw new RangeError(`recordUsage: qty must be a safe integer, got ${input.qty}`);
  }
  const now = new Date();
  const claimed = input.occurredAt ?? now;
  const horizon = partitionHorizon(now);
  const pastHorizon = claimed.getTime() >= horizon;
  // The horizon of a call up to PREMAKE_MONTHS - 1 months ago was at least the start of next month.
  const mayHaveBeenMoved =
    claimed.getTime() >= Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  if (mayHaveBeenMoved) {
    const stored = await db
      .select({ id: usageEvents.id })
      .from(usageEvents)
      .where(eq(usageEvents.idempotencyKey, input.idempotencyKey))
      .limit(1);
    if (stored.length > 0) return { inserted: false };
  }
  const rows = await db
    .insert(usageEvents)
    .values({
      workspaceId: input.workspaceId,
      userId: input.userId,
      boardId: input.boardId,
      featureKey: input.featureKey,
      qty: input.qty,
      occurredAt: pastHorizon ? new Date(horizon - 1) : claimed,
      idempotencyKey: input.idempotencyKey,
      meta: pastHorizon
        ? { ...input.meta, claimedOccurredAt: claimed.toISOString() }
        : (input.meta ?? {}),
    })
    .onConflictDoNothing({ target: [usageEvents.idempotencyKey, usageEvents.occurredAt] })
    .returning({ id: usageEvents.id });
  return { inserted: rows.length === 1 };
}
