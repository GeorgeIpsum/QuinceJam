import { bigint, jsonb, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { tstz } from "./schema/columns";

/**
 * Typed mirror of migrations/0006_usage_events.sql, which is hand-written because Drizzle cannot
 * model PARTITION BY. It stays outside src/schema/ so that drizzle-kit never generates DDL for it;
 * keys and indexes are declared in the migration only. Has no foreign keys: the ledger outlives the
 * users, boards and workspaces it names.
 */
export const usageEvents = pgTable("usage_events", {
  id: bigint("id", { mode: "number" }).generatedAlwaysAsIdentity(),
  workspaceId: uuid("workspace_id").notNull(),
  userId: uuid("user_id"),
  boardId: uuid("board_id"),
  featureKey: text("feature_key").notNull(),
  qty: bigint("qty", { mode: "number" }).notNull(),
  occurredAt: tstz("occurred_at").notNull().defaultNow(),
  idempotencyKey: text("idempotency_key").notNull(),
  meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default({}),
});
