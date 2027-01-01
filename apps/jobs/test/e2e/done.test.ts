import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { boards, webhookDeliveries, webhooks } from "@quincejam/db";
import { makeWebhook } from "@quincejam/db/testing";
import type { WebhooksMessage } from "@quincejam/protocol/queue";
import { verifyWebhookSignature } from "@quincejam/protocol/webhooks";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { WebhooksProducer } from "../../src/deps";
import { handleQueue } from "../../src/queues/dispatch";
import { type Harness, harness, only, seedWorkspace, snap } from "../helpers";

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.close());

it("board.snapshotted updates the board idempotently and its webhook delivery walks pending -> failed -> ok, then -> dead", async () => {
  const { workspaceId, boardId } = await seedWorkspace(h.db);
  const { row: hook, secret } = await makeWebhook(h.db, {
    workspaceId,
    events: ["board.snapshotted"],
    url: "https://hooks.example.test/in",
  });
  // The harness is used for its database only: every batch below builds its own deps in
  // `handleQueue`, with the real clock, and gets this producer and this receiver.
  const sent: WebhooksMessage[] = [];
  const producer: WebhooksProducer = {
    async send(message) {
      sent.push(message);
    },
    async sendBatch(messages) {
      for (const { body } of messages) sent.push(body);
    },
  };
  let status = 500;
  const requests: RequestInit[] = [];
  const fetch = async (_url: string, init: RequestInit) => {
    requests.push(init);
    return new Response(null, { status });
  };
  const run = async (queue: string, body: unknown, id: string) => {
    const batch = createMessageBatch(queue, [{ id, timestamp: new Date(), attempts: 1, body }]);
    const ctx = createExecutionContext();
    await handleQueue(batch, env, ctx, { webhooks: producer, fetch });
    return getQueueResult(batch, ctx);
  };
  const board = () => h.db.select().from(boards).where(eq(boards.id, boardId)).then(only);
  const all = () =>
    h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.webhookId, hook.id));
  const row = (id: string) =>
    h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, id)).then(only);

  // 1. the snapshot event, delivered twice
  const event = snap(boardId, workspaceId, 3);
  expect((await run("qj-events", event, "e1")).explicitAcks).toEqual(["e1"]);
  const after = await board();
  expect(after).toMatchObject({
    snapshotKey: `boards/${boardId}/snap/3.loro`,
    snapshotSeq: 3,
    sizeBytes: 4096,
    docFrontiers: [{ peer: "1", counter: 3 }],
  });
  expect((await run("qj-events", event, "e1-redelivered")).explicitAcks).toEqual([
    "e1-redelivered",
  ]);
  expect(await board()).toEqual(after);
  expect(await all()).toMatchObject([
    { status: "pending", attempts: 0, eventType: "board.snapshotted" },
  ]);
  const deliver = sent[0];
  if (!deliver) throw new Error("the fan-out sent nothing");

  // 2. pending -> failed
  const failed = await run("qj-webhooks", deliver, "w1");
  expect(failed.retryMessages).toMatchObject([{ msgId: "w1" }]);
  expect(await row(deliver.deliveryId)).toMatchObject({
    status: "failed",
    attempts: 1,
    responseCode: 500,
  });

  // 3. failed -> ok
  status = 204;
  expect((await run("qj-webhooks", deliver, "w1")).explicitAcks).toEqual(["w1"]);
  expect(await row(deliver.deliveryId)).toMatchObject({
    status: "ok",
    attempts: 2,
    responseCode: 204,
    nextAttemptAt: null,
  });
  const lastRequest = requests.at(-1);
  if (!lastRequest) throw new Error("the receiver saw no request");
  const signature = new Headers(lastRequest.headers).get("X-QJ-Signature") ?? "";
  expect(
    await verifyWebhookSignature(secret, signature, lastRequest.body as string, 315_360_000),
  ).toBe(true);

  // 4. a second delivery that never succeeds: failed x7, then dead, and the webhook is disabled
  status = 500;
  await run("qj-events", snap(boardId, workspaceId, 4), "e2");
  const second = sent.at(-1);
  if (!second) throw new Error("the fan-out sent nothing");
  expect(second.deliveryId).not.toBe(deliver.deliveryId);
  const seen: string[] = [];
  for (let i = 0; i < 8; i++) {
    await run("qj-webhooks", second, "w2");
    seen.push((await row(second.deliveryId)).status);
  }
  expect(seen).toEqual([...Array(7).fill("failed"), "dead"]);
  expect(await row(second.deliveryId)).toMatchObject({
    status: "dead",
    attempts: 8,
    responseCode: 500,
  });
  expect(await all()).toHaveLength(2);
  expect(
    await h.db.select().from(webhooks).where(eq(webhooks.id, hook.id)).then(only),
  ).toMatchObject({ failureCount: 8, active: false });
});
