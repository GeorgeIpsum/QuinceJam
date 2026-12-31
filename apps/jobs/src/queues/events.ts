import { type EventsMessage, EventsMessageSchema } from "@quincejam/protocol/queue";
import type { JobsDeps } from "../deps";
import { applyAuditRecord, applyBoardSnapshotted, applyUsageRecord } from "./event-handlers";
import { eventsRetryDelaySeconds, type Outcome, runMessages } from "./runner";

/** One `qj-events` message. Every effect is safe to repeat. */
export async function handleEvent(msg: EventsMessage, deps: JobsDeps): Promise<void> {
  switch (msg.type) {
    case "board.snapshotted":
      await applyBoardSnapshotted(deps, msg);
      return;
    case "usage.record":
      await applyUsageRecord(deps, msg);
      return;
    case "audit.record":
      await applyAuditRecord(deps, msg);
      return;
    case "domain.event":
    case "health.ping":
      return;
  }
}

/** The `qj-events` consumer: in batch order, with the events backoff. */
export function consumeEvents(
  deps: JobsDeps,
  batch: { queue: string; messages: readonly Message<unknown>[] },
): Promise<Record<Outcome, number>> {
  return runMessages(deps, batch, {
    schema: EventsMessageSchema,
    concurrency: "serial",
    handle: handleEvent,
    retryDelaySeconds: eventsRetryDelaySeconds,
  });
}
