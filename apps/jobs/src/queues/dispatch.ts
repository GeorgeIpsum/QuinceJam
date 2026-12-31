import { QUEUE_NAMES } from "@quincejam/protocol/constants";
import { createDeps, type DepsOverrides } from "../deps";
import type { JobsEnv } from "../env";
import { consumeDlq } from "./dlq";
import { consumeEvents } from "./events";
import { consumeWebhooks } from "./webhooks";

export type BaseQueue = "qj-events" | "qj-webhooks" | "qj-dlq";

const BASE_QUEUES: readonly string[] = Object.values(QUEUE_NAMES);
const STAGING_SUFFIX = "-staging";

function isBaseQueue(name: string): name is BaseQueue {
  return BASE_QUEUES.includes(name);
}

/**
 * `batch.queue` carries a `-staging` suffix in `env.staging`. One trailing suffix is removed;
 * anything that is not then one of the three queues is unknown.
 */
export function baseQueueName(name: string): BaseQueue | null {
  const base = name.endsWith(STAGING_SUFFIX) ? name.slice(0, -STAGING_SUFFIX.length) : name;
  return isBaseQueue(base) ? base : null;
}

/**
 * One database client per batch, closed through `ctx.waitUntil`. A queue that is none of the three
 * is retried whole, so its messages are kept.
 */
export async function handleQueue(
  batch: MessageBatch<unknown>,
  env: JobsEnv,
  ctx: ExecutionContext,
  overrides?: DepsOverrides,
): Promise<void> {
  const { deps, close } = createDeps(env, overrides);
  try {
    switch (baseQueueName(batch.queue)) {
      case "qj-events":
        await consumeEvents(deps, batch);
        return;
      case "qj-webhooks":
        await consumeWebhooks(deps, batch);
        return;
      case "qj-dlq":
        await consumeDlq(deps, batch);
        return;
      default:
        deps.log.error("queue.unknown", { queue: batch.queue, size: batch.messages.length });
        batch.retryAll();
    }
  } finally {
    ctx.waitUntil(close());
  }
}
