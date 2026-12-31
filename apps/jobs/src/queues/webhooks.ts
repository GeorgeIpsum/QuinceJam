import { type WebhooksMessage, WebhooksMessageSchema } from "@quincejam/protocol/queue";
import type { JobsDeps } from "../deps";
import { deliverWebhook } from "../webhooks/deliver";
import { type Outcome, runMessages } from "./runner";

/**
 * One `qj-webhooks` message. A failed attempt goes back with the delivery's own backoff; every
 * other result is final for this message.
 */
async function handleWebhookMessage(
  msg: WebhooksMessage,
  deps: JobsDeps,
  // biome-ignore lint/suspicious/noConfusingVoidType: a handler that returns nothing acks
): Promise<void | { retryAfterSeconds: number }> {
  const result = await deliverWebhook(deps, msg.deliveryId, msg.reqId);
  if (result.status === "failed") return { retryAfterSeconds: result.retryAfterSeconds };
}

/**
 * The `qj-webhooks` consumer. Deliveries of one batch run side by side, so a receiver that hangs
 * holds up nobody else. An error of ours (the database, not the receiver) retries at the
 * consumer's `retry_delay` and counts no attempt.
 */
export function consumeWebhooks(
  deps: JobsDeps,
  batch: { queue: string; messages: readonly Message<unknown>[] },
): Promise<Record<Outcome, number>> {
  return runMessages(deps, batch, {
    schema: WebhooksMessageSchema,
    concurrency: "parallel",
    handle: handleWebhookMessage,
  });
}
