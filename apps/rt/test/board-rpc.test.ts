import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createDb } from "@quincejam/db";
import { makeUser, makeWorkspace } from "@quincejam/db/testing";
import { frame } from "@quincejam/protocol/frames";
import { boardRoomStub } from "@quincejam/protocol/rpc";
import { uuidv7 } from "uuidv7";
import { expect, it, vi } from "vitest";
import type { SocketAttachment } from "../src/ws/sockets";
import { edit, newDoc, textOf } from "./helpers/loro";
import {
  alarmIn,
  boardDo,
  endlessStream,
  open,
  revokedBefore,
  settled,
  streamOf,
  ticket,
  ticketAt,
  upgrade,
} from "./helpers/room";
import { captureEvents } from "./helpers/spies";

const url = (id: string, leaf: string) => `http://rt.test/v1/boards/${id}/${leaf}`;
const bearer = async (id: string, who = {}) => ({
  Authorization: `Bearer ${await ticket(id, who)}`,
});

it("revoke closes every socket of the user with 4401 and records an audit event", async () => {
  const id = uuidv7();
  const [wid, uid] = [uuidv7(), uuidv7()];
  const events = await captureEvents(boardDo(id));
  const [a1, a2, b] = [
    await open(id, { sub: uid, wid }),
    await open(id, { sub: uid, wid }),
    await open(id, { wid }),
  ];
  const rpc = boardRoomStub(env.BOARD_ROOM, id);
  expect(await rpc.revoke(uid, { reqId: "rid-9" })).toEqual({ closed: 2 });
  for (const s of [a1, a2]) {
    expect(await s.next("error")).toMatchObject({ fatal: true, error: { code: "REVOKED" } });
    expect((await s.waitClosed()).code).toBe(4401);
  }
  expect(b.closed).toBeNull();
  await b.next("leave");
  expect(events.filter((e) => e.type === "audit.record")).toEqual([
    expect.objectContaining({
      workspaceId: wid,
      actorType: "system",
      actorId: "qj-rt",
      action: "board.revoke",
      targetType: "board",
      targetId: id,
      meta: { uid, closed: 2 },
      reqId: "rid-9",
    }),
  ]);
  expect(await rpc.revoke(uuidv7())).toEqual({ closed: 0 });
  expect(events.filter((e) => e.type === "audit.record")).toHaveLength(1);
});

it("ignores what a revoked client sends, before and after it answers the close", async () => {
  const id = uuidv7();
  const uid = uuidv7();
  const revoked = await open(id, { sub: uid });
  const watcher = await open(id, { role: "viewer" });
  await runInDurableObject(boardDo(id), async (instance, state) => {
    const [ws] = state.getWebSockets(`u:${uid}`);
    if (!ws) throw new Error("The user has no socket");
    const send = (bytes: Uint8Array) => instance.webSocketMessage(ws, bytes.slice().buffer);
    // No await between the close and the messages: the client has not answered yet.
    const revoking = instance.revoke(uid);
    expect(ws.readyState).toBe(WebSocket.READY_STATE_CLOSING);
    const early = [
      send(frame.update(edit(newDoc(1), "early"))),
      send(frame.presence("c", { x: 1 })),
    ];
    expect(ws.readyState).toBe(WebSocket.READY_STATE_CLOSING);
    await Promise.all([revoking, ...early]);
    await send(frame.update(edit(newDoc(2), "late")));
    expect(instance.pending).toMatchObject({ bytes: 0, dirty: false });
  });
  expect((await revoked.waitClosed()).code).toBe(4401);
  await watcher.none("update");
  await watcher.none("presence");
});

/** The status and error code of each way into a board with one ticket: socket, snapshot, update. */
async function entries(id: string, token: string): Promise<[number, string | null][]> {
  const headers = { Authorization: `Bearer ${token}` };
  const responses = [
    await upgrade(boardDo(id), `/v1/boards/${id}/ws`, token),
    await boardDo(id).fetch(url(id, "snapshot"), { headers }),
    await boardDo(id).fetch(url(id, "updates"), {
      method: "POST",
      headers,
      body: edit(newDoc(7), "x"),
    }),
  ];
  return Promise.all(
    responses.map(async (res): Promise<[number, string | null]> => {
      if (res.status === 101) {
        res.webSocket?.accept();
        res.webSocket?.close(1000);
        return [101, null];
      }
      const body = res.ok ? null : ((await res.json()) as { code: string });
      return [res.status, body?.code ?? null];
    }),
  );
}

