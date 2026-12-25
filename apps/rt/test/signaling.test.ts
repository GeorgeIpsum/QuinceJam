import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { frame } from "@quincejam/protocol/frames";
import { signalingStub } from "@quincejam/protocol/rpc";
import { uuidv7 } from "uuidv7";
import { expect, it, vi } from "vitest";
import { alarmIn, openSignal, signalDo, sqlAll, ticket, upgrade } from "./helpers/room";

const path = (id: string) => `/v1/rooms/${id}/signal`;
const host = (o = {}) => ({
  sub: uuidv7(),
  cid: uuidv7(),
  wid: uuidv7(),
  role: "owner" as const,
  mode: "peer" as const,
  ...o,
});
const guest = (o = {}) => ({
  sub: uuidv7(),
  cid: uuidv7(),
  role: "editor" as const,
  mode: "peer" as const,
  ...o,
});
const codeOf = async (res: Response) => ((await res.json()) as { code: string }).code;

it("refuses bad tickets, other modes, guests before the host, and a second host", async () => {
  const id = uuidv7();
  const stub = signalDo(id);
  expect((await upgrade(stub, path(id), "")).status).toBe(401);
  const hosted = await upgrade(stub, path(id), await ticket(id, { mode: "hosted" }));
  expect([hosted.status, await codeOf(hosted)]).toEqual([400, "ROOM_MODE_UNSUPPORTED"]);
  const early = await upgrade(stub, path(id), await ticket(id, guest()));
  expect([early.status, await codeOf(early)]).toEqual([409, "ROOM_NOT_OPEN"]);
  expect(await signalingStub(env.SIGNALING, id).info()).toEqual({
    open: false,
    hostUid: null,
    workspaceId: null,
    peers: 0,
  });
  const H = host();
  await openSignal(id, H);
  expect(await signalingStub(env.SIGNALING, id).info()).toEqual({
    open: true,
    hostUid: H.sub,
    workspaceId: H.wid,
    peers: 1,
  });
  const second = await upgrade(stub, path(id), await ticket(id, host()));
  expect([second.status, await codeOf(second)]).toEqual([409, "ROOM_HOST_TAKEN"]);
});

it("forwards SIGNAL between peers and always stamps from", async () => {
  const id = uuidv7();
  const [H, G1, G2] = [host(), guest(), guest()];
  const h = await openSignal(id, H);
  const g1 = await openSignal(id, G1);
  const g2 = await openSignal(id, G2);
  expect(await g1.next("hello")).toMatchObject({
    v: 1,
    seq: 0,
    codec: "loro-v1",
    mode: "peer",
    role: "editor",
    cid: G1.cid,
    peers: [{ cid: H.cid, uid: H.sub, role: "owner", anon: false }],
  });
  expect((await h.next("join")).peer.cid).toBe(G1.cid);
  g1.send(frame.signal({ kind: "offer", from: "spoofed", data: { sdp: "o" } }));
  expect(await h.next("signal")).toEqual({
    t: "signal",
    kind: "offer",
    from: G1.cid,
    data: { sdp: "o" },
  });
  await g2.none("signal");
  h.send(frame.signal({ kind: "answer", to: G1.cid, data: { sdp: "a" } }));
  expect(await g1.next("signal")).toEqual({
    t: "signal",
    kind: "answer",
    to: G1.cid,
    from: H.cid,
    data: { sdp: "a" },
  });
  await g2.none("signal");
  h.send(frame.signal({ kind: "ice", data: 1 })); // host without `to`: every guest
  expect((await g1.next("signal")).from).toBe(H.cid);
  expect((await g2.next("signal")).from).toBe(H.cid);
  g1.send(frame.signal({ kind: "ice", to: "nobody", data: 1 }));
  expect(await g1.next("error")).toMatchObject({ fatal: false, error: { code: "NOT_FOUND" } });
  g1.send(frame.update(Uint8Array.of(1))); // no documents here
  expect(await g1.next("error")).toMatchObject({ fatal: false, error: { code: "BAD_FRAME" } });
  g1.send(Uint8Array.of(0x20, 0x82, 0xa1)); // truncated MessagePack
  expect(await g1.next("error")).toMatchObject({ fatal: false, error: { code: "BAD_FRAME" } });
  g1.send(new Uint8Array(1_048_577));
  expect((await g1.waitClosed()).code).toBe(1009);
  expect((await h.next("leave")).cid).toBe(G1.cid);
  expect((await signalingStub(env.SIGNALING, id).info()).open).toBe(true); // a guest leaving keeps the room
});

