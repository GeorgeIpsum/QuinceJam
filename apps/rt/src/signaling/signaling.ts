import { DurableObject } from "cloudflare:workers";
import { migrateSignaling } from "@quincejam/do-schema";
import { createLogger, metric } from "@quincejam/log";
import { DOC_CODEC } from "@quincejam/protocol/constants";
import { isQjError, QjError, WS_CLOSE } from "@quincejam/protocol/errors";
import { decodeFrame, FRAME, frame, frameType } from "@quincejam/protocol/frames";
import type { RpcMeta, SignalingInfo, SignalingRpc } from "@quincejam/protocol/rpc";
import type { RtEnv } from "../env";
import { errorResponse, requestIdOf, upgradeRequired } from "../http";
import { abortObject } from "../internal";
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

const HOST_TAG = "host";
const GUEST_TAG = "guest";

type SignalAttachment = Omit<SocketAttachment, "lim"> & { wid: string };

/**
 * One peer room: passes connection setup between the host and its guests. It stores nothing; the
 * peers are the live sockets and their attachments, so the room is open while its host is connected.
 */
export class Signaling extends DurableObject<RtEnv> implements SignalingRpc {
  private readonly log = createLogger({ svc: "rt" });

  constructor(ctx: DurableObjectState, env: RtEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => migrateSignaling(ctx.storage.sql));
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  override async fetch(request: Request): Promise<Response> {
    // The path is /v1/rooms/{roomId}/signal.
    const [roomId = "", action] = new URL(request.url).pathname.split("/").slice(-2);
    const reqId = requestIdOf(request);
    try {
      if (action === "signal") return await this.acceptSocket(request, roomId, reqId);
      throw new QjError("NOT_FOUND", "Not found");
    } catch (err) {
      if (!isQjError(err)) this.log.error("signaling request failed", { reqId, bid: roomId, err });
      return errorResponse(err);
    }
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      const admitted = admit(ws, message);
      if (admitted) this.relay(ws, admitted);
    } catch (err) {
      if (isQjError(err)) {
        sendError(ws, err);
        return;
      }
      sendError(ws, new QjError("INTERNAL"), true);
      shut(ws, WS_CLOSE.INTERNAL, "internal error");
      const { rid, uid, wid } = attachmentOf<SignalAttachment>(ws);
      this.log.error("signaling message failed", { reqId: rid, wid, uid, err });
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    this.leave(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.leave(ws);
  }

  async info(_meta?: RpcMeta): Promise<SignalingInfo> {
    const [host] = liveSockets(this.ctx, HOST_TAG);
    if (!host) return { open: false, hostUid: null, workspaceId: null, peers: 0 };
    const { uid, wid } = attachmentOf<SignalAttachment>(host);
    return { open: true, hostUid: uid, workspaceId: wid, peers: liveSockets(this.ctx).length };
  }

  async close(reason: string, _meta?: RpcMeta): Promise<{ closed: number }> {
    return { closed: this.closeAll(liveSockets(this.ctx), reason) };
  }

  /** Called by POST /internal/evict only. Aborts the object; storage survives. */
  evictForTest(): void {
    abortObject(this.ctx, this.env);
  }

  private async acceptSocket(request: Request, roomId: string, rid: string): Promise<Response> {
    upgradeRequired(request);
    const claims = await authenticate(request, this.env, { id: roomId, modes: ["peer"] });

    // No await from here on: two hosts must not both find the room without one.
    const { sub: uid, cid, wid, role, anon, mode } = claims;
    const replaced = replaceable(this.ctx, cid, uid);
    const isHost = role === "owner";
    const hostConnected = liveSockets(this.ctx, HOST_TAG).some((ws) => !replaced.includes(ws));
    if (isHost && hostConnected) throw new QjError("ROOM_HOST_TAKEN");
    if (!isHost && !hostConnected) throw new QjError("ROOM_NOT_OPEN");
    for (const old of replaced) shut(old, 1000, "replaced");

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [isHost ? HOST_TAG : GUEST_TAG, `u:${uid}`, `c:${cid}`]);
    const attachment: SignalAttachment = {
      uid,
      cid,
      role,
      anon,
      wid,
      bucket: newBucket(Date.now()),
      rid,
    };
    server.serializeAttachment(attachment);

    const others = liveSockets(this.ctx, undefined, server);
    server.send(
      frame.hello({
        seq: 0,
        vv: new Uint8Array(0),
        codec: DOC_CODEC,
        peers: others.map((ws) => peerOf(attachmentOf(ws))),
        cid,
        role,
        mode,
      }),
    );
    sendAll(others, frame.join(peerOf(attachment)));
    metric(this.env, "ws_connect", 1, { wid, bid: roomId });
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Forwards a SIGNAL frame to the client it names, else to the other side of the room. */
  private relay(ws: WebSocket, message: ArrayBuffer): void {
    if (frameType(message) !== FRAME.SIGNAL) throw new QjError("BAD_FRAME");
    const signal = decodeFrame(message);
    if (signal.t !== "signal") throw new QjError("BAD_FRAME");
    const bytes = frame.signal({ ...signal, from: attachmentOf(ws).cid });
    if (signal.to !== undefined) {
      const recipients = liveSockets(this.ctx, `c:${signal.to}`);
      if (recipients.length === 0) throw new QjError("NOT_FOUND", "no such peer");
      sendAll(recipients, bytes);
      return;
    }
    sendAll(liveSockets(this.ctx, isHostSocket(ws) ? GUEST_TAG : HOST_TAG), bytes);
  }

  /** The host takes the room with it. Nothing happens while a newer socket has the same client. */
  private leave(ws: WebSocket): void {
    const { cid } = attachmentOf(ws);
    if (liveSockets(this.ctx, `c:${cid}`, ws).length > 0) return;
    const others = liveSockets(this.ctx, undefined, ws);
    // The close of an earlier host can arrive late; the room then belongs to the current one.
    if (isHostSocket(ws) && !others.some(isHostSocket)) this.closeAll(others, "host left");
    else sendAll(others, frame.leave(cid));
  }

  private closeAll(sockets: WebSocket[], reason: string): number {
    for (const ws of sockets) shut(ws, WS_CLOSE.ROOM_CLOSED, reason);
    return sockets.length;
  }
}

function isHostSocket(ws: WebSocket): boolean {
  return attachmentOf(ws).role === "owner";
}
