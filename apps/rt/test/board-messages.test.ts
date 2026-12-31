import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { frame } from "@quincejam/protocol/frames";
import { boardRoomStub } from "@quincejam/protocol/rpc";
import { uuidv7 } from "uuidv7";
import { expect, it } from "vitest";
import type { BoardRoom } from "../src/board/room";
import { newBucket } from "../src/ws/bucket";
import { attachmentOf } from "../src/ws/sockets";
import { edit, newDoc, textOf } from "./helpers/loro";
import {
  alarmIn,
  boardDo,
  bucketOf,
  clockOf,
  expectAlarm,
  NEVER,
  open,
  setBucket,
  sqlAll,
  ticket,
} from "./helpers/room";

it("relays Loro updates between two clients in both directions and arms a 2 s flush", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id)];
  const docA = newDoc(1);
  const u1 = edit(docA, "hello");
  const before = await clockOf(boardDo(id));
  a.send(frame.update(u1));
  expect(textOf([(await b.next("update")).bytes])).toBe("hello");
  await a.none("update"); // no echo, no ack
  await expectAlarm(boardDo(id), 2_000, before);
  const docB = newDoc(2);
  docB.import(u1);
  b.send(frame.update(edit(docB, " world")));
  expect(textOf([u1, (await a.next("update")).bytes])).toBe("hello world");
  a.send(frame.update(u1)); // duplicate: accepted, not rebroadcast
  await b.none("update");
});

it("viewers and commenters get a non-fatal READ_ONLY and stay connected", async () => {
  const id = uuidv7();
  const watcher = await open(id);
  for (const role of ["viewer", "commenter"] as const) {
    const s = await open(id, { role });
    s.send(frame.update(edit(newDoc(1), "x")));
    expect(await s.next("error")).toMatchObject({ fatal: false, error: { code: "READ_ONLY" } });
    s.send(frame.sync(new Uint8Array(0)));
    await s.next("syncReply");
    expect(s.closed).toBeNull();
  }
  await watcher.none("update");
});

it("rejects an update over lim.bytes with ENTITLEMENT_EXCEEDED for board.max_bytes, counting pending bytes", async () => {
  const id = uuidv7();
  const d = newDoc(1);
  const [u1, u2] = [edit(d, "x".repeat(200)), edit(d, "y".repeat(200))];
  const a = await open(id, { lim: { editors: null, bytes: u1.length + u2.length - 1 } });
  const b = await open(id, { role: "viewer" });
  a.send(frame.update(u1)); // fits
  await b.next("update");
  a.send(frame.update(u2)); // one byte too many
  expect(await a.next("error")).toMatchObject({
    fatal: false,
    error: {
      code: "ENTITLEMENT_EXCEEDED",
      feature_key: "board.max_bytes",
      current: u1.length,
      limit: u1.length + u2.length - 1,
    },
  });
  await b.none("update");
  const c = await open(id, { lim: { editors: null, bytes: u1.length + u2.length } });
  c.send(frame.update(u2)); // exactly at the limit
  await b.next("update");
});

it("answers an edit after a refused UPDATE with a new HELLO and keeps nothing of it", async () => {
  const id = uuidv7();
  const d = newDoc(1);
  const u1 = edit(d, "x".repeat(200));
  const afterU1 = d.oplogVersion().encode();
  const [u2, u3] = [edit(d, "y".repeat(200)), edit(d, "z")];
  const cid = uuidv7();
  const a = await open(id, { cid, lim: { editors: null, bytes: u1.length + u2.length - 1 } });
  const b = await open(id, { role: "viewer" });
  await a.next("hello");
  a.send(frame.update(u1)); // fits
  await b.next("update");
  a.send(frame.update(u2)); // refused: one byte too many
  expect((await a.next("error")).error.code).toBe("ENTITLEMENT_EXCEEDED");
  a.send(frame.update(u3)); // fits, but depends on the refused update
  const again = await a.next("hello");
  expect(again).toMatchObject({
    v: 1,
    seq: 0,
    codec: "loro-v1",
    cid,
    role: "editor",
    mode: "hosted",
  });
  expect([...again.vv]).toEqual([...afterU1]); // what the server has: u1 and nothing else
  expect(again.peers.map((peer) => peer.role)).toEqual(["viewer"]);
  await a.none("error");
  await b.none("update");
  expect((await boardRoomStub(env.BOARD_ROOM, id).stats()).pendingBytes).toBe(u1.length);

  // Nothing of u3 stayed behind: once u2 does arrive, u3 is still news and reaches the others.
  const c = await open(id);
  c.send(frame.update(u2));
  expect((await b.next("update")).bytes).toEqual(u2);
  c.send(frame.update(u3));
  expect((await b.next("update")).bytes).toEqual(u3);
  await runDurableObjectAlarm(boardDo(id));
  const saved = await sqlAll<{ bytes: Uint8Array }>(boardDo(id), "SELECT bytes FROM updates");
  expect(textOf(saved.map((row) => row.bytes))).toBe(`${"x".repeat(200)}${"y".repeat(200)}z`);
});

