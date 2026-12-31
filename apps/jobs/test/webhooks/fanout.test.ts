import { webhookDeliveries, webhooks } from "@quincejam/db";
import { makeWebhook, makeWorkspace } from "@quincejam/db/testing";
import {
  makeMessage,
  WebhookDeliverMessageSchema,
  type WebhooksMessage,
} from "@quincejam/protocol/queue";
import { type WebhookPayload, WebhookPayloadSchema } from "@quincejam/protocol/webhooks";
import { eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { EventOf } from "../../src/queues/event-handlers";
import { handleEvent } from "../../src/queues/events";
import { deliveryIdFor, fanOutWebhookEvent } from "../../src/webhooks/fanout";
import { type Harness, harness, NOW, seedWorkspace, snap } from "../helpers";

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.close());

const deliveries = (workspaceId: string) =>
  h.db
    .select({ d: webhookDeliveries })
    .from(webhookDeliveries)
    .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
    .where(eq(webhooks.workspaceId, workspaceId))
    .then((r) => r.map((x) => x.d));

const only = <T>(rows: T[]): T => {
  const row = rows[0];
  if (rows.length !== 1 || row === undefined) throw new Error(`expected 1 row, got ${rows.length}`);
  return row;
};

it("derives a stable, valid UUID per (message, webhook)", async () => {
  const [src, hookA, hookB] = [uuidv7(), uuidv7(), uuidv7()];
  const id = await deliveryIdFor(src, hookA);
  expect(id).toBe(await deliveryIdFor(src, hookA));
  expect(id).not.toBe(await deliveryIdFor(src, hookB));
  expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(
    WebhookDeliverMessageSchema.safeParse(
      makeMessage<WebhooksMessage>({ type: "webhook.deliver", deliveryId: id }),
    ).success,
  ).toBe(true);
});

it("creates one pending delivery per active subscribed webhook and enqueues it", async () => {
  const { workspaceId } = await seedWorkspace(h.db);
  const { row: hook } = await makeWebhook(h.db, { workspaceId, events: ["board.created"] });
  await makeWebhook(h.db, { workspaceId, events: ["board.deleted"] });
  await makeWebhook(h.db, { workspaceId, events: ["board.created"], active: false });
  const input = {
    sourceId: uuidv7(),
    workspaceId,
    type: "board.created" as const,
    data: { board: { id: "b" } },
    createdAt: NOW,
    reqId: "req-7",
  };

  expect(await fanOutWebhookEvent(h.deps, input)).toEqual({ matched: 1, enqueued: 1 });
  const row = only(await deliveries(workspaceId));
  expect(row).toMatchObject({
    id: await deliveryIdFor(input.sourceId, hook.id),
    webhookId: hook.id,
    eventType: "board.created",
    status: "pending",
    attempts: 0,
  });
  expect(WebhookPayloadSchema.parse(row.payload)).toEqual({
    id: row.id,
    type: "board.created",
    created_at: "2026-12-25T12:00:00.000Z",
    workspace_id: workspaceId,
    data: { board: { id: "b" } },
  });
  expect(h.sent).toMatchObject([
    { type: "webhook.deliver", v: 1, deliveryId: row.id, reqId: "req-7" },
  ]);

  // A redelivery before any attempt sends the same delivery again.
  expect(await fanOutWebhookEvent(h.deps, input)).toEqual({ matched: 1, enqueued: 1 });
  expect(await deliveries(workspaceId)).toHaveLength(1);
  await h.db
    .update(webhookDeliveries)
    .set({ status: "ok", attempts: 1 })
    .where(eq(webhookDeliveries.id, row.id));
  // A redelivery after it sends nothing.
  expect(await fanOutWebhookEvent(h.deps, input)).toEqual({ matched: 1, enqueued: 0 });
  expect(h.sent).toHaveLength(2);
});

it("a snapshot event fans out board.snapshotted, also on a redelivery, but not when stale", async () => {
  const { userId, workspaceId, boardId } = await seedWorkspace(h.db);
  await makeWebhook(h.db, { workspaceId, events: ["board.snapshotted"] });
  const { id: otherWorkspaceId } = await makeWorkspace(h.db, { ownerId: userId });
  await makeWebhook(h.db, { workspaceId: otherWorkspaceId, events: ["board.snapshotted"] });
  const msg = snap(boardId, workspaceId, 3);
  await handleEvent(msg, h.deps);
  await handleEvent(msg, h.deps);
  await handleEvent(snap(boardId, workspaceId, 2), h.deps);
  const row = only(await deliveries(workspaceId));
  expect((row.payload as WebhookPayload).data).toEqual({
    board_id: boardId,
    seq: 3,
    size_bytes: 4096,
  });
  // No envelope reqId on the source message: none on the outgoing one, not even as a key.
  expect(h.sent.map((m) => [m.deliveryId, "reqId" in m])).toEqual([
    [row.id, false],
    [row.id, false],
  ]);

  // A message that names another workspace at the seq the board is at announces nothing there.
  await handleEvent(snap(boardId, otherWorkspaceId, 3), h.deps);
  expect(await deliveries(otherWorkspaceId)).toEqual([]);
  expect(h.sent).toHaveLength(2);
});

it("a domain event fans out with its event type and data", async () => {
  const { workspaceId } = await seedWorkspace(h.db);
  await makeWebhook(h.db, { workspaceId, events: ["board.deleted"] });
  const msg = makeMessage<EventOf<"domain.event">>({
    type: "domain.event",
    workspaceId,
    eventType: "board.deleted",
    data: { board: { id: "b" } },
  });
  await handleEvent(msg, h.deps);
  const row = only(await deliveries(workspaceId));
  expect(row.eventType).toBe("board.deleted");
  expect(row.id).toBe(await deliveryIdFor(msg.id, row.webhookId));
  expect(row.createdAt).toEqual(new Date(msg.ts));
  expect((row.payload as WebhookPayload).data).toEqual({ board: { id: "b" } });
});
