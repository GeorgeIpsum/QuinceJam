import type {
  apiKeys,
  boardAcl,
  shareLinks,
  webhookDeliveries,
  webhooks,
  workspace,
} from "@quincejam/db";
import type { Entitlement, PlanId } from "@quincejam/entitlements";
import type {
  AclEntry,
  ApiKey,
  ApiScope,
  Board,
  EntitlementDto,
  ShareLink,
  Webhook,
  WebhookDelivery,
  Workspace,
} from "@quincejam/protocol/dto";
import type { WebhookEventType } from "@quincejam/protocol/webhooks";
import type { BoardRow, WorkspaceRole } from "./access";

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

export function toBoard(row: BoardRow): Board {
  return compact({
    id: row.id,
    workspace_id: row.workspaceId,
    title: row.title,
    slug: row.slug,
    visibility: row.visibility,
    room_mode: row.roomMode,
    doc_codec: row.docCodec,
    doc_schema_version: row.docSchemaVersion,
    snapshot_seq: row.snapshotSeq,
    size_bytes: row.sizeBytes,
    created_by: row.createdBy,
    last_edited_at: row.lastEditedAt?.toISOString(),
    archived_at: row.archivedAt?.toISOString(),
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  });
}

export function toAclEntry(row: typeof boardAcl.$inferSelect): AclEntry {
  return {
    board_id: row.boardId,
    principal_type: row.principalType,
    principal_id: row.principalId,
    role: row.role,
    granted_by: row.grantedBy,
    created_at: row.createdAt.toISOString(),
  };
}

export function toShareLink(row: typeof shareLinks.$inferSelect): ShareLink {
  return compact({
    id: row.id,
    board_id: row.boardId,
    role: row.role,
    has_password: row.passwordHash !== null,
    allow_anonymous: row.allowAnonymous,
    expires_at: row.expiresAt?.toISOString(),
    max_uses: row.maxUses ?? undefined,
    use_count: row.useCount,
    revoked_at: row.revokedAt?.toISOString(),
    created_by: row.createdBy,
    created_at: row.createdAt.toISOString(),
  });
}

/** Never carries the key or its hash. */
export function toApiKey(row: typeof apiKeys.$inferSelect): ApiKey {
  return compact({
    id: row.id,
    workspace_id: row.workspaceId,
    user_id: row.userId,
    name: row.name,
    prefix: row.prefix,
    scopes: row.scopes as ApiScope[],
    last_used_at: row.lastUsedAt?.toISOString(),
    expires_at: row.expiresAt?.toISOString(),
    revoked_at: row.revokedAt?.toISOString(),
    created_at: row.createdAt.toISOString(),
  });
}

/** Never carries the secret or its hash. */
export function toWebhook(row: typeof webhooks.$inferSelect): Webhook {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    url: row.url,
    events: row.events as WebhookEventType[],
    active: row.active,
    failure_count: row.failureCount,
    created_at: row.createdAt.toISOString(),
  };
}

export function toWebhookDelivery(row: typeof webhookDeliveries.$inferSelect): WebhookDelivery {
  return compact({
    id: row.id,
    webhook_id: row.webhookId,
    event_type: row.eventType as WebhookEventType,
    status: row.status,
    attempts: row.attempts,
    next_attempt_at: row.nextAttemptAt?.toISOString(),
    response_code: row.responseCode ?? undefined,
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