it("answers BAD_UPDATE for bytes the engine cannot import", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id)];
  a.send(frame.update(Uint8Array.of(1, 2, 3, 4)));
  expect(await a.next("error")).toMatchObject({ fatal: false, error: { code: "BAD_UPDATE" } });
  await b.none("update");
  expect(await alarmIn(boardDo(id))).toBeNull();
});

it("SYNC returns what the peer lacks and SNAPSHOT_REQ the whole document", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id)];
  a.send(frame.update(edit(newDoc(1), "hello")));
  await b.next("update");
  const c = await open(id, { role: "viewer" });
  c.send(frame.sync(new Uint8Array(0)));
  expect(textOf([(await c.next("syncReply")).bytes])).toBe("hello");
  c.send(frame.snapshotReq());
  expect(textOf([(await c.next("snapshot")).bytes])).toBe("hello");
});

it("relays PRESENCE unchanged to the others and persists nothing", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id, { role: "viewer" }), await open(id)];
  a.send(frame.presence("c-a", { x: 1, y: 2 }));
  expect(await b.next("presence")).toEqual({ t: "presence", cid: "c-a", data: { x: 1, y: 2 } });
  await a.none("presence");
  expect(await sqlAll(boardDo(id), "SELECT count(*) AS n FROM updates")).toEqual([{ n: 0 }]);
  expect(await alarmIn(boardDo(id))).toBeNull();
});

it("closes with 1009 over 1 MiB and accepts exactly 1 MiB", async () => {
  const id = uuidv7();
  const a = await open(id);
  a.send(new Uint8Array(1_048_576).fill(2)); // an UPDATE frame of the maximum size
  expect((await a.next("error")).error.code).toBe("BAD_UPDATE"); // judged as an update, not closed
  a.send(new Uint8Array(1_048_577).fill(2));
  expect((await a.waitClosed()).code).toBe(1009);
});

it("admits the 120 frames of a full bucket and closes with 1008 on the next", async () => {
  const id = uuidv7();
  const cid = uuidv7();
  const [a, b] = [await open(id, { cid, role: "viewer" }), await open(id)];
  // The tokens stay as the upgrade left them and only the refill stops. With the refill running
  // the outcome would depend on the speed of the machine: handled 6 ms apart, even 400 frames
  // never empty the bucket. The refill itself is covered in policy-bucket.test.ts.
  await setBucket(boardDo(id), cid, (bucket) => ({ ...bucket, at: NEVER }));
  const p = frame.presence("c", 1);
  for (let i = 0; i < 121; i++) a.send(p);
  // Generous limits: 121 frames must be handled before the close, and a loaded machine needs time.
  expect(await a.waitClosed(25_000)).toEqual({ code: 1008, reason: "rate limit" });
  await b.next("leave", 25_000); // sent after everything that was relayed
  expect(b.count("presence")).toBe(120);
});

it("refills an empty bucket by the clock: after a second the socket is let in again", async () => {
  const id = uuidv7();
  const cid = uuidv7();
  const [a, b] = [await open(id, { cid, role: "viewer" }), await open(id)];
  // A second or more refills all 120 tokens, so more time than that changes nothing.
  await setBucket(boardDo(id), cid, () => ({ t: 0, at: Date.now() - 1_000 }));
  a.send(frame.presence("c", 1));
  await b.next("presence");
  expect(a.closed).toBeNull();
  expect((await bucketOf(boardDo(id), cid)).t).toBe(119);
});

