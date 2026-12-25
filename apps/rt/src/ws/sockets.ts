import type { TicketLimits } from "@quincejam/auth/ticket";
import type { TicketRole } from "@quincejam/protocol/constants";
import { QjError, toErrorBody } from "@quincejam/protocol/errors";
import { frame, type Peer } from "@quincejam/protocol/frames";
import type { Bucket } from "./bucket";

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
