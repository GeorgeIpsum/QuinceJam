import { type Principal, sha256Hex } from "@quincejam/auth";
import { boardAcl, boards, type DbOrTx, member, shareLinks } from "@quincejam/db";
import type { TicketRole } from "@quincejam/protocol/constants";
import { isQjError, QjError } from "@quincejam/protocol/errors";
import { and, eq, isNull, or } from "drizzle-orm";
import type { Context } from "hono";
import type { AppEnv } from "../app-env";

export type WorkspaceRole = "owner" | "admin" | "member";
export type BoardRow = typeof boards.$inferSelect;

export const ROLE_RANK: Record<TicketRole, number> = {
  viewer: 1,
  commenter: 2,
  editor: 3,
  owner: 4,
};

const WORKSPACE_ROLE_RANK: Record<WorkspaceRole, number> = { member: 1, admin: 2, owner: 3 };

/** The user's role in the workspace; `null` for a non-member. */
export async function workspaceRole(
  db: DbOrTx,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceRole | null> {
  const [row] = await db
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.workspaceId, workspaceId), eq(member.userId, userId)));
  // The table's check constraint allows only these three roles.
  return row ? (row.role as WorkspaceRole) : null;
}

/**
 * The workspace a request is about: `requested`, or else the caller's current one. A workspace the
 * caller is not in, or that is not the API key's own, is `NOT_FOUND`.
 */
export async function requireWorkspace(
  c: Context<AppEnv>,
  requested: string | undefined,
  min: WorkspaceRole,
): Promise<{ workspaceId: string; role: WorkspaceRole }> {
  const principal = currentPrincipal(c);
  const workspaceId = requested ?? principal.workspaceId;
  if (!workspaceId) throw new QjError("BAD_REQUEST", "workspace_id is required");

  const isForeign = principal.type === "api_key" && principal.workspaceId !== workspaceId;
  const role =
    principal.userId && !isForeign
      ? await workspaceRole(c.var.db("nocache"), workspaceId, principal.userId)
      : null;
  if (!role) throw new QjError("NOT_FOUND", "Workspace not found");
  if (WORKSPACE_ROLE_RANK[role] < WORKSPACE_ROLE_RANK[min]) {
    throw new QjError("FORBIDDEN", `This needs the workspace role ${min}`);
  }
  return { workspaceId, role };
}

/**
 * Returns `row` when the caller has the role `min` in its workspace. A missing row and one of a
 * workspace the caller cannot see give the same `NOT_FOUND`, so the answer does not tell which ids
 * exist.
 */
export async function requireOwnRow<Row extends { workspaceId: string }>(
  c: Context<AppEnv>,
  row: Row | undefined,
  label: string,
  min: WorkspaceRole,
): Promise<Row> {
  if (!row) throw new QjError("NOT_FOUND", `${label} not found`);
  try {
    await requireWorkspace(c, row.workspaceId, min);
  } catch (err) {
    if (isQjError(err) && err.code === "NOT_FOUND") {
      throw new QjError("NOT_FOUND", `${label} not found`);
    }
    throw err;
  }
  return row;
}

/**
 * The highest role that the user's ACL entry, the workspace's ACL entry, the board's visibility and
 * the share link give; `null` when none does. The workspace's entry and the visibility count for
 * members only.
 */
export async function boardRole(
  db: DbOrTx,
  input: { board: BoardRow; userId: string | null; shareLink?: Principal["shareLink"] },
): Promise<TicketRole | null> {
  const { board, userId, shareLink } = input;
  const roles: TicketRole[] = [];
  if (shareLink?.boardId === board.id) roles.push(shareLink.role);

  if (userId) {
    const entryOf = (type: "user" | "workspace", id: string) =>
      and(eq(boardAcl.principalType, type), eq(boardAcl.principalId, id));
    const entries = await db
      .select({ type: boardAcl.principalType, role: boardAcl.role })
      .from(boardAcl)
      .where(
        and(
          eq(boardAcl.boardId, board.id),
          or(entryOf("user", userId), entryOf("workspace", board.workspaceId)),
        ),
      );
    const isMember = (await workspaceRole(db, board.workspaceId, userId)) !== null;
    for (const { type, role } of entries) if (type === "user" || isMember) roles.push(role);
    if (isMember && board.visibility === "workspace") roles.push("editor");
  }

  return roles.reduce<TicketRole | null>(
    (best, role) => (best && ROLE_RANK[best] >= ROLE_RANK[role] ? best : role),
    null,
  );
}

/**
 * Loads a board the caller can see and checks their role. A board they cannot see is `NOT_FOUND`.
 * A share link makes its board visible, but its role counts only with `allowShareLink`: a link
 * gives access to the board's content, not to its settings.
 */
export async function requireBoard(
  c: Context<AppEnv>,
  boardId: string,
  min: TicketRole,
  opts: { allowShareLink?: boolean } = {},
): Promise<{ board: BoardRow; role: TicketRole }> {
  const { type, userId, workspaceId, shareLink } = currentPrincipal(c);
  const db = c.var.db("nocache");
  const [board] = await db
    .select()
    .from(boards)
    .where(and(eq(boards.id, boardId), isNull(boards.deletedAt)));

  const isForeign = type === "api_key" && board?.workspaceId !== workspaceId;
  if (!board || isForeign) throw new QjError("NOT_FOUND", "Board not found");
  const role = await boardRole(db, {
    board,
    userId,
    shareLink: opts.allowShareLink ? shareLink : undefined,
  });
  if (!role && shareLink?.boardId !== board.id) throw new QjError("NOT_FOUND", "Board not found");
  if (!role || ROLE_RANK[role] < ROLE_RANK[min]) {
    throw new QjError("FORBIDDEN", `This needs the board role ${min}`);
  }
  return { board, role };
}

/**
 * The usable share link with this token, and its board. Unknown, revoked, expired and used up links
 * and those of a deleted board get the same `SHARE_LINK_INVALID`. Does not check the password.
 */
export async function findShareLink(
  db: DbOrTx,
  token: string,
): Promise<{ link: typeof shareLinks.$inferSelect; board: BoardRow }> {
  const [found] = await db
    .select({ link: shareLinks, board: boards })
    .from(shareLinks)
    .innerJoin(boards, and(eq(boards.id, shareLinks.boardId), isNull(boards.deletedAt)))
    .where(eq(shareLinks.tokenHash, await sha256Hex(token)));
  if (!found || !isUsable(found.link)) {
    throw new QjError("SHARE_LINK_INVALID", "This share link is not valid");
  }
  return found;
}

function isUsable(link: typeof shareLinks.$inferSelect): boolean {
  const usedUp = link.maxUses !== null && link.useCount >= link.maxUses;
  const expired = link.expiresAt !== null && link.expiresAt.getTime() <= Date.now();
  return !link.revokedAt && !expired && !usedUp;
}

/** The user who makes the request, or who owns its API key. */
export function callerId(c: Context<AppEnv>): string {
  const userId = c.var.principal?.userId;
  if (!userId) throw new QjError("UNAUTHENTICATED", "Sign in or send an API key");
  return userId;
}

function currentPrincipal(c: Context<AppEnv>): Principal {
  const { principal } = c.var;
  if (!principal) throw new QjError("UNAUTHENTICATED", "Sign in or send an API key");
  return principal;
}
