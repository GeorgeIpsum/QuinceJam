import { type SQL, sql } from "drizzle-orm";
import { type AnyPgColumn, type PgPolicy, pgPolicy } from "drizzle-orm/pg-core";
import { appUser } from "./enums";

/**
 * The workspace of the current transaction, or NULL. A pooled connection that has run a workspace
 * transaction reports the setting as an empty string, which `nullif` keeps away from the uuid cast.
 */
export const currentWorkspaceId: SQL = sql`nullif(current_setting('app.workspace_id', true), '')::uuid`;

/** For tables that have a workspace_id column. */
export function workspacePolicy(table: string, workspaceIdColumn: AnyPgColumn): PgPolicy {
  return isolationPolicy(table, sql`${workspaceIdColumn} = ${currentWorkspaceId}`);
}

/** For tables that reach their workspace through boards. */
export function boardChildPolicy(table: string, boardIdColumn: AnyPgColumn): PgPolicy {
  return isolationPolicy(
    table,
    sql`exists (select 1 from boards b where b.id = ${boardIdColumn} and b.workspace_id = ${currentWorkspaceId})`,
  );
}

/** For tables that reach their workspace through webhooks. */
export function webhookChildPolicy(table: string, webhookIdColumn: AnyPgColumn): PgPolicy {
  return isolationPolicy(
    table,
    sql`exists (select 1 from webhooks w where w.id = ${webhookIdColumn} and w.workspace_id = ${currentWorkspaceId})`,
  );
}

function isolationPolicy(table: string, condition: SQL): PgPolicy {
  return pgPolicy(`${table}_workspace_isolation`, {
    as: "permissive",
    for: "all",
    to: appUser,
    using: condition,
    withCheck: condition,
  });
}
