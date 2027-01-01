import { type WebhooksMessage, WebhooksMessageSchema } from "@quincejam/protocol/queue";
import type { JobsDeps } from "../deps";
import {
  deliverWebhook,
  type RequestSlots,
  requestSlots,
  WEBHOOK_MAX_CONCURRENT_REQUESTS,
} from "../webhooks/deliver";
import { type Outcome, runMessages } from "./runner";

/**
 * One `qj-webhooks` message. A failed attempt goes back with the delivery's own backoff; every
 * other result is final for this message.
 */
async function handleWebhookMessage(
  msg: WebhooksMessage,
  deps: JobsDeps,
  slots: RequestSlots,
  // biome-ignore lint/suspicious/noConfusingVoidType: a handler that returns nothing acks
): Promise<void | { retryAfterSeconds: number }> {
  const result = await deliverWebhook(deps, msg.deliveryId, msg.reqId, slots);
  if (result.status === "failed") return { retryAfterSeconds: result.retryAfterSeconds };
}

/**
 * The `qj-webhooks` consumer. Deliveries of one batch run side by side, so a receiver that hangs
 * holds up nobody else; at most five requests are open at once, and the sixth delivery waits for
 * a slot before its timeout starts. An error of ours (the database, not the receiver) retries at the
 * consumer's `retry_delay` and counts no attempt.
 */
export function consumeWebhooks(
  deps: JobsDeps,
  batch: { queue: string; messages: readonly Message<unknown>[] },
): Promise<Record<Outcome, number>> {
  const slots = requestSlots(WEBHOOK_MAX_CONCURRENT_REQUESTS);
  return runMessages(deps, batch, {
    schema: WebhooksMessageSchema,
    concurrency: "parallel",
    handle: (msg, handlerDeps) => handleWebhookMessage(msg, handlerDeps, slots),
  });
}
