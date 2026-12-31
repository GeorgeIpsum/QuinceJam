import { env } from "cloudflare:workers";
import type { ApiScope } from "@quincejam/auth";
import { TEST_TICKET_SECRET } from "@quincejam/auth/testing";
import { verifyTicket } from "@quincejam/auth/ticket";
import { shareLinks, usageEvents } from "@quincejam/db";
import { makeApiKey, makeShareLink } from "@quincejam/db/testing";
import { type PlanInput, resolveEntitlements } from "@quincejam/entitlements";
import { workspaceMeterStub } from "@quincejam/protocol/rpc";
import { setFakeMeter, setFakeSignaling } from "@quincejam/protocol/testing";
import { eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { beforeEach, expect, it, vi } from "vitest";
import type { ApiEnv } from "../src/env";
import {
  api,
  bearer,
  guest,
  intercept,
  type Res,
  reset,
  rl,
  signIn,
  testDb,
  UUID_V7,
} from "./helpers";

const claimsOf = (r: Res) => verifyTicket(r.json.ticket, { TICKET_SECRET: TEST_TICKET_SECRET });
const ents = (features: PlanInput["features"]) => ({
  entitlements: resolveEntitlements({ plan: { id: "free", features } }),
});
async function setup() {
  const u = await signIn();
  const board = (await api.post("/v1/boards", { title: "T" }, u.headers)).json;
  return { u, board, url: `/v1/boards/${board.id}/ticket` };
}
beforeEach(() => {
  reset();
  vi.restoreAllMocks();
});

it("mints a 60 second ticket with embedded limits and records board.session", async () => {
  const { u, board, url } = await setup();
  const cid = uuidv7();
  const res = await api.post(url, { cid }, u.headers);
  const claims = await claimsOf(res);
  expect(claims).toMatchObject({
    sub: u.userId,
    bid: board.id,
    wid: u.workspaceId,
    role: "owner",
    cid,
    anon: false,
    mode: "hosted",
    lim: { editors: 5, bytes: 10_485_760 },
  });
  expect(claims.exp - claims.iat).toBe(60);
  expect([res.status, res.json]).toEqual([
    201,
    {
      ticket: res.json.ticket,
      expires_at: new Date(claims.exp * 1000).toISOString(),
      ws_url: `ws://rt.test/v1/boards/${board.id}/ws?ticket=${res.json.ticket}`,
      board_id: board.id,
      workspace_id: u.workspaceId,
      role: "owner",
      mode: "hosted",
      cid,
    },
  ]);
  expect(
    await testDb().select().from(usageEvents).where(eq(usageEvents.idempotencyKey, claims.jti)),
  ).toMatchObject([
    {
      featureKey: "board.session",
      qty: 1,
      workspaceId: u.workspaceId,
      userId: u.userId,
      boardId: board.id,
    },
  ]);
  expect(rl.auth).toContain("ip:203.0.113.9");
  expect((await api.post(url, {}, u.headers)).json.cid).toMatch(UUID_V7);
  const wsUrlWith = async (PUBLIC_RT_URL: string) =>
    (await api.post(url, {}, u.headers, { PUBLIC_RT_URL })).json.ws_url.split("?")[0];
  expect(await wsUrlWith("https://rt.quincejam.com")).toBe(
    `wss://rt.quincejam.com/v1/boards/${board.id}/ws`,
  );
  expect(await wsUrlWith("http://localhost:5173/rt")).toBe(
    `ws://localhost:5173/rt/v1/boards/${board.id}/ws`,
  );
  setFakeMeter({ entitlements: resolveEntitlements({ plan: { id: "selfhost", features: {} } }) });
  // Unlimited rides as null.
  expect((await claimsOf(await api.post(url, {}, u.headers))).lim).toEqual({
    editors: null,
    bytes: null,
  });
});

it("hides boards from strangers and caps read-only keys and archived boards at viewer", async () => {
  const { u, board, url } = await setup();
  expect((await api.post(url, {}, (await signIn()).headers)).status).toBe(404);
  const { workspaceId, userId } = u;
  const read = await makeApiKey(testDb(), { workspaceId, userId, scopes: ["boards:read"] });
  const write = await makeApiKey(testDb(), {
    workspaceId,
    userId,
    scopes: ["boards:read", "boards:write"],
  });
  expect([
    (await api.post(url, {}, bearer(read.key))).json.role,
    (await api.post(url, {}, bearer(write.key))).json.role,
  ]).toEqual(["viewer", "owner"]);
  await api.patch(`/v1/boards/${board.id}`, { archived: true }, u.headers);
  expect((await api.post(url, {}, u.headers)).json.role).toBe("viewer");
});

it("share links: sign in first, respect allow_anonymous and guests.allowed, count uses atomically", async () => {
  const { u, board, url } = await setup();
  const link = (extra: Partial<Parameters<typeof makeShareLink>[1]>) =>
    makeShareLink(testDb(), { boardId: board.id, createdBy: u.userId, ...extra });
  const [open, members, once] = [
    await link({ role: "editor", allowAnonymous: true }),
    await link({ role: "viewer", allowAnonymous: false }),
    await link({ role: "viewer", allowAnonymous: true, maxUses: 1 }),
  ];
  const noSession = await api.post(`${url}?share=${open.token}`, {});
  expect([noSession.status, noSession.json]).toMatchObject([
    401,
    { code: "UNAUTHENTICATED", details: { hint: "anonymous_sign_in" } },
  ]);
  const anon = await guest();
  expect(await claimsOf(await api.post(`${url}?share=${open.token}`, {}, anon))).toMatchObject({
    role: "editor",
    anon: true,
    wid: u.workspaceId,
  });
  expect(
    (await testDb().select().from(shareLinks).where(eq(shareLinks.id, open.row.id)))[0]?.useCount,
  ).toBe(1);
  expect((await api.post(`${url}?share=${members.token}`, {}, anon)).status).toBe(403);
  expect((await api.post(url, {}, anon)).status).toBe(404); // anonymous without a link
  expect(
    (await api.post(`${url}?share=${members.token}`, {}, (await signIn()).headers)).json.role,
  ).toBe("viewer");
  setFakeMeter(ents({ "guests.allowed": { kind: "flag", value: false } }));
  expect((await api.post(`${url}?share=${open.token}`, {}, anon)).json.feature_key).toBe(
    "guests.allowed",
  );
  setFakeMeter({});
  const race = await Promise.all(
    [1, 2].map(() => api.post(`${url}?share=${once.token}`, {}, anon)),
  );
  expect(race.map((r) => r.status).sort()).toEqual([201, 401]);
});

it("a share link neither lifts a read-only key nor is used up by a refused request", async () => {
  const { u, board, url } = await setup();
  const link = await makeShareLink(testDb(), {
    boardId: board.id,
    createdBy: u.userId,
    role: "editor",
    allowAnonymous: true,
  });
  const shared = `${url}?share=${link.token}`;
  const uses = async () =>
    (await testDb().select().from(shareLinks).where(eq(shareLinks.id, link.row.id)))[0]?.useCount;

  setFakeMeter(ents({ "guests.allowed": { kind: "flag", value: false } }));
  expect((await api.post(shared, {}, await guest())).status).toBe(429);
  setFakeMeter({});
  const stranger = await signIn();
  const foreign = await makeApiKey(testDb(), {
    workspaceId: stranger.workspaceId,
    userId: stranger.userId,
  });
  expect((await api.post(shared, {}, bearer(foreign.key))).status).toBe(404);
  expect(await uses()).toBe(0);

  const read = await makeApiKey(testDb(), {
    workspaceId: u.workspaceId,
    userId: u.userId,
    scopes: ["boards:read"],
  });
  expect((await api.post(shared, {}, bearer(read.key))).json.role).toBe("viewer");
  expect(await uses()).toBe(1);

  const other = (await api.post("/v1/boards", { title: "Other" }, u.headers)).json;
  const elsewhere = `/v1/boards/${other.id}/ticket?share=${link.token}`;
  expect((await api.post(elsewhere, {}, await guest())).status).toBe(404);
  expect(await uses()).toBe(1);
  expect((await api.post("/v1/boards/nope/ticket", {}, u.headers)).status).toBe(400);
});

it("room tickets: the host opens, guests join only an open room", async () => {
  const [host, other] = [await signIn(), await signIn()];
  const roomId = uuidv7();
  const url = `/v1/rooms/${roomId}/ticket`;
  const asHost = { mode: "peer", host: true, workspace_id: host.workspaceId };
  expect((await api.post(url, { mode: "peer", host: true }, host.headers)).status).toBe(400);
  const hosted = await api.post(url, asHost, host.headers);
  expect(await claimsOf(hosted)).toMatchObject({
    sub: host.userId,
    bid: roomId,
    wid: host.workspaceId,
    role: "owner",
    mode: "peer",
    lim: { editors: 5, bytes: 10_485_760 },
  });
  expect([hosted.status, hosted.json.ws_url]).toEqual([
    201,
    `ws://rt.test/v1/rooms/${roomId}/signal?ticket=${hosted.json.ticket}`,
  ]);
  expect((await api.post(url, asHost, await guest())).status).toBe(403);
  const closed = await api.post(url, { mode: "peer", host: false }, other.headers);
  expect([closed.status, closed.json.code]).toEqual([409, "ROOM_NOT_OPEN"]);
  setFakeSignaling({
    open: true,
    hostUid: host.userId,
    workspaceId: host.workspaceId,
    peers: 1,
  });
  expect(
    await claimsOf(await api.post(url, { mode: "peer", host: false }, await guest())),
  ).toMatchObject({ role: "editor", anon: true, wid: host.workspaceId, mode: "peer" });
  const taken = await api.post(url, { ...asHost, workspace_id: other.workspaceId }, other.headers);
  expect([taken.status, taken.json.code]).toEqual([409, "ROOM_HOST_TAKEN"]);
  const ephemeral = await api.post(
    `/v1/rooms/${uuidv7()}/ticket`,
    { ...asHost, mode: "ephemeral" },
    host.headers,
  );
  expect((await claimsOf(ephemeral)).mode).toBe("ephemeral");
  setFakeMeter(ents({ "rooms.peer_enabled": { kind: "flag", value: false } }));
  expect((await api.post(url, asHost, host.headers)).json.feature_key).toBe("rooms.peer_enabled");
});

it("an API key needs boards:write to host or join a room and to mint TURN credentials", async () => {
  const { workspaceId, userId } = await signIn();
  const keyWith = async (scopes: ApiScope[]) =>
    bearer((await makeApiKey(testDb(), { workspaceId, userId, scopes })).key);
  const url = `/v1/rooms/${uuidv7()}/ticket`;
  setFakeSignaling({ open: true, hostUid: userId, workspaceId, peers: 1 });
  const upstream = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ iceServers: [] }, { status: 201 }));
  const attempt = async (headers: Awaited<ReturnType<typeof keyWith>>) => [
    await api.post(url, { mode: "peer", host: true, workspace_id: workspaceId }, headers),
    await api.post(url, { mode: "peer", host: false }, headers),
    await api.post("/v1/turn/credentials", undefined, headers, {
      TURN_KEY_ID: "key1",
      TURN_API_TOKEN: "tok",
    }),
  ];

  for (const scopes of [["boards:read"], ["mcp"]] satisfies ApiScope[][]) {
    const refused = await attempt(await keyWith(scopes));
    expect(refused.map((r) => [r.status, r.json.details])).toEqual(
      Array(3).fill([403, { required: ["boards:write"] }]),
    );
  }
  expect(upstream).not.toHaveBeenCalled();

  const allowed = await attempt(await keyWith(["boards:write"]));
  expect(allowed.map((r) => [r.status, r.json.role])).toEqual([
    [201, "owner"],
    [201, "editor"],
    [201, undefined],
  ]);
});

