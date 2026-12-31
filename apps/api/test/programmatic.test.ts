import { sha256Hex } from "@quincejam/auth";
import { apiKeys, webhookDeliveries, webhooks } from "@quincejam/db";
import { makeApiKey, makeMember, makeWebhook } from "@quincejam/db/testing";
import { WebhookPayloadSchema } from "@quincejam/protocol/webhooks";
import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { beforeEach, expect, it } from "vitest";
import { isPublicWebhookUrl } from "../src/routes/webhooks";
import { api, audits, bearer, reset, sent, signIn, testDb, UUID_V7 } from "./helpers";

beforeEach(() => reset());

it("issues an API key once, stores its hash, and the key works until revoked", async () => {
  const [u, mate] = [await signIn(), await signIn()];
  await makeMember(testDb(), { workspaceId: u.workspaceId, userId: mate.userId, role: "member" });
  const res = await api.post("/v1/api-keys", { name: "ci", scopes: ["boards:read"] }, u.headers);
  const created = res.json;
  expect(created.key).toMatch(/^qj_live_[a-z0-9]{8}_[0-9a-f]{64}$/);
  expect([res.status, created]).toMatchObject([
    201,
    {
      prefix: created.key.split("_")[2],
      scopes: ["boards:read"],
      name: "ci",
      workspace_id: u.workspaceId,
      user_id: u.userId,
    },
  ]);
  expect(
    (await testDb().select().from(apiKeys).where(eq(apiKeys.id, created.id)))[0]?.keyHash,
  ).toBe(await sha256Hex(created.key));
  expect((await api.get("/v1/boards", bearer(created.key))).status).toBe(200);
  expect(
    (await api.post("/v1/api-keys", { name: "nested", scopes: ["mcp"] }, bearer(created.key)))
      .status,
  ).toBe(403); // never with an API key
  const list = await api.get("/v1/api-keys", u.headers);
  expect([list.json.items.length, list.text.includes(created.key)]).toEqual([1, false]);
  expect(
    (await api.post("/v1/api-keys", { name: "t", scopes: ["mcp"], mode: "test" }, u.headers)).json
      .key,
  ).toMatch(/^qj_test_/);
  expect(
    (
      await api.post("/v1/api-keys", { name: "t", scopes: ["mcp"], mode: "test" }, u.headers, {
        QJ_ENV: "production",
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await api.post(
        "/v1/api-keys",
        { name: "t", scopes: ["mcp"], workspace_id: u.workspaceId },
        mate.headers,
      )
    ).status,
  ).toBe(403);
  expect((await api.del(`/v1/api-keys/${created.id}`, u.headers)).status).toBe(204);
  expect((await api.get("/v1/boards", bearer(created.key))).status).toBe(401);
  expect(audits()).toEqual(["apikey.create", "apikey.create", "apikey.revoke"]);
});
it("lets an API key list and revoke keys only with the workspace:admin scope", async () => {
  const u = await signIn();
  const owner = { workspaceId: u.workspaceId, userId: u.userId };
  const read = await makeApiKey(testDb(), { ...owner, scopes: ["boards:read"] });
  const target = await makeApiKey(testDb(), owner);
  const revokedAt = async () =>
    (await testDb().select().from(apiKeys).where(eq(apiKeys.id, target.row.id)))[0]?.revokedAt;
  const url = `/v1/api-keys/${target.row.id}`;
  for (const res of [
    await api.get("/v1/api-keys", bearer(read.key)),
    await api.del(url, bearer(read.key)),
  ]) {
    expect([res.status, res.json]).toMatchObject([
      403,
      { code: "FORBIDDEN", details: { required: ["workspace:admin"] } },
    ]);
  }
  expect([await revokedAt(), audits()]).toEqual([null, []]);

  const admin = await makeApiKey(testDb(), { ...owner, scopes: ["workspace:admin"] });
  const list = await api.get("/v1/api-keys", bearer(admin.key));
  expect([list.status, list.json.items.length]).toEqual([200, 3]);
  expect((await api.del(url, bearer(admin.key))).status).toBe(204);
  expect([await revokedAt(), audits()]).toEqual([expect.any(Date), ["apikey.revoke"]]);
});
it("creates a webhook with a one-time secret, enforces webhooks.max, and releases on delete", async () => {
  const u = await signIn();
  const res = await api.post(
    "/v1/webhooks",
    { url: "http://hooks.test/a", events: ["board.created"] },
    u.headers,
  );
  const hook = res.json;
  expect([res.status, hook]).toMatchObject([
    201,
    {
      workspace_id: u.workspaceId,
      url: "http://hooks.test/a",
      events: ["board.created"],
      active: true,
      failure_count: 0,
    },
  ]);
  expect(hook.secret).toMatch(/^whsec_[0-9a-f]{64}$/);
  expect(
    (await testDb().select().from(webhooks).where(eq(webhooks.id, hook.id)))[0]?.secretHash,
  ).toBe(await sha256Hex(hook.secret));
  expect((await api.get(`/v1/webhooks/${hook.id}`, u.headers)).text).not.toContain("secret");
  const more = (path: string) =>
    api.post("/v1/webhooks", { url: `http://hooks.test/${path}`, events: ["ping"] }, u.headers);
  expect((await more("b")).status).toBe(201);
  const third = await more("c");
  expect([third.status, third.json]).toEqual([
    429,
    {
      code: "ENTITLEMENT_EXCEEDED",
      message: expect.any(String),
      feature_key: "webhooks.max",
      current: 2,
      limit: 2,
    },
  ]);
  expect((await api.del(`/v1/webhooks/${hook.id}`, u.headers)).status).toBe(204);
  expect((await more("c")).status).toBe(201);
  expect(audits()).toEqual([
    "webhook.create",
    "webhook.create",
    "webhook.delete",
    "webhook.create",
  ]);
});
it("refuses internal and insecure targets outside development, test and self-host", async () => {
  const u = await signIn();
  const prod = (url: string) =>
    api.post("/v1/webhooks", { url, events: ["ping"] }, u.headers, { QJ_ENV: "production" });
  for (const url of [
    "http://example.com/h",
    "https://localhost/h",
    "https://127.0.0.1/h",
    "https://10.0.0.5/h",
    "https://[::1]/h",
    "https://169.254.169.254/latest",
    "https://intranet/h",
    "https://svc.internal/h",
    "https://printer.local/h",
  ]) {
    const res = await prod(url);
    expect([url, res.status, res.json.code]).toEqual([url, 400, "VALIDATION_FAILED"]);
  }
  expect((await prod("https://hooks.example.com/h")).status).toBe(201);
});
it("re-enables, pings and lists deliveries; admins with the right scope only", async () => {
  const [u, mate] = [await signIn(), await signIn()];
  await makeMember(testDb(), { workspaceId: u.workspaceId, userId: mate.userId, role: "member" });
  const { row } = await makeWebhook(testDb(), {
    workspaceId: u.workspaceId,
    events: ["ping"],
    active: false,
    failureCount: 8,
  });
  const read = await makeApiKey(testDb(), {
    workspaceId: u.workspaceId,
    userId: u.userId,
    scopes: ["boards:read"],
  });
  expect([
    (await api.get(`/v1/webhooks?workspace_id=${u.workspaceId}`, mate.headers)).status,
    (await api.get("/v1/webhooks", bearer(read.key))).status,
  ]).toEqual([403, 403]);
  expect(
    (await api.patch(`/v1/webhooks/${row.id}`, { active: true }, u.headers)).json,
  ).toMatchObject({ active: true, failure_count: 0 });
  const ping = await api.post(`/v1/webhooks/${row.id}/ping`, undefined, u.headers);
  expect([ping.status, ping.json]).toEqual([
    201,
    {
      id: expect.stringMatching(UUID_V7),
      webhook_id: row.id,
      event_type: "ping",
      status: "pending",
      attempts: 0,
      created_at: expect.any(String),
    },
  ]);
  expect(sent.webhooks).toEqual([
    {
      id: expect.stringMatching(UUID_V7),
      v: 1,
      ts: expect.any(Number),
      reqId: expect.any(String),
      type: "webhook.deliver",
      deliveryId: ping.json.id,
    },
  ]);
  const [stored] = await testDb()
    .select()
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.id, ping.json.id));
  expect(WebhookPayloadSchema.parse(stored?.payload)).toMatchObject({
    id: ping.json.id,
    type: "ping",
    workspace_id: u.workspaceId,
    data: {},
  });
  expect((await api.get(`/v1/webhooks/${row.id}/deliveries`, u.headers)).json.items).toMatchObject([
    { id: ping.json.id },
  ]);
});
it("hides other workspaces' rows, checks a new url and pages through deliveries", async () => {
  const [u, stranger] = [await signIn(), await signIn()];
  const { row } = await makeWebhook(testDb(), { workspaceId: u.workspaceId });
  const key = await makeApiKey(testDb(), { workspaceId: u.workspaceId, userId: u.userId });
  const url = `/v1/webhooks/${row.id}`;
  for (const res of [
    await api.get(url, stranger.headers),
    await api.patch(url, { active: false }, stranger.headers),
    await api.del(url, stranger.headers),
    await api.get(`${url}/deliveries`, stranger.headers),
    await api.post(`${url}/ping`, undefined, stranger.headers),
  ]) {
    expect([res.status, res.json]).toEqual([
      404,
      { code: "NOT_FOUND", message: "Webhook not found" },
    ]);
  }
  expect((await api.del(`/v1/api-keys/${key.row.id}`, stranger.headers)).status).toBe(404);
  expect([audits(), sent.webhooks]).toEqual([[], []]);

  const production = { QJ_ENV: "production" } as const;
  const moved = await api.patch(url, { url: "https://10.0.0.5/h" }, u.headers, production);
  expect([moved.status, moved.json.code]).toEqual([400, "VALIDATION_FAILED"]);

  // The first two differ only in microseconds, the last two only in id.
  const times = ["00.000002", "00.000001", "00.000000", "00.000000"];
  const ids = times.map(() => uuidv7()).reverse();
  await testDb()
    .insert(webhookDeliveries)
    .values(
      times.map((seconds, i) => ({
        id: ids[i] as string,
        webhookId: row.id,
        eventType: "ping",
        payload: {},
        createdAt: sql`${`2026-01-01T00:00:${seconds}Z`}::timestamptz`,
      })),
    );
  const seen: string[] = [];
  let query = "";
  do {
    const { json } = await api.get(`${url}/deliveries?limit=1${query}`, u.headers);
    seen.push(...json.items.map((item: { id: string }) => item.id));
    query = json.next_cursor ? `&cursor=${json.next_cursor}` : "";
  } while (query && seen.length < 10);
  expect(seen).toEqual(ids);
});
it("reads the host of a webhook URL as the network would", () => {
  const refused = ["https://localhost./h", "https://a.LOCALHOST/h", "https://svc.internal./h"];
  refused.push("https://0x7f.1/h", "https://2130706433/h", "https://[::ffff:10.0.0.1]/h", "nope");
  for (const url of refused)
    expect([url, isPublicWebhookUrl(url, "staging")]).toEqual([url, false]);
  for (const env of ["development", "test", "selfhost"]) {
    expect(isPublicWebhookUrl("http://localhost:9000/h", env)).toBe(true);
    expect(isPublicWebhookUrl("ftp://localhost/h", env)).toBe(false);
  }
});
