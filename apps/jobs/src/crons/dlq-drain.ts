import { DLQ_ARCHIVE_RETENTION_DAYS, DLQ_PREFIX, parseDeadLetterKey, utcDay } from "../dead-letter";
import type { JobsDeps } from "../deps";

const DAY_MS = 86_400_000;

/**
 * Nightly: deletes dead-letter archives whose day is more than 30 days back and counts the rest
 * by origin queue, so what is waiting for a human shows up in the log every night. A key that
 * does not parse is neither deleted nor counted.
 */
export async function drainDeadLetters(
  deps: JobsDeps,
): Promise<{ kept: number; purged: number; byQueue: Record<string, number> }> {
  const cutoff = utcDay(new Date(deps.now().getTime() - DLQ_ARCHIVE_RETENTION_DAYS * DAY_MS));
  const byQueue: Record<string, number> = {};
  let kept = 0;
  let purged = 0;

  let cursor: string | undefined;
  do {
    const page = await deps.blobs.list({ prefix: DLQ_PREFIX, cursor });
    const stale: string[] = [];
    for (const { key } of page.objects) {
      const parsed = parseDeadLetterKey(key);
      if (!parsed) continue;
      // Both are `yyyy-mm-dd`, so string order is date order.
      if (parsed.day < cutoff) {
        stale.push(key);
      } else {
        kept += 1;
        byQueue[parsed.queue] = (byQueue[parsed.queue] ?? 0) + 1;
      }
    }
    if (stale.length > 0) {
      await deps.blobs.delete(stale);
      purged += stale.length;
    }
    cursor = page.cursor ?? undefined;
  } while (cursor);

  const summary = { kept, purged, byQueue };
  if (kept > 0) deps.log.warn("dlq.summary", summary);
  else deps.log.info("dlq.summary", summary);
  return summary;
}
