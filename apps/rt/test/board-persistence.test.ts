import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { frame } from "@quincejam/protocol/frames";
import { EventsMessageSchema } from "@quincejam/protocol/queue";
import { boardRoomStub } from "@quincejam/protocol/rpc";
import { uuidv7 } from "uuidv7";
import { expect, it, vi } from "vitest";
import { edit, newDoc, since, textOf } from "./helpers/loro";
import {
  alarmIn,
  boardDo,
  clockOf,
  expectAlarm,
  open,
  sqlAll,
  ticket,
  upgrade,
} from "./helpers/room";
import { captureEvents } from "./helpers/spies";

const key = (id: string, seq: number) => `boards/${id}/snap/${seq}.loro`;
const blobs = env.BLOBS as R2Bucket;
const blobText = async (k: string) => {
  const object = await blobs.get(k);
  if (!object) throw new Error(`${k} is not in the bucket`);
  return textOf([new Uint8Array(await object.arrayBuffer())]);
};
const rows = (id: string) =>
  sqlAll<{ seq: number; author: string; bytes: Uint8Array }>(
    boardDo(id),
    "SELECT seq, author, bytes FROM updates ORDER BY seq",
  );
const metaOf = async (id: string) =>
  Object.fromEntries(
    (await sqlAll<{ k: string; v: unknown }>(boardDo(id), "SELECT k, v FROM meta")).map((r) => [
      r.k,
      r.v,
    ]),
  );

/** `runDurableObjectAlarm` runs an alarm early, so the wait for the next upload has to end early too. */
const skipUploadBackoff = (id: string) =>
  runInDurableObject(boardDo(id), (i) => {
    i.nextUploadAt = 0;
  });

it("writes one coalesced row per alarm and arms nothing when idle", async () => {
  const id = uuidv7();
  const A = { sub: uuidv7() };
  const [a, b] = [await open(id, A), await open(id)];
  const d = newDoc(1);
  for (const ch of ["a", "b", "c"]) a.send(frame.update(edit(d, ch)));
  for (let i = 0; i < 3; i++) await b.next("update");
  expect(await runDurableObjectAlarm(boardDo(id))).toBe(true);
  const first = await rows(id);
  expect(first.map((r) => [r.seq, r.author])).toEqual([[1, A.sub]]);
  const flushed = first.map((r) => r.bytes);
  expect(textOf(flushed)).toBe("abc");
  expect((await metaOf(id)).size_bytes).toBe(flushed[0]?.length);
  expect(await alarmIn(boardDo(id))).toBeNull();
  expect(await runDurableObjectAlarm(boardDo(id))).toBe(false);
  const dB = newDoc(2);
  dB.importBatch(flushed);
  a.send(frame.update(edit(d, "d")));
  b.send(frame.update(edit(dB, "e")));
  await a.next("update");
  await b.next("update");
  await runDurableObjectAlarm(boardDo(id));
  expect((await rows(id)).map((r) => [r.seq, r.author])).toEqual([
    [1, A.sub],
    [2, "multi"],
  ]);
  expect(await runInDurableObject(boardDo(id), (i) => i.engine !== null)).toBe(true); // sockets remain
});

