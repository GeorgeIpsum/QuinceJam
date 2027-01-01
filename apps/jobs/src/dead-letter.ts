import { blobKeys } from "@quincejam/db/keys";
import type { EventsMessage, WebhooksMessage } from "@quincejam/protocol/queue";
import { z } from "zod";
import type { JobsDeps } from "./deps";

export const DLQ_PREFIX = "dlq/";
export const DLQ_ARCHIVE_RETENTION_DAYS = 30;

/** The archived file. Snake_case keys, never `null`. */
export interface DeadLetterRecord {
  queue: string;
  message_id: string;
  reason: "invalid" | "max_retries";
  attempts: number;
  body: unknown;
  /** ISO, from `deps.now()`. */
  archived_at: string;
}

// Records keyed by the message unions, so a type added to either schema fails the build here.
const EVENTS_TYPES: Record<EventsMessage["type"], true> = {
  "board.snapshotted": true,
  "usage.record": true,
  "audit.record": true,
  "domain.event": true,
  "health.ping": true,
};
const WEBHOOKS_TYPES: Record<WebhooksMessage["type"], true> = { "webhook.deliver": true };

const Uuid = z.uuid();
const KEY = /^dlq\/([^/]+)\/(\d{4}-\d{2}-\d{2})\/(.+)\.json$/;

function field(body: unknown, name: string): unknown {
  if (typeof body !== "object" || body === null) return undefined;
  return (body as Record<string, unknown>)[name];
}

/** The queue a dead message came from, by its `type`: `batch.queue` of a dead one is the DLQ. */
export function originQueue(body: unknown): "qj-events" | "qj-webhooks" | "unknown" {
  const type = field(body, "type");
  if (typeof type !== "string") return "unknown";
  if (Object.hasOwn(WEBHOOKS_TYPES, type)) return "qj-webhooks";
  if (Object.hasOwn(EVENTS_TYPES, type)) return "qj-events";
  return "unknown";
}

/** The body's `id` when it is a UUID, else the queue message id. */
export function deadLetterMessageId(body: unknown, fallbackId: string): string {
  const id = field(body, "id");
  return typeof id === "string" && Uuid.safeParse(id).success ? id : fallbackId;
}

/** `2026-12-25`, in UTC. */
export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Writes the record under the UTC day of `deps.now()` and returns its key. Repeatable. */
export async function archiveDeadLetter(
  deps: JobsDeps,
  input: {
    queue: string;
    messageId: string;
    reason: DeadLetterRecord["reason"];
    attempts: number;
    body: unknown;
  },
): Promise<string> {
  const now = deps.now();
  const record: DeadLetterRecord = {
    queue: input.queue,
    message_id: input.messageId,
    reason: input.reason,
    attempts: input.attempts,
    body: input.body,
    archived_at: now.toISOString(),
  };
  const key = blobKeys.deadLetter(input.queue, utcDay(now), input.messageId);
  await deps.blobs.put(key, JSON.stringify(record), { contentType: "application/json" });
  return key;
}

export function parseDeadLetterKey(
  key: string,
): { queue: string; day: string; messageId: string } | null {
  const match = KEY.exec(key);
  if (!match) return null;
  const [, queue, day, messageId] = match;
  if (queue === undefined || day === undefined || messageId === undefined) return null;
  return { queue, day, messageId };
}
