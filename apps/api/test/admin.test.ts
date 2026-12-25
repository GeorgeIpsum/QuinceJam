import { makeApiKey, makeMember } from "@quincejam/db/testing";
import { getFakeCalls } from "@quincejam/protocol/testing";
import { uuidv7 } from "uuidv7";
import { beforeEach, expect, it } from "vitest";
import { api, audits, bearer, reset, signIn, testDb } from "./helpers";

beforeEach(() => reset());

it("owner-only stats come from the Durable Objects in snake_case", async () => {
  const [u, admin] = [await signIn(), await signIn()];
  await makeMember(testDb(), { workspaceId: u.workspaceId, userId: admin.userId, role: "admin" });
  const stats = `/v1/admin/boards/${(await api.post("/v1/boards", { title: "T" }, u.headers)).json.id}/stats`;
  const meter = `/v1/admin/workspaces/${u.workspaceId}/meter`;
  expect((await api.get(stats, u.headers)).json).toEqual({
    sockets: 0,
    editors: 0,
    pending_bytes: 0,
    size_bytes: 0,
    snapshot_seq: 0,
    update_rows: 0,
    db_bytes: 0,
    engine_loaded: false,
  });
  expect((await api.get(meter, u.headers)).json).toEqual({ counters: [] });
  expect([
    (await api.get(stats, admin.headers)).status,
    (await api.get(meter, admin.headers)).status,
  ]).toEqual([403, 403]);
  expect((await api.post(`${meter}/invalidate`, undefined, u.headers)).status).toBe(204);
  expect(
    getFakeCalls()
      .filter((c) => c.method === "invalidate")
      .map((c) => c.args),
  ).toEqual([[{ workspaceId: u.workspaceId }]]);
  expect(audits()).toEqual(["board.create", "meter.invalidate"]);
});
it("lets an API key use the admin routes only with the workspace:admin scope", async () => {
  const u = await signIn();
  const owner = { workspaceId: u.workspaceId, userId: u.userId };
  const board = (await api.post("/v1/boards", { title: "T" }, u.headers)).json;
  const stats = `/v1/admin/boards/${board.id}/stats`;
  const meter = `/v1/admin/workspaces/${u.workspaceId}/meter`;
  const invalidated = () => getFakeCalls().filter((c) => c.method === "invalidate").length;
  const call = async (scopes: string[]) => {
    const { key } = await makeApiKey(testDb(), { ...owner, scopes });
    return [
      await api.get(stats, bearer(key)),
      await api.get(meter, bearer(key)),
      await api.post(`${meter}/invalidate`, undefined, bearer(key)),
    ];
  };
  for (const res of await call(["boards:read", "boards:write", "mcp"])) {
    expect([res.status, res.json]).toMatchObject([
      403,
      { code: "FORBIDDEN", details: { required: ["workspace:admin"] } },
    ]);
  }
  expect([invalidated(), audits()]).toEqual([0, ["board.create"]]);

  expect((await call(["workspace:admin"])).map((res) => res.status)).toEqual([200, 200, 204]);
  expect([invalidated(), audits()]).toEqual([1, ["board.create", "meter.invalidate"]]);
});
it("the outbox returns the last message for a recipient, only with the token, never in production", async () => {
  const email = `out-${uuidv7()}@example.test`;
  await api.post("/auth/sign-in/magic-link", { email, callbackURL: "http://web.test/" });
  const path = `/internal/outbox?to=${encodeURIComponent(email.toUpperCase())}`;
  const token = { "X-QJ-Internal-Token": "test-internal-token" };
  const ok = await api.get(path, token);
  expect([ok.status, ok.json]).toEqual([
    200,
    {
      template: "magic-link",
      channel: "email",
      to: email,
      idempotencyKey: expect.any(String),
      tags: { url: expect.stringContaining("/auth/magic-link/verify?token=") },
    },
  ]);
  expect([
    (await api.get(path)).status,
    (await api.get(path, { "X-QJ-Internal-Token": "wrong" })).status,
  ]).toEqual([401, 401]);
  expect((await api.get("/internal/outbox?to=nobody@example.test", token)).status).toBe(404);
  for (const off of [
    { QJ_ENV: "production" as const },
    { QJ_OUTBOX: undefined },
    { INTERNAL_TOKEN: undefined },
  ]) {
    expect((await api.get(path, token, off)).status).toBe(404);
  }
});
