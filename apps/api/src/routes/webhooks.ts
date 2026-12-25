import { generateWebhookSecret } from "@quincejam/auth";
import { webhookDeliveries, webhooks, withWorkspace } from "@quincejam/db";
import {
  CreateWebhookRequestSchema,
  ListQuerySchema,
  UpdateWebhookRequestSchema,
  type WebhookCreated,
  WebhookCreatedSchema,
  type WebhookDeliveryList,
  WebhookDeliveryListSchema,
  WebhookDeliverySchema,
  type WebhookList,
  WebhookListSchema,
  WebhookSchema,
  WorkspaceQuerySchema,
} from "@quincejam/protocol/dto";
import { QjError } from "@quincejam/protocol/errors";
import { makeMessage, type WebhooksMessage } from "@quincejam/protocol/queue";
import type { WebhookPayload } from "@quincejam/protocol/webhooks";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { uuidv7 } from "uuidv7";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import { callerId, requireOwnRow, requireWorkspace } from "../lib/access";
import { op } from "../lib/describe";
import { toWebhook, toWebhookDelivery } from "../lib/dto";
import { audit } from "../lib/events";
import { decodeTimeCursor, encodeCursor } from "../lib/pagination";
import { releaseEntitlement, requireAuth, requireEntitlement, validate } from "../middleware";

type WebhookRow = typeof webhooks.$inferSelect;

const TAG = "webhooks";
const QUOTA = "webhooks.max";

const WebhookParamSchema = z.object({ webhookId: z.uuid() });

const hooks = requireAuth({ scopes: ["workspace:admin"] });

export function registerWebhooks(app: Hono<AppEnv>): void {
  app.get(
    "/v1/webhooks",
    op({ operationId: "webhooksList", tag: TAG, ok: { status: 200, schema: WebhookListSchema } }),
    hooks,
    validate("query", WorkspaceQuerySchema),
    async (c) => {
      const { workspaceId } = await requireWorkspace(c, c.req.valid("query").workspace_id, "admin");
      const rows = await c.var
        .db("nocache")
        .select()
        .from(webhooks)
        .where(eq(webhooks.workspaceId, workspaceId))
        .orderBy(desc(webhooks.createdAt), desc(webhooks.id));
      return c.json({ items: rows.map(toWebhook) } satisfies WebhookList);
    },
  );

  app.post(
    "/v1/webhooks",
    op({
      operationId: "webhooksCreate",
      tag: TAG,
      ok: { status: 201, schema: WebhookCreatedSchema },
    }),
    hooks,
    validate("json", CreateWebhookRequestSchema),
    publicUrl,
    requireEntitlement(QUOTA),
    async (c) => {
      const { workspace_id, url, events } = c.req.valid("json");
      const { workspaceId } = await requireWorkspace(c, workspace_id, "admin");
      const { secret, secretHash } = await generateWebhookSecret();
      const [row] = await withWorkspace(
        c.var.db("nocache"),
        { workspaceId, userId: callerId(c) },
        (tx) =>
          tx
            .insert(webhooks)
            .values({ id: uuidv7(), workspaceId, url, secretHash, events })
            .returning(),
      );
      if (!row) throw new Error("The webhook insert returned no row");
      await auditWebhook(c, row, "webhook.create");
      return c.json({ ...toWebhook(row), secret } satisfies WebhookCreated, 201);
    },
  );

  app.get(
    "/v1/webhooks/:webhookId",
    op({ operationId: "webhooksGet", tag: TAG, ok: { status: 200, schema: WebhookSchema } }),
    hooks,
    validate("param", WebhookParamSchema),
    async (c) => c.json(toWebhook(await loadWebhook(c, c.req.valid("param").webhookId))),
  );

  app.patch(
    "/v1/webhooks/:webhookId",
    op({ operationId: "webhooksUpdate", tag: TAG, ok: { status: 200, schema: WebhookSchema } }),
    hooks,
    validate("param", WebhookParamSchema),
    validate("json", UpdateWebhookRequestSchema),
    publicUrl,
    async (c) => {
      const webhook = await loadWebhook(c, c.req.valid("param").webhookId);
      const { url, events, active } = c.req.valid("json");
      // Drizzle refuses an update that sets nothing.
      if (url === undefined && events === undefined && active === undefined) {
        return c.json(toWebhook(webhook));
      }
      const [row] = await withWorkspace(
        c.var.db("nocache"),
        { workspaceId: webhook.workspaceId, userId: callerId(c) },
        (tx) =>
          tx
            .update(webhooks)
            .set({ url, events, active, failureCount: active ? 0 : undefined })
            .where(eq(webhooks.id, webhook.id))
            .returning(),
      );
      if (!row) throw new QjError("NOT_FOUND", "Webhook not found");
      await auditWebhook(c, row, "webhook.update");
      return c.json(toWebhook(row));
    },
  );

  app.delete(
    "/v1/webhooks/:webhookId",
    op({ operationId: "webhooksDelete", tag: TAG, ok: { status: 204 } }),
    hooks,
    validate("param", WebhookParamSchema),
    async (c) => {
      const webhook = await loadWebhook(c, c.req.valid("param").webhookId);
      const { id, workspaceId } = webhook;
      const [deleted] = await withWorkspace(
        c.var.db("nocache"),
        { workspaceId, userId: callerId(c) },
        (tx) => tx.delete(webhooks).where(eq(webhooks.id, id)).returning({ id: webhooks.id }),
      );
      // Of two concurrent deletes only one finds the row, so its quota is released once.
      if (!deleted) throw new QjError("NOT_FOUND", "Webhook not found");
      await releaseEntitlement(c, workspaceId, QUOTA);
      await auditWebhook(c, webhook, "webhook.delete");
      return c.body(null, 204);
    },
  );

  app.get(
    "/v1/webhooks/:webhookId/deliveries",
    op({
      operationId: "webhookDeliveriesList",
      tag: TAG,
      ok: { status: 200, schema: WebhookDeliveryListSchema },
    }),
    hooks,
    validate("param", WebhookParamSchema),
    validate("query", ListQuerySchema),
    async (c) => {
      const { cursor, limit } = c.req.valid("query");
      const after = cursor === undefined ? undefined : decodeTimeCursor(cursor);
      const { id } = await loadWebhook(c, c.req.valid("param").webhookId);
      const rows = await listDeliveries(c, id, { after, limit: limit + 1 });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return c.json({
        items: page.map(({ delivery }) => toWebhookDelivery(delivery)),
        ...(rows.length > limit &&
          last && { next_cursor: encodeCursor([last.createdAt, last.delivery.id]) }),
      } satisfies WebhookDeliveryList);
    },
  );

  app.post(
    "/v1/webhooks/:webhookId/ping",
    op({
      operationId: "webhooksPing",
      tag: TAG,
      ok: { status: 201, schema: WebhookDeliverySchema },
    }),
    hooks,
    validate("param", WebhookParamSchema),
    async (c) => {
      const { id: webhookId, workspaceId } = await loadWebhook(c, c.req.valid("param").webhookId);
      const id = uuidv7();
      const createdAt = new Date();
      const payload: WebhookPayload = {
        id,
        type: "ping",
        created_at: createdAt.toISOString(),
        workspace_id: workspaceId,
        data: {},
      };
      const [row] = await withWorkspace(
        c.var.db("nocache"),
        { workspaceId, userId: callerId(c) },
        (tx) =>
          tx
            .insert(webhookDeliveries)
            .values({
              id,
              webhookId,
              eventType: payload.type,
              status: "pending",
              attempts: 0,
              payload,
              createdAt,
            })
            .returning(),
      );
      if (!row) throw new Error("The webhook delivery insert returned no row");
      await c.env.WEBHOOKS.send(
        makeMessage<WebhooksMessage>({
          type: "webhook.deliver",
          deliveryId: id,
          reqId: c.var.reqId,
        }),
      );
      return c.json(toWebhookDelivery(row), 201);
    },
  );
}

