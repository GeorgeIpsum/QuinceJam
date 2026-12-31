import { listDurableObjectIds, runDurableObjectAlarm } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { frame } from "@quincejam/protocol/frames";
import { boardRoomStub, signalingStub, workspaceMeterStub } from "@quincejam/protocol/rpc";
import { uuidv7 } from "uuidv7";
import { expect, it, vi } from "vitest";
import { createRtApp } from "../src/app";
import { abortObject } from "../src/internal";
import { edit, newDoc, textOf } from "./helpers/loro";
import { boardDo, endlessStream, open, ticket } from "./helpers/room";
import { TestSocket } from "./helpers/socket";

const rt = (path: string, init?: RequestInit) =>
  exports.default.fetch(`http://rt.test${path}`, init);
const codeOf = async (res: Response) => ((await res.json()) as { code: string }).code;
const ws = { Upgrade: "websocket" };

it("healthz is shallow by default and runs blobs, queue and do checks with deep=1", async () => {
  const shallow = await rt("/healthz");
  expect(shallow.status).toBe(200);
  expect(await shallow.json()).toMatchObject({
    runtime: "cloudflare",
    checks: { postgres: "skip" },
  });
  const deep = await rt("/healthz?deep=1");
  expect(deep.status).toBe(200);
  expect(await deep.json()).toMatchObject({
    checks: { postgres: "skip", blobs: "ok", queue: "ok", do: "ok" },
  });
  expect(await env.BLOBS?.head("_health/rt.txt")).toBeNull(); // put, get, delete
});

it("gates before the Durable Object: a request without a ticket creates no object", async () => {
  const id = uuidv7();
  const res = await rt(`/v1/boards/${id}/ws`, { headers: ws });
  expect([res.status, await codeOf(res)]).toEqual([401, "TICKET_INVALID"]);
  const ids = await listDurableObjectIds(env.BOARD_ROOM);
  expect(ids.some((i) => i.equals(env.BOARD_ROOM.idFromName(id)))).toBe(false);
  const plain = await rt(`/v1/boards/${id}/ws?ticket=${await ticket(id)}`);
  expect([plain.status, await codeOf(plain)]).toEqual([426, "BAD_REQUEST"]);
  const other = await rt(`/v1/boards/${uuidv7()}/ws?ticket=${await ticket(id)}`, { headers: ws });
  expect(other.status).toBe(401);
});

it("upgrades through the Worker for boards and rooms", async () => {
  const id = uuidv7();
  const res = await rt(`/v1/boards/${id}/ws?ticket=${await ticket(id)}`, { headers: ws });
  expect(res.status).toBe(101);
  expect((await new TestSocket(res.webSocket as WebSocket).next("hello")).mode).toBe("hosted");
  const room = uuidv7();
  const wrong = await rt(`/v1/rooms/${room}/signal?ticket=${await ticket(room)}`, { headers: ws });
  expect([wrong.status, await codeOf(wrong)]).toEqual([400, "ROOM_MODE_UNSUPPORTED"]);
  const hostRes = await rt(
    `/v1/rooms/${room}/signal?ticket=${await ticket(room, { mode: "peer", role: "owner" })}`,
    { headers: ws },
  );
  expect(hostRes.status).toBe(101);
});

