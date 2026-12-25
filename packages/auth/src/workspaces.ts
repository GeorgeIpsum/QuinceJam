import { type Db, type DbOrTx, member, workspace } from "@quincejam/db";
import { asc, eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";

/** Inserts the workspace and its owner's membership in one transaction. */
export async function createWorkspace(
  db: DbOrTx,
  input: { name: string; slug: string; ownerId: string; metadata?: Record<string, unknown> },
): Promise<typeof workspace.$inferSelect> {
  const { name, slug, ownerId, metadata } = input;
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(workspace)
      .values({ id: uuidv7(), name, slug, metadata: metadata && JSON.stringify(metadata) })
      .returning();
    if (!row) throw new Error("The insert returned no row");
    await tx
      .insert(member)
      .values({ id: uuidv7(), workspaceId: row.id, userId: ownerId, role: "owner" });
    return row;
  });
}

export function createPersonalWorkspace(
  db: DbOrTx,
  user: { id: string },
): Promise<typeof workspace.$inferSelect> {
  return createWorkspace(db, {
    name: "Personal",
    slug: `personal-${user.id.replaceAll("-", "").slice(-12)}`,
    ownerId: user.id,
    metadata: { personal: true },
  });
}

/** The workspace of the user's oldest membership, or `null` when there is none. */
export async function firstWorkspaceId(db: Db, userId: string): Promise<string | null> {
  const [row] = await db
    .select({ workspaceId: member.workspaceId })
    .from(member)
    .where(eq(member.userId, userId))
    .orderBy(asc(member.createdAt), asc(member.id))
    .limit(1);
  return row?.workspaceId ?? null;
}
