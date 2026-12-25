import type { TicketLimits } from "@quincejam/auth/ticket";
import { MAX_FRAME_BYTES, type TicketRole } from "@quincejam/protocol/constants";
import { QjError, toErrorBody, WS_CLOSE } from "@quincejam/protocol/errors";
import { frame, type Peer } from "@quincejam/protocol/frames";
import { type Bucket, takeToken } from "./bucket";

/** The state of one socket. It lives in the attachment, so it survives hibernation. */
export interface SocketAttachment {
  uid: string;
  cid: string;
  role: TicketRole;
  anon: boolean;
  lim: TicketLimits;
  bucket: Bucket;
  /** The request id of the upgrade. */
  rid: string;
  /** Set once the server has closed the socket: nothing it still delivers counts. */
  shut?: true;
}

export function attachmentOf<T = SocketAttachment>(ws: WebSocket): T {
  return ws.deserializeAttachment() as T;
}

/** Only the four public fields: the rest of an attachment must not reach other clients. */
export function peerOf({
  cid,
  uid,
  role,
  anon,
}: Pick<SocketAttachment, "cid" | "uid" | "role" | "anon">): Peer {
  return { cid, uid, role, anon };
}

/** Open sockets only, optionally by tag, optionally excluding one. */
export function liveSockets(
  ctx: DurableObjectState,
  tag?: string,
  except?: WebSocket,
): WebSocket[] {
  return ctx
    .getWebSockets(tag)
    .filter((ws) => ws !== except && ws.readyState === WebSocket.READY_STATE_OPEN);
}

/**
 * The live sockets a new connection of client `cid` replaces. Throws CONFLICT when the client id is
 * connected under another user.
 */
export function replaceable(ctx: DurableObjectState, cid: string, uid: string): WebSocket[] {
  const sockets = liveSockets(ctx, `c:${cid}`);
  if (sockets.some((ws) => attachmentOf(ws).uid !== uid)) {
    throw new QjError("CONFLICT", "client id in use");
  }
  return sockets;
}

/** Returns the number delivered. A socket that fails to send does not stop the fan-out. */
export function sendAll(
  sockets: Iterable<WebSocket>,
  bytes: Uint8Array,
  except?: WebSocket,
): number {
  let delivered = 0;
  for (const ws of sockets) {
    if (ws === except) continue;
    try {
      ws.send(bytes);
      delivered++;
    } catch {
      // The socket is going away; its own close event cleans up.
    }
  }
  return delivered;
}

export function sendError(ws: WebSocket, e: unknown, fatal = false): void {
  sendAll([ws], frame.error(toErrorBody(e).body, fatal));
}

/**
 * Closes a socket from the server's side. Every such close goes through here: messages keep arriving
 * until the client answers, which it may never do, and the mark makes `admit` drop them. A close by
 * the client leaves no mark, so what it sent before that still counts.
 */
export function shut(ws: WebSocket, code: number, reason: string): void {
  ws.serializeAttachment({ ...attachmentOf<object>(ws), shut: true });
  ws.close(code, reason);
}

/**
 * Applies the per-socket limits to an incoming message. Returns the bytes of a binary message to
 * handle, or null when the message is finished with: the socket was closed or got its error.
 */
export function admit(ws: WebSocket, message: string | ArrayBuffer): ArrayBuffer | null {
  const attachment = attachmentOf<Pick<SocketAttachment, "bucket" | "shut">>(ws);
  // Not readyState: that is CLOSING both after a close by the server and after one by the client.
  if (attachment.shut) return null;
  const { ok, bucket } = takeToken(attachment.bucket, Date.now());
  ws.serializeAttachment({ ...attachment, bucket });
  if (!ok) {
    shut(ws, WS_CLOSE.RATE, "rate limit");
    return null;
  }
  if (typeof message === "string") {
    sendError(ws, new QjError("BAD_FRAME"));
    return null;
  }
  if (message.byteLength > MAX_FRAME_BYTES) {
    shut(ws, WS_CLOSE.TOO_LARGE, "frame too large");
    return null;
  }
  return message;
}