it("revokeAll closes every socket with 4401 and records one audit event", async () => {
  const id = uuidv7();
  const wid = uuidv7();
  const events = await captureEvents(boardDo(id));
  const sockets = [
    await open(id, { wid }),
    await open(id, { wid, role: "viewer" }),
    await open(id, { wid, role: "commenter" }),
  ];
  const rpc = boardRoomStub(env.BOARD_ROOM, id);
  expect(await rpc.revokeAll({ reqId: "rid-7" })).toEqual({ closed: 3 });
  for (const s of sockets) {
    expect(await s.next("error")).toMatchObject({ fatal: true, error: { code: "REVOKED" } });
    expect((await s.waitClosed()).code).toBe(4401);
  }
  expect(await rpc.stats()).toMatchObject({ sockets: 0, editors: 0 });
  expect(events.filter((e) => e.type === "audit.record")).toEqual([
    expect.objectContaining({
      workspaceId: wid,
      actorType: "system",
      actorId: "qj-rt",
      action: "board.revoke",
      targetType: "board",
      targetId: id,
      meta: { all: true, closed: 3 },
      reqId: "rid-7",
    }),
  ]);
  // Nobody is left: a repeat closes nothing and is not audited.
  expect(await rpc.revokeAll()).toEqual({ closed: 0 });
  expect(events.filter((e) => e.type === "audit.record")).toHaveLength(1);
});

it("applies and relays nothing a socket sends after revokeAll closed it", async () => {
  const id = uuidv7();
  const uid = uuidv7();
  const [editor, watcher] = [await open(id, { sub: uid }), await open(id, { role: "viewer" })];
  await runInDurableObject(boardDo(id), async (instance, state) => {
    const [ws] = state.getWebSockets(`u:${uid}`);
    if (!ws) throw new Error("The user has no socket");
    const send = (bytes: Uint8Array) => instance.webSocketMessage(ws, bytes.slice().buffer);
    // No await between the close and the message: the client has not answered yet.
    const revoking = instance.revokeAll();
    const early = send(frame.update(edit(newDoc(1), "early")));
    await Promise.all([revoking, early]);
    await send(frame.update(edit(newDoc(2), "late")));
    expect(instance.pending).toMatchObject({ bytes: 0, dirty: false });
  });
  expect((await editor.waitClosed()).code).toBe(4401);
  expect((await watcher.waitClosed()).code).toBe(4401);
  expect(watcher.count("update")).toBe(0);
  expect((await boardRoomStub(env.BOARD_ROOM, id).stats()).pendingBytes).toBe(0);
});

it("refuses every ticket issued up to revokeAll and accepts a later one, also after an eviction", async () => {
  const id = uuidv7();
  const before = await ticket(id);
  const viewerBefore = await ticket(id, { role: "viewer" });
  (await open(id)).close();
  await boardRoomStub(env.BOARD_ROOM, id).revokeAll();
  const floor = await revokedBefore(id);
  expect(floor).toBeGreaterThan(Date.now() / 1000 - 60);

  const refused = [401, "REVOKED"];
  expect(await entries(id, before)).toEqual([refused, refused, refused]);
  expect(await entries(id, viewerBefore)).toEqual([refused, refused, refused]);
  // Issued in the very second of the call: refused, because it may have been issued before it.
  expect(await entries(id, await ticketAt(id, floor ?? 0))).toEqual([refused, refused, refused]);
  expect((await boardRoomStub(env.BOARD_ROOM, id).stats()).pendingBytes).toBe(0);

  await evictDurableObject(boardDo(id));
  expect(await entries(id, before)).toEqual([refused, refused, refused]);
  expect(await entries(id, await ticketAt(id, (floor ?? 0) + 1))).toEqual([
    [101, null],
    [200, null],
    [202, null],
  ]);
});

