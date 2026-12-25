import { DurableObject } from "cloudflare:workers";
import { type Blobs, getBlobs } from "@quincejam/adapters";
import { canEdit, type TicketClaims } from "@quincejam/auth/ticket";
import { migrateBoardRoom } from "@quincejam/do-schema";
import { EntitlementExceededError } from "@quincejam/entitlements";
import { createLogger, metric } from "@quincejam/log";
import { DOC_CODEC } from "@quincejam/protocol/constants";
import { isQjError, QjError } from "@quincejam/protocol/errors";
import { frame } from "@quincejam/protocol/frames";
import type { EventsMessage } from "@quincejam/protocol/queue";
import type { BoardRoomRpc, BoardRoomStats } from "@quincejam/protocol/rpc";
import type { RtEnv } from "../env";
import { errorResponse, requestIdOf, upgradeRequired } from "../http";
import type { SyncEngine } from "../sync/engine";
import { LoroEngineFactory } from "../sync/loro-engine";
import { authenticate } from "../ticket";
import { newBucket } from "../ws/bucket";
import {
  attachmentOf,
  liveSockets,
  peerOf,
  replaceable,
  type SocketAttachment,
  sendAll,
} from "../ws/sockets";
import { BoardStore } from "./store";

const EDITOR_TAG = "cap:edit";

/** One board: its document, its sockets and its persistence. */
export class BoardRoom extends DurableObject<RtEnv> implements BoardRoomRpc {
  // Public so that tests can inspect, replace or spy on them. RPC reaches prototype methods only.
  engine: SyncEngine | null = null;
  blobs: Blobs;
  /** Owned by the instance: `env` is shared by every object in the isolate. */
  events: { send(message: EventsMessage): Promise<void> };

  private readonly store: BoardStore;
  private loading: Promise<SyncEngine> | null = null;
  private readonly log = createLogger({ svc: "rt" });

  constructor(ctx: DurableObjectState, env: RtEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => migrateBoardRoom(ctx.storage.sql));
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.store = new BoardStore(ctx.storage);
    this.blobs = getBlobs(env);
    this.events = {
      send: async (message) => {
        await env.EVENTS.send(message);
      },
    };
  }

  override async fetch(request: Request): Promise<Response> {
    // The path is /v1/boards/{boardId}/{action}.
    const [boardId = "", action] = new URL(request.url).pathname.split("/").slice(-2);
    const reqId = requestIdOf(request);
    try {
      if (action === "ws") return await this.acceptSocket(request, boardId, reqId);
      throw new QjError("NOT_FOUND", "Not found");
    } catch (err) {
      if (!isQjError(err)) this.log.error("board request failed", { reqId, bid: boardId, err });
      return errorResponse(err);
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    this.announceLeave(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.announceLeave(ws);
  }

  async revoke(): Promise<{ closed: number }> {
    throw new QjError("NOT_IMPLEMENTED");
  }

  async stats(): Promise<BoardRoomStats> {
    throw new QjError("NOT_IMPLEMENTED");
  }

  async exportAt(): Promise<{ key: string; seq: number; sizeBytes: number }> {
    throw new QjError("NOT_IMPLEMENTED");
  }

  async refreshEntitlements(): Promise<void> {
    throw new QjError("NOT_IMPLEMENTED");
  }

  private async acceptSocket(request: Request, boardId: string, rid: string): Promise<Response> {
    upgradeRequired(request);
    const claims = await authenticate(request, this.env, { id: boardId, modes: ["hosted"] });
    const engine = await this.ensureLoaded(claims);

    // No await from here on: two upgrades must not pass the same editor count.
    const { sub: uid, cid, role, anon, mode, lim } = claims;
    const replaced = replaceable(this.ctx, cid, uid);
    if (canEdit(role)) this.assertEditorSlot(lim.editors, replaced);
    for (const old of replaced) old.close(1000, "replaced");

    const { 0: client, 1: server } = new WebSocketPair();
    const tags = [`u:${uid}`, `r:${role}`, `c:${cid}`];
    if (canEdit(role)) tags.push(EDITOR_TAG);
    this.ctx.acceptWebSocket(server, tags);
    const attachment: SocketAttachment = {
      uid,
      cid,
      role,
      anon,
      lim,
      bucket: newBucket(Date.now()),
      rid,
    };
    server.serializeAttachment(attachment);

    const others = liveSockets(this.ctx, undefined, server);
    server.send(
      frame.hello({
        seq: this.store.lastSeq(),
        vv: engine.versionVector(),
        codec: DOC_CODEC,
        peers: others.map((ws) => peerOf(attachmentOf(ws))),
        cid,
        role,
        mode,
      }),
    );
    sendAll(others, frame.join(peerOf(attachment)));
    metric(this.env, "ws_connect", 1, { wid: claims.wid, bid: claims.bid });
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Binds the object to the board and workspace of the ticket and loads the document once, also
   * when several requests arrive together. A failed load is tried again by the next request.
   */
  private async ensureLoaded(claims: TicketClaims): Promise<SyncEngine> {
    this.store.setIdentity(claims.bid, claims.wid);
    if (this.engine) return this.engine;
    this.loading ??= this.loadEngine().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async loadEngine(): Promise<SyncEngine> {
    const { snapshot, updates } = this.store.load();
    this.engine = LoroEngineFactory.loadFrom(snapshot, updates);
    return this.engine;
  }

  /** Throws when the board has no free editor slot; sockets about to be replaced hold none. */
  private assertEditorSlot(limit: number | null, replaced: WebSocket[]): void {
    if (limit === null) return;
    const editors = liveSockets(this.ctx, EDITOR_TAG).filter((ws) => !replaced.includes(ws));
    if (editors.length >= limit) {
      throw new EntitlementExceededError("board.max_concurrent_editors", editors.length, limit);
    }
  }

  /** Tells the others that a client is gone, unless it is still connected through a newer socket. */
  private announceLeave(ws: WebSocket): void {
    const { cid } = attachmentOf(ws);
    if (liveSockets(this.ctx, `c:${cid}`, ws).length > 0) return;
    sendAll(liveSockets(this.ctx, undefined, ws), frame.leave(cid));
  }
}
