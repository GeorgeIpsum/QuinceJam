import { DurableObject } from "cloudflare:workers";
import { type Blobs, getBlobs } from "@quincejam/adapters";
import { canEdit, type TicketClaims, type TicketLimits } from "@quincejam/auth/ticket";
import { blobKeys, parseBoardSnapshotKey } from "@quincejam/db/keys";
import { migrateBoardRoom } from "@quincejam/do-schema";
import { EntitlementExceededError, ticketLimits } from "@quincejam/entitlements";
import { createLogger, metric } from "@quincejam/log";
import {
  DOC_CODEC,
  MAX_FRAME_BYTES,
  type RoomMode,
  type TicketRole,
} from "@quincejam/protocol/constants";
import { isQjError, QjError, WS_CLOSE } from "@quincejam/protocol/errors";
import { FRAME, frame, frameType } from "@quincejam/protocol/frames";
import { type EventsMessage, makeMessage } from "@quincejam/protocol/queue";
import {
  type BoardRoomRpc,
  type BoardRoomStats,
  type LoroFrontiers,
  type RpcMeta,
  workspaceMeterStub,
} from "@quincejam/protocol/rpc";
import { BLOB_RETRY_MS, FLUSH_DELAY_MS, SNAPSHOT_CHUNK_BYTES } from "../constants";
import type { RtEnv } from "../env";
import { errorResponse, readBody, requestIdOf, upgradeRequired } from "../http";
import { abortObject } from "../internal";
import type { SyncEngine } from "../sync/engine";
import { LoroEngineFactory } from "../sync/loro-engine";
import { authenticate } from "../ticket";
import { newBucket } from "../ws/bucket";
import {
  admit,
  attachmentOf,
  liveSockets,
  peerOf,
  replaceable,
  type SocketAttachment,
  sendAll,
  sendError,
  shut,
} from "../ws/sockets";
import { shouldSnapshot } from "./policy";
import { BoardStore } from "./store";

const EDITOR_TAG = "cap:edit";
/** The only mode a board room accepts. */
const ROOM_MODE: RoomMode = "hosted";

/**
 * An update that builds on changes the server does not have: an earlier update of the client was
 * refused, or the server lost its unsaved tail. 409 over REST; on a socket a new HELLO, not an error.
 */
class OutOfSyncError extends QjError {
  constructor() {
    super("CONFLICT", "update depends on changes the server does not have");
  }
}

type AuditMessage = Extract<EventsMessage, { type: "audit.record" }>;
type SnapshottedMessage = Extract<EventsMessage, { type: "board.snapshotted" }>;

interface SnapshotUpload {
  bytes: Uint8Array;
  seq: number;
  frontiers: LoroFrontiers;
  editedAt: number;
  /** The request id of the last writer, when it is still known. */
  rid: string | null;
}

/** One board: its document, its sockets and its persistence. */
export class BoardRoom extends DurableObject<RtEnv> implements BoardRoomRpc {
  // Public so that tests can inspect, replace or spy on them. RPC reaches prototype methods only.
  engine: SyncEngine | null = null;
  blobs: Blobs;
  /** Owned by the instance: `env` is shared by every object in the isolate. */
  events: { send(message: EventsMessage): Promise<void> };

  /** What was accepted since the last flush. `dirty`: the document moved on, so there is work. */
  readonly pending: { bytes: number; authors: Set<string>; dirty: boolean; rid: string | null } = {
    bytes: 0,
    authors: new Set(),
    dirty: false,
    rid: null,
  };

