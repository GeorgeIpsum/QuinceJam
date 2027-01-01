import { makeMessage, type WebhooksMessage } from "@quincejam/protocol/queue";
import {
  signWebhook,
  WEBHOOK_DISABLE_AFTER_FAILURES,
  WEBHOOK_MAX_ATTEMPTS,
} from "@quincejam/protocol/webhooks";
import { uuidv7 } from "uuidv7";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { consumeWebhooks } from "../../src/queues/webhooks";
import { webhookRetryDelaySeconds } from "../../src/webhooks/backoff";
import {
  deliverWebhook,
  WEBHOOK_MAX_CONCURRENT_REQUESTS,
  WEBHOOK_TIMEOUT_MS,
} from "../../src/webhooks/deliver";
import {
  delivery,
  fakeMessage,
  type Harness,
  harness,
  hook,
  only,
  seedDelivery,
  sha256Hex,
} from "../helpers";

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => {
  vi.restoreAllMocks();
  return h.close();
});

const answers = (status: number) =>
  vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status }));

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
  // Recomputed for the harness clock, not verified against the real one.
  expect(signature).toBe(
    await signWebhook(await sha256Hex(d.secret), 1798200000, init.body as string),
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
  expect(h.lines.filter((line) => line.msg === "webhook.disabled")).toEqual([]);
});

it("leaves out a request id that is not a header value instead of failing the attempt", async () => {
  const fetch = answers(204);
  h = await harness({ fetch });
  const d = await seedDelivery();
  // A runtime refuses this header value before any request is made.
  expect(await deliverWebhook(h.deps, d.id, "bad\nid")).toMatchObject({ status: "ok" });
  expect(Object.keys(only(fetch.mock.calls)[1].headers ?? {})).not.toContain("X-QJ-Request-Id");
  expect(await hook(d.hookId)).toMatchObject({ failureCount: 0, active: true });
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
  expect(only(h.lines.filter((line) => line.msg === "webhook.disabled"))).toMatchObject({
    lvl: "warn",
    webhookId: d.hookId,
    wid: d.workspaceId,
    failureCount: 8,
  });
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
    // Runtimes put the address in the text of a socket error.
    fetch: vi.fn(async () => {
      throw new TypeError("fetch failed: https://hooks.example.test/in");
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
  expect(only(deliveryLines())).toMatchObject({ status: "failed", reason: "fetch_error" });
  expect(JSON.stringify(h.lines)).not.toContain("hooks.example.test");
});

it("cuts the request at 10 s", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const fetch = answers(204);
  h = await harness({ fetch });
  const d = await seedDelivery();
  await deliverWebhook(h.deps, d.id);
  expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000);
  expect(only(fetch.mock.calls)[1].signal).toBe(timeout.mock.results[0]?.value);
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
  const fetch = answers(500);
  h = await harness({ fetch });
  const done = await seedDelivery({}, { status: "ok", attempts: 1 });
  expect(await deliverWebhook(h.deps, done.id)).toEqual({
    status: "skipped",
    reason: "already_final",
  });
  const dead = await seedDelivery({}, { status: "dead", attempts: 8 });
  expect(await deliverWebhook(h.deps, dead.id)).toEqual({
    status: "skipped",
    reason: "already_final",
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(await hook(dead.hookId)).toMatchObject({ failureCount: 0, active: true });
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

it("a receiver that hangs does not hold up the rest of the batch", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetch = vi.fn(async (url: string, _init: RequestInit) => {
    if (url.includes("slow")) await gate;
    return new Response(null, { status: 204 });
  });
  h = await harness({ fetch });
  const slow = await seedDelivery({ url: "https://slow.example.test/in" });
  const fast = await seedDelivery();
  const mSlow = fakeMessage(
    makeMessage<WebhooksMessage>({ type: "webhook.deliver", deliveryId: slow.id }),
  );
  const mFast = fakeMessage(
    makeMessage<WebhooksMessage>({ type: "webhook.deliver", deliveryId: fast.id }),
  );
  const done = consumeWebhooks(h.deps, { queue: "qj-webhooks", messages: [mSlow, mFast] });
  try {
    await vi.waitFor(() => expect(mFast.ack).toHaveBeenCalledOnce(), { timeout: 5_000 });
    expect(mSlow.ack).not.toHaveBeenCalled();
  } finally {
    release();
  }
  expect(await done).toEqual({ ack: 2, retry: 0, dead: 0 });
});

it("starts at most five requests at once and a timeout only with its request", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let inFlight = 0;
  let most = 0;
  const fetch = vi.fn(async (url: string, _init: RequestInit) => {
    inFlight += 1;
    most = Math.max(most, inFlight);
    if (url.includes("slow")) await gate;
    inFlight -= 1;
    return new Response(null, { status: 204 });
  });
  h = await harness({ fetch });
  // Six events for receivers that hang, and one for a healthy receiver behind them.
  const ids: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    ids.push((await seedDelivery({ url: "https://slow.example.test/in" })).id);
  }
  const healthy = await seedDelivery();
  const messages = [...ids, healthy.id].map((deliveryId) =>
    fakeMessage(makeMessage<WebhooksMessage>({ type: "webhook.deliver", deliveryId })),
  );
  const done = consumeWebhooks(h.deps, { queue: "qj-webhooks", messages });
  try {
    await vi.waitFor(() => expect(inFlight).toBe(5), { timeout: 5_000 });
    // A delivery that waits for a slot has no timeout running yet.
    expect(timeout).toHaveBeenCalledTimes(fetch.mock.calls.length);
  } finally {
    release();
  }
  expect(await done).toEqual({ ack: 7, retry: 0, dead: 0 });
  expect((await delivery(healthy.id)).status).toBe("ok");
  expect(fetch).toHaveBeenCalledTimes(7);
  expect([most, WEBHOOK_MAX_CONCURRENT_REQUESTS]).toEqual([5, 5]);
});