it("tears down when the host closes: guests get 4410 and nothing persists", async () => {
  const id = uuidv7();
  const h = await openSignal(id, host());
  const [g1, g2] = [await openSignal(id, guest()), await openSignal(id, guest())];
  h.close();
  expect((await g1.waitClosed()).code).toBe(4410);
  expect((await g2.waitClosed()).code).toBe(4410);
  expect(await signalingStub(env.SIGNALING, id).info()).toEqual({
    open: false,
    hostUid: null,
    workspaceId: null,
    peers: 0,
  });
  expect(
    await sqlAll(
      signalDo(id),
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
    ),
  ).toEqual([{ name: "schema_version" }]);
  expect(await alarmIn(signalDo(id))).toBeNull();
  const late = await upgrade(signalDo(id), path(id), await ticket(id, guest()));
  expect(await codeOf(late)).toBe("ROOM_NOT_OPEN");
});

it("a host reconnect with the same cid keeps the room open (Review Focus 1)", async () => {
  const id = uuidv7();
  const H = host();
  const h1 = await openSignal(id, H);
  const g = await openSignal(id, guest());
  const h2 = await openSignal(id, H);
  expect(await h1.waitClosed()).toMatchObject({ code: 1000, reason: "replaced" });
  await g.none("leave", 300);
  expect(g.closed).toBeNull();
  expect(await signalingStub(env.SIGNALING, id).info()).toMatchObject({ open: true, peers: 2 });
  h2.close();
  expect((await g.waitClosed()).code).toBe(4410);
});

it("close(reason) closes everyone with 4410", async () => {
  const id = uuidv7();
  const [h, g] = [await openSignal(id, host()), await openSignal(id, guest())];
  expect(await signalingStub(env.SIGNALING, id).close("admin")).toEqual({ closed: 2 });
  expect(await h.waitClosed()).toMatchObject({ code: 4410, reason: "admin" });
  expect((await g.waitClosed()).code).toBe(4410);
  await runInDurableObject(signalDo(id), (_i, state) => {
    expect(state.getWebSockets().filter((ws) => ws.readyState === 1)).toHaveLength(0);
  });
});

it("the late close of an earlier host leaves the room of the current host alone", async () => {
  const id = uuidv7();
  const h1 = await openSignal(id, host());
  const old = await runInDurableObject(signalDo(id), (_i, state) => state.getWebSockets("host")[0]);
  if (!old) throw new Error("The host has no socket");
  h1.close();
  const room = signalingStub(env.SIGNALING, id);
  await vi.waitFor(async () => expect((await room.info()).open).toBe(false));
  const H = host();
  await openSignal(id, H);
  const g = await openSignal(id, guest());
  await runInDurableObject(signalDo(id), (signaling) => signaling.webSocketClose(old));
  await g.next("leave"); // so the close was handled
  expect(g.closed).toBeNull();
  expect(await room.info()).toMatchObject({
    open: true,
    hostUid: H.sub,
    peers: 2,
  });
});

it("a host that comes back as a guest is refused and keeps its socket", async () => {
  const id = uuidv7();
  const H = host();
  const h = await openSignal(id, H);
  const asGuest = await upgrade(signalDo(id), path(id), await ticket(id, { ...H, role: "editor" }));
  expect(await codeOf(asGuest)).toBe("ROOM_NOT_OPEN");
  expect(h.closed).toBeNull();
});

it("keeps the room and its peers through hibernation", async () => {
  const id = uuidv7();
  const [H, G] = [host(), guest()];
  const h = await openSignal(id, H);
  const g = await openSignal(id, G);
  await evictDurableObject(signalDo(id));
  g.send(frame.signal({ kind: "offer", data: 1 }));
  expect((await h.next("signal")).from).toBe(G.cid);
  expect(await signalingStub(env.SIGNALING, id).info()).toEqual({
    open: true,
    hostUid: H.sub,
    workspaceId: H.wid,
    peers: 2,
  });
});
