import { webhookDeliveries, webhooks } from "@quincejam/db";
import { makeWebhook } from "@quincejam/db/testing";
import { makeMessage, type WebhooksMessage } from "@quincejam/protocol/queue";
import {
  verifyWebhookSignature,
  WEBHOOK_DISABLE_AFTER_FAILURES,
  WEBHOOK_MAX_ATTEMPTS,
} from "@quincejam/protocol/webhooks";
import { eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { consumeWebhooks } from "../../src/queues/webhooks";
import { webhookRetryDelaySeconds } from "../../src/webhooks/backoff";
import { deliverWebhook, WEBHOOK_TIMEOUT_MS } from "../../src/webhooks/deliver";
import { fakeMessage, type Harness, harness, NOW, seedWorkspace } from "../helpers";

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.close());

const only = <T>(rows: T[]): T => {
  const row = rows[0];
  if (rows.length !== 1 || row === undefined) throw new Error(`expected 1 row, got ${rows.length}`);
  return row;
};

const answers = (status: number) =>
  vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status }));

async function seedDelivery(
  hook: Partial<typeof webhooks.$inferInsert> = {},
  delivery: Partial<typeof webhookDeliveries.$inferInsert> = {},
) {
  const { workspaceId } = await seedWorkspace(h.db);
  const { row, secret } = await makeWebhook(h.db, {
    workspaceId,
    events: ["board.created"],
    url: "https://hooks.example.test/in",
    ...hook,
  });
  const id = uuidv7();
  const payload = {
    id,
    type: "board.created",
    created_at: NOW.toISOString(),
    workspace_id: workspaceId,
    data: {},
  };
  await h.db.insert(webhookDeliveries).values({
    id,
    webhookId: row.id,
    eventType: "board.created",
    payload,
    status: "pending",
    attempts: 0,
    ...delivery,
  });
  return { id, hookId: row.id, workspaceId, secret };
}
const delivery = (id: string) =>
  h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, id)).then(only);
const hook = (id: string) => h.db.select().from(webhooks).where(eq(webhooks.id, id)).then(only);
const deliveryLines = () => h.lines.filter((line) => line.msg === "webhook.delivery");

it("backs off 30, 60, 1920 seconds and caps at 3600", () => {
  expect([1, 2, 7, 8, 20].map(webhookRetryDelaySeconds)).toEqual([30, 60, 1920, 3600, 3600]);
  expect([WEBHOOK_MAX_ATTEMPTS, WEBHOOK_DISABLE_AFTER_FAILURES, WEBHOOK_TIMEOUT_MS]).toEqual([
    8, 8, 10_000,
  ]);
});

it("pending -> ok: signed POST, response code stored, failure_count reset", async () => {
  const fetch = answers(204);
  h = await harness({ fetch });
  const d = await seedDelivery({ failureCount: 5 });
  expect(await deliverWebhook(h.deps, d.id, "req-1")).toEqual({
    status: "ok",
    attempts: 1,
    responseCode: 204,
  });
  const [url, init] = only(fetch.mock.calls);
  expect(url).toBe("https://hooks.example.test/in");
  expect(init).toMatchObject({ method: "POST", redirect: "manual" });
  expect(init.signal).toBeInstanceOf(AbortSignal);
  const headers = new Headers(init.headers);
  expect(headers.get("Content-Type")).toBe("application/json");
  expect(headers.get("User-Agent")).toBe("QuinceJam-Webhooks/1");
  expect(headers.get("X-QJ-Event")).toBe("board.created");
  expect(headers.get("X-QJ-Delivery")).toBe(d.id);
  expect(headers.get("X-QJ-Request-Id")).toBe("req-1");
  const signature = headers.get("X-QJ-Signature") ?? "";
  expect(signature).toMatch(/^t=1798200000,v1=[0-9a-f]{64}$/);
  expect(JSON.parse(init.body as string).id).toBe(d.id);
  expect(await verifyWebhookSignature(d.secret, signature, init.body as string, 315_360_000)).toBe(
    true,
  );
  expect(await delivery(d.id)).toMatchObject({
    status: "ok",
    attempts: 1,
    responseCode: 204,
    nextAttemptAt: null,
  });
  expect(await hook(d.hookId)).toMatchObject({ failureCount: 0, active: true });
  expect(only(deliveryLines())).toMatchObject({
    lvl: "info",
    deliveryId: d.id,
    webhookId: d.hookId,
    wid: d.workspaceId,
    status: "ok",
    attempts: 1,
    code: 204,
    reqId: "req-1",
    ms: expect.any(Number),
  });
});

