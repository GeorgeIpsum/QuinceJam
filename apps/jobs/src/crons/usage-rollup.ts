import { jobState, usageEvents } from "@quincejam/db";
import { blobKeys } from "@quincejam/db/keys";
import { USAGE_KEYS } from "@quincejam/entitlements";
import { and, asc, gt, inArray, lte, sql } from "drizzle-orm";
import type { JobsDeps } from "../deps";
import { getJobState, type JobStateKey } from "../job-state";

export const ROLLUP_CHUNK = 5_000;
export const ROLLUP_MAX_CHUNKS = 20;
export const ROLLUP_LOCK_TIMEOUT = "5s";
export const LIFETIME_PERIOD_START = "1970-01-01";

const WATERMARK: JobStateKey = "usage.rollup.watermark";

/** One line of `usage/{workspace_id}/{yyyy-mm}.ndjson`. Absent fields are left out, never null. */
export interface UsageLedgerLine {
  id: number;
  workspace_id: string;
  user_id?: string;
  board_id?: string;
  feature_key: string;
  qty: number;
  occurred_at: string;
  idempotency_key: string;
  meta?: Record<string, unknown>;
}

/** The id of the last line of a ledger file, 0 for an empty one. Lines are in id order. */
function lastLedgerId(text: string): number {
  const end = text.trimEnd();
  if (end === "") return 0;
  const { id } = JSON.parse(end.slice(end.lastIndexOf("\n") + 1)) as { id: number };
  return id;
}

/**
 * Read-modify-write of usage/{ws}/{yyyy-mm}.ndjson: object stores have no append, so the file is
 * rewritten whole. Lines with id <= the file's last id are dropped, which makes the write
 * repeatable when the run that made it never advanced the watermark. `lines` must be in id order.
 *
 * A failure names the file: one file that cannot be read, parsed or written stops the rollup of
 * every workspace (the watermark is shared), and the key is what an operator has to repair.
 */
export async function appendUsageLedger(
  deps: JobsDeps,
  workspaceId: string,
  month: string,
  lines: UsageLedgerLine[],
): Promise<{ appended: number }> {
  const key = blobKeys.usageLedger(workspaceId, month);
  try {
    const object = await deps.blobs.get(key);
    const existing = object ? await object.text() : "";
    const lastId = lastLedgerId(existing);
    const fresh = lines.filter((line) => line.id > lastId);
    if (fresh.length === 0) return { appended: 0 };

    const head = existing === "" || existing.endsWith("\n") ? existing : `${existing}\n`;
    const tail = fresh.map((line) => `${JSON.stringify(line)}\n`).join("");
    await deps.blobs.put(key, head + tail, { contentType: "application/x-ndjson" });
    return { appended: fresh.length };
  } catch (cause) {
    throw new Error(`usage ledger ${key} cannot be extended`, { cause });
  }
}

function ledgerLine(row: typeof usageEvents.$inferSelect): UsageLedgerLine {
  const line: UsageLedgerLine = {
    id: row.id,
    workspace_id: row.workspaceId,
    feature_key: row.featureKey,
    qty: row.qty,
    occurred_at: row.occurredAt.toISOString(),
    idempotency_key: row.idempotencyKey,
  };
  if (row.userId) line.user_id = row.userId;
  if (row.boardId) line.board_id = row.boardId;
  if (Object.keys(row.meta).length > 0) line.meta = row.meta;
  return line;
}

/**
 * The upper bound of the next chunk, read while no insert into `usage_events` is in flight. SHARE
 * mode waits for every open insert and holds new ones back, so once the bound is read every row at
 * or below it is committed and every later insert gets an id above it. The lock ends with this
 * transaction, which only reads. Without it, a row whose transaction commits after a higher id
 * was rolled up would stay behind the watermark for good.
 */
async function nextUpperBound(
  deps: JobsDeps,
  last: number,
): Promise<{ upper: number; full: boolean } | null> {
  return deps.db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${ROLLUP_LOCK_TIMEOUT}'`));
    await tx.execute(sql`LOCK TABLE usage_events IN SHARE MODE`);
    const [row] = await tx.execute<{ upper: string | null; n: number }>(sql`
      SELECT max(id) AS upper, count(*)::int AS n
        FROM (SELECT id FROM usage_events WHERE id > ${last} ORDER BY id LIMIT ${ROLLUP_CHUNK}) s`);
    if (!row || row.upper === null) return null;
    return { upper: Number(row.upper), full: row.n === ROLLUP_CHUNK };
  });
}

