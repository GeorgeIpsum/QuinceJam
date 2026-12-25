import { env } from "cloudflare:workers";
import { sha256Hex } from "@quincejam/auth";
import { boardAcl, shareLinks } from "@quincejam/db";
import { makeApiKey, makeMember, makeShareLink } from "@quincejam/db/testing";
import { resolveEntitlements } from "@quincejam/entitlements";
import { getFakeCalls, setFakeMeter } from "@quincejam/protocol/testing";
import { and, eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { beforeEach, expect, it, vi } from "vitest";
import { api, audits, bearer, intercept, reset, rl, signIn, testDb, withLogs } from "./helpers";

const revoked = () =>
  getFakeCalls()
    .filter((c) => c.kind === "board" && c.method === "revoke")
    .map((c) => c.args[0]);
async function setup() {
  const [u, mate] = [await signIn(), await signIn()];
  const board = (await api.post("/v1/boards", { title: "T" }, u.headers)).json;
  return {
    u,
    mate,
    board,
    acl: `/v1/boards/${board.id}/acl`,
    links: `/v1/boards/${board.id}/share-links`,
  };
}
beforeEach(() => reset());

it("grants, downgrades and removes ACL entries, revoking live sockets", async () => {
  const { u, mate, board, acl } = await setup();
  const entry = { principal_type: "user", principal_id: mate.userId, role: "editor" };
  const put = await api.put(acl, entry, u.headers);
  expect([put.status, put.json]).toEqual([
    200,
    { board_id: board.id, ...entry, granted_by: u.userId, created_at: expect.any(String) },
  ]);
  expect(revoked()).toEqual([]);
  expect((await api.put(acl, { ...entry, role: "viewer" }, u.headers)).status).toBe(200); // a downgrade
  expect(revoked()).toEqual([mate.userId]);
  expect([
    (await api.get(acl, u.headers)).json.items.length,
    (await api.get(acl, mate.headers)).status,
  ]).toEqual([2, 403]);
  expect((await api.del(`${acl}/user/${mate.userId}`, u.headers)).status).toBe(204);
  expect(revoked()).toEqual([mate.userId, mate.userId]);
  expect((await api.del(`${acl}/user/${mate.userId}`, u.headers)).status).toBe(404);
  expect(audits().slice(1)).toEqual(["acl.put", "acl.put", "acl.delete"]);
});

it("answers and audits an ACL change when the room cannot be reached, retrying the revoke once", async () => {
  const { u, mate, board, acl } = await setup();
  const entry = { principal_type: "user", principal_id: mate.userId, role: "editor" };
  expect((await api.put(acl, entry, u.headers)).status).toBe(200);
  const room = (revoke: (attempt: number) => Promise<unknown> | undefined) => {
    let attempts = 0;
    return { BOARD_ROOM: intercept(env.BOARD_ROOM, "revoke", () => revoke(++attempts)) };
  };
  const down = () => Promise.reject(new Error("room down"));

  const lowered = await withLogs(() =>
    api.put(acl, { ...entry, role: "viewer" }, u.headers, room(down)),
  );
  expect([lowered.res.status, lowered.res.json.role]).toEqual([200, "viewer"]);
  expect(lowered.errors).toMatchObject([
    {
      msg: "could not revoke board sockets",
      bid: board.id,
      userIds: [mate.userId],
      err: { message: "room down" },
    },
  ]);

  const removed = await withLogs(() =>
    api.del(
      `${acl}/user/${mate.userId}`,
      u.headers,
      room((attempt) => (attempt === 1 ? down() : undefined)),
    ),
  );
  expect([removed.res.status, removed.errors, revoked()]).toEqual([204, [], [mate.userId]]);
  expect(audits().slice(1)).toEqual(["acl.put", "acl.put", "acl.delete"]);
});

it("revokes the members who lose access when the workspace entry is lowered or removed", async () => {
  const { u, mate, board, acl } = await setup();
  const [direct, outsider] = [await signIn(), await signIn()];
  for (const { userId } of [mate, direct]) {
    await makeMember(testDb(), { workspaceId: u.workspaceId, userId });
  }
  const put = async (principal_type: string, principal_id: string, role: string) =>
    (await api.put(acl, { principal_type, principal_id, role }, u.headers)).status;
  // The owner and `direct` keep their role through their own entry.
  expect(await put("user", direct.userId, "editor")).toBe(200);
  expect(await put("user", outsider.userId, "viewer")).toBe(200);
  expect(await put("user", mate.userId, "viewer")).toBe(200);
  expect(await put("workspace", u.workspaceId, "commenter")).toBe(200);
  expect(await put("workspace", u.workspaceId, "editor")).toBe(200);
  expect(revoked()).toEqual([]);
  expect(await put("workspace", u.workspaceId, "commenter")).toBe(200);
  expect(revoked()).toEqual([mate.userId]);
  expect((await api.del(`${acl}/workspace/${u.workspaceId}`, u.headers)).status).toBe(204);
  expect(revoked()).toEqual([mate.userId, mate.userId]);

  // Workspace visibility makes every member an editor, whatever the entry says.
  expect(await put("workspace", u.workspaceId, "editor")).toBe(200);
  const visible = await api.patch(`/v1/boards/${board.id}`, { visibility: "workspace" }, u.headers);
  expect(visible.status).toBe(200);
  expect((await api.del(`${acl}/workspace/${u.workspaceId}`, u.headers)).status).toBe(204);
  expect(revoked()).toHaveLength(2);
});

it("needs boards:read to list and boards:write to change sharing with an API key", async () => {
  const { u, mate, acl, links } = await setup();
  const key = async (scope: string) => {
    const made = await makeApiKey(testDb(), {
      workspaceId: u.workspaceId,
      userId: u.userId,
      scopes: [scope],
    });
    return bearer(made.key);
  };
  const [read, write, mcp] = [
    await key("boards:read"),
    await key("boards:write"),
    await key("mcp"),
  ];
  const entry = { principal_type: "user", principal_id: mate.userId, role: "owner" };
  const link = (await api.post(links, { role: "viewer" }, u.headers)).json;
  const lists = async (headers: HeadersInit) => [
    (await api.get(acl, headers)).status,
    (await api.get(links, headers)).status,
  ];
  const writes = async (headers: HeadersInit) => [
    (await api.put(acl, entry, headers)).status,
    (await api.del(`${acl}/user/${mate.userId}`, headers)).status,
    (await api.post(links, { role: "editor" }, headers)).status,
    (await api.del(`${links}/${link.id}`, headers)).status,
  ];
  expect(await lists(read)).toEqual([200, 200]);
  expect(await writes(read)).toEqual([403, 403, 403, 403]);
  expect(await lists(mcp)).toEqual([403, 403]);
  expect(await lists(write)).toEqual([403, 403]);
  expect(await writes(write)).toEqual([200, 204, 201, 204]);
});

it("validates ACL principals and never leaves a board without an owner", async () => {
  const { u, mate, acl } = await setup();
  const put = async (principal_type: string, principal_id: string, role: string) =>
    (await api.put(acl, { principal_type, principal_id, role }, u.headers)).status;
  expect(await put("user", uuidv7(), "viewer")).toBe(404);
  expect(await put("workspace", mate.workspaceId, "viewer")).toBe(400);
  expect(await put("workspace", u.workspaceId, "owner")).toBe(400);
  expect(await put("workspace", u.workspaceId, "viewer")).toBe(200);
  expect((await api.del(`${acl}/user/${u.userId}`, u.headers)).status).toBe(409);
  expect(await put("user", u.userId, "editor")).toBe(409);
  expect(await put("user", mate.userId, "owner")).toBe(200);
  expect(await put("user", u.userId, "editor")).toBe(200); // a second owner exists now
});

it("keeps one owner when two owners demote each other at once", async () => {
  const { u, mate, board, acl } = await setup();
  const owner = (id: string) => ({ principal_type: "user", principal_id: id, role: "owner" });
  expect((await api.put(acl, owner(mate.userId), u.headers)).status).toBe(200);
  const statuses = await Promise.all([
    api.put(acl, { ...owner(mate.userId), role: "viewer" }, u.headers),
    api.put(acl, { ...owner(u.userId), role: "viewer" }, mate.headers),
  ]).then((results) => results.map((r) => r.status));
  // The loser gets 409, or 403 when it was already demoted before its role was checked.
  expect(statuses.filter((status) => status === 200)).toHaveLength(1);
  const owners = await testDb()
    .select()
    .from(boardAcl)
    .where(and(eq(boardAcl.boardId, board.id), eq(boardAcl.role, "owner")));
  expect(owners).toHaveLength(1);
});

it("creates a share link once, stores only hashes, and resolves it publicly", async () => {
  const { u, board, links } = await setup();
  const res = await api.post(
    links,
    { role: "viewer", allow_anonymous: true, max_uses: 5 },
    u.headers,
  );
  const link = res.json;
  expect([res.status, link]).toMatchObject([
    201,
    {
      role: "viewer",
      has_password: false,
      allow_anonymous: true,
      max_uses: 5,
      use_count: 0,
      created_by: u.userId,
    },
  ]);
  expect(link.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(link.url).toBe(`http://web.test/s/${link.token}`);
  expect(
    (await testDb().select().from(shareLinks).where(eq(shareLinks.id, link.id)))[0]?.tokenHash,
  ).toBe(await sha256Hex(link.token));
  const listed = await api.get(links, u.headers);
  expect([listed.json.items.length, listed.text.includes(link.token)]).toEqual([1, false]);
  rl.auth.length = 0;
  expect((await api.get(`/v1/share/${link.token}`)).json).toEqual({
    board_id: board.id,
    board_title: "T",
    role: "viewer",
    requires_password: false,
    allow_anonymous: true,
  });
  expect(rl.auth).toEqual(["ip:203.0.113.9"]);
  expect((await api.del(`${links}/${link.id}`, u.headers)).status).toBe(204);
  const dead = await api.get(`/v1/share/${link.token}`);
  expect([dead.status, dead.json.code]).toEqual([401, "SHARE_LINK_INVALID"]);
  expect(audits().slice(1)).toEqual(["sharelink.create", "sharelink.revoke"]);
});

it("keeps the share token out of the request log", async () => {
  const { u, links } = await setup();
  const { token } = (await api.post(links, { role: "editor" }, u.headers)).json;
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    expect((await api.get(`/v1/share/${token}`)).status).toBe(200);
    const logged = spy.mock.calls.flat().join("\n");
    expect(logged).toContain('"path":"/v1/share/[redacted]"');
    expect(logged).not.toContain(token);
  } finally {
    spy.mockRestore();
  }
});

it("gates passwords and share links by entitlement and rejects a past expiry", async () => {
  const { u, links } = await setup();
  const denied = await api.post(links, { role: "viewer", password: "open sesame" }, u.headers);
  expect([denied.status, denied.json.feature_key]).toEqual([429, "sharelinks.password"]);
  expect(
    (
      await api.post(
        links,
        { role: "viewer", expires_at: new Date(Date.now() - 1000).toISOString() },
        u.headers,
      )
    ).status,
  ).toBe(400);
  setFakeMeter({ entitlements: resolveEntitlements({ plan: { id: "pro", features: {} } }) });
  const ok = (await api.post(links, { role: "editor", password: "open sesame" }, u.headers)).json;
  expect(ok.has_password).toBe(true);
  expect(
    (await testDb().select().from(shareLinks).where(eq(shareLinks.id, ok.id)))[0]?.passwordHash,
  ).toMatch(/^pbkdf2\$sha256\$100000\$/);
  expect((await api.get(`/v1/share/${ok.token}`)).json.requires_password).toBe(true);
  setFakeMeter({
    entitlements: resolveEntitlements({
      plan: { id: "free", features: { "sharelinks.enabled": { kind: "flag", value: false } } },
    }),
  });
  expect((await api.post(links, { role: "viewer" }, u.headers)).json.feature_key).toBe(
    "sharelinks.enabled",
  );
});

it("bounds max_uses, and does not resolve a dead link or revoke one through another board", async () => {
  const { u, mate, board, links } = await setup();
  const make = (overrides: object = {}) =>
    makeShareLink(testDb(), { boardId: board.id, createdBy: u.userId, ...overrides });
  const resolve = async (token: string) => (await api.get(`/v1/share/${token}`)).status;
  expect((await api.post(links, { role: "viewer", max_uses: 2 ** 31 }, u.headers)).status).toBe(
    400,
  );
  const live = await make();
  expect(await resolve(live.token)).toBe(200);
  expect(await resolve("unknown")).toBe(401);
  expect(await resolve((await make({ expiresAt: new Date(Date.now() - 1000) })).token)).toBe(401);
  expect(await resolve((await make({ maxUses: 1, useCount: 1 })).token)).toBe(401);

  const other = (await api.post("/v1/boards", { title: "Other" }, u.headers)).json;
  const elsewhere = `/v1/boards/${other.id}/share-links/${live.row.id}`;
  expect((await api.del(elsewhere, u.headers)).status).toBe(404);
  expect((await api.del(`${links}/${live.row.id}`, mate.headers)).status).toBe(404);
  expect(await resolve(live.token)).toBe(200);

  expect((await api.del(`/v1/boards/${board.id}`, u.headers)).status).toBe(204);
  expect(await resolve(live.token)).toBe(401);
});
