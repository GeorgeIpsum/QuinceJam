import { boardAcl, boards, withWorkspace } from "@quincejam/db";
import { DOC_CODEC, DOC_SCHEMA_VERSION } from "@quincejam/protocol/constants";
import {
  type BoardList,
  BoardListQuerySchema,
  BoardListSchema,
  BoardSchema,
  CreateBoardRequestSchema,
  UpdateBoardRequestSchema,
} from "@quincejam/protocol/dto";
import { QjError } from "@quincejam/protocol/errors";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { uuidv7 } from "uuidv7";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import { type BoardRow, callerId, requireBoard, requireWorkspace } from "../lib/access";
import { op } from "../lib/describe";
import { toBoard } from "../lib/dto";
import { audit, domainEvent } from "../lib/events";
import { decodeTimeCursor, encodeCursor } from "../lib/pagination";
import { revokeAllSockets } from "../lib/room";
import { slugify } from "../lib/slug";
import { releaseEntitlement, requireAuth, requireEntitlement, validate } from "../middleware";

const TAG = "boards";
const QUOTA = "boards.max_per_workspace";

const BoardParamSchema = z.object({ boardId: z.uuid() });

export function registerBoards(app: Hono<AppEnv>): void {
  app.get(
    "/v1/boards",
    op({
      operationId: "boardsList",
      tag: TAG,
      mcp: { tool: "boards_list", readOnly: true },
      ok: { status: 200, schema: BoardListSchema },
    }),
    requireAuth({ scopes: ["boards:read"] }),
    validate("query", BoardListQuerySchema),
    async (c) => {
      const { workspace_id, cursor, limit } = c.req.valid("query");
      const after = cursor === undefined ? undefined : decodeTimeCursor(cursor);
      const { workspaceId } = await requireWorkspace(c, workspace_id, "member");
      const rows = await listBoards(c, workspaceId, { after, limit: limit + 1 });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return c.json({
        items: page.map(toBoard),
        ...(last &&
          rows.length > limit && {
            next_cursor: encodeCursor([last.updatedAt.toISOString(), last.id]),
          }),
      } satisfies BoardList);
    },
  );

  app.post(
    "/v1/boards",
    op({
      operationId: "boardsCreate",
      tag: TAG,
      mcp: { tool: "boards_create", readOnly: false },
      ok: { status: 201, schema: BoardSchema },
    }),
    requireAuth({ scopes: ["boards:write"] }),
    validate("json", CreateBoardRequestSchema),
    requireEntitlement(QUOTA),
    async (c) => {
      const { workspace_id, title, visibility } = c.req.valid("json");
      const { workspaceId } = await requireWorkspace(c, workspace_id, "member");
      const row = await createBoard(c, { workspaceId, title, visibility });
      publish(c, row, "board.create", "board.created");
      return c.json(toBoard(row), 201);
    },
  );

  app.get(
    "/v1/boards/:boardId",
    op({
      operationId: "boardsGet",
      tag: TAG,
      mcp: { tool: "boards_get", readOnly: true },
      ok: { status: 200, schema: BoardSchema },
    }),
    requireAuth({ scopes: ["boards:read"], allowAnonymous: true, allowShareLink: true }),
    validate("param", BoardParamSchema),
    async (c) => {
      const { board } = await requireBoard(c, c.req.valid("param").boardId, "viewer", {
        allowShareLink: true,
      });
      return c.json(toBoard(board));
    },
  );

  app.patch(
    "/v1/boards/:boardId",
    op({
      operationId: "boardsUpdate",
      tag: TAG,
      mcp: { tool: "boards_update", readOnly: false },
      ok: { status: 200, schema: BoardSchema },
    }),
    requireAuth({ scopes: ["boards:write"] }),
    validate("param", BoardParamSchema),
    validate("json", UpdateBoardRequestSchema),
    async (c) => {
      const { board } = await requireBoard(c, c.req.valid("param").boardId, "editor");
      const { title, visibility, archived } = c.req.valid("json");
      const now = new Date();
      const { before, row } = await updateLiveBoard(c, board, {
        title,
        visibility,
        archivedAt: archived === undefined ? undefined : archived ? now : null,
        updatedAt: now,
      });
      // Open sockets keep the role of their ticket. Members were editors through the visibility,
      // and an archived board is read-only, so both changes end every socket: one call for both.
      const hidden = before.visibility === "workspace" && row.visibility !== "workspace";
      const archivedNow = before.archivedAt === null && row.archivedAt !== null;
      if (hidden || archivedNow) revokeAllSockets(c, row);
      publish(c, row, "board.update", "board.updated");
      return c.json(toBoard(row));
    },
  );

  app.delete(
    "/v1/boards/:boardId",
    op({
      operationId: "boardsDelete",
      tag: TAG,
      mcp: { tool: "boards_delete", readOnly: false },
      ok: { status: 204 },
    }),
    requireAuth({ scopes: ["boards:write"] }),
    validate("param", BoardParamSchema),
    async (c) => {
      const { board } = await requireBoard(c, c.req.valid("param").boardId, "owner");
      const now = new Date();
      const { row } = await updateLiveBoard(c, board, { deletedAt: now, updatedAt: now });
      revokeAllSockets(c, row); // before the release, which can take two calls of the meter
      await releaseEntitlement(c, row.workspaceId, QUOTA);
      publish(c, row, "board.delete", "board.deleted");
      return c.body(null, 204);
    },
  );
}