it("revokeAll never moves the time back, and a repeat refuses what was issued since", async () => {
  const id = uuidv7();
  (await open(id)).close();
  const rpc = boardRoomStub(env.BOARD_ROOM, id);
  await rpc.revokeAll();
  const first = (await revokedBefore(id)) ?? 0;
  await runInDurableObject(boardDo(id), (_instance, state) => {
    state.storage.sql.exec(
      "UPDATE meta SET v = CAST(? AS INTEGER) WHERE k = 'revoked_before'",
      first + 3_600,
    );
  });
  await rpc.revokeAll();
  expect(await revokedBefore(id)).toBe(first + 3_600);
});

it("revokeAll on a room that was never opened closes nothing and keeps older tickets out", async () => {
  const id = uuidv7();
  const before = await ticket(id);
  const rpc = boardRoomStub(env.BOARD_ROOM, id);
  expect(await rpc.revokeAll()).toEqual({ closed: 0 });
  const refused = [401, "REVOKED"];
  expect(await entries(id, before)).toEqual([refused, refused, refused]);
  // The refused tickets did not give the room an identity or load its document.
  expect(await rpc.stats()).toMatchObject({
    boardId: null,
    workspaceId: null,
    engineLoaded: false,
  });
  // A board archived before anyone opened it: a later ticket opens the room and names it.
  const floor = (await revokedBefore(id)) ?? 0;
  expect(await entries(id, await ticketAt(id, floor + 1))).toEqual([
    [101, null],
    [200, null],
    [202, null],
  ]);
  expect(await rpc.stats()).toMatchObject({ boardId: id, engineLoaded: true });
  expect((await rpc.stats()).workspaceId).not.toBeNull();
});

it("revoke and revokeAll report the sockets they closed when the audit message cannot be sent", async () => {
  const id = uuidv7();
  const uid = uuidv7();
  const [a, b] = [await open(id, { sub: uid }), await open(id)];
  let attempts = 0;
  await runInDurableObject(boardDo(id), (instance) => {
    vi.spyOn(instance.events, "send").mockImplementation(async () => {
      attempts += 1;
      throw new Error("queue down");
    });
  });
  const rpc = boardRoomStub(env.BOARD_ROOM, id);
  expect(await rpc.revoke(uid)).toEqual({ closed: 1 });
  expect((await a.waitClosed()).code).toBe(4401);
  expect(await rpc.revokeAll()).toEqual({ closed: 1 });
  expect((await b.waitClosed()).code).toBe(4401);
  expect(attempts).toBe(2);
});

it("refuses a socket whose upgrade was waiting for the document when revokeAll ran", async () => {
  const id = uuidv7();
  // Plain flags, polled: a promise of the test cannot be awaited inside the object.
  const gate = { reached: false, open: false };
  await runInDurableObject(boardDo(id), (instance) => {
    const list = instance.blobs.list.bind(instance.blobs);
    vi.spyOn(instance.blobs, "list").mockImplementation(async (opts) => {
      gate.reached = true;
      while (!gate.open) await scheduler.wait(5);
      return list(opts);
    });
  });
  const token = await ticket(id);
  const upgrading = upgrade(boardDo(id), `/v1/boards/${id}/ws`, token);
  await vi.waitFor(() => expect(gate.reached).toBe(true)); // the ticket passed; the room is loading
  expect(await boardRoomStub(env.BOARD_ROOM, id).revokeAll()).toEqual({ closed: 0 });
  gate.open = true;
  const res = await upgrading;
  expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([401, "REVOKED"]);
  expect((await boardRoomStub(env.BOARD_ROOM, id).stats()).sockets).toBe(0);
});

it("keeps the last edit a client sends before its own close", async () => {
  const id = uuidv7();
  const [leaving, watcher] = [await open(id), await open(id, { role: "viewer" })];
  leaving.send(frame.update(edit(newDoc(1), "bye")));
  leaving.close();
  expect(textOf([(await watcher.next("update")).bytes])).toBe("bye");
});