it("TURN credentials come from Cloudflare and degrade cleanly", async () => {
  const u = await signIn();
  const turn = { TURN_KEY_ID: "key1", TURN_API_TOKEN: "tok" };
  const mint = (env?: Partial<ApiEnv>) =>
    api.post("/v1/turn/credentials", undefined, u.headers, env);
  const off = await mint();
  expect([off.status, off.json.code]).toEqual([501, "CAPABILITY_DISABLED"]);
  const iceServers = [
    { urls: ["stun:stun.cloudflare.com:3478"] },
    { urls: ["turn:turn.cloudflare.com:3478?transport=udp"], username: "n", credential: "c" },
  ];
  const spy = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ iceServers }, { status: 201 }));
  const ok = await mint(turn);
  expect([ok.status, ok.json]).toEqual([201, { ice_servers: iceServers, ttl: 3600 }]);
  const [target, init] = spy.mock.calls[0] as [string, RequestInit];
  expect(String(target)).toBe(
    "https://rtc.live.cloudflare.com/v1/turn/keys/key1/credentials/generate-ice-servers",
  );
  expect([init.method, init.body, new Headers(init.headers).get("authorization")]).toEqual([
    "POST",
    JSON.stringify({ ttl: 3600 }),
    "Bearer tok",
  ]);
  spy.mockResolvedValueOnce(
    Response.json(
      { iceServers: { urls: "turn:t.example:3478", username: "n", credential: "c" } },
      { status: 201 },
    ),
  );
  expect((await mint(turn)).json.ice_servers).toEqual([
    { urls: ["turn:t.example:3478"], username: "n", credential: "c" },
  ]);
  spy.mockResolvedValueOnce(new Response("nope", { status: 500 }));
  const bad = await mint(turn);
  expect([bad.status, bad.json.code]).toEqual([502, "UPSTREAM_FAILED"]);
  spy.mockResolvedValueOnce(Response.json({ unexpected: true }, { status: 201 }));
  expect((await mint(turn)).status).toBe(502);
  spy.mockRejectedValueOnce(new TypeError("network down"));
  expect((await mint(turn)).status).toBe(502);
});

it("dates a ticket before it reads the board, so that a change made meanwhile is not older than the ticket", async () => {
  const { u, url } = await setup();
  let changedAt = 0;
  const WORKSPACE_METER = intercept(
    env.WORKSPACE_METER,
    "getEntitlements",
    async (input: { workspaceId: string }) => {
      // The board has been read by now. A change of it that is committed here revokes at this
      // time or later, and the room refuses the tickets issued up to then.
      changedAt = Math.floor(Date.now() / 1000);
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      return workspaceMeterStub(env.WORKSPACE_METER, input.workspaceId).getEntitlements(input);
    },
  );
  const res = await api.post(url, {}, u.headers, { WORKSPACE_METER });
  expect(res.status).toBe(201);
  const { iat } = await claimsOf(res);
  expect(changedAt).toBeGreaterThan(0);
  expect(iat).toBeLessThanOrEqual(changedAt);
});
