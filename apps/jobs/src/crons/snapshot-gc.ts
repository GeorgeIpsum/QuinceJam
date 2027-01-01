import { boards } from "@quincejam/db";
import { blobKeys, parseBoardSnapshotKey } from "@quincejam/db/keys";
import { and, asc, gt, gte } from "drizzle-orm";
import type { JobsDeps } from "../deps";

export const SNAPSHOT_KEEP_PREVIOUS = 2;
export const SNAPSHOT_GC_GRACE_HOURS = 24;
/**
 * A blob is collectable from 24 h after its upload, and its board is looked at only while it is
 * inside this window. At 2 days that left one nightly run for the last snapshots of a board
 * that goes idle; at 7 there are six, so a failed or missed night is made up.
 */
export const SNAPSHOT_GC_LOOKBACK_DAYS = 7;

/** The most keys one `delete` call of an object store takes (R2 and S3 both stop at 1,000). */
const DELETE_BATCH = 1_000;

/**
 * Which snapshot blobs of one board can go. Kept: every seq at or above `currentSeq` (the row's
 * snapshot and any upload the row has not caught up with) and the 2 highest below it. Of the
 * rest, a key is returned once its upload is more than 24 h before `now`. A null `uploadedAt` or
 * a key that is not a snapshot key is never returned. The result is in seq order.
 */
export function snapshotKeysToDelete(
  objects: { key: string; uploadedAt: Date | null }[],
  currentSeq: number,
  now: Date,
): string[] {
  const older: { key: string; seq: number; uploadedAt: Date | null }[] = [];
  for (const { key, uploadedAt } of objects) {
    const parsed = parseBoardSnapshotKey(key);
    if (parsed && parsed.seq < currentSeq) older.push({ key, seq: parsed.seq, uploadedAt });
  }
  older.sort((a, b) => a.seq - b.seq);

  const cutoff = now.getTime() - SNAPSHOT_GC_GRACE_HOURS * 3_600_000;
  return older
    .slice(0, Math.max(0, older.length - SNAPSHOT_KEEP_PREVIOUS))
    .filter(({ uploadedAt }) => uploadedAt !== null && uploadedAt.getTime() < cutoff)
    .map(({ key }) => key);
}

/**
 * Nightly: deletes the superseded snapshot blobs of every board with a snapshot (`snapshot_seq`
 * above 0) that was edited in the last 7 days. A board nobody edits gets no new snapshot, so
 * once its last ones are past the grace there is nothing new to collect for it. `boards` counts the boards looked at.
 */
export async function gcSnapshots(deps: JobsDeps): Promise<{ boards: number; deleted: number }> {
  const now = deps.now();
  const since = new Date(now.getTime() - SNAPSHOT_GC_LOOKBACK_DAYS * 86_400_000);
  const rows = await deps.db
    .select({ id: boards.id, snapshotSeq: boards.snapshotSeq })
    .from(boards)
    .where(and(gt(boards.snapshotSeq, 0), gte(boards.lastEditedAt, since)))
    .orderBy(asc(boards.id));

  let deleted = 0;
  for (const board of rows) {
    const prefix = blobKeys.boardSnapshotPrefix(board.id);
    const objects: { key: string; uploadedAt: Date | null }[] = [];
    let cursor: string | undefined;
    do {
      const page = await deps.blobs.list({ prefix, cursor });
      for (const { key, uploadedAt } of page.objects) objects.push({ key, uploadedAt });
      cursor = page.cursor ?? undefined;
    } while (cursor);

    const stale = snapshotKeysToDelete(objects, board.snapshotSeq, now);
    // One call a board, unless a board has more than a store takes at once.
    for (let i = 0; i < stale.length; i += DELETE_BATCH) {
      await deps.blobs.delete(stale.slice(i, i + DELETE_BATCH));
    }
    deleted += stale.length;
  }
  return { boards: rows.length, deleted };
}
