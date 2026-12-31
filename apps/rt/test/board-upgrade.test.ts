import { runInDurableObject } from "cloudflare:test";
import { TEST_TICKET_SECRET } from "@quincejam/auth/testing";
import { mintTicket } from "@quincejam/auth/ticket";
import { uuidv7 } from "uuidv7";
import { expect, it } from "vitest";
import { requestIdOf } from "../src/http";
import type { SocketAttachment } from "../src/ws/sockets";
import { newDoc } from "./helpers/loro";
import { boardDo, claims, open, sqlAll, ticket, upgrade } from "./helpers/room";

const path = (id: string) => `/v1/boards/${id}/ws`;
const PREV = "prev-ticket-secret-0123456789abcdef0123456789abcd";

it("rejects a missing, forged, wrong-board or expired ticket with 401", async () => {
  const id = uuidv7();
  const expired = (
    await mintTicket(claims(id), { TICKET_SECRET: TEST_TICKET_SECRET }, { ttlSeconds: -5 })
  ).ticket;
  const cases: [string, string][] = [
    ["", "TICKET_INVALID"],
    ["not-a-jwt", "TICKET_INVALID"],
    [await ticket(id, {}, "wrong-secret-0123456789abcdef0123456789abcdef01"), "TICKET_INVALID"],
    [await ticket(uuidv7()), "TICKET_INVALID"],
    [expired, "TICKET_EXPIRED"],
  ];
  for (const [t, code] of cases) {
    const res = await upgrade(boardDo(id), path(id), t);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe(code);
  }
  expect(await sqlAll(boardDo(id), "SELECT k FROM meta")).toEqual([]);
});

it("accepts a ticket signed with TICKET_SECRET_PREV", async () => {
  const id = uuidv7();
  expect((await upgrade(boardDo(id), path(id), await ticket(id, {}, PREV))).status).toBe(101);
});

