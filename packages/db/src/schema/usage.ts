import {
  bigint,
  date,
  index,
  inet,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { workspace } from "./auth";
import { createdAt, tstz, updatedAt } from "./columns";
import { auditActorType, usagePeriod } from "./enums";
import { workspacePolicy } from "./policies";

export const usageCounters = pgTable(
  "usage_counters",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    featureKey: text("feature_key").notNull(),
    period: usagePeriod("period").notNull(),
    periodStart: date("period_start", { mode: "string" }).notNull(),
    qty: bigint("qty", { mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.featureKey, t.period, t.periodStart] }),
    workspacePolicy("usage_counters", t.workspaceId),
  ],
);

/** Has no foreign keys: the trail outlives the users and workspaces it names. */
export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    actorType: auditActorType("actor_type").notNull(),
    /** A user id, an API key id, a share link id or a system name, depending on `actorType`. */
    actorId: text("actor_id").notNull(),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    ip: inet("ip"),
    userAgent: text("user_agent"),
    meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    // `.nullsFirst()` for the reason given in boards.ts.
    index("audit_events_workspace_created_idx").on(t.workspaceId, t.createdAt.desc().nullsFirst()),
    workspacePolicy("audit_events", t.workspaceId),
  ],
);

/** Progress of background jobs, such as watermarks and last run times. Not tenant data. */
export const jobState = pgTable("job_state", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<Record<string, unknown>>().notNull(),
  updatedAt: tstz("updated_at").notNull(),
});
