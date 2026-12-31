import { type SQL, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { DbOrTx } from "./client";
import { auditEvents } from "./schema";

export interface RecordAuditInput {
  /** Defaults to a new UUIDv7. The jobs consumer passes the queue message id. */
  id?: string;
  workspaceId: string;
  actorType: "user" | "api_key" | "system" | "share_link";
  actorId: string;
  action: string;
  targetType: string;
  targetId: string;
  /** Stored as NULL when Postgres does not accept it as an address. */
  ip?: string | null;
  userAgent?: string | null;
  meta?: Record<string, unknown>;
  createdAt?: Date;
}

/** One insert with ON CONFLICT (id) DO NOTHING. inserted is false when a row with that id already exists. */
export async function recordAudit(
  db: DbOrTx,
  input: RecordAuditInput,
): Promise<{ inserted: boolean }> {
  const rows = await db
    .insert(auditEvents)
    .values({
      id: input.id ?? uuidv7(),
      workspaceId: input.workspaceId,
      actorType: input.actorType,
      actorId: input.actorId,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId,
      ip: input.ip ? inetOrNull(input.ip) : null,
      userAgent: input.userAgent,
      meta: input.meta ?? {},
      createdAt: input.createdAt ?? new Date(),
    })
    .onConflictDoNothing({ target: auditEvents.id })
    .returning({ id: auditEvents.id });
  return { inserted: rows.length === 1 };
}

/**
 * The address, or NULL when Postgres cannot parse it. The materialized CTE is required: without it
 * the bound parameter is cast while the statement is planned, before the CASE can guard the cast.
 */
function inetOrNull(ip: string): SQL {
  return sql`(with v as materialized (select ${ip}::text as ip) select case when pg_input_is_valid(v.ip, 'inet') then v.ip::inet end from v)`;
}
