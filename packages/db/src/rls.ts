import { sql } from "drizzle-orm";
import type { Db, Tx } from "./client";

export interface RlsContext {
  workspaceId: string;
  userId?: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Runs `fn` in one transaction as `app_user`, scoped to one workspace: the tables with a policy
 * show and accept only that workspace's rows, the others stay unrestricted. The role and the
 * settings end with the transaction. Queries outside it run as the owner role, which row-level
 * security does not restrict. Throws TypeError when workspaceId is not a UUID.
 */
export async function withWorkspace<T>(
  db: Db,
  ctx: RlsContext,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  if (!UUID.test(ctx.workspaceId)) {
    throw new TypeError("withWorkspace: workspaceId must be a UUID");
  }
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('app.workspace_id', ${ctx.workspaceId}, true), set_config('app.user_id', ${ctx.userId ?? ""}, true)`,
    );
    await tx.execute(sql`set local role app_user`);
    return fn(tx);
  });
}
