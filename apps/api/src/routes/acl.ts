import { boardAcl, boards, member, type Tx, user, withWorkspace } from "@quincejam/db";
import type { TicketRole } from "@quincejam/protocol/constants";
import {
  AclEntrySchema,
  type AclList,
  AclListSchema,
  type PutAclRequest,
  PutAclRequestSchema,
} from "@quincejam/protocol/dto";
import { QjError } from "@quincejam/protocol/errors";
import { boardRoomStub } from "@quincejam/protocol/rpc";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import { type BoardRow, callerId, ROLE_RANK, requireBoard } from "../lib/access";
import { op } from "../lib/describe";
import { toAclEntry } from "../lib/dto";
import { audit } from "../lib/events";
import { retryOnce } from "../lib/retry";
import { defer, requireAuth, validate } from "../middleware";

const TAG = "boards";

type AclRow = typeof boardAcl.$inferSelect;
type AclPrincipal = Pick<AclRow, "principalType" | "principalId">;

const BoardParamSchema = z.object({ boardId: z.uuid() });
const AclParamSchema = BoardParamSchema.extend({
  principalType: PutAclRequestSchema.shape.principal_type,
  principalId: z.uuid(),
});

export function registerAcl(app: Hono<AppEnv>): void {
  app.get(
    "/v1/boards/:boardId/acl",
    op({ operationId: "boardAclList", tag: TAG, ok: { status: 200, schema: AclListSchema } }),
    requireAuth({ scopes: ["boards:read"] }),
    validate("param", BoardParamSchema),
    async (c) => {
      const { board } = await requireBoard(c, c.req.valid("param").boardId, "owner");
      const rows = await c.var
        .db("nocache")
        .select()
        .from(boardAcl)
        .where(eq(boardAcl.boardId, board.id))
        .orderBy(asc(boardAcl.createdAt), asc(boardAcl.principalId));
      return c.json({ items: rows.map(toAclEntry) } satisfies AclList);
    },
  );

  app.put(
    "/v1/boards/:boardId/acl",
    op({
      operationId: "boardAclPut",
      tag: TAG,
      ok: { status: 200, schema: AclEntrySchema },
      errors: [400, 401, 403, 404, 409, 429],
    }),
    requireAuth({ scopes: ["boards:write"] }),
    validate("param", BoardParamSchema),
    validate("json", PutAclRequestSchema),
    async (c) => {
      const { board } = await requireBoard(c, c.req.valid("param").boardId, "owner");
      const { row, previousRole } = await putEntry(c, board, c.req.valid("json"));
      if (previousRole && ROLE_RANK[row.role] < ROLE_RANK[previousRole]) {
        revokeSockets(c, board, { ...row, role: previousRole });
      }
      auditEntry(c, board, "acl.put", row);
      return c.json(toAclEntry(row));
    },
  );

  app.delete(
    "/v1/boards/:boardId/acl/:principalType/:principalId",
    op({
      operationId: "boardAclDelete",
      tag: TAG,
      ok: { status: 204 },
      errors: [400, 401, 403, 404, 409, 429],
    }),
    requireAuth({ scopes: ["boards:write"] }),
    validate("param", AclParamSchema),
    async (c) => {
      const { boardId, ...target } = c.req.valid("param");
      const { board } = await requireBoard(c, boardId, "owner");
      const row = await deleteEntry(c, board, target);
      revokeSockets(c, board, row);
      auditEntry(c, board, "acl.delete", row);
      return c.body(null, 204);
    },
  );
}

/** Grants a role or changes it. `previousRole` is undefined for a new entry. */
function putEntry(
  c: Context<AppEnv>,
  board: BoardRow,
  { principal_type: principalType, principal_id, role }: PutAclRequest,
): Promise<{ row: AclRow; previousRole: TicketRole | undefined }> {
  const principalId = principal_id.toLowerCase(); // as Postgres returns UUIDs
  if (principalType === "workspace") {
    if (principalId !== board.workspaceId) {
      throw new QjError("BAD_REQUEST", "A board can be shared only with its own workspace");
    }
    if (role === "owner") throw new QjError("BAD_REQUEST", "A workspace cannot own a board");
  }

  const grantedBy = callerId(c);
  return changeAcl(c, board, async (tx) => {
    if (principalType === "user") {
      const [found] = await tx.select({ id: user.id }).from(user).where(eq(user.id, principalId));
      if (!found) throw new QjError("NOT_FOUND", "User not found");
    }
    const [previous] = await tx
      .select({ role: boardAcl.role })
      .from(boardAcl)
      .where(isEntry(board, { principalType, principalId }));
    const [row] = await tx
      .insert(boardAcl)
      .values({ boardId: board.id, principalType, principalId, role, grantedBy })
      .onConflictDoUpdate({
        target: [boardAcl.boardId, boardAcl.principalType, boardAcl.principalId],
        set: { role, grantedBy },
      })
      .returning();
    if (!row) throw new Error("The ACL upsert returned no row");
    return { row, previousRole: previous?.role };
  });
}

