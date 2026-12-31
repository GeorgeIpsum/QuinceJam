import { type MintTicketInput, mintTicket } from "@quincejam/auth/ticket";
import { type DbOrTx, recordUsage, shareLinks } from "@quincejam/db";
import { assertEntitlement, type Entitlements, ticketLimits } from "@quincejam/entitlements";
import type { TicketRole } from "@quincejam/protocol/constants";
import {
  type RoomTicketRequest,
  RoomTicketRequestSchema,
  type Ticket,
  TicketRequestSchema,
  TicketSchema,
} from "@quincejam/protocol/dto";
import { QjError } from "@quincejam/protocol/errors";
import { signalingStub } from "@quincejam/protocol/rpc";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { uuidv7 } from "uuidv7";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import { type BoardRow, callerId, ROLE_RANK, requireBoard, requireWorkspace } from "../lib/access";
import { op } from "../lib/describe";
import { entitlementsOf, rateLimit, requireAuth, validate } from "../middleware";

const TAG = "tickets";

const BoardParamSchema = z.object({ boardId: z.uuid() });
const RoomParamSchema = z.object({ roomId: z.uuid() });

export function registerTickets(app: Hono<AppEnv>): void {
  app.post(
    "/v1/boards/:boardId/ticket",
    op({
      operationId: "boardTicketCreate",
      tag: TAG,
      ok: { status: 201, schema: TicketSchema },
    }),
    rateLimit("auth"),
    requireAuth({ scopes: ["boards:read"], allowAnonymous: true }),
    validate("param", BoardParamSchema),
    validate("json", TicketRequestSchema),
    async (c) => {
      // The ticket is dated before the board is read. When the board changes after that read, its
      // room refuses the tickets issued up to the change, and this one must be among them.
      const now = Math.floor(Date.now() / 1000);
      const { board, role } = await requireBoard(c, c.req.valid("param").boardId, "viewer", {
        allowShareLink: true,
      });
      const { workspaceId } = board;
      const { principal } = c.var;
      const db = c.var.db("nocache");
      const linkId =
        principal?.shareLink?.boardId === board.id ? principal.shareLink.id : undefined;

      const isAnonymous = principal?.anonymous === true;
      if (isAnonymous && !(linkId && (await allowsAnonymous(db, linkId)))) {
        throw new QjError("FORBIDDEN", "Guests need a share link that allows them");
      }
      const ents = await entitlementsOf(c, workspaceId);
      if (isAnonymous) assertEntitlement(ents, "guests.allowed");
      // Last, so that a refused request does not use the link up.
      if (linkId) await countShareLinkUse(db, linkId);

      const ticket = await issueTicket(
        c,
        {
          bid: board.id,
          wid: workspaceId,
          role: capRole(c, board, role),
          cid: c.req.valid("json").cid,
          mode: board.roomMode,
          ents,
        },
        { path: `/v1/boards/${board.id}/ws`, usage: { boardId: board.id }, now },
      );
      return c.json(ticket, 201);
    },
  );

  app.post(
    "/v1/rooms/:roomId/ticket",
    op({
      operationId: "roomTicketCreate",
      tag: TAG,
      ok: { status: 201, schema: TicketSchema },
      errors: [400, 401, 403, 404, 409, 429],
    }),
    rateLimit("auth"),
    requireAuth({ scopes: ["boards:write"], allowAnonymous: true }),
    validate("param", RoomParamSchema),
    validate("json", RoomTicketRequestSchema),
    async (c) => {
      const { roomId } = c.req.valid("param");
      const body = c.req.valid("json");
      const { workspaceId, role } = await admitToRoom(c, roomId, body);
      const ents = await entitlementsOf(c, workspaceId);
      assertEntitlement(ents, "rooms.peer_enabled");
      if (!body.host && c.var.principal?.anonymous) assertEntitlement(ents, "guests.allowed");

      const { mode, cid } = body;
      const ticket = await issueTicket(
        c,
        { bid: roomId, wid: workspaceId, role, cid, mode, ents },
        { path: `/v1/rooms/${roomId}/signal`, usage: { boardId: null, meta: { roomId, mode } } },
      );
      return c.json(ticket, 201);
    },
  );
}

