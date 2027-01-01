import { type EventsMessage, EventsMessageSchema } from "@quincejam/protocol/queue";
import type { JobsDeps } from "../deps";
import { fanOutWebhookEvent } from "../webhooks/fanout";
import {
  applyAuditRecord,
  applyBoardSnapshotted,
  applyUsageRecord,
  messageDate,
} from "./event-handlers";
import { eventsRetryDelaySeconds, type Outcome, runMessages } from "./runner";

/**
 * One `qj-events` message. Every effect is safe to repeat. The webhook fan-out is keyed on the id
 * of the message body, which a redelivery keeps whatever queue message id it arrives under.
 */
export async function handleEvent(msg: EventsMessage, deps: JobsDeps): Promise<void> {
  // Read first, so a message whose envelope time is invalid is refused before any effect.
  const from = source(msg);
  switch (msg.type) {
    case "board.snapshotted": {
      // On `current`, not on `applied`: a redelivery after a crash between the update and the
      // send still announces the snapshot, and a stale one or one of a deleted board never does.
      const { current } = await applyBoardSnapshotted(deps, msg);
      if (!current) return;
      await fanOutWebhookEvent(deps, {
        ...from,
        workspaceId: msg.workspaceId,
        type: "board.snapshotted",
        data: { board_id: msg.boardId, seq: msg.seq, size_bytes: msg.sizeBytes },
      });
      return;
    }
    case "usage.record":
      await applyUsageRecord(deps, msg);
      return;
    case "audit.record":
      await applyAuditRecord(deps, msg);
      return;
    case "domain.event":
      await fanOutWebhookEvent(deps, {
        ...from,
        workspaceId: msg.workspaceId,
        type: msg.eventType,
        data: msg.data,
      });
      return;
    case "health.ping":
      return;
  }
}

/** What a fan-out takes from the envelope. `reqId` is left out when the message has none. */
function source(msg: EventsMessage): { sourceId: string; createdAt: Date; reqId?: string } {
  return {
    sourceId: msg.id,
    createdAt: messageDate(msg.ts, "ts"),
    ...(msg.reqId === undefined ? {} : { reqId: msg.reqId }),
  };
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
