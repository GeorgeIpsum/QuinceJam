import type { FeatureValue } from "@quincejam/entitlements";
import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { workspace } from "./auth";
import { createdAt, tstz, updatedAt } from "./columns";
import { billingProvider, scopeType, subscriptionStatus } from "./enums";

export const plans = pgTable("plans", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  isDefault: boolean("is_default").notNull().default(false),
  isPublic: boolean("is_public").notNull().default(true),
  rank: integer("rank").notNull(),
  createdAt: createdAt(),
});

export const planFeatures = pgTable(
  "plan_features",
  {
    planId: text("plan_id")
      .notNull()
      .references(() => plans.id, { onDelete: "cascade" }),
    featureKey: text("feature_key").notNull(),
    value: jsonb("value").$type<FeatureValue>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.planId, t.featureKey] })],
);

export const subscriptions = pgTable(
  "subscriptions",
  {
    id: uuid("id").primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    planId: text("plan_id")
      .notNull()
      .references(() => plans.id),
    status: subscriptionStatus("status").notNull(),
    provider: billingProvider("provider").notNull().default("none"),
    providerCustomerId: text("provider_customer_id"),
    providerSubscriptionId: text("provider_subscription_id"),
    providerPriceId: text("provider_price_id"),
    currentPeriodStart: tstz("current_period_start"),
    currentPeriodEnd: tstz("current_period_end"),
    cancelAt: tstz("cancel_at"),
    trialEnd: tstz("trial_end"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // At most one live subscription per workspace; canceled and paused rows are history.
    uniqueIndex("subscriptions_live_workspace_key")
      .on(t.workspaceId)
      .where(sql`${t.status} in ('active','trialing','past_due','comped')`),
  ],
);

export const entitlementOverrides = pgTable(
  "entitlement_overrides",
  {
    id: uuid("id").primaryKey(),
    scopeType: scopeType("scope_type").notNull(),
    /** A workspace or a user, depending on `scopeType`, so it has no foreign key. */
    scopeId: uuid("scope_id").notNull(),
    featureKey: text("feature_key").notNull(),
    value: jsonb("value").$type<FeatureValue>().notNull(),
    reason: text("reason").notNull(),
    expiresAt: tstz("expires_at"),
    /** No foreign key: the creator may be an operator tool instead of a user. */
    createdBy: uuid("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("entitlement_overrides_scope_idx").on(t.scopeType, t.scopeId)],
);

export const billingCustomers = pgTable(
  "billing_customers",
  {
    scopeType: scopeType("scope_type").notNull(),
    /** A workspace or a user, depending on `scopeType`, so it has no foreign key. */
    scopeId: uuid("scope_id").notNull(),
    provider: billingProvider("provider").notNull(),
    providerCustomerId: text("provider_customer_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.scopeType, t.scopeId, t.provider] })],
);