/** `http` becomes `ws` and `https` becomes `wss`; a path prefix of `publicRtUrl` is kept. */
export function wsUrl(publicRtUrl: string, path: string, ticket: string): string {
  const base = publicRtUrl.replace(/^http/, "ws").replace(/\/+$/, "");
  return `${base}${path}?ticket=${ticket}`;
}

async function allowsAnonymous(db: DbOrTx, shareLinkId: string): Promise<boolean> {
  const [link] = await db
    .select({ allowAnonymous: shareLinks.allowAnonymous })
    .from(shareLinks)
    .where(eq(shareLinks.id, shareLinkId));
  return link?.allowAnonymous === true;
}

/** One statement, so concurrent requests cannot pass `max_uses`. */
async function countShareLinkUse(db: DbOrTx, shareLinkId: string): Promise<void> {
  const counted = await db
    .update(shareLinks)
    .set({ useCount: sql`${shareLinks.useCount} + 1` })
    .where(
      and(
        eq(shareLinks.id, shareLinkId),
        isNull(shareLinks.revokedAt),
        or(isNull(shareLinks.maxUses), lt(shareLinks.useCount, shareLinks.maxUses)),
      ),
    )
    .returning({ id: shareLinks.id });
  if (counted.length === 0) {
    throw new QjError("SHARE_LINK_INVALID", "This share link is not valid");
  }
}

/** Archived boards are read-only, and so is an API key without `boards:write`. */
function capRole(c: Context<AppEnv>, board: BoardRow, role: TicketRole): TicketRole {
  const { principal } = c.var;
  const isReadOnlyKey = principal?.type === "api_key" && !principal.scopes.includes("boards:write");
  const isCapped = isReadOnlyKey || board.archivedAt !== null;
  return isCapped && ROLE_RANK[role] > ROLE_RANK.viewer ? "viewer" : role;
}

/** The host opens a room for a workspace they are in; everyone else joins one that is open. */
async function admitToRoom(
  c: Context<AppEnv>,
  roomId: string,
  body: RoomTicketRequest,
): Promise<{ workspaceId: string; role: TicketRole }> {
  const roomInfo = () => signalingStub(c.env.SIGNALING, roomId).info({ reqId: c.var.reqId });
  if (!body.host) {
    const { open, workspaceId } = await roomInfo();
    if (!open || !workspaceId) throw new QjError("ROOM_NOT_OPEN", "The host is not connected");
    return { workspaceId, role: "editor" };
  }

  // Before the room is asked, so only a possible host learns whether it is taken.
  if (c.var.principal?.anonymous) throw new QjError("FORBIDDEN", "Guests cannot host a room");
  const { workspaceId } = await requireWorkspace(c, body.workspace_id, "member");
  const { open, hostUid } = await roomInfo();
  if (open && hostUid !== callerId(c)) {
    throw new QjError("ROOM_HOST_TAKEN", "Another user hosts this room");
  }
  return { workspaceId, role: "owner" };
}

/** Mints the caller's ticket and records its session in the usage ledger. */
async function issueTicket(
  c: Context<AppEnv>,
  input: Pick<MintTicketInput, "bid" | "wid" | "role" | "mode"> & {
    cid: string | undefined;
    ents: Entitlements;
  },
  opts: {
    path: string;
    usage: { boardId: string | null; meta?: Record<string, unknown> };
    /** Epoch seconds; the time of the call when left out. */
    now?: number;
  },
): Promise<Ticket> {
  const { ents, cid = uuidv7(), ...rest } = input;
  const userId = callerId(c);
  const { ticket, claims } = await mintTicket(
    {
      ...rest,
      cid,
      sub: userId,
      anon: c.var.principal?.anonymous === true,
      lim: ticketLimits(ents),
    },
    c.env,
    { now: opts.now },
  );
  await recordUsage(c.var.db("nocache"), {
    workspaceId: claims.wid,
    featureKey: "board.session",
    qty: 1,
    idempotencyKey: claims.jti,
    userId,
    ...opts.usage,
  });
  return {
    ticket,
    expires_at: new Date(claims.exp * 1000).toISOString(),
    ws_url: wsUrl(c.env.PUBLIC_RT_URL, opts.path, ticket),
    board_id: claims.bid,
    workspace_id: claims.wid,
    role: claims.role,
    mode: claims.mode,
    cid: claims.cid,
  };
}