  /** No retry of a failed upload before this time. In memory: losing it costs one early retry. */
  nextUploadAt = 0;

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
      if (action === "snapshot" && request.method === "GET") {
        return await this.readSnapshot(request, boardId);
      }
      if (action === "updates" && request.method === "POST") {
        return await this.postUpdate(request, boardId, reqId);
      }
      throw new QjError("NOT_FOUND", "Not found");
    } catch (err) {
      if (!isQjError(err)) this.log.error("board request failed", { reqId, bid: boardId, err });
      return errorResponse(err);
    }
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      const admitted = admit(ws, message);
      if (admitted) await this.handleFrame(ws, admitted);
    } catch (err) {
      if (isQjError(err)) {
        sendError(ws, err);
        return;
      }
      // The client is answered first: a fault in storage would also fail the lookups for the log.
      sendError(ws, new QjError("INTERNAL"), true);
      shut(ws, WS_CLOSE.INTERNAL, "internal error");
      const { rid, uid } = attachmentOf(ws);
      const bid = this.store.meta().boardId ?? undefined;
      this.log.error("board message failed", { reqId: rid, bid, uid, err });
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    await this.leave(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.leave(ws);
  }

  /** All persistence starts here: flushes, snapshots and the retry of a failed upload. */
  override async alarm(): Promise<void> {
    const now = Date.now();
    try {
      await this.ensureLoaded();
      // First, so that edits keep reaching SQLite while the blob store is down.
      this.flush(now);
      const sockets = liveSockets(this.ctx).length;
      if (this.pending.dirty || shouldSnapshot({ ...this.store.updateStats(), now, sockets })) {
        // Also replaces a stored snapshot that is still waiting for its upload.
        await this.snapshotNow(now);
      } else if (this.store.snapshotUploadPending()) {
        // An edit pulls the alarm forward to its flush; the upload still waits for its own time.
        if (now >= this.nextUploadAt) await this.retryUpload(now);
        else await this.armAlarm(this.nextUploadAt - now);
      }
    } catch (err) {
      this.log.error("board.alarm", { err, bid: this.store.meta().boardId ?? undefined });
      await this.armAlarm(BLOB_RETRY_MS); // never rely on the 6 built-in retries
      return;
    }
    if (this.pending.dirty) {
      await this.armAlarm(FLUSH_DELAY_MS);
    } else if (liveSockets(this.ctx).length === 0) {
      this.engine = null;
      this.clearPending(); // nothing is unsaved here; the last writer's request id goes too
      // Several sockets closing at once can arm one more alarm during this run, with nothing to do.
      if (!this.store.snapshotUploadPending()) await this.ctx.storage.deleteAlarm();
    }
  }

  /**
   * Synchronous. When pending.dirty and the coalesced update fits one row (<= SNAPSHOT_CHUNK_BYTES):
   * appends it, resets pending, returns its seq. When it does not fit: returns null and leaves
   * pending dirty (the caller must snapshot). When nothing is dirty: returns null.
   */
  flush(now = Date.now()): number | null {
    if (!this.pending.dirty) return null;
    const startedAt = Date.now();
    const { flushedVv, workspaceId, boardId } = this.store.meta();
    const { engine } = this;
    const bytes = engine?.since(flushedVv ?? new Uint8Array(0));
    if (!engine || !bytes) throw new Error("Cannot export the updates since the last flush");
    if (bytes.length > SNAPSHOT_CHUNK_BYTES) return null;

    const [author = "multi", ...others] = this.pending.authors;
    const seq = this.store.appendUpdate(
      bytes,
      others.length > 0 ? "multi" : author,
      engine.versionVector(),
      now,
    );
    // `rid` stays: a snapshot taken after this flush still names the request behind it.
    this.pending.bytes = 0;
    this.pending.authors.clear();
    this.pending.dirty = false;
    metric(this.env, "flush_ms", Date.now() - startedAt, {
      wid: workspaceId ?? undefined,
      bid: boardId ?? undefined,
    });
    return seq;
  }

  /**
   * Forces a snapshot of the current state: SQLite chunks, blob object, board.snapshotted. Rejects
   * with QjError("UPSTREAM_FAILED") when the blob put or the queue send fails; the SQLite snapshot
   * is already written by then, and an alarm is armed to retry the upload.
   */
  async snapshotNow(now = Date.now()): Promise<{ key: string; seq: number; sizeBytes: number }> {
    const engine = await this.ensureLoaded();

    // No await until pending is cleared: an update in between would be dropped from both.
    const seq = this.pending.dirty ? this.store.lastSeq() + 1 : this.store.lastSeq();
    const bytes = engine.snapshot();
    const frontiers = engine.frontiers() as LoroFrontiers;
    this.store.writeSnapshot(bytes, seq, engine.versionVector(), now);
    const { rid } = this.pending;
    this.clearPending();

    const key = await this.upload({ bytes, seq, frontiers, editedAt: now, rid });
    return { key, seq, sizeBytes: bytes.length };
  }

  /**
   * Imports an update, relays it to every live socket but `except` and arms the flush alarm. Throws
   * READ_ONLY, ENTITLEMENT_EXCEEDED for board.max_bytes, BAD_UPDATE, or CONFLICT for an update that
   * depends on changes the server does not have. A refused update leaves no trace.
   */
  async acceptUpdate(
    bytes: Uint8Array,
    from: { uid: string; role: TicketRole; lim: TicketLimits; rid: string },
    except?: WebSocket,
  ): Promise<void> {
    if (!canEdit(from.role)) throw new QjError("READ_ONLY");
    const engine = await this.ensureLoaded();

    const { sizeBytes, workspaceId, boardId } = this.store.meta();
    const current = sizeBytes + this.pending.bytes;
    if (from.lim.bytes !== null && current + bytes.length > from.lim.bytes) {
      throw new EntitlementExceededError("board.max_bytes", current, from.lim.bytes);
    }

    const before = engine.versionVector();
    const { accepted, broadcast } = engine.ingest(bytes, from.uid);
    if (!accepted) throw new QjError("BAD_UPDATE");
    if (broadcast) {
      if (sameBytes(before, engine.versionVector())) {
        // New to the engine, yet nothing was applied: the engine holds it back until the changes
        // it builds on arrive. No flush would save it, and it would then be applied unseen, which
        // turns the sender's resend into a duplicate that reaches no one. A copy of the document
        // made from its snapshot does not carry it.
        this.engine = LoroEngineFactory.loadFrom(engine.snapshot(), []);
        throw new OutOfSyncError();
      }
      this.pending.bytes += bytes.length;
      this.pending.dirty = true;
      this.pending.authors.add(from.uid);
      this.pending.rid = from.rid;
      sendAll(liveSockets(this.ctx), frame.update(bytes), except);
      metric(this.env, "update_bytes", bytes.length, {
        wid: workspaceId ?? undefined,
        bid: boardId ?? undefined,
      });
    }

    if (this.pending.dirty) await this.armAlarm(FLUSH_DELAY_MS);
  }

  async revoke(uid: string, meta?: RpcMeta): Promise<{ closed: number }> {
    const sockets = liveSockets(this.ctx, `u:${uid}`);
    for (const ws of sockets) {
      sendError(ws, new QjError("REVOKED"), true);
      shut(ws, WS_CLOSE.UNAUTHORIZED, "revoked");
    }
    await this.auditRevoke({ uid, closed: sockets.length }, meta);
    return { closed: sockets.length };
  }

  /**
   * For a change that takes access from people the api cannot list cheaply: the board was deleted,
   * archived, or is no longer visible to its workspace. The time is stored first, so that a ticket
   * issued before the change opens nothing afterwards either. Everyone who keeps access needs a
   * ticket issued in a later second.
   */
  async revokeAll(meta?: RpcMeta): Promise<{ closed: number }> {
    this.store.revokeBefore(Math.floor(Date.now() / 1000));
    const sockets = liveSockets(this.ctx);
    for (const ws of sockets) {
      sendError(ws, new QjError("REVOKED"), true);
      shut(ws, WS_CLOSE.UNAUTHORIZED, "revoked");
    }
    await this.auditRevoke({ all: true, closed: sockets.length }, meta);
    return { closed: sockets.length };
  }

  /** Does not load the engine. */
  async stats(): Promise<BoardRoomStats> {
    const { boardId, workspaceId, sizeBytes, snapshotSeq, snapshotKey } = this.store.meta();
    return {
      boardId,
      workspaceId,
      sockets: liveSockets(this.ctx).length,
      editors: liveSockets(this.ctx, EDITOR_TAG).length,
      pendingBytes: this.pending.bytes,
      sizeBytes,
      snapshotSeq,
      snapshotKey,
      updateRows: this.store.updateStats().rows,
      dbBytes: this.ctx.storage.sql.databaseSize,
      engineLoaded: this.engine !== null,
    };
  }

  /** Forces a snapshot of the current state. Exporting an older state is not implemented. */
  async exportAt(
    frontiers: LoroFrontiers | null,
  ): Promise<{ key: string; seq: number; sizeBytes: number }> {
    if (frontiers !== null) {
      throw new QjError("NOT_IMPLEMENTED", "NOT_IMPLEMENTED: export at frontiers");
    }
    if (this.store.meta().boardId === null) {
      throw new QjError("NOT_FOUND", "NOT_FOUND: board room has no state");
    }
    await this.ensureLoaded();
    this.flush();
    return this.snapshotNow();
  }

  /** Gives every live socket the current limits of its user, as a new ticket would. */
  async refreshEntitlements(meta?: RpcMeta): Promise<void> {
    const { workspaceId } = this.store.meta();
    if (workspaceId === null) return;
    const meter = workspaceMeterStub(this.env.WORKSPACE_METER, workspaceId);
    const uids = new Set(liveSockets(this.ctx).map((ws) => attachmentOf(ws).uid));
    for (const userId of uids) {
      const lim = ticketLimits(await meter.getEntitlements({ workspaceId, userId }, meta));
      // Read again after the await: sockets come and go, and each message moves its bucket.
      for (const ws of liveSockets(this.ctx, `u:${userId}`)) {
        ws.serializeAttachment({ ...attachmentOf(ws), lim });
      }
    }
  }

  /** Called by POST /internal/evict only. Aborts the object; storage survives. */
  evictForTest(): void {
    abortObject(this.ctx, this.env);
  }

  /** Verifies the ticket of a request for this board and loads the document. */
  private async authorize(
    request: Request,
    boardId: string,
  ): Promise<{ claims: TicketClaims; engine: SyncEngine }> {
    const claims = await authenticate(request, this.env, { id: boardId, modes: [ROOM_MODE] });
    // Before the load, so that a refused ticket does not give an unopened room its identity.
    this.assertNotRevoked(claims);
    const engine = await this.ensureLoaded(claims);
    // And after it: `revokeAll` may have run while the document was read from blob storage.
    this.assertNotRevoked(claims);
    // Refuses a ticket of another workspace, also when that ticket waited for someone else's load.
    this.store.setIdentity(claims.bid, claims.wid);
    return { claims, engine };
  }

  private async readSnapshot(request: Request, boardId: string): Promise<Response> {
    const { engine } = await this.authorize(request, boardId);
    return new Response(engine.snapshot(), {
      headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" },
    });
  }

  private async postUpdate(request: Request, boardId: string, rid: string): Promise<Response> {
    const { claims } = await this.authorize(request, boardId);
    const { sub: uid, role, lim } = claims;
    // Before the body: only an editor can make the room read one, and never more than one frame.
    if (!canEdit(role)) throw new QjError("READ_ONLY");
    const bytes = await readBody(request, MAX_FRAME_BYTES);
    this.assertNotRevoked(claims); // the body may have taken its time
    await this.acceptUpdate(bytes, { uid, role, lim, rid });
    return Response.json({ accepted: true }, { status: 202 });
  }

  private async acceptSocket(request: Request, boardId: string, rid: string): Promise<Response> {
    upgradeRequired(request);
    const { claims, engine } = await this.authorize(request, boardId);

    // No await from here on: two upgrades must not pass the same editor count.
    const { sub: uid, cid, role, anon, lim } = claims;
    const replaced = replaceable(this.ctx, cid, uid);
    if (canEdit(role)) this.assertEditorSlot(lim.editors, replaced);
    for (const old of replaced) shut(old, 1000, "replaced");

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

    server.send(this.hello(server, engine));
    sendAll(liveSockets(this.ctx, undefined, server), frame.join(peerOf(attachment)));
    metric(this.env, "ws_connect", 1, { wid: claims.wid, bid: claims.bid });
    return new Response(null, { status: 101, webSocket: client });
  }

  /** The HELLO of a socket: its first frame, and again whenever its client has to sync anew. */
  private hello(ws: WebSocket, engine: SyncEngine): Uint8Array {
    const { cid, role } = attachmentOf(ws);
    return frame.hello({
      seq: this.store.lastSeq(),
      vv: engine.versionVector(),
      codec: DOC_CODEC,
      peers: liveSockets(this.ctx, undefined, ws).map((other) => peerOf(attachmentOf(other))),
      cid,
      role,
      mode: ROOM_MODE,
    });
  }

  private async handleFrame(ws: WebSocket, message: ArrayBuffer): Promise<void> {
    const engine = await this.ensureLoaded();
    const payload = new Uint8Array(message).subarray(1);
    switch (frameType(message)) {
      case FRAME.PRESENCE:
        // Relayed as received, never decoded.
        sendAll(liveSockets(this.ctx), new Uint8Array(message), ws);
        return;
      case FRAME.UPDATE:
        try {
          await this.acceptUpdate(payload, attachmentOf(ws), ws);
        } catch (err) {
          if (!(err instanceof OutOfSyncError)) throw err;
          // A client syncs in answer to HELLO only, so that is how it is told to start over.
          sendAll([ws], this.hello(ws, await this.ensureLoaded()));
        }
        return;
      case FRAME.SYNC: {
        const missing = engine.since(payload);
        sendAll([ws], missing ? frame.syncReply(missing) : frame.snapshot(engine.snapshot()));
        return;
      }
      case FRAME.SNAPSHOT_REQ:
        if (payload.length > 0) throw new QjError("BAD_FRAME");
        sendAll([ws], frame.snapshot(engine.snapshot()));
        return;
      default:
        throw new QjError("BAD_FRAME");
    }
  }

  /**
   * Loads the document once, also when several requests arrive together; after hibernation it has to
   * be loaded again. A failed load is tried again by the next request. Only the first ticket of a
   * board has to pass its claims: they become the identity of the room.
   */
  private async ensureLoaded(claims?: TicketClaims): Promise<SyncEngine> {
    if (this.engine) return this.engine;
    this.loading ??= this.loadEngine(claims).finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async loadEngine(claims?: TicketClaims): Promise<SyncEngine> {
    if (this.store.meta().boardId === null) {
      if (!claims) throw new QjError("NOT_FOUND", "NOT_FOUND: board was never opened");
      this.engine = await this.initialise(claims.bid, claims.wid);
    } else {
      const { snapshot, updates } = this.store.load();
      this.engine = LoroEngineFactory.loadFrom(snapshot, updates);
    }
    return this.engine;
  }

  /**
   * Gives an empty room its identity and the newest snapshot in blob storage, if there is one.
   * Writes nothing when blob storage fails: the board must not start empty over its own snapshot.
   */
  private async initialise(boardId: string, workspaceId: string): Promise<SyncEngine> {
    const stored = await this.newestSnapshot(boardId).catch((cause) => {
      throw this.upstreamFailed("blob store unavailable", cause, boardId);
    });
    const engine = LoroEngineFactory.loadFrom(stored?.bytes ?? null, []);

    // No await from here on, so these writes are committed together.
    if (stored) {
      const { bytes, seq, key } = stored;
      this.store.writeSnapshot(bytes, seq, engine.versionVector(), Date.now());
      this.store.setSnapshotKey(key);
    }
    this.store.setIdentity(boardId, workspaceId);
    return engine;
  }

  private async newestSnapshot(
    boardId: string,
  ): Promise<{ key: string; seq: number; bytes: Uint8Array } | null> {
    const prefix = blobKeys.boardSnapshotPrefix(boardId);
    let newest: { key: string; seq: number } | null = null;
    let cursor: string | undefined;
    do {
      const page = await this.blobs.list({ prefix, cursor });
      for (const { key } of page.objects) {
        // Compared as numbers: listings are in text order.
        const seq = parseBoardSnapshotKey(key)?.seq;
        if (seq !== undefined && (newest === null || seq > newest.seq)) newest = { key, seq };
      }
      cursor = page.cursor ?? undefined;
    } while (cursor !== undefined);
    if (newest === null) return null;

    const object = await this.blobs.get(newest.key);
    if (!object) throw new Error(`${newest.key} is listed but missing`);
    return { ...newest, bytes: new Uint8Array(await object.arrayBuffer()) };
  }

  /** Repeats the upload of the snapshot in SQLite. Its request id is not stored. */
  private async retryUpload(now: number): Promise<void> {
    this.nextUploadAt = now + BLOB_RETRY_MS; // also when the stored snapshot cannot be imported
    const bytes = this.store.snapshotBytes();
    if (!bytes) return;
    const { snapshotSeq: seq, snapshotAt } = this.store.meta();
    // The live engine may be ahead of the stored snapshot.
    const frontiers = LoroEngineFactory.loadFrom(bytes, []).frontiers() as LoroFrontiers;
    await this.upload({ bytes, seq, frontiers, editedAt: snapshotAt ?? now, rid: null });
  }

  /** Puts a stored snapshot to blobs and announces it. Idempotent, so a retry repeats all of it. */
  private async upload({ bytes, seq, frontiers, editedAt, rid }: SnapshotUpload): Promise<string> {
    const { boardId, workspaceId } = this.store.meta();
    if (boardId === null || workspaceId === null) throw new Error("The board has no identity");
    const startedAt = Date.now();
    const key = blobKeys.boardSnapshot(boardId, seq);
    try {
      await this.blobs.put(key, bytes, { contentType: "application/octet-stream" });
      await this.events.send(
        makeMessage<SnapshottedMessage>({
          type: "board.snapshotted",
          boardId,
          workspaceId,
          key,
          seq,
          sizeBytes: bytes.length,
          frontiers,
          editedAt,
          ...(rid === null ? {} : { reqId: rid }),
        }),
      );
    } catch (cause) {
      this.nextUploadAt = Date.now() + BLOB_RETRY_MS;
      await this.armAlarm(BLOB_RETRY_MS);
      throw this.upstreamFailed("snapshot upload failed", cause, boardId);
    }
    // A newer snapshot may have been written, and even uploaded, in the meantime.
    if (this.store.meta().snapshotSeq === seq) this.store.setSnapshotKey(key);
    metric(this.env, "snapshot_ms", Date.now() - startedAt, { wid: workspaceId, bid: boardId });
    return key;
  }

  /** Logs the cause, which neither the client nor an RPC caller gets to see. */
  private upstreamFailed(what: string, cause: unknown, bid: string): QjError {
    this.log.error(what, { err: cause, bid });
    return new QjError("UPSTREAM_FAILED", `UPSTREAM_FAILED: ${what}`, { cause });
  }

  /** Arms the alarm unless it already goes off sooner. */
  private async armAlarm(delayMs: number): Promise<void> {
    const at = Date.now() + delayMs;
    const armed = await this.ctx.storage.getAlarm();
    if (armed === null || armed > at) await this.ctx.storage.setAlarm(at);
  }

  private clearPending(): void {
    this.pending.bytes = 0;
    this.pending.authors.clear();
    this.pending.dirty = false;
    this.pending.rid = null;
  }

  /** Throws REVOKED for a ticket issued no later than the last `revokeAll`. */
  private assertNotRevoked({ iat }: TicketClaims): void {
    const { revokedBefore } = this.store.meta();
    if (revokedBefore !== null && iat <= revokedBefore) throw new QjError("REVOKED");
  }

  /**
   * Records sockets closed by a revocation. A call that closed none leaves no trace. A failed send
   * is logged and not thrown: the sockets are closed by then, and a caller that retried a rejected
   * call would close none and so record nothing either.
   */
  private async auditRevoke(
    closed: { uid: string; closed: number } | { all: true; closed: number },
    meta?: RpcMeta,
  ): Promise<void> {
    const { boardId, workspaceId } = this.store.meta();
    if (closed.closed === 0 || boardId === null || workspaceId === null) return;
    try {
      await this.events.send(
        makeMessage<AuditMessage>({
          type: "audit.record",
          workspaceId,
          actorType: "system",
          actorId: "qj-rt",
          action: "board.revoke",
          targetType: "board",
          targetId: boardId,
          meta: closed,
          createdAt: Date.now(),
          ...(meta?.reqId === undefined ? {} : { reqId: meta.reqId }),
        }),
      );
    } catch (err) {
      this.log.error("board.revoke audit not sent", {
        err,
        bid: boardId,
        reqId: meta?.reqId,
        closed: closed.closed,
      });
    }
  }

  /** Throws when the board has no free editor slot; sockets about to be replaced hold none. */
  private assertEditorSlot(limit: number | null, replaced: WebSocket[]): void {
    if (limit === null) return;
    const editors = liveSockets(this.ctx, EDITOR_TAG).filter((ws) => !replaced.includes(ws));
    if (editors.length >= limit) {
      throw new EntitlementExceededError("board.max_concurrent_editors", editors.length, limit);
    }
  }

  /** The last client to go triggers a flush, a snapshot of what it left, and the engine's release. */
  private async leave(ws: WebSocket): Promise<void> {
    this.announceLeave(ws);
    if (liveSockets(this.ctx, undefined, ws).length === 0) await this.armAlarm(0);
  }

  /** Tells the others that a client is gone, unless it is still connected through a newer socket. */
  private announceLeave(ws: WebSocket): void {
    const { cid } = attachmentOf(ws);
    if (liveSockets(this.ctx, `c:${cid}`, ws).length > 0) return;
    sendAll(liveSockets(this.ctx, undefined, ws), frame.leave(cid));
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}