/**
 * Whether a webhook may point at `url`. Development, tests and self-host accept any http or https
 * URL; elsewhere it must be https and must not name a host inside the network. Looks at the name
 * only: a public name can still resolve to a private address.
 */
export function isPublicWebhookUrl(url: string, qjEnv: string): boolean {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  if (["development", "test", "selfhost"].includes(qjEnv)) {
    return protocol === "http:" || protocol === "https:";
  }
  // The parser has lowercased the name and turned every IPv4 notation into dotted decimal.
  const host = hostname.replace(/\.+$/, "");
  const isIpLiteral = host.startsWith("[") || /^\d+(\.\d+){3}$/.test(host);
  const isInternal = !host.includes(".") || /\.(localhost|local|internal)$/.test(host);
  return protocol === "https:" && !isIpLiteral && !isInternal;
}

/** Refuses a body whose `url` is not allowed. Place it after `validate("json", ...)`. */
const publicUrl: MiddlewareHandler<AppEnv, string, { out: { json: { url?: string } } }> = async (
  c,
  next,
) => {
  const { url } = c.req.valid("json");
  if (url !== undefined && !isPublicWebhookUrl(url, c.env.QJ_ENV)) {
    throw new QjError("VALIDATION_FAILED", "Request validation failed", {
      details: { issues: [{ path: ["url"], message: "webhook URL must be a public https URL" }] },
    });
  }
  await next();
};

/** The webhook, for an admin of its workspace. */
async function loadWebhook(c: Context<AppEnv>, webhookId: string): Promise<WebhookRow> {
  const [row] = await c.var.db("nocache").select().from(webhooks).where(eq(webhooks.id, webhookId));
  return requireOwnRow(c, row, "Webhook", "admin");
}

/** Newest first. `createdAt` has the column's microseconds, which a JavaScript date would drop. */
function listDeliveries(
  c: Context<AppEnv>,
  webhookId: string,
  { after, limit }: { after?: [createdAt: string, id: string]; limit: number },
) {
  const { createdAt, id } = webhookDeliveries;
  return c.var
    .db("nocache")
    .select({
      delivery: webhookDeliveries,
      createdAt: sql<string>`to_char(${createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(webhookDeliveries)
    .where(
      and(
        eq(webhookDeliveries.webhookId, webhookId),
        after && sql`(${createdAt}, ${id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)`,
      ),
    )
    .orderBy(desc(createdAt), desc(id))
    .limit(limit);
}

function auditWebhook(c: Context<AppEnv>, row: WebhookRow, action: string): Promise<void> {
  const { id, workspaceId } = row;
  return audit(c, { workspaceId, action, targetType: "webhook", targetId: id });
}