it("snapshot and updates work through the Worker, with CORS for the web origin and the request id echoed", async () => {
  const id = uuidv7();
  const auth = { Authorization: `Bearer ${await ticket(id)}` };
  const post = await rt(`/v1/boards/${id}/updates`, {
    method: "POST",
    body: edit(newDoc(1), "hello"),
    headers: { ...auth, Origin: env.PUBLIC_WEB_URL, "X-QJ-Request-Id": "rid-7" },
  });
  expect(post.status).toBe(202);
  expect(post.headers.get("Access-Control-Allow-Origin")).toBe(env.PUBLIC_WEB_URL);
  expect(post.headers.get("X-QJ-Request-Id")).toBe("rid-7");
  const snap = await rt(`/v1/boards/${id}/snapshot`, { headers: auth });
  expect(textOf([new Uint8Array(await snap.arrayBuffer())])).toBe("hello");
  const preflight = await rt(`/v1/boards/${id}/updates`, {
    method: "OPTIONS",
    headers: { Origin: env.PUBLIC_WEB_URL, "Access-Control-Request-Method": "POST" },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain("POST");
  const foreign = await rt(`/v1/boards/${id}/snapshot`, {
    headers: { ...auth, Origin: "http://evil.test" },
  });
  expect(foreign.headers.get("Access-Control-Allow-Origin")).not.toBe("http://evil.test");
  const big = await rt(`/v1/boards/${id}/updates`, {
    method: "POST",
    headers: auth,
    body: new Uint8Array(1_048_577),
  });
  expect([big.status, await codeOf(big)]).toEqual([413, "PAYLOAD_TOO_LARGE"]);
  // Without Content-Length the Worker has nothing to judge; the object stops reading at the limit.
  const stream = endlessStream();
  const streamed = await rt(`/v1/boards/${id}/updates`, {
    method: "POST",
    headers: auth,
    body: stream.body,
  });
  expect([streamed.status, await codeOf(streamed)]).toEqual([413, "PAYLOAD_TOO_LARGE"]);
  expect(stream.state.pulled).toBeLessThanOrEqual(32);
});

it("unknown paths get the standard 404 body", async () => {
  const res = await rt("/v1/nope");
  expect(res.status).toBe(404);
  expect(await res.json()).toMatchObject({ code: "NOT_FOUND", message: expect.any(String) });
});

it("/internal/evict needs the token, evicts each kind, and does not exist in production", async () => {
  const id = uuidv7();
  const a = await open(id);
  a.send(frame.update(edit(newDoc(1), "hello")));
  await expect
    .poll(async () => (await boardRoomStub(env.BOARD_ROOM, id).stats()).pendingBytes)
    .toBeGreaterThan(0);
  await runDurableObjectAlarm(boardDo(id));
  const evict = (body: unknown, token?: string, e = env) =>
    createRtApp().request(
      "/internal/evict",
      {
        method: "POST",
        body: JSON.stringify(body),
        headers: {
          "Content-Type": "application/json",
          ...(token ? { "X-QJ-Internal-Token": token } : {}),
        },
      },
      e,
    );
  const body = { kind: "board", id };
  expect([(await evict(body)).status, await codeOf(await evict(body))]).toEqual([
    401,
    "UNAUTHENTICATED",
  ]);
  expect((await evict(body, "wrong")).status).toBe(401);
  expect((await evict({ kind: "nope", id }, "test-internal-token")).status).toBe(400);
  expect((await evict(undefined, "test-internal-token")).status).toBe(400); // no JSON at all
  const ok = await evict(body, "test-internal-token");
  expect(ok.status).toBe(202);
  expect(await ok.json()).toEqual({ evicted: true });
  expect(await boardRoomStub(env.BOARD_ROOM, id).stats()).toMatchObject({
    engineLoaded: false,
    updateRows: 1,
    boardId: id,
  });
  const wid = uuidv7();
  await workspaceMeterStub(env.WORKSPACE_METER, wid).stats();
  expect((await evict({ kind: "meter", id: wid }, "test-internal-token")).status).toBe(202);
  const room = uuidv7();
  await signalingStub(env.SIGNALING, room).info();
  expect((await evict({ kind: "signaling", id: room }, "test-internal-token")).status).toBe(202);
  expect((await evict(body, "test-internal-token", { ...env, QJ_ENV: "production" })).status).toBe(
    404,
  );
  expect(
    (await evict(body, "test-internal-token", { ...env, INTERNAL_TOKEN: undefined })).status,
  ).toBe(404);
});

it("/internal/evict fails when the call ends in anything but the abort", async () => {
  const lines: string[] = [];
  const evictWith = (evictForTest: () => Promise<void>) =>
    createRtApp({ sink: (line) => lines.push(line) }).request(
      "/internal/evict",
      {
        method: "POST",
        body: JSON.stringify({ kind: "meter", id: "any" }),
        headers: { "X-QJ-Internal-Token": "test-internal-token" },
      },
      {
        ...env,
        WORKSPACE_METER: { idFromName: (name: string) => name, get: () => ({ evictForTest }) },
      },
    );
  const overloaded = await evictWith(() => Promise.reject(new Error("object is overloaded")));
  expect([overloaded.status, await codeOf(overloaded)]).toEqual([500, "INTERNAL"]);
  const resolved = await evictWith(() => Promise.resolve());
  expect([resolved.status, await codeOf(resolved)]).toEqual([500, "INTERNAL"]);
  expect(lines.join("\n")).toContain("object is overloaded");
  expect(lines.join("\n")).not.toContain("object evicted");
});

it("the objects refuse an eviction themselves where the route is off", () => {
  const ctx = { abort: vi.fn() };
  const abortIn = (QJ_ENV: string) => abortObject(ctx as unknown as DurableObjectState, { QJ_ENV });
  for (const off of ["production", "selfhost", ""]) {
    expect(() => abortIn(off)).toThrow(/^NOT_FOUND: /);
  }
  expect(ctx.abort).not.toHaveBeenCalled();
  for (const on of ["staging", "development", "test"]) abortIn(on);
  expect(ctx.abort).toHaveBeenCalledTimes(3);
});

it("never logs the ticket", async () => {
  const lines: string[] = [];
  const id = uuidv7();
  const t = await ticket(id);
  const app = createRtApp({ sink: (line) => lines.push(line) });
  await app.request(`/v1/boards/${id}/snapshot?ticket=${t}`, {}, env);
  await app.request(
    `/v1/boards/${id}/snapshot`,
    { headers: { Authorization: `Bearer ${t}` } },
    env,
  );
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.join("\n")).not.toContain(t);
  expect(lines.join("\n")).toContain(`/v1/boards/${id}/snapshot`);
});
