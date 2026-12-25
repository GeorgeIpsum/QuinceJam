import { Packr, Unpackr } from "msgpackr";
import { z } from "zod";
import { PROTOCOL_VERSION, type RoomMode, type TicketRole } from "./constants";
import { type ErrorBody, ErrorBodySchema, QjError } from "./errors";

// The published SDK inlines this file, so it imports nothing beyond msgpackr, zod, ./errors and
// ./constants.

export const FRAME = {
  HELLO: 0x01,
  UPDATE: 0x02,
  SYNC: 0x03,
  SYNC_REPLY: 0x04,
  SNAPSHOT_REQ: 0x05,
  SNAPSHOT: 0x06,
  PRESENCE: 0x10,
  JOIN: 0x11,
  LEAVE: 0x12,
  SIGNAL: 0x20,
  ERROR: 0x7f,
} as const;
export type FrameType = (typeof FRAME)[keyof typeof FRAME];

const roleSchema = z.enum(["owner", "editor", "commenter", "viewer"]);
const bytesSchema = z.instanceof(Uint8Array);

export const PeerSchema = z.object({
  cid: z.string(),
  uid: z.string(),
  role: roleSchema,
  anon: z.boolean(),
});
export type Peer = { cid: string; uid: string; role: TicketRole; anon: boolean };

export const HelloBodySchema = z.object({
  seq: z.number().int().nonnegative(),
  vv: bytesSchema,
  codec: z.string(),
  peers: z.array(PeerSchema),
  cid: z.string(),
  role: roleSchema,
  mode: z.enum(["hosted", "e2e", "ephemeral", "peer"]),
});
export const PresenceBodySchema = z.object({ cid: z.string(), data: z.unknown() });
export const LeaveBodySchema = z.object({ cid: z.string() });
export const SignalBodySchema = z.object({
  kind: z.enum(["offer", "answer", "ice", "bye"]),
  to: z.string().optional(),
  from: z.string().optional(),
  data: z.unknown(),
});
export const ErrorFrameBodySchema = ErrorBodySchema.extend({ fatal: z.boolean() });

export type Frame =
  | {
      t: "hello";
      v: number;
      seq: number;
      vv: Uint8Array;
      codec: string;
      peers: Peer[];
      cid: string;
      role: TicketRole;
      mode: RoomMode;
    }
  | { t: "update"; bytes: Uint8Array }
  | { t: "sync"; vv: Uint8Array }
  | { t: "syncReply"; bytes: Uint8Array }
  | { t: "snapshotReq" }
  | { t: "snapshot"; bytes: Uint8Array }
  | { t: "presence"; cid: string; data: unknown }
  | { t: "join"; peer: Peer }
  | { t: "leave"; cid: string }
  | {
      t: "signal";
      kind: "offer" | "answer" | "ice" | "bye";
      to?: string;
      from?: string;
      data: unknown;
    }
  | { t: "error"; error: ErrorBody; fatal: boolean };

// Plain MessagePack only: maps with string keys and `bin`, so any other decoder can read it.
const packr = new Packr({ useRecords: false, variableMapSize: true, encodeUndefinedAsNil: true });
const unpackr = new Unpackr({ useRecords: false, int64AsType: "number", copyBuffers: true });

const frameTypes: ReadonlySet<number> = new Set(Object.values(FRAME));

function isFrameType(byte: number | undefined): byte is FrameType {
  return byte !== undefined && frameTypes.has(byte);
}

/** A plain view without a copy. A Buffer must not pass through: its `slice` shares memory. */
function viewOf(data: ArrayBuffer | Uint8Array): Uint8Array {
  if (data instanceof Uint8Array) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}

function concat(head: number[], payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(head.length + payload.length);
  out.set(head);
  out.set(payload, head.length);
  return out;
}

/** Packs a frame body after its head bytes. Keys that are undefined are left out, never sent as nil. */
function packBody(head: number[], body: Record<string, unknown>): Uint8Array {
  const present = Object.entries(body).filter(([, value]) => value !== undefined);
  return concat(head, packr.pack(Object.fromEntries(present)));
}

