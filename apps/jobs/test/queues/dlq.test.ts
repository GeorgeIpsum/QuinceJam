import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Blobs } from "@quincejam/adapters";
import { makeMessage, type WebhooksMessage } from "@quincejam/protocol/queue";
import { uuidv7 } from "uuidv7";
import { afterEach, beforeEach, expect, it } from "vitest";
import { drainDeadLetters } from "../../src/crons/dlq-drain";
import { handleQueue } from "../../src/queues/dispatch";
import { consumeDlq, dlqRetryDelaySeconds } from "../../src/queues/dlq";
import type { EventOf } from "../../src/queues/event-handlers";
import {
  delivery,
  fakeMessage,
  type Harness,
  harness,
  listKeys,
  NOW,
  readBlobText,
  seedDelivery,
} from "../helpers";

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.close());

it("archives a dead message under its origin queue and acks it", async () => {
  const body = makeMessage<EventOf<"audit.record">>({
    type: "audit.record",
    workspaceId: uuidv7(),
    actorType: "system",
    actorId: "x",
    action: "a.b",
    targetType: "t",
    targetId: "1",
    createdAt: 1,
  });
  const m = fakeMessage(body, { attempts: 6 });
  expect(await consumeDlq(h.deps, { queue: "qj-dlq-staging", messages: [m] })).toEqual({
    archived: 1,
    retried: 0,
  });
  expect(m.ack).toHaveBeenCalledOnce();
  const text = await readBlobText(h.deps, `dlq/qj-events/2026-12-25/${body.id}.json`);
  expect(JSON.parse(text ?? "null")).toEqual({
    queue: "qj-events",
    message_id: body.id,
    reason: "max_retries",
    attempts: 6,
    body,
    archived_at: "2026-12-25T12:00:00.000Z",
  });
});

it("marks the delivery of a dead webhook.deliver message dead", async () => {
  const d = await seedDelivery({}, { status: "failed", attempts: 2 });
  const body = makeMessage<WebhooksMessage>({ type: "webhook.deliver", deliveryId: d.id });
  await consumeDlq(h.deps, { queue: "qj-dlq", messages: [fakeMessage(body)] });
  expect(await delivery(d.id)).toMatchObject({ status: "dead", attempts: 2, nextAttemptAt: null });
  expect(await listKeys(h.deps, "dlq/qj-webhooks/")).toEqual([
    `dlq/qj-webhooks/2026-12-25/${body.id}.json`,
  ]);
});

it("a staging qj-dlq batch reaches the dead-letter consumer through handleQueue", async () => {
  const d = await seedDelivery();
  const body = makeMessage<WebhooksMessage>({ type: "webhook.deliver", deliveryId: d.id });
  const batch = createMessageBatch("qj-dlq-staging", [
    { id: "d1", timestamp: new Date(), attempts: 4, body },
  ]);
  const ctx = createExecutionContext();
  await handleQueue(batch, env, ctx, { now: () => NOW });
  expect((await getQueueResult(batch, ctx)).explicitAcks).toEqual(["d1"]);
  expect((await delivery(d.id)).status).toBe("dead");
  expect(await listKeys(h.deps, "dlq/")).toEqual([`dlq/qj-webhooks/2026-12-25/${body.id}.json`]);
});

it("retries when the archive cannot be written", async () => {
  // Keeps the real driver's methods, replaces put.
  const blobs: Blobs = Object.create(h.deps.blobs);
  blobs.put = async () => {
    throw new Error("blobs down");
  };
  h = await harness({ blobs });
  const m = fakeMessage({ type: "health.ping", id: uuidv7() });
  const again = fakeMessage({ type: "health.ping", id: uuidv7() }, { attempts: 3 });
  expect(await consumeDlq(h.deps, { queue: "qj-dlq", messages: [m, again] })).toEqual({
    archived: 0,
    retried: 2,
  });
  // The last stop of a message: each retry waits longer, to outlast a short outage.
  expect(m.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
  expect(again.retry).toHaveBeenCalledWith({ delaySeconds: 120 });
  expect([1, 2, 3, 4, 9].map(dlqRetryDelaySeconds)).toEqual([30, 60, 120, 240, 300]);
});

it("purges archives older than 30 days and reports the rest", async () => {
  for (const key of [
    "dlq/qj-events/2026-11-24/a.json",
    "dlq/qj-events/2026-11-25/b.json",
    "dlq/qj-webhooks/2026-12-25/c.json",
  ]) {
    await h.deps.blobs.put(key, "{}");
  }
  expect(await drainDeadLetters(h.deps)).toEqual({
    kept: 2,
    purged: 1,
    byQueue: { "qj-events": 1, "qj-webhooks": 1 },
  });
  expect(await listKeys(h.deps, "dlq/")).toEqual([
    "dlq/qj-events/2026-11-25/b.json",
    "dlq/qj-webhooks/2026-12-25/c.json",
  ]);
  expect(h.lines.at(-1)).toMatchObject({ lvl: "warn", msg: "dlq.summary", kept: 2, purged: 1 });
});