it("snapshots when the last socket leaves: chunks, blob object, board.snapshotted, engine dropped", async () => {
  const id = uuidv7();
  const wid = uuidv7();
  const events = await captureEvents(boardDo(id));
  const [a, b] = [await open(id, { wid }, "rid-a"), await open(id, { wid })];
  a.send(frame.update(edit(newDoc(1), "hello")));
  await b.next("update");
  a.close();
  b.close();
  await vi.waitFor(async () => expect(await blobs.head(key(id, 1))).not.toBeNull());
  expect(await blobText(key(id, 1))).toBe("hello");
  await vi.waitFor(() => expect(events).toHaveLength(1));
  const sizeBytes = (await blobs.head(key(id, 1)))?.size;
  expect(events[0]).toMatchObject({
    v: 1,
    type: "board.snapshotted",
    boardId: id,
    workspaceId: wid,
    key: key(id, 1),
    seq: 1,
    sizeBytes,
    frontiers: [{ peer: "1", counter: 4 }],
    reqId: "rid-a",
  });
  expect(EventsMessageSchema.safeParse(events[0]).success).toBe(true);
  expect(await rows(id)).toEqual([]);
  expect(await metaOf(id)).toMatchObject({
    snapshot_seq: 1,
    snapshot_key: key(id, 1),
    size_bytes: sizeBytes,
  });
  expect(await sqlAll(boardDo(id), "SELECT count(*) AS n FROM snapshot")).toEqual([{ n: 1 }]);
  await vi.waitFor(async () =>
    expect(await runInDurableObject(boardDo(id), (i) => i.engine)).toBeNull(),
  );
  expect(await alarmIn(boardDo(id))).toBeNull();
});

it("snapshots after 60 s of activity while clients stay connected", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id)];
  const d = newDoc(1);
  a.send(frame.update(edit(d, "one")));
  await b.next("update");
  await runDurableObjectAlarm(boardDo(id));
  expect(await blobs.head(key(id, 1))).toBeNull(); // one fresh row: no threshold reached
  await runInDurableObject(boardDo(id), (_i, s) => {
    s.storage.sql.exec("UPDATE updates SET ts = ts - 60000");
  });
  a.send(frame.update(edit(d, " two")));
  await b.next("update");
  await runDurableObjectAlarm(boardDo(id));
  expect(await blobText(key(id, 2))).toBe("one two");
  expect(await rows(id)).toEqual([]);
});

it("a flush too large for one row becomes a chunked snapshot", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id, { role: "viewer" })];
  const d = newDoc(1);
  const noise = () => {
    let text = "";
    // getRandomValues fills at most 65,536 bytes per call.
    while (text.length < 700_000) {
      const random = crypto.getRandomValues(new Uint8Array(50_000));
      text += Array.from(random, (n) => String.fromCharCode(33 + (n % 90))).join("");
    }
    return text;
  };
  a.send(frame.update(edit(d, noise())));
  a.send(frame.update(edit(d, noise())));
  await b.next("update");
  await b.next("update");
  await runDurableObjectAlarm(boardDo(id));
  expect(await rows(id)).toEqual([]);
  const parts = await sqlAll<{ n: number }>(
    boardDo(id),
    "SELECT length(bytes) AS n FROM snapshot ORDER BY part",
  );
  expect(parts.length).toBeGreaterThanOrEqual(2);
  expect(Math.max(...parts.map((p) => p.n))).toBeLessThanOrEqual(900_000);
  expect((await metaOf(id)).snapshot_seq).toBe(1);
  expect(await blobs.head(key(id, 1))).not.toBeNull();
});

it("reloads from SQLite after a forced eviction; sockets stay connected", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id)];
  a.send(frame.update(edit(newDoc(1), "hello")));
  await b.next("update");
  await runDurableObjectAlarm(boardDo(id));
  await evictDurableObject(boardDo(id));
  expect((await boardRoomStub(env.BOARD_ROOM, id).stats()).engineLoaded).toBe(false);
  b.send(frame.sync(new Uint8Array(0)));
  expect(textOf([(await b.next("syncReply")).bytes])).toBe("hello");
  expect(a.closed).toBeNull();
});

