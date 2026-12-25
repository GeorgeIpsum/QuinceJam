import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { expect, inject, test } from "vitest";
import { sha256Hex } from "./hash";
import { apiKeys, createDb, webhookDeliveries } from "./index";
import { describeTable, expectPgError, useTestDb } from "./test-helpers";
import { makeApiKey, makeUser, makeWebhook, makeWorkspace } from "./testing";

const db = useTestDb();
const T = "timestamptz";
const tenant = async () => {
  const owner = await makeUser(db());
  return { owner, ws: await makeWorkspace(db(), { ownerId: owner.id }) };
};

test("columns", async () => {
  expect(await describeTable(db(), "api_keys")).toEqual({
    id: "uuid",
    workspace_id: "uuid",
    user_id: "uuid",
    name: "text",
    prefix: "char(8)",
    key_hash: "text",
    scopes: "text[]",
    last_used_at: `${T}?`,
    expires_at: `${T}?`,
    revoked_at: `${T}?`,
    created_at: T,
  });
  expect(await describeTable(db(), "webhooks")).toEqual({
    id: "uuid",
    workspace_id: "uuid",
    url: "text",
    secret_hash: "text",
    events: "text[]",
    active: "boolean",
    failure_count: "integer",
    created_at: T,
  });
  expect(await describeTable(db(), "webhook_deliveries")).toEqual({
    id: "uuid",
    webhook_id: "uuid",
    event_type: "text",
    payload: "jsonb",
    status: "webhook_delivery_status",
    attempts: "integer",
    next_attempt_at: `${T}?`,
    response_code: "integer?",
    created_at: T,
  });
});

test("API key fixture follows the credential format and hashes the whole key", async () => {
  const { owner, ws } = await tenant();
  const { row, key } = await makeApiKey(db(), { workspaceId: ws.id, userId: owner.id });
  expect(key).toMatch(/^qj_test_[a-z0-9]{8}_[0-9a-f]{64}$/);
  expect(row.prefix).toBe(key.split("_")[2]);
  expect(row.keyHash).toBe(await sha256Hex(key));
  expect(row).toMatchObject({
    scopes: ["boards:read", "boards:write"],
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  });
  await expectPgError(
    db()
      .insert(apiKeys)
      .values({ ...row, id: uuidv7() }),
    "23505",
  );
});

test("text[] round-trips through the Hyperdrive client options", async () => {
  const { owner, ws } = await tenant();
  const { row } = await makeApiKey(db(), {
    workspaceId: ws.id,
    userId: owner.id,
    scopes: ["boards:read", "workspace:admin", "mcp"],
  });
  const hyper = createDb({ HYPERDRIVE: { connectionString: inject("databaseUrl") } }, "cached");
  const [read] = await hyper.db
    .select({ scopes: apiKeys.scopes })
    .from(apiKeys)
    .where(eq(apiKeys.id, row.id));
  await hyper.close();
  expect(read?.scopes).toEqual(["boards:read", "workspace:admin", "mcp"]);
});

test("webhook fixture, defaults and delivery defaults", async () => {
  const { ws } = await tenant();
  const { row, secret } = await makeWebhook(db(), { workspaceId: ws.id });
  expect(secret).toMatch(/^whsec_[0-9a-f]{64}$/);
  expect(row.secretHash).toBe(await sha256Hex(secret));
  expect(row).toMatchObject({
    active: true,
    failureCount: 0,
    url: "https://example.test/hook",
    events: ["ping", "board.created", "board.updated", "board.deleted", "board.snapshotted"],
  });
  const [d] = await db()
    .insert(webhookDeliveries)
    .values({ id: uuidv7(), webhookId: row.id, eventType: "ping", payload: {} })
    .returning();
  expect(d).toMatchObject({
    status: "pending",
    attempts: 0,
    nextAttemptAt: null,
    responseCode: null,
  });
});

test("delivery index and RLS policies", async () => {
  const [i] = await db().execute(
    sql`select pg_get_indexdef('webhook_deliveries_webhook_created_idx'::regclass) as d`,
  );
  expect(i?.d).toBe(
    "CREATE INDEX webhook_deliveries_webhook_created_idx ON public.webhook_deliveries USING btree (webhook_id, created_at DESC)",
  );
  const [p] = await db().execute(sql`
    select string_agg(tablename || ':' || policyname, ',' order by tablename) as p
    from pg_policies where tablename in ('api_keys', 'webhooks', 'webhook_deliveries')`);
  expect(p?.p).toBe(
    "api_keys:api_keys_workspace_isolation,webhook_deliveries:webhook_deliveries_workspace_isolation,webhooks:webhooks_workspace_isolation",
  );
});