it("stats describes an untouched room and a live one", async () => {
  expect(await boardRoomStub(env.BOARD_ROOM, uuidv7()).stats()).toEqual({
    boardId: null,
    workspaceId: null,
    sockets: 0,
    editors: 0,
    pendingBytes: 0,
    sizeBytes: 0,
    snapshotSeq: 0,
    snapshotKey: null,
    updateRows: 0,
    dbBytes: expect.any(Number),
    engineLoaded: false,
  });
  const id = uuidv7();
  const wid = uuidv7();
  const [a, b] = [await open(id, { wid }), await open(id, { wid, role: "viewer" })];
  const u = edit(newDoc(1), "hello");
  a.send(frame.update(u));
  await b.next("update");
  expect(await boardRoomStub(env.BOARD_ROOM, id).stats()).toEqual({
    boardId: id,
    workspaceId: wid,
    sockets: 2,
    editors: 1,
    pendingBytes: u.length,
    sizeBytes: 0,
    snapshotSeq: 0,
    snapshotKey: null,
    updateRows: 0,
    dbBytes: expect.any(Number),
    engineLoaded: true,
  });
});

it("exportAt(null) forces a snapshot; frontiers are NOT_IMPLEMENTED; an unknown room is NOT_FOUND", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id)];
  a.send(frame.update(edit(newDoc(1), "hello")));
  await b.next("update");
  const rpc = boardRoomStub(env.BOARD_ROOM, id);
  const out = await rpc.exportAt(null);
  const head = await env.BLOBS?.head(`boards/${id}/snap/1.loro`);
  expect(out).toEqual({ key: `boards/${id}/snap/1.loro`, seq: 1, sizeBytes: head?.size });
  expect(await rpc.exportAt(null)).toEqual(out); // nothing new: same seq, same key
  await expect(settled(rpc.exportAt([{ peer: "1", counter: 0 }]))).rejects.toThrow(
    /NOT_IMPLEMENTED/,
  );
  await expect(settled(boardRoomStub(env.BOARD_ROOM, uuidv7()).exportAt(null))).rejects.toThrow(
    /NOT_FOUND/,
  );
});

it("refreshEntitlements rewrites lim on every socket from the meter", async () => {
  const client = createDb(env, "nocache");
  const owner = await makeUser(client.db);
  const ws = await makeWorkspace(client.db, { ownerId: owner.id }); // free plan
  await client.close();
  const id = uuidv7();
  await open(id, { wid: ws.id, sub: owner.id, lim: { editors: 1, bytes: 100 } });
  await boardRoomStub(env.BOARD_ROOM, id).refreshEntitlements();
  await runInDurableObject(boardDo(id), (_i, state) => {
    const att = state.getWebSockets()[0]?.deserializeAttachment() as SocketAttachment;
    expect(att.lim).toEqual({ editors: 5, bytes: 10_485_760 });
    expect(att).toMatchObject({ uid: owner.id, role: "editor" });
    expect(att.bucket.t).toBeGreaterThan(0);
  });
  await boardRoomStub(env.BOARD_ROOM, uuidv7()).refreshEntitlements(); // no identity: a no-op
});

it("GET snapshot returns the current document for any role", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id)];
  a.send(frame.update(edit(newDoc(1), "hello")));
  await b.next("update");
  const res = await boardDo(id).fetch(url(id, "snapshot"), {
    headers: await bearer(id, { role: "viewer" }),
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
  expect(textOf([new Uint8Array(await res.arrayBuffer())])).toBe("hello");
  expect(
    (
      await boardDo(id).fetch(
        `${url(id, "snapshot")}?ticket=${await ticket(id, { role: "commenter" })}`,
      )
    ).status,
  ).toBe(200);
  expect((await boardDo(id).fetch(url(id, "snapshot"))).status).toBe(401);
  const foreign = await bearer(id, { wid: uuidv7() });
  expect((await boardDo(id).fetch(url(id, "snapshot"), { headers: foreign })).status).toBe(401);
});

