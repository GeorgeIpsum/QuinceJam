import { pgEnum, pgRole } from "drizzle-orm/pg-core";

export const boardVisibility = pgEnum("board_visibility", ["private", "workspace", "link"]);
export const roomMode = pgEnum("room_mode", ["hosted", "e2e"]);
export const aclPrincipalType = pgEnum("acl_principal_type", ["user", "workspace"]);
export const boardRole = pgEnum("board_role", ["owner", "editor", "commenter", "viewer"]);
export const shareLinkRole = pgEnum("share_link_role", ["editor", "commenter", "viewer"]);
export const webhookDeliveryStatus = pgEnum("webhook_delivery_status", [
  "pending",
  "ok",
  "failed",
  "dead",
]);
export const subscriptionStatus = pgEnum("subscription_status", [
  "active",
  "trialing",
  "past_due",
  "canceled",
  "paused",
  "comped",
]);
export const billingProvider = pgEnum("billing_provider", ["none", "stripe", "polar"]);
export const scopeType = pgEnum("scope_type", ["workspace", "user"]);
export const usagePeriod = pgEnum("usage_period", ["day", "month", "lifetime"]);
export const auditActorType = pgEnum("audit_actor_type", [
  "user",
  "api_key",
  "system",
  "share_link",
]);

/** Created by migration 0000, so drizzle-kit must not manage it. */
export const appUser = pgRole("app_user").existing();