it("pending -> failed: retry scheduled 30 s out and the failure counted", async () => {
  const fetch = answers(500);
  h = await harness({ fetch });
  const d = await seedDelivery();
  expect(await deliverWebhook(h.deps, d.id)).toEqual({
    status: "failed",
    attempts: 1,
    responseCode: 500,
    retryAfterSeconds: 30,
  });
  expect(await delivery(d.id)).toMatchObject({
    status: "failed",
    attempts: 1,
    responseCode: 500,
    nextAttemptAt: new Date("2026-12-25T12:00:30.000Z"),
  });
  expect(await hook(d.hookId)).toMatchObject({ failureCount: 1, active: true });
  // Without a request id of the message, no header is sent and the line carries the batch's id.
  expect(new Headers(only(fetch.mock.calls)[1].headers).has("X-QJ-Request-Id")).toBe(false);
  expect(only(deliveryLines())).toMatchObject({ status: "failed", reqId: h.deps.reqId });
});

it("failed -> dead on the 8th attempt", async () => {
  h = await harness({ fetch: answers(500) });
  const d = await seedDelivery({}, { status: "failed", attempts: 7 });
  expect(await deliverWebhook(h.deps, d.id)).toEqual({
    status: "dead",
    attempts: 8,
    responseCode: 500,
    reason: "max_attempts",
  });
  expect(await delivery(d.id)).toMatchObject({ status: "dead", attempts: 8, nextAttemptAt: null });
});

it("disables the webhook at the 8th consecutive failure and kills the delivery in hand", async () => {
  h = await harness({ fetch: answers(503) });
  const d = await seedDelivery({ failureCount: 7 });
  expect(await deliverWebhook(h.deps, d.id)).toEqual({
    status: "dead",
    attempts: 1,
    responseCode: 503,
    reason: "webhook_disabled",
  });
  expect(await hook(d.hookId)).toMatchObject({ failureCount: 8, active: false });
  expect(await delivery(d.id)).toMatchObject({ status: "dead", attempts: 1, nextAttemptAt: null });
});

it("an inactive webhook kills the delivery without a request", async () => {
  const fetch = answers(200);
  h = await harness({ fetch });
  const d = await seedDelivery({ active: false });
  expect(await deliverWebhook(h.deps, d.id)).toEqual({
    status: "dead",
    attempts: 0,
    responseCode: null,
    reason: "webhook_inactive",
  });
  expect(fetch).not.toHaveBeenCalled();
  expect((await delivery(d.id)).status).toBe("dead");
});

it.each([[302], [404]])("treats HTTP %i as a failed attempt", async (code) => {
  h = await harness({ fetch: answers(code) });
  const d = await seedDelivery();
  expect(await deliverWebhook(h.deps, d.id)).toMatchObject({
    status: "failed",
    responseCode: code,
  });
});

it("treats a timeout or socket error as a failed attempt with no response code", async () => {
  h = await harness({
    fetch: vi.fn(async () => {
      throw new DOMException("timed out", "TimeoutError");
    }),
  });
  const d = await seedDelivery();
  expect(await deliverWebhook(h.deps, d.id)).toEqual({
    status: "failed",
    attempts: 1,
    responseCode: null,
    retryAfterSeconds: 30,
  });
  expect((await delivery(d.id)).responseCode).toBeNull();
});

it("makes no request to a URL with credentials and counts a failed attempt", async () => {
  const fetch = answers(200);
  h = await harness({ fetch });
  const d = await seedDelivery({ url: "https://user:pass@hooks.example.test/in" });
  expect(await deliverWebhook(h.deps, d.id)).toEqual({
    status: "failed",
    attempts: 1,
    responseCode: null,
    retryAfterSeconds: 30,
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(await delivery(d.id)).toMatchObject({ status: "failed", attempts: 1, responseCode: null });
  expect(await hook(d.hookId)).toMatchObject({ failureCount: 1, active: true });
  expect(JSON.stringify(h.lines)).not.toContain("hooks.example.test");
});

it("skips final and missing deliveries", async () => {
  h = await harness({ fetch: answers(200) });
  const done = await seedDelivery({}, { status: "ok", attempts: 1 });
  expect(await deliverWebhook(h.deps, done.id)).toEqual({
    status: "skipped",
    reason: "already_final",
  });
  expect(await deliverWebhook(h.deps, uuidv7())).toEqual({
    status: "skipped",
    reason: "not_found",
  });
});

it("the consumer retries a failed delivery with its backoff and acks every other result", async () => {
  h = await harness({ fetch: answers(500) });
  const failing = await seedDelivery();
  const dying = await seedDelivery({}, { status: "failed", attempts: 7 });
  const m1 = fakeMessage(
    makeMessage<WebhooksMessage>({ type: "webhook.deliver", deliveryId: failing.id }),
  );
  const m2 = fakeMessage(
    makeMessage<WebhooksMessage>({ type: "webhook.deliver", deliveryId: dying.id }),
  );
  const m3 = fakeMessage(
    makeMessage<WebhooksMessage>({ type: "webhook.deliver", deliveryId: uuidv7() }),
  );
  expect(await consumeWebhooks(h.deps, { queue: "qj-webhooks", messages: [m1, m2, m3] })).toEqual({
    ack: 2,
    retry: 1,
    dead: 0,
  });
  expect(m1.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
  expect(m2.ack).toHaveBeenCalledOnce();
  expect(m3.ack).toHaveBeenCalledOnce();
});