/** `updated_at` as precise as a cursor, which holds a JavaScript date. */
const updatedAtMs = sql`date_trunc('milliseconds', ${boards.updatedAt})`;

/**
 * The live boards of a workspace that the calling member can see, last updated first. The second
 * query goes through Hyperdrive's cache: it must stay outside a transaction and call no volatile
 * function. Outside `withWorkspace` no row policy applies, so its filters are the access check.
 */
async function listBoards(
  c: Context<AppEnv>,
  workspaceId: string,
  { after, limit }: { after?: [updatedAt: string, id: string]; limit: number },
): Promise<BoardRow[]> {
  const entryOf = (type: "user" | "workspace", id: string) =>
    and(eq(boardAcl.principalType, type), eq(boardAcl.principalId, id));
  const shared = await c.var
    .db("nocache")
    .selectDistinct({ id: boards.id })
    .from(boards)
    .innerJoin(boardAcl, eq(boardAcl.boardId, boards.id))
    .where(
      and(
        eq(boards.workspaceId, workspaceId),
        isNull(boards.deletedAt),
        or(entryOf("user", callerId(c)), entryOf("workspace", workspaceId)),
      ),
    )
    .orderBy(boards.id);
  // One array parameter keeps the statement the same for any number of ids.
  const sharedIds = `{${shared.map(({ id }) => id).join(",")}}`;

  return c.var
    .db("cached")
    .select()
    .from(boards)
    .where(
      and(
        eq(boards.workspaceId, workspaceId),
        isNull(boards.deletedAt),
        or(eq(boards.visibility, "workspace"), sql`${boards.id} = any(${sharedIds}::uuid[])`),
        after &&
          sql`(${updatedAtMs}, ${boards.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)`,
      ),
    )
    .orderBy(desc(updatedAtMs), desc(boards.id))
    .limit(limit);
}

/** Inserts the board and its creator's owner entry. */
async function createBoard(
  c: Context<AppEnv>,
  input: Pick<BoardRow, "workspaceId" | "title" | "visibility">,
): Promise<BoardRow> {
  const { workspaceId, title } = input;
  const userId = callerId(c);
  const id = uuidv7();
  const now = new Date();
  return withWorkspace(c.var.db("nocache"), { workspaceId, userId }, async (tx) => {
    const [row] = await tx
      .insert(boards)
      .values({
        ...input,
        id,
        slug: `${slugify(title, "board")}-${id.slice(-6)}`,
        roomMode: "hosted",
        docCodec: DOC_CODEC,
        docSchemaVersion: DOC_SCHEMA_VERSION,
        createdBy: userId,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new Error("The board insert returned no row");
    await tx.insert(boardAcl).values({
      boardId: id,
      principalType: "user",
      principalId: userId,
      role: "owner",
      grantedBy: userId,
    });
    return row;
  });
}

/**
 * Changes a board that is not deleted and returns it as it was and as it is. The row lock makes
 * changes of one board wait for each other, so each sees what the one before it left: of two
 * concurrent deletes only one finds the board, and its quota is released once.
 */
async function updateLiveBoard(
  c: Context<AppEnv>,
  { id, workspaceId }: BoardRow,
  values: Partial<typeof boards.$inferInsert>,
): Promise<{ before: BoardRow; row: BoardRow }> {
  const isLive = and(eq(boards.id, id), isNull(boards.deletedAt));
  return withWorkspace(c.var.db("nocache"), { workspaceId, userId: callerId(c) }, async (tx) => {
    const [before] = await tx.select().from(boards).where(isLive).for("no key update");
    if (!before) throw new QjError("NOT_FOUND", "Board not found");
    const [row] = await tx.update(boards).set(values).where(isLive).returning();
    if (!row) throw new Error("The board update returned no row");
    return { before, row };
  });
}

function publish(
  c: Context<AppEnv>,
  row: BoardRow,
  action: string,
  eventType: "board.created" | "board.updated" | "board.deleted",
): void {
  const { id, workspaceId } = row;
  audit(c, { workspaceId, action, targetType: "board", targetId: id });
  domainEvent(c, { workspaceId, eventType, data: { board: toBoard(row) } });
}