it("answers 426 without an Upgrade header and 400 ROOM_MODE_UNSUPPORTED for other modes", async () => {
  const id = uuidv7();
  const plain = await boardDo(id).fetch(`http://rt.test${path(id)}?ticket=${await ticket(id)}`);
  expect(plain.status).toBe(426);
  expect(((await plain.json()) as { code: string }).code).toBe("BAD_REQUEST");
  for (const mode of ["e2e", "ephemeral", "peer"] as const) {
    const res = await upgrade(boardDo(id), path(id), await ticket(id, { mode }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("ROOM_MODE_UNSUPPORTED");
  }
});

it("sends HELLO, tags the socket, stores a small attachment, learns its identity", async () => {
  const id = uuidv7();
  const who = {
    sub: uuidv7(),
    cid: uuidv7(),
    wid: uuidv7(),
    role: "editor" as const,
    lim: { editors: 5, bytes: 100 },
  };
  const a = await open(id, who, "rid-7");
  const hello = await a.next("hello");
  expect(hello).toMatchObject({
    v: 1,
    seq: 0,
    codec: "loro-v1",
    peers: [],
    cid: who.cid,
    role: "editor",
    mode: "hosted",
  });
  expect(hello.vv).toEqual(newDoc(1).oplogVersion().encode());
  await runInDurableObject(boardDo(id), (_i, state) => {
    const ws = state.getWebSockets()[0] as WebSocket;
    expect(state.getTags(ws).sort()).toEqual([
      `c:${who.cid}`,
      "cap:edit",
      "r:editor",
      `u:${who.sub}`,
    ]);
    const att = ws.deserializeAttachment() as SocketAttachment;
    expect(att).toMatchObject({
      uid: who.sub,
      cid: who.cid,
      role: "editor",
      anon: false,
      lim: { editors: 5, bytes: 100 },
      rid: "rid-7",
    });
    expect(att.bucket.t).toBe(120);
    expect(JSON.stringify(att).length).toBeLessThan(16_384);
  });
  expect(
    await sqlAll(
      boardDo(id),
      "SELECT k, v FROM meta WHERE k IN ('board_id','workspace_id','codec') ORDER BY k",
    ),
  ).toEqual([
    { k: "board_id", v: id },
    { k: "codec", v: "loro-v1" },
    { k: "workspace_id", v: who.wid },
  ]);
  // a ticket for the same board in another workspace is refused
  expect((await upgrade(boardDo(id), path(id), await ticket(id, { wid: uuidv7() }))).status).toBe(
    401,
  );
});

it("lists peers in HELLO, broadcasts JOIN and LEAVE, answers ping without a frame", async () => {
  const id = uuidv7();
  const A = { sub: uuidv7(), cid: uuidv7(), role: "editor" as const };
  const B = { sub: uuidv7(), cid: uuidv7(), role: "viewer" as const, anon: true };
  const a = await open(id, A);
  const b = await open(id, B);
  expect((await b.next("hello")).peers).toEqual([
    { cid: A.cid, uid: A.sub, role: "editor", anon: false },
  ]);
  expect((await a.next("join")).peer).toEqual({
    cid: B.cid,
    uid: B.sub,
    role: "viewer",
    anon: true,
  });
  await runInDurableObject(boardDo(id), (_i, state) => {
    const ws = state.getWebSockets(`u:${B.sub}`)[0] as WebSocket;
    expect(state.getTags(ws).sort()).toEqual([`c:${B.cid}`, "r:viewer", `u:${B.sub}`]);
  });
  a.send("ping");
  await expect.poll(() => a.texts).toEqual(["pong"]);
  b.close();
  expect((await a.next("leave")).cid).toBe(B.cid);
});

it("enforces board.max_concurrent_editors from the ticket with HTTP 429", async () => {
  const id = uuidv7();
  const lim = { editors: 2, bytes: null };
  await open(id, { role: "editor", lim });
  await open(id, { role: "owner", lim }); // owners count: tag cap:edit
  const res = await upgrade(boardDo(id), path(id), await ticket(id, { role: "editor", lim }));
  expect(res.status).toBe(429);
  expect(await res.json()).toMatchObject({
    code: "ENTITLEMENT_EXCEEDED",
    feature_key: "board.max_concurrent_editors",
    current: 2,
    limit: 2,
  });
  for (const role of ["viewer", "commenter"] as const) {
    expect((await upgrade(boardDo(id), path(id), await ticket(id, { role, lim }))).status).toBe(
      101,
    );
  }
  // null means unlimited
  expect((await upgrade(boardDo(id), path(id), await ticket(id, { role: "editor" }))).status).toBe(
    101,
  );
});

it("a reconnect with the same cid and user replaces the old socket (Review Focus 1)", async () => {
  const id = uuidv7();
  const who = {
    sub: uuidv7(),
    cid: uuidv7(),
    role: "editor" as const,
    lim: { editors: 1, bytes: null },
  };
  const first = await open(id, who);
  const watcher = await open(id, { role: "viewer" });
  await watcher.next("hello");
  const second = await open(id, who); // 101, not 429
  expect(await first.waitClosed()).toMatchObject({ code: 1000, reason: "replaced" });
  await watcher.none("leave", 300); // the cid never left the room
  expect((await second.next("hello")).peers.map((p) => p.role)).toEqual(["viewer"]);
  await runInDurableObject(boardDo(id), (_i, state) => {
    expect(state.getWebSockets("cap:edit").filter((ws) => ws.readyState === 1)).toHaveLength(1);
  });
  // the same cid presented by another user is refused
  const stolen = await upgrade(
    boardDo(id),
    path(id),
    await ticket(id, { cid: who.cid, sub: uuidv7() }),
  );
  expect(stolen.status).toBe(409);
  expect(((await stolen.json()) as { code: string }).code).toBe("CONFLICT");
});

it("takes the request id from the header, then from rid, and replaces a malformed one", () => {
  const idOf = (query: string, headers?: HeadersInit) =>
    requestIdOf(new Request(`http://rt.test/v1/boards/b/ws${query}`, { headers }));
  const generated = /^[0-9a-f]{8}-[0-9a-f]{4}-7/;
  expect(idOf("?rid=rid-q", { "X-QJ-Request-Id": "rid-h" })).toBe("rid-h");
  expect(idOf("?rid=rid-q")).toBe("rid-q");
  expect(idOf("")).toMatch(generated);
  expect(idOf(`?rid=${"a".repeat(129)}`)).toMatch(generated);
  expect(idOf("?rid=a%20b")).toMatch(generated);
});
