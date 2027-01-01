import {
  account,
  boardAcl,
  boards,
  boardVersions,
  member,
  passkey,
  session,
  shareLinks,
  usageEvents,
  user,
} from "@quincejam/db";
import { and, asc, eq, gt, inArray, lt, notExists, sql } from "drizzle-orm";
import type { JobsDeps } from "../deps";

export const ANON_STALE_DAYS = 30;
export const ANON_PURGE_BATCH = 500;
export const ANON_PURGE_MAX_BATCHES = 10;

/**
 * Up to one batch of stale anonymous users, oldest first: created more than 30 days before `now`
 * and without a session that is still valid. A user that a board, a grant, a share link or a
 * board version names as its author is left alone: those columns have no `ON DELETE` action and
 * their rows belong to boards that live on.
 */
async function staleAnonymousIds(deps: JobsDeps, now: Date): Promise<string[]> {
  const { db } = deps;
  const cutoff = new Date(now.getTime() - ANON_STALE_DAYS * 86_400_000);
  const one = { one: sql`1` };
  const rows = await db
    .select({ id: user.id })
    .from(user)
    .where(
      and(
        eq(user.isAnonymous, true),
        lt(user.createdAt, cutoff),
        notExists(
          db
            .select(one)
            .from(session)
            .where(and(eq(session.userId, user.id), gt(session.expiresAt, now))),
        ),
        notExists(db.select(one).from(boards).where(eq(boards.createdBy, user.id))),
        notExists(db.select(one).from(boardAcl).where(eq(boardAcl.grantedBy, user.id))),
        notExists(db.select(one).from(shareLinks).where(eq(shareLinks.createdBy, user.id))),
        notExists(db.select(one).from(boardVersions).where(eq(boardVersions.authorId, user.id))),
      ),
    )
    .orderBy(asc(user.createdAt), asc(user.id))
    .limit(ANON_PURGE_BATCH);
  return rows.map(({ id }) => id);
}

/**
 * Nightly: removes stale anonymous users, 500 a transaction, at most 10 batches a run. Everything
 * that hangs on the user is deleted by name, so the step does not depend on which foreign keys
 * cascade. Their usage events stay in the ledger without the user id.
 */
export async function purgeAnonymousUsers(deps: JobsDeps): Promise<{ purged: number }> {
  const now = deps.now();
  let purged = 0;
  for (let batch = 0; batch < ANON_PURGE_MAX_BATCHES; batch += 1) {
    const ids = await staleAnonymousIds(deps, now);
    if (ids.length === 0) break;

    purged += await deps.db.transaction(async (tx) => {
      await tx
        .delete(boardAcl)
        .where(and(eq(boardAcl.principalType, "user"), inArray(boardAcl.principalId, ids)));
      await tx.delete(session).where(inArray(session.userId, ids));
      await tx.delete(account).where(inArray(account.userId, ids));
      await tx.delete(passkey).where(inArray(passkey.userId, ids));
      await tx.delete(member).where(inArray(member.userId, ids));
      await tx.update(usageEvents).set({ userId: null }).where(inArray(usageEvents.userId, ids));
      const gone = await tx.delete(user).where(inArray(user.id, ids)).returning({ id: user.id });
      return gone.length;
    });

    if (ids.length < ANON_PURGE_BATCH) break;
  }
  return { purged };
}
