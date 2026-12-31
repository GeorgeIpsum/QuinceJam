import { env } from "cloudflare:workers";
import { generateApiKey, hashSharePassword } from "@quincejam/auth";
import { apiKeys, member, shareLinks } from "@quincejam/db";
import { makeApiKey, makeBoard, makeMember, makeShareLink, makeUser } from "@quincejam/db/testing";
import { type Entitlements, resolveEntitlements } from "@quincejam/entitlements";
import { getFakeCalls, setFakeMeter } from "@quincejam/protocol/testing";
import { and, eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { forgetTier, rateLimit } from "../src/middleware";
import { api, bearer, guest, intercept, probe, reset, rl, signIn, testDb } from "./helpers";

const who = probe((app) => app.get("/p", rateLimit("api"), (c) => c.json(c.var.principal)));
beforeEach(() => reset());

/** Allows `limit` calls per key, with no time window. */
function countingLimiter(limit: number): RateLimit {
  const counts = new Map<string, number>();
  return {
    async limit({ key }) {
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return { success: count <= limit };
    },
  };
}

/**
 * Miniflare clears every bucket when the wall-clock minute changes, and that clock belongs to another
 * Worker, so no test can hold it. Runs `measure` again until one run began and ended in the same
 * minute: no bucket was cleared under that one, however long it took. Every run gets its number,
 * for keys that no earlier run has spent.
 */
async function inOneWindow<T>(measure: (run: number) => Promise<T>): Promise<T> {
  for (let run = 0; ; run++) {
    const minute = Math.floor(Date.now() / 60_000);
    const result = await measure(run);
    if (Math.floor(Date.now() / 60_000) === minute) return result;
  }
}

it("resolves a bearer session; no credentials is null", async () => {
  const u = await signIn();
  expect((await who("/p", { headers: u.headers })).json).toEqual({
    type: "user",
    userId: u.userId,
    workspaceId: u.workspaceId,
    anonymous: false,
    sessionId: expect.any(String),
    scopes: ["boards:read", "boards:write", "workspace:admin", "mcp"],
  });
  expect((await who("/p")).json).toBeNull();
  expect(rl.free).toEqual([`u:${u.userId}`, "ip:203.0.113.9"]);
});
it("resolves an API key and refuses tampered, expired, revoked and production test keys", async () => {
  const u = await signIn();
  const { row, key } = await makeApiKey(testDb(), {
    workspaceId: u.workspaceId,
    userId: u.userId,
    scopes: ["boards:read"],
  });
  expect((await who("/p", { headers: bearer(key) })).json).toEqual({
    type: "api_key",
    userId: u.userId,
    workspaceId: u.workspaceId,
    anonymous: false,
    scopes: ["boards:read"],
    apiKeyId: row.id,
    apiKeyPrefix: row.prefix,
  });
  expect(rl.free).toEqual([`k:${row.prefix}`]);
  expect(
    (await testDb().select().from(apiKeys).where(eq(apiKeys.id, row.id)))[0]?.lastUsedAt,
  ).toBeInstanceOf(Date);
  const tampered = `${key.slice(0, -1)}${key.endsWith("0") ? "1" : "0"}`;
  expect((await who("/p", { headers: bearer(tampered) })).json.code).toBe("UNAUTHENTICATED");
  for (const dead of [
    { expiresAt: new Date(Date.now() - 1000) },
    { expiresAt: null, revokedAt: new Date() },
  ]) {
    await testDb().update(apiKeys).set(dead).where(eq(apiKeys.id, row.id));
    expect((await who("/p", { headers: bearer(key) })).status).toBe(401);
  }
  const test = await generateApiKey("test");
  await testDb()
    .insert(apiKeys)
    .values({
      id: uuidv7(),
      workspaceId: u.workspaceId,
      userId: u.userId,
      name: "t",
      prefix: test.prefix,
      keyHash: test.keyHash,
      scopes: ["mcp"],
    });
  expect((await who("/p", { headers: bearer(test.key) })).status).toBe(200);
  expect(
    (await who("/p", { headers: bearer(test.key), env: { QJ_ENV: "production" } })).status,
  ).toBe(401);
});
it("refuses an API key whose owner has left the workspace, before any quota is charged", async () => {
  const [u, mate] = [await signIn(), await signIn()];
  await makeMember(testDb(), { workspaceId: u.workspaceId, userId: mate.userId, role: "admin" });
  const { key } = await makeApiKey(testDb(), { workspaceId: u.workspaceId, userId: mate.userId });
  // The creator of a board is its owner, with or without a membership.
  const created = await api.post(
    "/v1/boards",
    { title: "Mine", workspace_id: u.workspaceId },
    mate.headers,
  );
  const board = `/v1/boards/${created.json.id}`;
  expect([
    (await who("/p", { headers: bearer(key) })).status,
    (await api.get(board, bearer(key))).status,
  ]).toEqual([200, 200]);

  await testDb()
    .delete(member)
    .where(and(eq(member.workspaceId, u.workspaceId), eq(member.userId, mate.userId)));
  reset();
  const refused = await who("/p", { headers: bearer(key) });
  expect([refused.status, refused.json]).toEqual([
    401,
    { code: "UNAUTHENTICATED", message: "Invalid API key" },
  ]);
  expect((await api.get(board, bearer(key))).status).toBe(401);
  expect(getFakeCalls().filter(({ kind }) => kind === "meter")).toEqual([]);
  expect(rl).toMatchObject({ free: ["ip:203.0.113.9", "ip:203.0.113.9"], pro: [] });
});
it("resolves share-link tokens from the query or the header, with the link password", async () => {
  const u = await signIn();
  const board = await makeBoard(testDb(), { workspaceId: u.workspaceId, createdBy: u.userId });
  const { row, token } = await makeShareLink(testDb(), {
    boardId: board.id,
    createdBy: u.userId,
    role: "viewer",
  });
  const shareLink = { id: row.id, boardId: board.id, role: "viewer" };
  const anonymous = {
    type: "share_link",
    userId: null,
    workspaceId: u.workspaceId,
    anonymous: true,
    scopes: [],
    shareLink,
  };
  expect((await who(`/p?share=${token}`)).json).toEqual(anonymous);
  expect((await who("/p", { headers: { "X-QJ-Share-Token": token } })).json).toEqual(anonymous);
  expect(
    (await who("/p", { headers: { ...u.headers, "X-QJ-Share-Token": token } })).json,
  ).toMatchObject({ type: "user", userId: u.userId, shareLink });
  expect((await who("/p", { headers: { "X-QJ-Share-Token": "A".repeat(43) } })).json.code).toBe(
    "SHARE_LINK_INVALID",
  );
  for (const dead of [
    { revokedAt: new Date() },
    { revokedAt: null, expiresAt: new Date(Date.now() - 1000) },
    { expiresAt: null, maxUses: 1, useCount: 1 },
  ]) {
    await testDb().update(shareLinks).set(dead).where(eq(shareLinks.id, row.id));
    expect((await who(`/p?share=${token}`)).status).toBe(401);
  }
  const locked = await makeShareLink(testDb(), {
    boardId: board.id,
    createdBy: u.userId,
    passwordHash: await hashSharePassword("open sesame"),
  });
  const withPassword = (password?: string) =>
    who("/p", {
      headers: {
        "X-QJ-Share-Token": locked.token,
        ...(password ? { "X-QJ-Share-Password": password } : {}),
      },
    });
  expect([(await withPassword()).json.code, (await withPassword("wrong one")).json.code]).toEqual([
    "SHARE_LINK_PASSWORD_REQUIRED",
    "SHARE_LINK_PASSWORD_REQUIRED",
  ]);
  expect((await withPassword("open sesame")).json.type).toBe("share_link");
});
it("limits refused credentials by IP and password guesses by link and IP", async () => {
  const u = await signIn();
  const board = await makeBoard(testDb(), { workspaceId: u.workspaceId, createdBy: u.userId });
  const locked = await makeShareLink(testDb(), {
    boardId: board.id,
    createdBy: u.userId,
    passwordHash: await hashSharePassword("open sesame"),
  });
  const { key } = await makeApiKey(testDb(), { workspaceId: u.workspaceId, userId: u.userId });
  const tampered = `${key.slice(0, -1)}${key.endsWith("0") ? "1" : "0"}`;
  const limited = { RL_API_FREE: countingLimiter(3) };
  const from = async (ip: string, headers: Record<string, string>) =>
    (await who("/p", { headers: { ...headers, "CF-Connecting-IP": ip }, env: limited })).status;
  const four = async (ip: string, headers: Record<string, string>) => {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push(await from(ip, headers));
    return statuses;
  };
  const guess = (password: string) => ({
    "X-QJ-Share-Token": locked.token,
    "X-QJ-Share-Password": password,
  });

  expect(await four("203.0.113.60", guess("wrong one"))).toEqual([401, 401, 401, 429]);
  expect(await from("203.0.113.60", guess("open sesame"))).toBe(429);
  // A session has its own budget, which must not reveal the right password after the refusals.
  const signedIn = (password: string) => ({ ...u.headers, ...guess(password) });
  expect(await four("203.0.113.61", signedIn("wrong one"))).toEqual([401, 401, 401, 429]);
  expect(await from("203.0.113.61", signedIn("open sesame"))).toBe(429);
  expect(await from("203.0.113.62", signedIn("open sesame"))).toBe(200);

  expect(await four("203.0.113.63", bearer(tampered))).toEqual([401, 401, 401, 429]);
  expect(await four("203.0.113.64", { "X-QJ-Share-Token": "A".repeat(43) })).toEqual([
    401, 401, 401, 429,
  ]);
});
it("picks the limiter by api.rpm_tier, answers 429 when denied, and counts api.requests_per_day for keys only", async () => {
  const [u, pro] = [await signIn(), await signIn()];
  const { key } = await makeApiKey(testDb(), { workspaceId: u.workspaceId, userId: u.userId });
  setFakeMeter({ limits: { "api.requests_per_day": 1 } });
  expect((await who("/p", { headers: bearer(key) })).status).toBe(200);
  // The key's owner goes with the check, so that an override of that user decides the limit.
  expect(getFakeCalls().find(({ method }) => method === "check")?.args[0]).toEqual({
    workspaceId: u.workspaceId,
    feature: "api.requests_per_day",
    delta: 1,
    userId: u.userId,
  });
  const over = await who("/p", { headers: bearer(key) });
  expect([over.status, over.json]).toEqual([
    429,
    {
      code: "ENTITLEMENT_EXCEEDED",
      message: expect.any(String),
      feature_key: "api.requests_per_day",
      current: 1,
      limit: 1,
    },
  ]);
  expect((await who("/p", { headers: u.headers })).status).toBe(200); // sessions are not counted
  setFakeMeter({ entitlements: resolveEntitlements({ plan: { id: "pro", features: {} } }) });
  await who("/p", { headers: pro.headers });
  expect(rl.pro).toEqual([`u:${pro.userId}`]);
  rl.deny.add("pro");
  const denied = await who("/p", { headers: pro.headers });
  expect([denied.status, denied.json.code, denied.headers.get("Retry-After")]).toEqual([
    429,
    "RATE_LIMITED",
    "60",
  ]);
});
it("caches api.rpm_tier per caller of a workspace until forgetTier drops the workspace", async () => {
  const u = await signIn();
  const other = await makeUser(testDb());
  await makeMember(testDb(), { workspaceId: u.workspaceId, userId: other.id });
  const { row, key } = await makeApiKey(testDb(), { workspaceId: u.workspaceId, userId: other.id });
  const reads = () =>
    getFakeCalls().flatMap(({ method, args }) => (method === "getEntitlements" ? [args[0]] : []));
  const asUser = { workspaceId: u.workspaceId, userId: u.userId };
  const asOwner = { workspaceId: u.workspaceId, userId: other.id };

  await who("/p", { headers: u.headers });
  // The fake meter answers every caller alike, so the next caller is told apart by a new answer.
  setFakeMeter({ entitlements: resolveEntitlements({ plan: { id: "pro", features: {} } }) });
  await who("/p", { headers: bearer(key) });
  expect(reads()).toEqual([asUser, asOwner]);
  expect([rl.free, rl.pro]).toEqual([[`u:${u.userId}`], [`k:${row.prefix}`]]);

  await who("/p", { headers: u.headers });
  await who("/p", { headers: bearer(key) });
  expect(reads()).toEqual([asUser, asOwner]); // both are cached
  expect(rl.free).toEqual([`u:${u.userId}`, `u:${u.userId}`]);

  forgetTier(u.workspaceId);
  await who("/p", { headers: u.headers });
  await who("/p", { headers: bearer(key) });
  expect(reads()).toEqual([asUser, asOwner, asUser, asOwner]);
  expect(rl.pro).toEqual([
    `k:${row.prefix}`,
    `k:${row.prefix}`,
    `u:${u.userId}`,
    `k:${row.prefix}`,
  ]);
});
it("a tier that was read before forgetTier is not cached after it", async () => {
  const u = await signIn();
  let answer: (entitlements: Entitlements) => void = () => {};
  let asked: () => void = () => {};
  const read = new Promise<Entitlements>((resolve) => {
    answer = resolve;
  });
  const reading = new Promise<void>((resolve) => {
    asked = resolve;
  });
  const slow = intercept(env.WORKSPACE_METER, "getEntitlements", () => {
    asked();
    return read;
  });
  const first = who("/p", { headers: u.headers, env: { WORKSPACE_METER: slow } });
  await reading;
  forgetTier(u.workspaceId);
  answer(resolveEntitlements({ plan: { id: "free", features: {} } }));
  expect((await first).status).toBe(200);
  expect(rl.free).toEqual([`u:${u.userId}`]); // the request under way keeps the answer it read

  setFakeMeter({ entitlements: resolveEntitlements({ plan: { id: "pro", features: {} } }) });
  await who("/p", { headers: u.headers });
  expect(rl.pro).toEqual([`u:${u.userId}`]);
});
it("limiter budgets match spec section 7 and /auth sits behind RL_AUTH", async () => {
  const budget = async (binding: RateLimit, key: string) => {
    let n = 0;
    while (n < 5000 && (await binding.limit({ key })).success) n++;
    return n;
  };
  expect(await inOneWindow((run) => budget(env.RL_API_FREE, `t:free:${run}`))).toBe(300);
  expect(await inOneWindow((run) => budget(env.RL_API_PRO, `t:pro:${run}`))).toBe(3000);
  const real = (ip: string) =>
    createApp().request(
      "http://api.test/auth/get-session",
      { headers: { "CF-Connecting-IP": ip } },
      env,
    ); // real bindings
  expect(
    await inOneWindow(async (run) => {
      const [spent, unused] = [`198.51.100.${run}`, `192.0.2.${run}`];
      return [
        await budget(env.RL_AUTH, `ip:${spent}`),
        (await real(spent)).status,
        (await real(unused)).status,
      ];
    }),
  ).toEqual([20, 429, 200]);
  await api.get("/auth/get-session");
  expect(rl.auth).toEqual(["ip:203.0.113.9"]);
});
it("guards /mcp with the mcp scope and answers 501 until Plan 06", async () => {
  const u = await signIn();
  const read = await makeApiKey(testDb(), {
    workspaceId: u.workspaceId,
    userId: u.userId,
    scopes: ["boards:read"],
  });
  const mcp = await makeApiKey(testDb(), {
    workspaceId: u.workspaceId,
    userId: u.userId,
    scopes: ["mcp"],
  });
  const answer = async (headers?: HeadersInit) => {
    const r = await api.post("/mcp", {}, headers);
    return [r.status, r.json.code];
  };
  expect(await answer()).toEqual([401, "UNAUTHENTICATED"]);
  expect(await answer(bearer(read.key))).toEqual([403, "FORBIDDEN"]);
  expect(await answer(await guest())).toEqual([403, "FORBIDDEN"]);
  expect(await answer(bearer(mcp.key))).toEqual([501, "NOT_IMPLEMENTED"]);
  expect(await answer(u.headers)).toEqual([501, "NOT_IMPLEMENTED"]);
});
