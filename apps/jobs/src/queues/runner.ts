import type { LogFields } from "@quincejam/log";
import type { z } from "zod";
import { archiveDeadLetter, deadLetterMessageId } from "../dead-letter";
import type { JobsDeps } from "../deps";
import { baseQueueName } from "./dispatch";

export type Outcome = "ack" | "retry" | "dead";

/** Thrown by a handler for a message that can never succeed: it is archived and acked. */
export class InvalidMessageError extends Error {}

/** `qj-events` backoff: 5 s doubling per attempt, capped at 5 minutes. */
export function eventsRetryDelaySeconds(attempts: number): number {
  return Math.min(5 * 2 ** (attempts - 1), 300);
}

export interface RunOptions<T extends { id: string }> {
  schema: z.ZodType<T>;
  concurrency: "serial" | "parallel";
  // biome-ignore lint/suspicious/noConfusingVoidType: a handler that returns nothing acks
  handle(msg: T, deps: JobsDeps): Promise<void | { retryAfterSeconds: number }>;
  /** Absent: `message.retry()` with the consumer's `retry_delay`. */
  retryDelaySeconds?: (attempts: number) => number;
}

function stringField(body: unknown, name: string): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const value = (body as Record<string, unknown>)[name];
  return typeof value === "string" ? value : undefined;
}

/** `reqId`, `wid`, `bid` of the message, left out when the body has none. */
function bodyFields(body: unknown): LogFields {
  const fields: LogFields = {};
  const reqId = stringField(body, "reqId");
  const wid = stringField(body, "workspaceId");
  const bid = stringField(body, "boardId");
  if (reqId !== undefined) fields.reqId = reqId;
  if (wid !== undefined) fields.wid = wid;
  if (bid !== undefined) fields.bid = bid;
  return fields;
}

/**
 * Settles every message of the batch on its own: ack, retry, or archive under the dead-letter
 * prefix and ack. One `queue.message` line per message. Never throws.
 */
export async function runMessages<T extends { id: string }>(
  deps: JobsDeps,
  batch: { queue: string; messages: readonly Message<unknown>[] },
  opts: RunOptions<T>,
): Promise<Record<Outcome, number>> {
  const queue = baseQueueName(batch.queue) ?? batch.queue;
  const counts: Record<Outcome, number> = { ack: 0, retry: 0, dead: 0 };

  const retry = (message: Message<unknown>): void => {
    if (opts.retryDelaySeconds) {
      message.retry({ delaySeconds: opts.retryDelaySeconds(message.attempts) });
    } else {
      message.retry();
    }
  };

  /** Archives and acks. A failed archive write sends the message back at the default delay. */
  const bury = async (message: Message<unknown>): Promise<{ outcome: Outcome; err?: unknown }> => {
    try {
      await archiveDeadLetter(deps, {
        queue,
        messageId: deadLetterMessageId(message.body, message.id),
        reason: "invalid",
        attempts: message.attempts,
        body: message.body,
      });
    } catch (err) {
      message.retry();
      return { outcome: "retry", err };
    }
    message.ack();
    return { outcome: "dead" };
  };

  const settle = async (
    message: Message<unknown>,
  ): Promise<{ outcome: Outcome; err?: unknown }> => {
    const parsed = opts.schema.safeParse(message.body);
    if (!parsed.success) return bury(message);
    let result: Awaited<ReturnType<RunOptions<T>["handle"]>>;
    try {
      result = await opts.handle(parsed.data, deps);
    } catch (err) {
      if (err instanceof InvalidMessageError) return bury(message);
      retry(message);
      return { outcome: "retry", err };
    }
    if (result) {
      message.retry({ delaySeconds: result.retryAfterSeconds });
      return { outcome: "retry" };
    }
    message.ack();
    return { outcome: "ack" };
  };

  const run = async (message: Message<unknown>): Promise<void> => {
    const started = Date.now();
    let settled: { outcome: Outcome; err?: unknown };
    try {
      settled = await settle(message);
    } catch (err) {
      // Only `ack` or `retry` itself can throw here; an unsettled message is redelivered.
      settled = { outcome: "retry", err };
    }
    counts[settled.outcome] += 1;
    const fields = {
      queue,
      type: stringField(message.body, "type"),
      id: stringField(message.body, "id") ?? message.id,
      outcome: settled.outcome,
      ms: Date.now() - started,
      ...bodyFields(message.body),
    };
    if ("err" in settled) deps.log.error("queue.message", { ...fields, err: settled.err });
    else deps.log.info("queue.message", fields);
  };

  if (opts.concurrency === "parallel") {
    await Promise.all(batch.messages.map(run));
  } else {
    for (const message of batch.messages) await run(message);
  }
  return counts;
}
