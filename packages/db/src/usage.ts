import { USAGE_KEYS, type UsageKey } from "@quincejam/entitlements";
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
   * Part of the conflict target, so a retry must send the same value. Defaults to now. Not bounded:
   * a value past the premade partitions is stored in usage_events_default, and once pg_partman
   * reaches that month it creates no further partitions until the row is moved out.
   */
  occurredAt?: Date;
  meta?: Record<string, unknown>;
}

/**
 * One insert with ON CONFLICT (idempotency_key, occurred_at) DO NOTHING. inserted is false when that
 * event is already in the ledger. Throws RangeError for an unknown usage key or a fractional qty.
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
  const rows = await db
    .insert(usageEvents)
    .values({
      workspaceId: input.workspaceId,
      userId: input.userId,
      boardId: input.boardId,
      featureKey: input.featureKey,
      qty: input.qty,
      occurredAt: input.occurredAt ?? new Date(),
      idempotencyKey: input.idempotencyKey,
      meta: input.meta ?? {},
    })
    .onConflictDoNothing({ target: [usageEvents.idempotencyKey, usageEvents.occurredAt] })
    .returning({ id: usageEvents.id });
  return { inserted: rows.length === 1 };
}
