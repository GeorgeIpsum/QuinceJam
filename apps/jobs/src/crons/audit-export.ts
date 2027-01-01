import { auditEvents } from "@quincejam/db";
import { blobKeys } from "@quincejam/db/keys";
import { and, asc, eq, gte, lt, sql } from "drizzle-orm";
import { utcDay } from "../dead-letter";
import type { JobsDeps } from "../deps";

export const AUDIT_EXPORT_DAYS = 2;

const AUDIT_EXPORT_PAGE = 5_000;
const DAY_MS = 86_400_000;

/** One line of `audit/{workspace_id}/{yyyy-mm-dd}.ndjson`. Absent fields are left out, never null. */
export interface AuditExportLine {
  id: string;
  workspace_id: string;
  actor_type: string;
  actor_id: string;
  action: string;
  target_type: string;
  target_id: string;
  ip?: string;
  user_agent?: string;
  meta: Record<string, unknown>;
  created_at: string;
}

function exportLine(row: typeof auditEvents.$inferSelect): AuditExportLine {
  const line: AuditExportLine = {
    id: row.id,
    workspace_id: row.workspaceId,
    actor_type: row.actorType,
    actor_id: row.actorId,
    action: row.action,
    target_type: row.targetType,
    target_id: row.targetId,
    meta: row.meta ?? {},
    created_at: row.createdAt.toISOString(),
  };
  if (row.ip) line.ip = row.ip;
  if (row.userAgent) line.user_agent = row.userAgent;
  return line;
}

/**
 * Rewrites `audit/{ws}/{day}.ndjson` for every workspace with rows in [day 00:00Z, next day),
 * ordered by (created_at, id). Object stores have no append, so each file is written whole, and a
 * second run over the same rows writes the same bytes. The rows stay in Postgres.
 */
export async function exportAuditDay(
  deps: JobsDeps,
  day: string,
): Promise<{ workspaces: number; rows: number }> {
  const from = new Date(`${day}T00:00:00.000Z`);
  const to = new Date(from.getTime() + DAY_MS);
  const inDay = and(gte(auditEvents.createdAt, from), lt(auditEvents.createdAt, to));

  const workspaces = await deps.db
    .selectDistinct({ workspaceId: auditEvents.workspaceId })
    .from(auditEvents)
    .where(inDay)
    .orderBy(asc(auditEvents.workspaceId));

  let rows = 0;
  for (const { workspaceId } of workspaces) {
    let text = "";
    // The position is the column's own text: a JavaScript date would drop the microseconds and
    // the next page could then repeat or skip a row.
    let after: { createdAt: string; id: string } | undefined;
    for (;;) {
      const page = await deps.db
        .select({ row: auditEvents, position: sql<string>`${auditEvents.createdAt}::text` })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.workspaceId, workspaceId),
            inDay,
            after
              ? sql`(${auditEvents.createdAt}, ${auditEvents.id}) > (${after.createdAt}::timestamptz, ${after.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id))
        .limit(AUDIT_EXPORT_PAGE);

      for (const { row } of page) text += `${JSON.stringify(exportLine(row))}\n`;
      rows += page.length;
      const lastOfPage = page.at(-1);
      if (!lastOfPage || page.length < AUDIT_EXPORT_PAGE) break;
      after = { createdAt: lastOfPage.position, id: lastOfPage.row.id };
    }
    await deps.blobs.put(blobKeys.auditExport(workspaceId, day), text, {
      contentType: "application/x-ndjson",
    });
  }
  return { workspaces: workspaces.length, rows };
}

/**
 * Nightly: exports the 2 UTC days before `deps.now()`, oldest first. Two days, so that one missed
 * night and `audit.record` messages that arrive late are still covered.
 */
export async function exportAudit(deps: JobsDeps): Promise<{ days: string[]; rows: number }> {
  const now = deps.now().getTime();
  const days: string[] = [];
  let rows = 0;
  for (let back = AUDIT_EXPORT_DAYS; back >= 1; back -= 1) {
    const day = utcDay(new Date(now - back * DAY_MS));
    days.push(day);
    rows += (await exportAuditDay(deps, day)).rows;
  }
  return { days, rows };
}
