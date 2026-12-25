import { boolean, char, index, integer, jsonb, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { user, workspace } from "./auth";
import { createdAt, tstz } from "./columns";
import { webhookDeliveryStatus } from "./enums";
import { webhookChildPolicy, workspacePolicy } from "./policies";

export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** The public part of the key, by which a presented key is looked up. */
    prefix: char("prefix", { length: 8 }).notNull().unique(),
    /** SHA-256 hex of the whole key string. */
    keyHash: text("key_hash").notNull(),
    scopes: text("scopes").array().notNull(),
    lastUsedAt: tstz("last_used_at"),
    expiresAt: tstz("expires_at"),
    revokedAt: tstz("revoked_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("api_keys_workspace_id_idx").on(t.workspaceId),
    workspacePolicy("api_keys", t.workspaceId),
  ],
);

export const webhooks = pgTable(
  "webhooks",
  {
    id: uuid("id").primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    /** SHA-256 hex of the whole secret string; also the HMAC key that signs deliveries. */
    secretHash: text("secret_hash").notNull(),
    events: text("events").array().notNull(),
    active: boolean("active").notNull().default(true),
    failureCount: integer("failure_count").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    index("webhooks_workspace_id_idx").on(t.workspaceId),
    workspacePolicy("webhooks", t.workspaceId),
  ],
);

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: uuid("id").primaryKey(),
    webhookId: uuid("webhook_id")
      .notNull()
      .references(() => webhooks.id, { onDelete: "cascade" }),
    eventType: text("event_type").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: webhookDeliveryStatus("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: tstz("next_attempt_at"),
    responseCode: integer("response_code"),
    createdAt: createdAt(),
  },
  (t) => [
    // `.nullsFirst()` for the reason given in boards.ts.
    index("webhook_deliveries_webhook_created_idx").on(
      t.webhookId,
      t.createdAt.desc().nullsFirst(),
    ),
    webhookChildPolicy("webhook_deliveries", t.webhookId),
  ],
);