it("loses only the unflushed tail on eviction and accepts the client's resend", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id)];
  const d = newDoc(1);
  const [u1, u2] = [edit(d, "one"), edit(d, " two")];
  a.send(frame.update(u1));
  await b.next("update");
  await runDurableObjectAlarm(boardDo(id));
  a.send(frame.update(u2)); // accepted, relayed, not yet flushed
  await b.next("update");
  await evictDurableObject(boardDo(id));
  a.send(frame.sync(new Uint8Array(0)));
  expect(textOf([(await a.next("syncReply")).bytes])).toBe("one"); // the documented loss window
  a.send(frame.update(u2)); // a local-first client resends
  await vi.waitFor(async () => expect(await alarmIn(boardDo(id))).not.toBeNull());
  await runDurableObjectAlarm(boardDo(id));
  const c = await open(id, { role: "viewer" });
  c.send(frame.sync(new Uint8Array(0)));
  expect(textOf([(await c.next("syncReply")).bytes])).toBe("one two");
});

it("answers an update that depends on the lost tail with a new HELLO, without a SYNC from the client", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id, { role: "viewer" })];
  await a.next("hello");
  const d = newDoc(1);
  const u1 = edit(d, "one");
  a.send(frame.update(u1));
  await b.next("update");
  await runDurableObjectAlarm(boardDo(id));
  const flushed = d.oplogVersion().encode();
  a.send(frame.update(edit(d, " two"))); // accepted, relayed, not yet flushed
  await b.next("update");
  await evictDurableObject(boardDo(id));
  a.send(frame.update(edit(d, " three"))); // the client cannot know that " two" is gone
  const hello = await a.next("hello");
  expect([hello.seq, [...hello.vv]]).toEqual([1, [...flushed]]);
  await a.none("error");
  await b.none("update");
  await runDurableObjectAlarm(boardDo(id));
  expect(textOf((await rows(id)).map((r) => r.bytes))).toBe("one"); // nothing half-applied is saved

  // What a client does after any HELLO: SYNC, then one UPDATE with all that the server lacks.
  a.send(frame.sync(d.oplogVersion().encode()));
  await a.next("syncReply");
  a.send(frame.update(since(d, hello.vv)));
  expect(textOf([u1, (await b.next("update")).bytes])).toBe("one two three");
  await vi.waitFor(async () => expect(await alarmIn(boardDo(id))).not.toBeNull());
  await runDurableObjectAlarm(boardDo(id));
  expect((await rows(id)).map((r) => r.seq)).toEqual([1, 2]);
  expect(textOf((await rows(id)).map((r) => r.bytes))).toBe("one two three");
});

it("restores the newest snapshot from blobs when SQLite is empty, and keeps seq monotonic", async () => {
  const id = uuidv7();
  const d = newDoc(1);
  edit(d, "from blobs");
  await blobs.put(key(id, 41), d.export({ mode: "snapshot" }));
  await blobs.put(key(id, 7), newDoc(2).export({ mode: "snapshot" })); // "7" sorts after "41" as text
  const a = await open(id);
  expect((await a.next("hello")).seq).toBe(41);
  a.send(frame.snapshotReq());
  expect(textOf([(await a.next("snapshot")).bytes])).toBe("from blobs");
  expect(await metaOf(id)).toMatchObject({ snapshot_seq: 41, snapshot_key: key(id, 41) });
  a.send(frame.update(edit(d, "!")));
  await vi.waitFor(async () => expect(await alarmIn(boardDo(id))).not.toBeNull());
  await runDurableObjectAlarm(boardDo(id));
  expect((await rows(id)).map((r) => r.seq)).toEqual([42]);
});

it("a stale SYNC against a shallow snapshot gets a full SNAPSHOT", async () => {
  const id = uuidv7();
  const d = newDoc(1);
  edit(d, "old ");
  edit(d, "new");
  await blobs.put(
    key(id, 3),
    d.export({ mode: "shallow-snapshot", frontiers: d.oplogFrontiers() }),
  );
  const a = await open(id, { role: "viewer" });
  a.send(frame.sync(new Uint8Array(0)));
  expect(textOf([(await a.next("snapshot")).bytes])).toBe("old new");
  await a.none("syncReply");
});

