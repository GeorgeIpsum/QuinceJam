import type { Principal } from "@quincejam/auth";
import { type EventsMessage, makeMessage } from "@quincejam/protocol/queue";
import type { WebhookEventType } from "@quincejam/protocol/webhooks";
import type { Context } from "hono";
import type { AppEnv } from "../app-env";
import { defer } from "../middleware/context";
import { clientIp } from "./http";

type AuditMessage = Extract<EventsMessage, { type: "audit.record" }>;
type DomainEventMessage = Extract<EventsMessage, { type: "domain.event" }>;

/**
 * Queues one audit log entry with the caller as its actor. The send runs past the response, and a
 * queue that fails does not fail the request: see `enqueue`.
 */
export function audit(
  c: Context<AppEnv>,
  input: {
    workspaceId: string;
    action: string;
    targetType: string;
    targetId: string;
    meta?: Record<string, unknown>;
  },
): void {
  const { meta, ...entry } = input;
  const userAgent = c.req.header("User-Agent");
  enqueue(
    c,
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

/**
 * Queues one domain event, which becomes a delivery to every webhook subscribed to it. The send
 * runs past the response, and a queue that fails does not fail the request: see `enqueue`.
 */
export function domainEvent(
  c: Context<AppEnv>,
  input: { workspaceId: string; eventType: WebhookEventType; data: Record<string, unknown> },
): void {
  enqueue(
    c,
    makeMessage<DomainEventMessage>({ type: "domain.event", reqId: c.var.reqId, ...input }),
  );
}

/**
 * Sends `message` as deferred work. The caller has committed its row by now, so a queue that fails
 * must not turn the answer into an error, which would also give the row's quota back. The message
 * is lost then, and the log line names it. Needs `context()`.
 */
function enqueue(c: Context<AppEnv>, message: AuditMessage | DomainEventMessage): void {
  const send = async () => {
    try {
      await c.env.EVENTS.send(message);
    } catch (err) {
      c.var.log.error("could not queue an event", {
        type: message.type,
        name: message.type === "audit.record" ? message.action : message.eventType,
        wid: message.workspaceId,
        err,
      });
    }
  };
  defer(c, send());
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
