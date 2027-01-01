import { webhookDeliveries } from "@quincejam/db";
import { WebhookDeliverMessageSchema } from "@quincejam/protocol/queue";
import { and, eq, inArray } from "drizzle-orm";
import { archiveDeadLetter, deadLetterMessageId, originQueue } from "../dead-letter";
import type { JobsDeps } from "../deps";

/**
 * `qj-dlq` has three retries and no dead letter queue of its own, so a message that cannot be
 * archived is lost after them. 30 s doubling (capped at 5 minutes) gives a short outage of the
 * blob store or the database time to pass.
 */
export function dlqRetryDelaySeconds(attempts: number): number {
  return Math.min(30 * 2 ** (attempts - 1), 300);
}

function reqIdOf(body: unknown): { reqId?: string } {
  if (typeof body !== "object" || body === null) return {};
  const reqId = (body as Record<string, unknown>).reqId;
  return typeof reqId === "string" ? { reqId } : {};
}

/**
 * Archives one dead message under the queue it came from (`batch.queue` here is the DLQ itself).
 * A dead `webhook.deliver` also ends its delivery: the message died of our own errors, not of
 * the receiver's, so no attempt is counted and the row would otherwise stay open for ever.
 */
async function bury(deps: JobsDeps, message: Message<unknown>): Promise<string> {
  const { body } = message;
  const key = await archiveDeadLetter(deps, {
    queue: originQueue(body),
    messageId: deadLetterMessageId(body, message.id),
    reason: "max_retries",
    attempts: message.attempts,
    body,
  });
  const deliver = WebhookDeliverMessageSchema.safeParse(body);
  if (deliver.success) {
    await deps.db
      .update(webhookDeliveries)
      .set({ status: "dead", nextAttemptAt: null })
      .where(
        and(
          eq(webhookDeliveries.id, deliver.data.deliveryId),
          inArray(webhookDeliveries.status, ["pending", "failed"]),
        ),
      );
  }
  return key;
}

/**
 * The `qj-dlq` consumer. Every message is archived and acked, whatever its body; one that cannot
 * be archived goes back with a growing delay. Both steps are repeatable. Never throws.
 */
export async function consumeDlq(
  deps: JobsDeps,
  batch: { queue: string; messages: readonly Message<unknown>[] },
): Promise<{ archived: number; retried: number }> {
  const counts = { archived: 0, retried: 0 };
  for (const message of batch.messages) {
    const { body } = message;
    const fields = {
      queue: originQueue(body),
      id: deadLetterMessageId(body, message.id),
      ...reqIdOf(body),
    };
    try {
      const key = await bury(deps, message);
      deps.log.error("dlq.archived", { ...fields, key });
      message.ack();
      counts.archived += 1;
    } catch (err) {
      deps.log.error("dlq.failed", { ...fields, err });
      message.retry({ delaySeconds: dlqRetryDelaySeconds(message.attempts) });
      counts.retried += 1;
    }
  }
  return counts;
}