it("a failed blob probe on first open returns 502 and leaves the room uninitialised (Review Focus 2)", async () => {
  const id = uuidv7();
  await runInDurableObject(boardDo(id), (i) => {
    vi.spyOn(i.blobs, "list").mockRejectedValueOnce(new Error("blob store down"));
  });
  const res = await upgrade(boardDo(id), `/v1/boards/${id}/ws`, await ticket(id));
  expect(res.status).toBe(502);
  expect(((await res.json()) as { code: string }).code).toBe("UPSTREAM_FAILED");
  expect(await sqlAll(boardDo(id), "SELECT k FROM meta")).toEqual([]);
  expect((await upgrade(boardDo(id), `/v1/boards/${id}/ws`, await ticket(id))).status).toBe(101);
});

it("keeps the snapshot in SQLite and retries when the blob put fails (Review Focus 2)", async () => {
  const id = uuidv7();
  const events = await captureEvents(boardDo(id));
  const a = await open(id);
  await a.next("hello");
  await runInDurableObject(boardDo(id), (i) => {
    vi.spyOn(i.blobs, "put").mockRejectedValueOnce(new Error("down"));
  });
  a.send(frame.update(edit(newDoc(1), "hello")));
  await vi.waitFor(async () => expect(await alarmIn(boardDo(id))).not.toBeNull());
  const before = await clockOf(boardDo(id));
  a.close();
  await vi.waitFor(async () =>
    expect(await sqlAll(boardDo(id), "SELECT count(*) AS n FROM snapshot")).toEqual([{ n: 1 }]),
  );
  await vi.waitFor(() => expectAlarm(boardDo(id), 30_000, before)); // retry armed BLOB_RETRY_MS out
  expect(events).toEqual([]);
  expect((await metaOf(id)).snapshot_key).toBeUndefined();
  expect(await blobs.head(key(id, 1))).toBeNull();
  await skipUploadBackoff(id);
  expect(await runDurableObjectAlarm(boardDo(id))).toBe(true);
  expect(await blobText(key(id, 1))).toBe("hello");
  expect(events).toHaveLength(1);
  expect((await metaOf(id)).snapshot_key).toBe(key(id, 1));
  expect(await alarmIn(boardDo(id))).toBeNull();
});

it("an update that arrives while the snapshot is uploading is kept and gets its own flush (Review Focus 3)", async () => {
  const id = uuidv7();
  const d = newDoc(1);
  const [u1, u2] = [edit(d, "one"), edit(d, " two")];
  const [a, b] = [await open(id), await open(id, { role: "viewer" })];
  a.send(frame.update(u1));
  await b.next("update");
  await runInDurableObject(boardDo(id), async (i, state) => {
    const put = i.blobs.put.bind(i.blobs);
    vi.spyOn(i.blobs, "put").mockImplementationOnce(async (...args) => {
      const editor = state.getWebSockets("cap:edit")[0] as WebSocket;
      await i.webSocketMessage(editor, frame.update(u2).slice().buffer); // lands mid-upload
      return put(...args);
    });
    expect((await i.snapshotNow()).seq).toBe(1);
    expect(i.pending.dirty).toBe(true);
  });
  expect(await blobText(key(id, 1))).toBe("one"); // the snapshot does not claim the late update
  expect(await alarmIn(boardDo(id))).not.toBeNull();
  expect(await runDurableObjectAlarm(boardDo(id))).toBe(true);
  expect((await rows(id)).map((r) => r.seq)).toEqual([2]);
  b.send(frame.sync(new Uint8Array(0)));
  expect(textOf([(await b.next("syncReply")).bytes])).toBe("one two");
});

