import { makeApiKey, makeMember, makeWorkspace } from "@quincejam/db/testing";
import { resolveEntitlements } from "@quincejam/entitlements";
import { setFakeMeter } from "@quincejam/protocol/testing";
import { beforeEach, expect, it } from "vitest";
import { api, audits, bearer, guest, reset, rl, signIn, testDb } from "./helpers";

beforeEach(() => reset());

it("capabilities is public and reports the runtime honestly", async () => {
  expect((await api.get("/v1/capabilities")).json).toEqual({
    runtime: "cloudflare",
    version: expect.any(String),
    api_url: "http://api.test",
    rt_url: "http://rt.test",
    ai: { enabled: false, driver: "none" },
    auth: {
      email_password: true,
      email_otp: true,
      magic_link: true,
      passkey: true,
      anonymous: true,
      google: false,
      github: false,
    },
    messenger: { driver: "test" },
    realtime: { protocol_version: 1, codecs: ["loro-v1"], modes: ["hosted", "peer"] },
  });
  expect(rl.free).toEqual(["ip:203.0.113.9"]);
  const social = await api.get(
    "/v1/capabilities",
    {},
    { GOOGLE_CLIENT_ID: "i", GOOGLE_CLIENT_SECRET: "s" },
  );
  expect([social.json.auth.google, social.json.auth.github]).toEqual([true, false]);
});

it("me returns the user, the principal and the workspaces, without null", async () => {
  const u = await signIn();
  const me = await api.get("/v1/me", u.headers);
  expect(me.text).not.toContain("null");
  expect(me.json).toEqual({
    user: {
      id: u.userId,
      name: expect.any(String),
      email: u.email,
      email_verified: true,
      is_anonymous: false,
    },
    principal: {
      type: "user",
      workspace_id: u.workspaceId,
      scopes: ["boards:read", "boards:write", "workspace:admin", "mcp"],
    },
    workspaces: [
      {
        id: u.workspaceId,
        name: "Personal",
        slug: expect.stringMatching(/^personal-[0-9a-f]{12}$/),
        role: "owner",
        plan_id: "free",
        created_at: expect.any(String),
      },
    ],
  });
  const anon = await guest();
  expect((await api.get("/v1/me", anon)).json).toMatchObject({
    user: { is_anonymous: true },
    workspaces: [],
  });
  expect((await api.get("/v1/workspaces", anon)).status).toBe(403);
});

it("creates, reads and updates workspaces", async () => {
  const [u, other] = [await signIn(), await signIn()];
  const created = await api.post("/v1/workspaces", { name: "Acme Inc" }, u.headers);
  expect([created.status, created.json]).toMatchObject([
    201,
    { role: "owner", plan_id: "free", slug: expect.stringMatching(/^acme-inc-[0-9a-f]{6}$/) },
  ]);
  const path = `/v1/workspaces/${created.json.id}`;
  expect(
    (await api.post("/v1/workspaces", { name: "Dup", slug: created.json.slug }, u.headers)).status,
  ).toBe(409);
  expect((await api.get("/v1/workspaces", u.headers)).json.items).toHaveLength(2);
  expect((await api.get(path, other.headers)).status).toBe(404);
  await makeMember(testDb(), {
    workspaceId: created.json.id,
    userId: other.userId,
    role: "member",
  });
  expect((await api.patch(path, { name: "New" }, other.headers)).status).toBe(403);
  expect((await api.patch(path, { name: "New" }, u.headers)).json.name).toBe("New");
  const members = (await api.get(`${path}/members`, other.headers)).json.items as {
    user_id: string;
    role: string;
  }[];
  expect(members.map((m) => [m.user_id, m.role]).sort()).toEqual(
    [
      [u.userId, "owner"],
      [other.userId, "member"],
    ].sort(),
  );
  expect(audits()).toEqual(["workspace.create", "workspace.update"]);
});

it("lets an API key create a workspace only with the workspace:admin scope", async () => {
  const u = await signIn();
  const owner = { workspaceId: u.workspaceId, userId: u.userId };
  const limited = await makeApiKey(testDb(), {
    ...owner,
    scopes: ["boards:read", "boards:write", "mcp"],
  });
  const readOnly = await makeApiKey(testDb(), { ...owner, scopes: ["boards:read"] });
  for (const { key } of [readOnly, limited]) {
    const refused = await api.post("/v1/workspaces", { name: "Nope" }, bearer(key));
    expect([refused.status, refused.json]).toMatchObject([
      403,
      { code: "FORBIDDEN", details: { required: ["workspace:admin"] } },
    ]);
  }
  expect((await api.get("/v1/workspaces", u.headers)).json.items).toHaveLength(1);
  expect(audits()).toEqual([]);
  const admin = await makeApiKey(testDb(), { ...owner, scopes: ["workspace:admin"] });
  expect((await api.post("/v1/workspaces", { name: "Yes" }, bearer(admin.key))).status).toBe(201);
});

it("reports the plan and the resolved entitlements", async () => {
  const u = await signIn();
  const path = `/v1/workspaces/${u.workspaceId}/entitlements`;
  const free = (await api.get(path, u.headers)).json;
  expect(free.plan_id).toBe("free");
  expect(free.entitlements["boards.max_per_workspace"]).toEqual({
    kind: "limit",
    limit: 3,
    used: 0,
    remaining: 3,
    enabled: true,
    source: "plan",
  });
  expect(free.entitlements["api.rpm_tier"]).toEqual({
    kind: "enum",
    used: 0,
    enabled: true,
    value: "free",
    source: "plan",
  });
  const comped = await makeWorkspace(testDb(), { ownerId: u.userId, planId: "pro" });
  expect((await api.get(`/v1/workspaces/${comped.id}`, u.headers)).json.plan_id).toBe("pro");
  setFakeMeter({ entitlements: resolveEntitlements({ plan: { id: "selfhost", features: {} } }) });
  const selfhost = (await api.get(path, u.headers, { SELFHOST: "1" })).json;
  expect(selfhost.plan_id).toBe("selfhost");
  // Unlimited: no limit and no remaining.
  expect(selfhost.entitlements["boards.max_per_workspace"]).toEqual({
    kind: "limit",
    used: 0,
    enabled: true,
    source: "plan",
  });
});