it("malformed input is a non-fatal BAD_FRAME (Review Focus 5)", async () => {
  const id = uuidv7();
  const a = await open(id);
  const bad: (Uint8Array | string)[] = [
    "hello", // a text message other than ping
    Uint8Array.of(0x7e), // unknown type byte
    new Uint8Array(0), // zero-length message
    frame.join({ cid: "c", uid: "u", role: "viewer", anon: false }), // server-only frame
    frame.hello({
      seq: 0,
      vv: new Uint8Array(0),
      codec: "x",
      peers: [],
      cid: "c",
      role: "viewer",
      mode: "hosted",
    }),
    frame.signal({ kind: "bye", data: null }), // Signaling-only frame
    Uint8Array.of(0x05, 0), // SNAPSHOT_REQ with a body
    frame.sync(Uint8Array.of(255, 255, 255)), // garbage version vector
  ];
  for (const m of bad) {
    a.send(m);
    expect(await a.next("error")).toMatchObject({ fatal: false, error: { code: "BAD_FRAME" } });
  }
  a.send(frame.sync(new Uint8Array(0)));
  await a.next("syncReply");
  expect(a.closed).toBeNull();
});

it("an internal failure sends a fatal INTERNAL and closes with 1011", async () => {
  const id = uuidv7();
  const a = await open(id);
  await runInDurableObject(boardDo(id), (i) => {
    if (!i.engine) throw new Error("the engine is not loaded");
    i.engine.ingest = () => {
      throw new Error("boom");
    };
  });
  a.send(frame.update(edit(newDoc(1), "x")));
  expect(await a.next("error")).toMatchObject({ fatal: true, error: { code: "INTERNAL" } });
  expect((await a.waitClosed()).code).toBe(1011);
});

it("ignores messages after each of its own closes, while the client has not answered", async () => {
  const update = () => frame.update(edit(newDoc(1), "x")).slice().buffer;
  const closes: Record<string, (room: BoardRoom, ws: WebSocket, id: string) => Promise<unknown>> = {
    "1008": async (room, ws) => {
      // Empty and never refilled, so the next message is refused however late it is handled.
      ws.serializeAttachment({ ...attachmentOf(ws), bucket: { t: 0, at: NEVER } });
      await room.webSocketMessage(ws, frame.presence("own", 1).slice().buffer);
      // A refilled bucket must not let the client back in.
      ws.serializeAttachment({ ...attachmentOf(ws), bucket: newBucket(Date.now()) });
    },
    "1009": (room, ws) => room.webSocketMessage(ws, new ArrayBuffer(1_048_577)),
    "1011": async (room, ws) => {
      if (!room.engine) throw new Error("the engine is not loaded");
      const { engine } = room;
      const ingest = engine.ingest;
      engine.ingest = () => {
        throw new Error("boom");
      };
      await room.webSocketMessage(ws, update());
      engine.ingest = ingest;
    },
    replaced: async (room, ws, id) => {
      const { uid: sub, cid } = attachmentOf(ws);
      const token = await ticket(id, { sub, cid });
      const res = await room.fetch(
        new Request(`http://rt.test/v1/boards/${id}/ws?ticket=${token}`, {
          headers: { Upgrade: "websocket" },
        }),
      );
      expect(res.status).toBe(101);
    },
  };
  for (const [name, close] of Object.entries(closes)) {
    const id = uuidv7();
    await open(id);
    const watcher = await open(id, { role: "viewer" });
    await runInDurableObject(boardDo(id), async (room, state) => {
      const [ws] = state.getWebSockets("cap:edit");
      if (!ws) throw new Error("The editor has no socket");
      await close(room, ws, id);
      expect(ws.readyState, name).toBe(WebSocket.READY_STATE_CLOSING);
      await room.webSocketMessage(ws, update());
      expect(room.pending, name).toMatchObject({ bytes: 0, dirty: false });
    });
    await watcher.none("update");
  }
});