function deleteEntry(c: Context<AppEnv>, board: BoardRow, target: AclPrincipal): Promise<AclRow> {
  return changeAcl(c, board, async (tx) => {
    const [row] = await tx.delete(boardAcl).where(isEntry(board, target)).returning();
    if (!row) throw new QjError("NOT_FOUND", "ACL entry not found");
    return row;
  });
}

/**
 * Runs one change of the board's ACL and undoes it when it leaves no owner. The row lock makes
 * changes of one board wait for each other, so two owners cannot remove each other at once.
 */
function changeAcl<T>(
  c: Context<AppEnv>,
  { id, workspaceId }: BoardRow,
  change: (tx: Tx) => Promise<T>,
): Promise<T> {
  return withWorkspace(c.var.db("nocache"), { workspaceId, userId: callerId(c) }, async (tx) => {
    const [locked] = await tx
      .select({ id: boards.id })
      .from(boards)
      .where(and(eq(boards.id, id), isNull(boards.deletedAt)))
      .for("no key update");
    if (!locked) throw new QjError("NOT_FOUND", "Board not found");

    const result = await change(tx);
    const [owner] = await tx
      .select({ id: boardAcl.principalId })
      .from(boardAcl)
      .where(
        and(
          eq(boardAcl.boardId, id),
          eq(boardAcl.principalType, "user"),
          eq(boardAcl.role, "owner"),
        ),
      )
      .limit(1);
    if (!owner) throw new QjError("CONFLICT", "a board needs at least one owner");
    return result;
  });
}

function isEntry(board: BoardRow, { principalType, principalId }: AclPrincipal) {
  return and(
    eq(boardAcl.boardId, board.id),
    eq(boardAcl.principalType, principalType),
    eq(boardAcl.principalId, principalId),
  );
}

/**
 * Closes the live sockets of everyone who held a role through `before`, an entry that was lowered or
 * removed: their ticket still carries the old role. Runs as deferred work, because the ACL change is
 * committed and repeating the request would not revoke again. A call that fails twice is logged,
 * and those sockets keep the old role until they reconnect.
 */
function revokeSockets(c: Context<AppEnv>, board: BoardRow, before: AclRow): void {
  const revokeAll = async () => {
    const userIds =
      before.principalType === "user"
        ? [before.principalId]
        : await membersRelyingOn(c, board, before.role);
    const results = await Promise.allSettled(
      userIds.map((userId) =>
        retryOnce(() =>
          boardRoomStub(c.env.BOARD_ROOM, board.id).revoke(userId, { reqId: c.var.reqId }),
        ),
      ),
    );
    const failed = results.flatMap((result, i) =>
      result.status === "rejected" ? [{ userId: userIds[i], err: result.reason }] : [],
    );
    const [first] = failed;
    if (first) {
      c.var.log.error("could not revoke board sockets", {
        bid: board.id,
        userIds: failed.map(({ userId }) => userId),
        err: first.err,
      });
    }
  };
  defer(c, revokeAll());
}

/** The members whose own entry and the board's visibility give them less than the workspace's `role`. */
async function membersRelyingOn(
  c: Context<AppEnv>,
  board: BoardRow,
  role: TicketRole,
): Promise<string[]> {
  // Members are editors of such a board, and a workspace entry gives no more than that.
  if (board.visibility === "workspace") return [];
  const members = await c.var
    .db("nocache")
    .select({ userId: member.userId, ownRole: boardAcl.role })
    .from(member)
    .leftJoin(
      boardAcl,
      and(
        eq(boardAcl.boardId, board.id),
        eq(boardAcl.principalType, "user"),
        eq(boardAcl.principalId, member.userId),
      ),
    )
    .where(eq(member.workspaceId, board.workspaceId));
  return members
    .filter(({ ownRole }) => !ownRole || ROLE_RANK[ownRole] < ROLE_RANK[role])
    .map(({ userId }) => userId);
}

function auditEntry(
  c: Context<AppEnv>,
  board: BoardRow,
  action: "acl.put" | "acl.delete",
  { principalType, principalId, role }: AclRow,
): void {
  audit(c, {
    workspaceId: board.workspaceId,
    action,
    targetType: "board",
    targetId: board.id,
    meta: { principalType, principalId, role },
  });
}
