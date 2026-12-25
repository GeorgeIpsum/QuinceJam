import type { workspace } from "@quincejam/db";
import type { Entitlement, PlanId } from "@quincejam/entitlements";
import type { EntitlementDto, Workspace } from "@quincejam/protocol/dto";
import type { WorkspaceRole } from "./access";

/** Drops null and undefined keys and turns Dates into ISO strings, for the public JSON. */
export function compact<T extends Record<string, unknown>>(value: T): T {
  const entries = Object.entries(value)
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([key, v]) => [key, v instanceof Date ? v.toISOString() : v]);
  return Object.fromEntries(entries) as T;
}

/** `role` is the caller's. */
export function toWorkspace(
  row: typeof workspace.$inferSelect,
  role: WorkspaceRole,
  planId: PlanId,
): Workspace {
  return compact({
    id: row.id,
    name: row.name,
    slug: row.slug,
    logo: row.logo ?? undefined,
    role,
    plan_id: planId,
    created_at: row.createdAt.toISOString(),
  });
}

/** An unlimited feature has no `limit` and no `remaining`. */
export function toEntitlementDto(e: Entitlement): EntitlementDto {
  return compact({
    kind: e.kind,
    limit: e.limit ?? undefined,
    used: e.used,
    remaining: e.remaining ?? undefined,
    enabled: e.enabled,
    value: e.value ?? undefined,
    source: e.source,
  });
}
