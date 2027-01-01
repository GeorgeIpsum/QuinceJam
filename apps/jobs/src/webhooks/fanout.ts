import { webhookDeliveries, webhooks } from "@quincejam/db";
import { makeMessage, type WebhooksMessage } from "@quincejam/protocol/queue";
import type { WebhookEventType, WebhookPayload } from "@quincejam/protocol/webhooks";
import { and, arrayContains, asc, eq, inArray } from "drizzle-orm";
import type { JobsDeps } from "../deps";

/** The Queues limit of messages in one `sendBatch` call. */
const SEND_BATCH_SIZE = 100;

const encoder = new TextEncoder();

/**
 * The delivery id of one source message for one webhook: the first 16 bytes of
 * SHA-256("{sourceId}:{webhookId}") with the version nibble 8 and the variant bits `10`. The same
 * pair always gives the same id, so a repeated fan-out finds its own rows.
 */
export async function deliveryIdFor(sourceId: string, webhookId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`${sourceId}:${webhookId}`));
  const bytes = new Uint8Array(digest.slice(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

/**
 * Creates one pending delivery per active webhook of the workspace that subscribes to the event,
 * and enqueues every one of them that has not been attempted yet. Repeatable: a second run for the
 * same source message inserts nothing and sends again only what no attempt has touched.
 *
 * `matched` counts the webhooks, `enqueued` the messages sent by this call.
 */
export async function fanOutWebhookEvent(
  deps: JobsDeps,
  input: {
    /** The id of the source message body, the same on every redelivery. */
    sourceId: string;
    workspaceId: string;
    type: WebhookEventType;
    data: Record<string, unknown>;
    createdAt: Date;
    reqId?: string;
  },
): Promise<{ matched: number; enqueued: number }> {
  const { sourceId, workspaceId, type, data, createdAt, reqId } = input;

  const subscribed = await deps.db
    .select({ id: webhooks.id })
    .from(webhooks)
    .where(
      and(
        eq(webhooks.workspaceId, workspaceId),
        eq(webhooks.active, true),
        arrayContains(webhooks.events, [type]),
      ),
    )
    .orderBy(asc(webhooks.id));
  if (subscribed.length === 0) return { matched: 0, enqueued: 0 };

  const rows = await Promise.all(
    subscribed.map(async (webhook) => {
      const id = await deliveryIdFor(sourceId, webhook.id);
      const payload: WebhookPayload = {
        id,
        type,
        created_at: createdAt.toISOString(),
        workspace_id: workspaceId,
        data,
      };
      return {
        id,
        webhookId: webhook.id,
        eventType: type,
        payload,
        status: "pending" as const,
        attempts: 0,
        createdAt,
      };
    }),
  );
  await deps.db
    .insert(webhookDeliveries)
    .values(rows)
    .onConflictDoNothing({ target: webhookDeliveries.id });

  const unattempted = await deps.db
    .select({ id: webhookDeliveries.id })
    .from(webhookDeliveries)
    .where(
      and(
        inArray(
          webhookDeliveries.id,
          rows.map((row) => row.id),
        ),
        eq(webhookDeliveries.status, "pending"),
        eq(webhookDeliveries.attempts, 0),
      ),
    )
    .orderBy(asc(webhookDeliveries.webhookId));

  const messages = unattempted.map(({ id }) => ({
    body: makeMessage<WebhooksMessage>({
      type: "webhook.deliver",
      deliveryId: id,
      ...(reqId === undefined ? {} : { reqId }),
    }),
  }));
  for (let i = 0; i < messages.length; i += SEND_BATCH_SIZE) {
    await deps.webhooks.sendBatch(messages.slice(i, i + SEND_BATCH_SIZE));
  }
  return { matched: subscribed.length, enqueued: messages.length };
}