/** Writes the chunk's events to the ledger files, one file per workspace and UTC month. */
async function writeLedger(deps: JobsDeps, last: number, upper: number): Promise<number> {
  const rows = await deps.db
    .select()
    .from(usageEvents)
    .where(
      and(
        gt(usageEvents.id, last),
        lte(usageEvents.id, upper),
        inArray(usageEvents.featureKey, [...USAGE_KEYS]),
      ),
    )
    .orderBy(asc(usageEvents.id));

  const groups = new Map<
    string,
    { workspaceId: string; month: string; lines: UsageLedgerLine[] }
  >();
  for (const row of rows) {
    const month = row.occurredAt.toISOString().slice(0, 7);
    const groupKey = `${row.workspaceId}/${month}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = { workspaceId: row.workspaceId, month, lines: [] };
      groups.set(groupKey, group);
    }
    group.lines.push(ledgerLine(row));
  }
  for (const { workspaceId, month, lines } of groups.values()) {
    await appendUsageLedger(deps, workspaceId, month, lines);
  }
  return rows.length;
}

/**
 * Moves the watermark from `last` to `upper` and adds the chunk to the month and lifetime
 * counters, in one transaction. False when the watermark is no longer at `last`: another run got
 * there first and has counted these events.
 *
 * `usage_events` has no foreign key and outlives its workspace, while `usage_counters` references
 * `workspace`. Events of a workspace that no longer exists are therefore left out of the counters;
 * without that, one such event would fail this transaction on every run and stop the rollup for
 * every workspace.
 */
async function commitChunk(deps: JobsDeps, last: number, upper: number): Promise<boolean> {
  const keys = sql.join(
    USAGE_KEYS.map((key) => sql`${key}`),
    sql`, `,
  );
  const chunk = sql`id > ${last} AND id <= ${upper} AND feature_key IN (${keys})
    AND EXISTS (SELECT 1 FROM workspace w WHERE w.id = usage_events.workspace_id)`;

  return deps.db.transaction(async (tx) => {
    const moved = await tx.execute(sql`
      UPDATE job_state
         SET value = jsonb_build_object('lastId', ${upper}::bigint), updated_at = now()
       WHERE key = ${WATERMARK} AND (value->>'lastId')::bigint = ${last}
      RETURNING key`);
    if (moved.length === 0) return false;

    await tx.execute(sql`
      INSERT INTO usage_counters (workspace_id, feature_key, period, period_start, qty, updated_at)
      SELECT workspace_id, feature_key, 'month'::usage_period,
             date_trunc('month', occurred_at AT TIME ZONE 'UTC')::date, sum(qty), now()
        FROM usage_events WHERE ${chunk} GROUP BY 1, 2, 4
      UNION ALL
      SELECT workspace_id, feature_key, 'lifetime'::usage_period,
             DATE ${sql.raw(`'${LIFETIME_PERIOD_START}'`)}, sum(qty), now()
        FROM usage_events WHERE ${chunk} GROUP BY 1, 2
      ON CONFLICT (workspace_id, feature_key, period, period_start)
      DO UPDATE SET qty = usage_counters.qty + EXCLUDED.qty, updated_at = EXCLUDED.updated_at`);
    return true;
  });
}

/**
 * Every five minutes: rolls the events above the watermark into the `month` and `lifetime` rows of
 * `usage_counters` and appends them to the NDJSON ledger, in chunks of 5,000 and at most 20 chunks
 * a run. `events` counts the events this run rolled up; `lastId` is the watermark it leaves.
 *
 * The ledger is written before the watermark commits, and an append drops the ids a file already
 * holds, so a failure between the two is repaired by the next run with no duplicate line and no
 * double count. A lock timeout rejects the run; the next one catches up.
 */
export async function rollupUsage(deps: JobsDeps): Promise<{ events: number; lastId: number }> {
  await deps.db
    .insert(jobState)
    .values({ key: WATERMARK, value: { lastId: 0 }, updatedAt: sql`now()` })
    .onConflictDoNothing({ target: jobState.key });
  let last = (await getJobState<{ lastId: number }>(deps.db, WATERMARK))?.lastId ?? 0;

  let events = 0;
  for (let chunk = 0; chunk < ROLLUP_MAX_CHUNKS; chunk += 1) {
    const bound = await nextUpperBound(deps, last);
    if (!bound) break;

    const written = await writeLedger(deps, last, bound.upper);
    if (!(await commitChunk(deps, last, bound.upper))) break;
    events += written;
    last = bound.upper;
    if (!bound.full) break;
  }
  return { events, lastId: last };
}
