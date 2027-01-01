import { boards, recordAudit, recordUsage } from "@quincejam/db";
import { blobKeys } from "@quincejam/db/keys";
import { USAGE_KEYS, type UsageKey } from "@quincejam/entitlements";
import type { EventsMessage } from "@quincejam/protocol/queue";
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import type { JobsDeps } from "../deps";
import { InvalidMessageError } from "./runner";

export type EventOf<K extends EventsMessage["type"]> = Extract<EventsMessage, { type: K }>;

function isUsageKey(key: string): key is UsageKey {
  return (USAGE_KEYS as readonly string[]).includes(key);
}

/**
 * A message timestamp (ms since epoch) as a Date. The schema takes any integer, and one that no
 * Date can hold would otherwise throw a RangeError at the insert and be retried to no end.
 */
export function messageDate(ms: number, field: string): Date {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    throw new InvalidMessageError(`${field} is not a time a Date can hold`);
  }
  return date;
}

/**
 * Records a snapshot the room has uploaded. Repeatable, and the row never moves backwards.
 *
 * `applied`: this call changed the row. `current`: the board is live and its row, in the workspace
 * the message names, is at exactly this snapshot (same seq and same key) afterwards. Only a
 * current snapshot is announced to webhooks. A message for a missing board, for another workspace
 * or for a soft-deleted board is settled without an error and is never current: the room of a
 * deleted board still flushes one last snapshot, and its row keeps pointing at the newest blob.
 */
export async function applyBoardSnapshotted(
  deps: JobsDeps,
  msg: EventOf<"board.snapshotted">,
): Promise<{ applied: boolean; current: boolean }> {
  let expectedKey: string | undefined;
  try {
    expectedKey = blobKeys.boardSnapshot(msg.boardId, msg.seq);
  } catch {
    // A seq the key builder refuses can never name a snapshot.
  }
  if (msg.key !== expectedKey) {
    throw new InvalidMessageError("board.snapshotted: the key is not this board's snapshot key");
  }
  const lastEditedAt = messageDate(msg.editedAt, "board.snapshotted: editedAt");

  const updated = await deps.db
    .update(boards)
    .set({
      snapshotKey: msg.key,
      snapshotSeq: msg.seq,
      sizeBytes: msg.sizeBytes,
      docFrontiers: msg.frontiers,
      lastEditedAt,
      // The column has an update hook in the schema; a snapshot is not an edit of the row's
      // metadata, so the stored value is written back.
      updatedAt: sql`${boards.updatedAt}`,
    })
    .where(
      and(
        eq(boards.id, msg.boardId),
        eq(boards.workspaceId, msg.workspaceId),
        lt(boards.snapshotSeq, msg.seq),
      ),
    )
    .returning({ deletedAt: boards.deletedAt });
  const row = updated[0];
  if (row) return { applied: true, current: row.deletedAt === null };

  const same = await deps.db
    .select({ id: boards.id })
    .from(boards)
    .where(
      and(
        eq(boards.id, msg.boardId),
        eq(boards.workspaceId, msg.workspaceId),
        eq(boards.snapshotSeq, msg.seq),
        eq(boards.snapshotKey, msg.key),
        isNull(boards.deletedAt),
      ),
    )
    .limit(1);
  return { applied: false, current: same.length === 1 };
}

/** One usage event per idempotency key. A key that is not metered can never be recorded. */
export async function applyUsageRecord(
  deps: JobsDeps,
  msg: EventOf<"usage.record">,
): Promise<{ inserted: boolean }> {
  const { featureKey } = msg;
  if (!isUsageKey(featureKey)) {
    throw new InvalidMessageError(`usage.record: unknown usage key "${featureKey}"`);
  }
  const occurredAt = messageDate(msg.occurredAt, "usage.record: occurredAt");
  return recordUsage(deps.db, {
    workspaceId: msg.workspaceId,
    featureKey,
    qty: msg.qty,
    idempotencyKey: msg.idempotencyKey,
    userId: msg.userId,
    boardId: msg.boardId,
    occurredAt,
    meta: msg.meta,
  });
}

/**
 * The audit row takes the id of the message body, so a redelivery (under whatever queue message
 * id) inserts nothing. `recordAudit` owns the address validation and the conflict rule.
 */
export async function applyAuditRecord(
  deps: JobsDeps,
  msg: EventOf<"audit.record">,
): Promise<{ inserted: boolean }> {
  const createdAt = messageDate(msg.createdAt, "audit.record: createdAt");
  return recordAudit(deps.db, {
    id: msg.id,
    workspaceId: msg.workspaceId,
    actorType: msg.actorType,
    actorId: msg.actorId,
    action: msg.action,
    targetType: msg.targetType,
    targetId: msg.targetId,
    ip: msg.ip,
    userAgent: msg.userAgent,
    meta: msg.meta,
    createdAt,
  });
}