it("POST updates ingests, fans out, schedules a flush, and maps every rejection", async () => {
  const id = uuidv7();
  const watcher = await open(id, { role: "viewer" });
  const u = edit(newDoc(1), "hello");
  const post = async (body: Uint8Array, who = {}) =>
    boardDo(id).fetch(url(id, "updates"), { method: "POST", headers: await bearer(id, who), body });
  const ok = await post(u);
  expect(ok.status).toBe(202);
  expect(await ok.json()).toEqual({ accepted: true });
  expect(textOf([(await watcher.next("update")).bytes])).toBe("hello");
  expect(await alarmIn(boardDo(id))).not.toBeNull();
  const cases: [Response, number, string][] = [
    [await post(u, { role: "viewer" }), 403, "READ_ONLY"],
    [await post(Uint8Array.of(1, 2, 3)), 400, "BAD_UPDATE"],
    [await post(new Uint8Array(1_048_577)), 413, "PAYLOAD_TOO_LARGE"],
    [
      await post(edit(newDoc(2), "x".repeat(50)), { lim: { editors: null, bytes: 10 } }),
      429,
      "ENTITLEMENT_EXCEEDED",
    ],
  ];
  for (const [res, status, code] of cases) {
    expect(res.status).toBe(status);
    expect(((await res.json()) as { code: string }).code).toBe(code);
  }
  expect(
    await (
      await post(edit(newDoc(3), "y".repeat(50)), { lim: { editors: null, bytes: 10 } })
    ).json(),
  ).toMatchObject({ feature_key: "board.max_bytes", limit: 10 });
  expect((await boardDo(id).fetch(url(id, "nope"), { headers: await bearer(id) })).status).toBe(
    404,
  );
});

it("POST updates answers 409 CONFLICT for an update the server cannot apply, and keeps nothing of it", async () => {
  const id = uuidv7();
  const watcher = await open(id, { role: "viewer" });
  const d = newDoc(1);
  const [u1, u2] = [edit(d, "one"), edit(d, " two")];
  const post = async (body: Uint8Array) =>
    boardDo(id).fetch(url(id, "updates"), { method: "POST", headers: await bearer(id), body });
  const early = await post(u2); // depends on u1, which the server never saw
  expect([early.status, await early.json()]).toEqual([
    409,
    { code: "CONFLICT", message: expect.any(String) },
  ]);
  await watcher.none("update");
  expect(await alarmIn(boardDo(id))).toBeNull();
  expect((await boardRoomStub(env.BOARD_ROOM, id).stats()).pendingBytes).toBe(0);
  for (const u of [u1, u2]) {
    expect((await post(u)).status).toBe(202);
    expect((await watcher.next("update")).bytes).toEqual(u); // u2 is still news to the server
  }
  expect((await boardRoomStub(env.BOARD_ROOM, id).stats()).pendingBytes).toBe(
    u1.length + u2.length,
  );
});

it("POST updates reads no body from a viewer and at most one frame from a stream without Content-Length", async () => {
  const id = uuidv7();
  const watcher = await open(id, { role: "viewer" });
  const post = async (body: ReadableStream<Uint8Array>, who = {}) =>
    boardDo(id).fetch(url(id, "updates"), { method: "POST", headers: await bearer(id, who), body });
  const codeOf = async (res: Response) => [
    res.status,
    ((await res.json()) as { code: string }).code,
  ];

  const tooLarge = endlessStream();
  expect(await codeOf(await post(tooLarge.body))).toEqual([413, "PAYLOAD_TOO_LARGE"]);
  expect(tooLarge.state.pulled).toBeLessThanOrEqual(32); // one frame and what the runtime read ahead

  const fromViewer = endlessStream();
  expect(await codeOf(await post(fromViewer.body, { role: "viewer" }))).toEqual([403, "READ_ONLY"]);
  expect(fromViewer.state.pulled).toBeLessThan(16);

  // A stream within the limit is an update like any other.
  const u = edit(newDoc(1), "hello");
  const small = streamOf([u.subarray(0, 5), u.subarray(5)]);
  expect((await post(small.body)).status).toBe(202);
  expect((await watcher.next("update")).bytes).toEqual(u);
});
