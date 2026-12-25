import { runInDurableObject } from "cloudflare:test";
import type { EventsMessage } from "@quincejam/protocol/queue";
import { vi } from "vitest";
import type { BoardRoom } from "../../src/board/room";

/** Replaces instance.events.send with a recorder and returns the live array. Call again after an eviction. */
export async function captureEvents(stub: DurableObjectStub<BoardRoom>): Promise<EventsMessage[]> {
  const sent: EventsMessage[] = [];
  await runInDurableObject(stub, (instance) => {
    vi.spyOn(instance.events, "send").mockImplementation(async (message) => {
      sent.push(message);
    });
  });
  return sent;
}
