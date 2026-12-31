import { boardAcl, boards, boardVersions, type Db, shareLinks, usageEvents } from "@quincejam/db";
import { and, eq, inArray } from "drizzle-orm";

const ROLE_RANK = { viewer: 1, commenter: 2, editor: 3, owner: 4 } as const;

/**
 * Moves everything a guest made or was granted to the user they signed in as. On a board where both
 * have an ACL row, the row with the higher role stays. Better Auth deletes the guest afterwards.
 */
export async function linkAnonymousUser(
  db: Db,
  anonymousUserId: string,
  newUserId: string,
): Promise<void> {
  // Better Auth also calls this when the sign-in keeps the same user.
  if (anonymousUserId === newUserId) return;

  await db.transaction(async (tx) => {
    await tx
      .update(boards)
      .set({ createdBy: newUserId })
      .where(eq(boards.createdBy, anonymousUserId));
    await tx
      .update(boardAcl)
      .set({ grantedBy: newUserId })
      .where(eq(boardAcl.grantedBy, anonymousUserId));
    await tx
      .update(shareLinks)
      .set({ createdBy: newUserId })
      .where(eq(shareLinks.createdBy, anonymousUserId));
    await tx
      .update(boardVersions)
      .set({ authorId: newUserId })
      .where(eq(boardVersions.authorId, anonymousUserId));
    await tx
      .update(usageEvents)
      .set({ userId: newUserId })
      .where(eq(usageEvents.userId, anonymousUserId));

    const rowsOf = (userId: string) =>
      and(eq(boardAcl.principalType, "user"), eq(boardAcl.principalId, userId));
    const guestRows = await tx.select().from(boardAcl).where(rowsOf(anonymousUserId)).for("update");
    if (guestRows.length === 0) return;
    const guestRoles = new Map(guestRows.map((row) => [row.boardId, row.role]));
    const conflicts = await tx
      .select()
      .from(boardAcl)
      .where(and(rowsOf(newUserId), inArray(boardAcl.boardId, [...guestRoles.keys()])))
      .for("update");

    const dropFromGuest: string[] = [];
    const dropFromUser: string[] = [];
    for (const { boardId, role } of conflicts) {
      const guestRole = guestRoles.get(boardId);
      const guestWins = guestRole !== undefined && ROLE_RANK[guestRole] > ROLE_RANK[role];
      (guestWins ? dropFromUser : dropFromGuest).push(boardId);
    }
    const drop = (userId: string, boardIds: string[]) =>
      tx.delete(boardAcl).where(and(rowsOf(userId), inArray(boardAcl.boardId, boardIds)));
    if (dropFromGuest.length > 0) await drop(anonymousUserId, dropFromGuest);
    if (dropFromUser.length > 0) await drop(newUserId, dropFromUser);
    await tx.update(boardAcl).set({ principalId: newUserId }).where(rowsOf(anonymousUserId));
  });
}
