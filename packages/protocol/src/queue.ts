import { uuidv7 } from "uuidv7";
import { z } from "zod";
import { WEBHOOK_EVENT_TYPES } from "./webhooks";

const envelope = {
  id: z.uuid(),
  v: z.literal(1),
  ts: z.number().int(),
  reqId: z.string().optional(),
};

export const BoardSnapshottedMessageSchema = z.object({
  ...envelope,
  type: z.literal("board.snapshotted"),
  boardId: z.uuid(),
  workspaceId: z.uuid(),
  key: z.string(),
  seq: z.number().int().nonnegative(),
  sizeBytes: z.number().int().nonnegative(),
  frontiers: z.array(z.object({ peer: z.string(), counter: z.number().int() })),
  editedAt: z.number().int(),
});
export const UsageRecordMessageSchema = z.object({
  ...envelope,
  type: z.literal("usage.record"),
  workspaceId: z.uuid(),
  userId: z.uuid().optional(),
  boardId: z.uuid().optional(),
  featureKey: z.string(),
  qty: z.number().int(),
  occurredAt: z.number().int(),
  idempotencyKey: z.string(),
  meta: z.record(z.string(), z.unknown()).optional(),
});
export const AuditRecordMessageSchema = z.object({
  ...envelope,
  type: z.literal("audit.record"),
  workspaceId: z.uuid(),
  actorType: z.enum(["user", "api_key", "system", "share_link"]),
  actorId: z.string(),
  action: z.string(),
  targetType: z.string(),
  targetId: z.string(),
  ip: z.string().optional(),
  userAgent: z.string().optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.number().int(),
});
export const DomainEventMessageSchema = z.object({
  ...envelope,
  type: z.literal("domain.event"),
  workspaceId: z.uuid(),
  eventType: z.enum(WEBHOOK_EVENT_TYPES),
  data: z.record(z.string(), z.unknown()),
});
export const HealthPingMessageSchema = z.object({ ...envelope, type: z.literal("health.ping") });

export const EventsMessageSchema = z.discriminatedUnion("type", [
  BoardSnapshottedMessageSchema,
  UsageRecordMessageSchema,
  AuditRecordMessageSchema,
  DomainEventMessageSchema,
  HealthPingMessageSchema,
]);
export type EventsMessage = z.infer<typeof EventsMessageSchema>;

export const WebhookDeliverMessageSchema = z.object({
  ...envelope,
  type: z.literal("webhook.deliver"),
  deliveryId: z.uuid(),
});
export const WebhooksMessageSchema = WebhookDeliverMessageSchema;
export type WebhooksMessage = z.infer<typeof WebhooksMessageSchema>;

/** Fills id, v and ts. */
export function makeMessage<T extends EventsMessage | WebhooksMessage>(
  body: Omit<T, "id" | "v" | "ts">,
): T {
  return { ...body, id: uuidv7(), v: 1, ts: Date.now() } as T;
}
