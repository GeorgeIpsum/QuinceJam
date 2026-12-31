import { QUEUE_NAMES } from "@quincejam/protocol/constants";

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
