import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "./constants";
import { decodeFrame, encodeFrame, FRAME, type Frame, frame, frameType, type Peer } from "./frames";

const peer: Peer = { cid: "c1", uid: "u1", role: "editor", anon: false };
const bytes = new Uint8Array([1, 2, 3]);
const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code ?? "threw";
  }
  return null;
};

it("type bytes match spec 8.3", () => {
  expect(FRAME).toEqual({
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
  });
});

describe("round trip", () => {
  const hello: Frame = {
    t: "hello",
    v: PROTOCOL_VERSION,
    seq: 7,
    vv: bytes,
    codec: "loro-v1",
    peers: [peer],
    cid: "c1",
    role: "editor",
    mode: "hosted",
  };
  const cases: Frame[] = [
    hello,
    { t: "update", bytes },
    { t: "sync", vv: bytes },
    { t: "sync", vv: new Uint8Array(0) },
    { t: "syncReply", bytes: new Uint8Array(0) },
    { t: "snapshotReq" },
    { t: "snapshot", bytes },
    { t: "presence", cid: "c1", data: { x: 1, y: [2, "z"] } },
    { t: "join", peer },
    { t: "leave", cid: "c1" },
    { t: "signal", kind: "offer", to: "c2", from: "c1", data: { sdp: "v=0" } },
    { t: "signal", kind: "bye", data: null },
    {
      t: "error",
      error: {
        code: "ENTITLEMENT_EXCEEDED",
        message: "m",
        feature_key: "board.max_bytes",
        current: 11,
        limit: 10,
      },
      fatal: false,
    },
  ];
  it.each(cases)("$t", (f) => {
    expect(decodeFrame(encodeFrame(f))).toEqual(f);
    expect(decodeFrame(encodeFrame(f).slice().buffer)).toEqual(f); // ArrayBuffer input
  });
  it("decoded byte fields are plain Uint8Array", () => {
    const f = decodeFrame(encodeFrame(hello));
    expect(f.t === "hello" && f.vv.constructor).toBe(Uint8Array);
  });
  it("decoded bytes are a copy, even from a Buffer", () => {
    const input = Buffer.from(encodeFrame({ t: "update", bytes }));
    const f = decodeFrame(input);
    input.fill(0);
    expect(f).toEqual({ t: "update", bytes });
  });
});

describe("wire format", () => {
  it("HELLO is type, version byte, then a plain msgpack map with bin", () => {
    const b = frame.hello({
      seq: 0,
      vv: new Uint8Array([9]),
      codec: "loro-v1",
      peers: [],
      cid: "c",
      role: "viewer",
      mode: "hosted",
    });
    expect(b[0]).toBe(0x01);
    expect(b[1]).toBe(1);
    expect(b[2]).toBe(0x87); // fixmap of 7 keys: no record extension
    expect(Array.from(b)).toContain(0xc4); // vv is bin8
  });
  it("raw frames are the type byte plus the payload", () => {
    expect(Array.from(frame.update(bytes))).toEqual([0x02, 1, 2, 3]);
    expect(Array.from(frame.sync(bytes))).toEqual([0x03, 1, 2, 3]);
    expect(Array.from(frame.syncReply(bytes))).toEqual([0x04, 1, 2, 3]);
    expect(Array.from(frame.snapshotReq())).toEqual([0x05]);
    expect(Array.from(frame.snapshot(bytes))).toEqual([0x06, 1, 2, 3]);
  });
  it("optional keys are omitted, never nil", () => {
    const b = frame.signal({ kind: "ice", data: 1 });
    expect(b[1]).toBe(0x82); // two keys: kind, data
  });
  it("frame.error defaults fatal to false", () => {
    expect(decodeFrame(frame.error({ code: "READ_ONLY", message: "m" }))).toMatchObject({
      t: "error",
      fatal: false,
    });
  });
  it("frameType peeks byte 0", () => {
    expect(frameType(new Uint8Array([0x10, 9]))).toBe(0x10);
    expect(frameType(new Uint8Array([0x55]))).toBeNull();
    expect(frameType(new Uint8Array(0))).toBeNull();
  });
});

describe("decodeFrame rejects with BAD_FRAME", () => {
  it.each([
    ["an empty message", new Uint8Array(0)],
    ["an unknown type byte", Uint8Array.of(0x7e, 1)],
    ["HELLO with another version", Uint8Array.of(0x01, 2, 0x80)],
    ["truncated msgpack", Uint8Array.of(0x10, 0x82, 0xa1)],
    ["a JOIN without uid", Uint8Array.of(0x11, 0x81, 0xa3, 0x63, 0x69, 0x64, 0xa1, 0x61)],
    ["SNAPSHOT_REQ with a body", Uint8Array.of(0x05, 1)],
    ["a body that is not a map", Uint8Array.of(0x12, 0xc1)],
  ])("%s", (_name, data) => {
    expect(codeOf(() => decodeFrame(data))).toBe("BAD_FRAME");
  });
});