function unpackBody<S extends z.ZodType>(schema: S, bytes: Uint8Array): z.output<S> {
  let value: unknown;
  try {
    value = unpackr.unpack(bytes);
  } catch (cause) {
    throw new QjError("BAD_FRAME", undefined, { cause });
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new QjError("BAD_FRAME", undefined, { cause: parsed.error });
  return parsed.data;
}

export function encodeFrame(frame: Frame): Uint8Array {
  switch (frame.t) {
    case "hello": {
      const { t: _, v, ...body } = frame;
      return packBody([FRAME.HELLO, v], body);
    }
    case "update":
      return concat([FRAME.UPDATE], frame.bytes);
    case "sync":
      return concat([FRAME.SYNC], frame.vv);
    case "syncReply":
      return concat([FRAME.SYNC_REPLY], frame.bytes);
    case "snapshotReq":
      return Uint8Array.of(FRAME.SNAPSHOT_REQ);
    case "snapshot":
      return concat([FRAME.SNAPSHOT], frame.bytes);
    case "presence":
      return packBody([FRAME.PRESENCE], { cid: frame.cid, data: frame.data });
    case "join":
      return packBody([FRAME.JOIN], frame.peer);
    case "leave":
      return packBody([FRAME.LEAVE], { cid: frame.cid });
    case "signal": {
      const { t: _, ...body } = frame;
      return packBody([FRAME.SIGNAL], body);
    }
    case "error":
      return packBody([FRAME.ERROR], { ...frame.error, fatal: frame.fatal });
  }
}

/** Decodes one binary message. Anything malformed throws `QjError("BAD_FRAME")`. */
export function decodeFrame(data: ArrayBuffer | Uint8Array): Frame {
  const message = viewOf(data);
  const body = message.subarray(1);
  switch (frameType(message)) {
    case FRAME.HELLO: {
      if (body[0] !== PROTOCOL_VERSION) throw new QjError("BAD_FRAME");
      const hello = unpackBody(HelloBodySchema, body.subarray(1));
      return { t: "hello", v: PROTOCOL_VERSION, ...hello, vv: new Uint8Array(hello.vv) };
    }
    case FRAME.UPDATE:
      return { t: "update", bytes: body.slice() };
    case FRAME.SYNC:
      return { t: "sync", vv: body.slice() };
    case FRAME.SYNC_REPLY:
      return { t: "syncReply", bytes: body.slice() };
    case FRAME.SNAPSHOT_REQ:
      if (body.length > 0) throw new QjError("BAD_FRAME");
      return { t: "snapshotReq" };
    case FRAME.SNAPSHOT:
      return { t: "snapshot", bytes: body.slice() };
    case FRAME.PRESENCE:
      return { t: "presence", ...unpackBody(PresenceBodySchema, body) };
    case FRAME.JOIN:
      return { t: "join", peer: unpackBody(PeerSchema, body) };
    case FRAME.LEAVE:
      return { t: "leave", ...unpackBody(LeaveBodySchema, body) };
    case FRAME.SIGNAL:
      return { t: "signal", ...unpackBody(SignalBodySchema, body) };
    case FRAME.ERROR: {
      const { fatal, ...error } = unpackBody(ErrorFrameBodySchema, body);
      return { t: "error", error, fatal };
    }
    case null:
      throw new QjError("BAD_FRAME");
  }
}

/** Peeks byte 0; null when the message is empty or the type is unknown. */
export function frameType(data: ArrayBuffer | Uint8Array): FrameType | null {
  const first = viewOf(data)[0];
  return isFrameType(first) ? first : null;
}

export const frame = {
  hello: (body: Omit<Extract<Frame, { t: "hello" }>, "t" | "v">): Uint8Array =>
    encodeFrame({ ...body, t: "hello", v: PROTOCOL_VERSION }),
  update: (bytes: Uint8Array): Uint8Array => encodeFrame({ t: "update", bytes }),
  sync: (vv: Uint8Array): Uint8Array => encodeFrame({ t: "sync", vv }),
  syncReply: (bytes: Uint8Array): Uint8Array => encodeFrame({ t: "syncReply", bytes }),
  snapshotReq: (): Uint8Array => encodeFrame({ t: "snapshotReq" }),
  snapshot: (bytes: Uint8Array): Uint8Array => encodeFrame({ t: "snapshot", bytes }),
  presence: (cid: string, data: unknown): Uint8Array => encodeFrame({ t: "presence", cid, data }),
  join: (peer: Peer): Uint8Array => encodeFrame({ t: "join", peer }),
  leave: (cid: string): Uint8Array => encodeFrame({ t: "leave", cid }),
  signal: (msg: Omit<Extract<Frame, { t: "signal" }>, "t">): Uint8Array =>
    encodeFrame({ ...msg, t: "signal" }),
  error: (error: ErrorBody, fatal = false): Uint8Array => encodeFrame({ t: "error", error, fatal }),
};
