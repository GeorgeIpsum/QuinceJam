import type { Principal } from "@quincejam/auth";
import { type EventsMessage, makeMessage } from "@quincejam/protocol/queue";
import type { WebhookEventType } from "@quincejam/protocol/webhooks";
import type { Context } from "hono";
import type { AppEnv } from "../app-env";
import { clientIp } from "./http";

type AuditMessage = Extract<EventsMessage, { type: "audit.record" }>;
type DomainEventMessage = Extract<EventsMessage, { type: "domain.event" }>;

/** Queues one audit log entry with the caller as its actor. */
export async function audit(
  c: Context<AppEnv>,
  input: {
    workspaceId: string;
    action: string;
    targetType: string;
    targetId: string;
    meta?: Record<string, unknown>;
  },
): Promise<void> {
  const { meta, ...entry } = input;
  const userAgent = c.req.header("User-Agent");
  await c.env.EVENTS.send(
    makeMessage<AuditMessage>({
      type: "audit.record",
      reqId: c.var.reqId,
      ...entry,
      ...actorOf(c.var.principal),
      ip: clientIp(c),
      ...(userAgent && { userAgent }),
      ...(meta && { meta }),
      createdAt: Date.now(),
    }),
  );
}

/** Queues one domain event, which becomes a delivery to every webhook subscribed to it. */
export async function domainEvent(
  c: Context<AppEnv>,
  input: { workspaceId: string; eventType: WebhookEventType; data: Record<string, unknown> },
): Promise<void> {
  await c.env.EVENTS.send(
    makeMessage<DomainEventMessage>({ type: "domain.event", reqId: c.var.reqId, ...input }),
  );
}

function actorOf(principal: Principal | null): Pick<AuditMessage, "actorType" | "actorId"> {
  const ids = {
    user: principal?.userId,
    api_key: principal?.apiKeyId,
    share_link: principal?.shareLink?.id,
  };
  const actorId = principal && ids[principal.type];
  if (!principal || !actorId) throw new Error("audit() needs an authenticated caller");
  return { actorType: principal.type, actorId };
}