it("restores the newest snapshot when the listing spans several pages", async () => {
  const id = uuidv7();
  const d = newDoc(1);
  for (const seq of [9, 10, 8]) {
    edit(d, `${seq} `);
    await blobs.put(key(id, seq), d.export({ mode: "snapshot" }));
  }
  await runInDurableObject(boardDo(id), (i) => {
    const list = i.blobs.list.bind(i.blobs);
    vi.spyOn(i.blobs, "list").mockImplementation((opts) => list({ ...opts, limit: 1 }));
  });
  const a = await open(id);
  expect((await a.next("hello")).seq).toBe(10);
  a.send(frame.snapshotReq());
  expect(textOf([(await a.next("snapshot")).bytes])).toBe("9 10 ");
});

it("keeps flushing edits to SQLite within 2 s while the blob store is down", async () => {
  const id = uuidv7();
  const d = newDoc(1);
  const [a, b] = [await open(id), await open(id, { role: "viewer" })];
  a.send(frame.update(edit(d, "one")));
  await b.next("update");
  const before = await clockOf(boardDo(id));
  await runInDurableObject(boardDo(id), async (i, state) => {
    vi.spyOn(i.blobs, "put").mockRejectedValue(new Error("down"));
    await state.storage.deleteAlarm();
    await expect(i.snapshotNow()).rejects.toMatchObject({ code: "UPSTREAM_FAILED" });
  });
  await expectAlarm(boardDo(id), 30_000, before); // retried without a further edit
  a.send(frame.update(edit(d, " two")));
  await b.next("update");
  await vi.waitFor(async () => expect(await alarmIn(boardDo(id))).toBeLessThanOrEqual(2_000));
  await runDurableObjectAlarm(boardDo(id));
  expect((await rows(id)).map((r) => r.seq)).toEqual([2]);
  await evictDurableObject(boardDo(id)); // drops the spy too: the blob store is back
  b.send(frame.sync(new Uint8Array(0)));
  expect(textOf([(await b.next("syncReply")).bytes])).toBe("one two");
  expect(await runDurableObjectAlarm(boardDo(id))).toBe(true);
  expect(await blobText(key(id, 1))).toBe("one");
  expect((await rows(id)).map((r) => r.seq)).toEqual([2]);
});

it("an edit during an outage is flushed without trying the upload again before its 30 s are over", async () => {
  const id = uuidv7();
  const d = newDoc(1);
  const [a, b] = [await open(id), await open(id, { role: "viewer" })];
  a.send(frame.update(edit(d, "one")));
  await b.next("update");
  const before = await clockOf(boardDo(id));
  const put = await runInDurableObject(boardDo(id), async (i) => {
    const spy = vi.spyOn(i.blobs, "put").mockRejectedValue(new Error("down"));
    await expect(i.snapshotNow()).rejects.toMatchObject({ code: "UPSTREAM_FAILED" });
    return spy;
  });
  expect(put).toHaveBeenCalledTimes(1);

  for (const [text, seq] of [
    [" two", 2],
    [" three", 3],
  ] as const) {
    a.send(frame.update(edit(d, text)));
    await b.next("update");
    await vi.waitFor(async () => expect(await alarmIn(boardDo(id))).toBeLessThanOrEqual(2_000));
    expect(await runDurableObjectAlarm(boardDo(id))).toBe(true);
    expect((await rows(id)).at(-1)?.seq).toBe(seq);
    expect(put).toHaveBeenCalledTimes(1);
    // The alarm goes back to what is left of the 30 s since the upload failed.
    await expectAlarm(boardDo(id), 30_000, before);
  }

  await skipUploadBackoff(id);
  await runDurableObjectAlarm(boardDo(id));
  expect(put).toHaveBeenCalledTimes(2); // due: tried again, and the wait starts over
  a.send(frame.update(edit(d, " four")));
  await b.next("update");
  await runDurableObjectAlarm(boardDo(id));
  expect(put).toHaveBeenCalledTimes(2);

  put.mockRestore();
  await skipUploadBackoff(id);
  await runDurableObjectAlarm(boardDo(id));
  expect(await blobText(key(id, 1))).toBe("one");
  expect(await alarmIn(boardDo(id))).toBeNull();
});
