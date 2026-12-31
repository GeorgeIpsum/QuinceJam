import { z } from "zod";
import type { RoomMode, TicketRole } from "./constants";
import { WEBHOOK_EVENT_TYPES } from "./webhooks";

/** Listed with the DTOs in the contract; its component name is `Error`. */
export { type ErrorBody, ErrorBodySchema } from "./errors";

// Public JSON is snake_case and never contains null: an unset value is omitted.

const id = z.uuid();
const timestamp = z.iso.datetime();
const count = z.number().int().nonnegative();
const label = z.string().min(1).max(200);
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);

const workspaceRole = z.enum(["owner", "admin", "member"]);
const boardRole = z.enum([
  "owner",
  "editor",
  "commenter",
  "viewer",
] as const satisfies readonly TicketRole[]);
const shareLinkRole = boardRole.exclude(["owner"]);
const aclPrincipalType = z.enum(["user", "workspace"]);
const boardVisibility = z.enum(["private", "workspace", "link"]);
const boardRoomMode = z.enum(["hosted", "e2e"] as const satisfies readonly RoomMode[]);
const ticketMode = z.enum([
  "hosted",
  "e2e",
  "ephemeral",
  "peer",
] as const satisfies readonly RoomMode[]);
const guestRoomMode = z.enum(["peer", "ephemeral"] as const satisfies readonly RoomMode[]);
const webhookEventType = z.enum(WEBHOOK_EVENT_TYPES);
const runtime = z.enum(["cloudflare", "selfhost"]);

export const ApiScopeSchema = z.enum(["boards:read", "boards:write", "workspace:admin", "mcp"]);
export type ApiScope = z.infer<typeof ApiScopeSchema>;

// Query strings

export const ListQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type ListQuery = z.infer<typeof ListQuerySchema>;

export const BoardListQuerySchema = ListQuerySchema.extend({ workspace_id: id.optional() });
export type BoardListQuery = z.infer<typeof BoardListQuerySchema>;

export const WorkspaceQuerySchema = z.object({ workspace_id: id.optional() });
export type WorkspaceQuery = z.infer<typeof WorkspaceQuerySchema>;

// Service

export const HealthzSchema = z
  .object({
    version: z.string(),
    runtime,
    checks: z.record(z.string(), z.enum(["ok", "fail", "skip"])),
  })
  .meta({ id: "Healthz" });
export type Healthz = z.infer<typeof HealthzSchema>;

export const CapabilitiesSchema = z
  .object({
    runtime,
    version: z.string(),
    api_url: z.url(),
    rt_url: z.url(),
    ai: z.object({ enabled: z.boolean(), driver: z.string() }),
    auth: z.object({
      email_password: z.boolean(),
      email_otp: z.boolean(),
      magic_link: z.boolean(),
      passkey: z.boolean(),
      anonymous: z.boolean(),
      google: z.boolean(),
      github: z.boolean(),
    }),
    messenger: z.object({ driver: z.string() }),
    realtime: z.object({
      protocol_version: count,
      codecs: z.array(z.string()),
      modes: z.array(z.string()),
    }),
  })
  .meta({ id: "Capabilities" });
export type Capabilities = z.infer<typeof CapabilitiesSchema>;

// Workspaces

export const WorkspaceSchema = z
  .object({
    id,
    name: label,
    slug,
    logo: z.string().optional(),
    role: workspaceRole, // the caller's
    plan_id: z.string(),
    created_at: timestamp,
  })
  .meta({ id: "Workspace" });
export type Workspace = z.infer<typeof WorkspaceSchema>;

export const WorkspaceListSchema = z
  .object({ items: z.array(WorkspaceSchema) })
  .meta({ id: "WorkspaceList" });
export type WorkspaceList = z.infer<typeof WorkspaceListSchema>;

export const CreateWorkspaceRequestSchema = z
  .object({ name: label, slug: slug.optional() })
  .meta({ id: "CreateWorkspaceRequest" });
export type CreateWorkspaceRequest = z.infer<typeof CreateWorkspaceRequestSchema>;

export const UpdateWorkspaceRequestSchema = z
  .object({ name: label.optional(), slug: slug.optional(), logo: z.string().optional() })
  .meta({ id: "UpdateWorkspaceRequest" });
export type UpdateWorkspaceRequest = z.infer<typeof UpdateWorkspaceRequestSchema>;

export const MemberSchema = z
  .object({
    id,
    user_id: id,
    name: z.string(), // empty for a user who signed up by email code
    email: z.string(),
    role: workspaceRole,
    created_at: timestamp,
  })
  .meta({ id: "Member" });
export type Member = z.infer<typeof MemberSchema>;

export const MemberListSchema = z
  .object({ items: z.array(MemberSchema) })
  .meta({ id: "MemberList" });
export type MemberList = z.infer<typeof MemberListSchema>;

export const MeSchema = z
  .object({
    user: z.object({
      id,
      name: z.string(), // empty for a user who signed up by email code
      email: z.string(),
      email_verified: z.boolean(),
      image: z.string().optional(),
      is_anonymous: z.boolean(),
      handle: z.string().optional(),
    }),
    principal: z.object({
      type: z.enum(["user", "api_key", "share_link"]),
      workspace_id: id.optional(),
      scopes: z.array(ApiScopeSchema),
    }),
    workspaces: z.array(WorkspaceSchema),
  })
  .meta({ id: "Me" });
export type Me = z.infer<typeof MeSchema>;

/** An unlimited feature has no `limit` and no `remaining`. */
export const EntitlementDtoSchema = z
  .object({
    kind: z.enum(["limit", "flag", "enum"]),
    limit: count.optional(),
    used: count,
    remaining: count.optional(),
    enabled: z.boolean(),
    value: z.union([z.string(), z.array(z.string())]).optional(),
    source: z.enum(["plan", "override"]),
  })
  .meta({ id: "EntitlementDto" });
export type EntitlementDto = z.infer<typeof EntitlementDtoSchema>;

export const EntitlementsResponseSchema = z
  .object({ plan_id: z.string(), entitlements: z.record(z.string(), EntitlementDtoSchema) })
  .meta({ id: "EntitlementsResponse" });
export type EntitlementsResponse = z.infer<typeof EntitlementsResponseSchema>;

// Boards

export const BoardSchema = z
  .object({
    id,
    workspace_id: id,
    title: label,
    slug,
    visibility: boardVisibility,
    room_mode: boardRoomMode,
    doc_codec: z.string(),
    doc_schema_version: count,
    snapshot_seq: count,
    size_bytes: count,
    created_by: id,
    last_edited_at: timestamp.optional(),
    archived_at: timestamp.optional(),
    created_at: timestamp,
    updated_at: timestamp,
  })
  .meta({ id: "Board" });
export type Board = z.infer<typeof BoardSchema>;

export const BoardListSchema = z
  .object({ items: z.array(BoardSchema), next_cursor: z.string().optional() })
  .meta({ id: "BoardList" });
export type BoardList = z.infer<typeof BoardListSchema>;

export const CreateBoardRequestSchema = z
  .object({
    workspace_id: id.optional(),
    title: label,
    visibility: boardVisibility.default("private"),
  })
  .meta({ id: "CreateBoardRequest" });
export type CreateBoardRequest = z.infer<typeof CreateBoardRequestSchema>;

export const UpdateBoardRequestSchema = z
  .object({
    title: label.optional(),
    visibility: boardVisibility.optional(),
    archived: z.boolean().optional(),
  })
  .meta({ id: "UpdateBoardRequest" });
export type UpdateBoardRequest = z.infer<typeof UpdateBoardRequestSchema>;

export const AclEntrySchema = z
  .object({
    board_id: id,
    principal_type: aclPrincipalType,
    principal_id: id,
    role: boardRole,
    granted_by: id,
    created_at: timestamp,
  })
  .meta({ id: "AclEntry" });
export type AclEntry = z.infer<typeof AclEntrySchema>;

export const AclListSchema = z.object({ items: z.array(AclEntrySchema) }).meta({ id: "AclList" });
export type AclList = z.infer<typeof AclListSchema>;

export const PutAclRequestSchema = z
  .object({ principal_type: aclPrincipalType, principal_id: id, role: boardRole })
  .meta({ id: "PutAclRequest" });
export type PutAclRequest = z.infer<typeof PutAclRequestSchema>;

// Share links

export const ShareLinkSchema = z
  .object({
    id,
    board_id: id,
    role: shareLinkRole,
    has_password: z.boolean(),
    allow_anonymous: z.boolean(),
    expires_at: timestamp.optional(),
    max_uses: z.number().int().min(1).optional(),
    use_count: count,
    revoked_at: timestamp.optional(),
    created_by: id,
    created_at: timestamp,
  })
  .meta({ id: "ShareLink" });
export type ShareLink = z.infer<typeof ShareLinkSchema>;

export const ShareLinkListSchema = z
  .object({ items: z.array(ShareLinkSchema) })
  .meta({ id: "ShareLinkList" });
export type ShareLinkList = z.infer<typeof ShareLinkListSchema>;

export const CreateShareLinkRequestSchema = z
  .object({
    role: shareLinkRole,
    password: z.string().min(8).max(128).optional(),
    allow_anonymous: z.boolean().default(false),
    expires_at: timestamp.optional(),
    max_uses: z.number().int().min(1).optional(),
  })
  .meta({ id: "CreateShareLinkRequest" });
export type CreateShareLinkRequest = z.infer<typeof CreateShareLinkRequestSchema>;

/** The only response that carries the token. */
export const ShareLinkCreatedSchema = ShareLinkSchema.extend({
  token: z.string(),
  url: z.url(),
}).meta({ id: "ShareLinkCreated" });
export type ShareLinkCreated = z.infer<typeof ShareLinkCreatedSchema>;

export const ShareLinkInfoSchema = z
  .object({
    board_id: id,
    board_title: label,
    role: shareLinkRole,
    requires_password: z.boolean(),
    allow_anonymous: z.boolean(),
  })
  .meta({ id: "ShareLinkInfo" });
export type ShareLinkInfo = z.infer<typeof ShareLinkInfoSchema>;

// Tickets and TURN

export const TicketRequestSchema = z.object({ cid: id.optional() }).meta({ id: "TicketRequest" });
export type TicketRequest = z.infer<typeof TicketRequestSchema>;

export const RoomTicketRequestSchema = z
  .object({
    mode: guestRoomMode,
    host: z.boolean(),
    workspace_id: id.optional(),
    cid: id.optional(),
  })
  .refine((body) => !body.host || body.workspace_id !== undefined, {
    path: ["workspace_id"],
    message: "workspace_id is required when host is true",
  })
  .meta({ id: "RoomTicketRequest" });
export type RoomTicketRequest = z.infer<typeof RoomTicketRequestSchema>;

export const TicketSchema = z
  .object({
    ticket: z.string(),
    expires_at: timestamp,
    ws_url: z.url(),
    board_id: id, // the room id for a room ticket
    workspace_id: id,
    role: boardRole,
    mode: ticketMode,
    cid: id,
  })
  .meta({ id: "Ticket" });
export type Ticket = z.infer<typeof TicketSchema>;

export const IceServerSchema = z
  .object({
    urls: z.array(z.string()),
    username: z.string().optional(),
    credential: z.string().optional(),
  })
  .meta({ id: "IceServer" });
export type IceServer = z.infer<typeof IceServerSchema>;

export const TurnCredentialsSchema = z
  .object({ ice_servers: z.array(IceServerSchema), ttl: count })
  .meta({ id: "TurnCredentials" });
export type TurnCredentials = z.infer<typeof TurnCredentialsSchema>;

// API keys

export const ApiKeySchema = z
  .object({
    id,
    workspace_id: id,
    user_id: id,
    name: label,
    prefix: z.string(),
    scopes: z.array(ApiScopeSchema),
    last_used_at: timestamp.optional(),
    expires_at: timestamp.optional(),
    revoked_at: timestamp.optional(),
    created_at: timestamp,
  })
  .meta({ id: "ApiKey" });
export type ApiKey = z.infer<typeof ApiKeySchema>;

export const ApiKeyListSchema = z
  .object({ items: z.array(ApiKeySchema) })
  .meta({ id: "ApiKeyList" });
export type ApiKeyList = z.infer<typeof ApiKeyListSchema>;

export const CreateApiKeyRequestSchema = z
  .object({
    workspace_id: id.optional(),
    name: label,
    scopes: z.array(ApiScopeSchema),
    expires_at: timestamp.optional(),
    mode: z.enum(["live", "test"]).default("live"),
  })
  .meta({ id: "CreateApiKeyRequest" });
export type CreateApiKeyRequest = z.infer<typeof CreateApiKeyRequestSchema>;

/** The only response that carries the key. */
export const ApiKeyCreatedSchema = ApiKeySchema.extend({ key: z.string() }).meta({
  id: "ApiKeyCreated",
});
export type ApiKeyCreated = z.infer<typeof ApiKeyCreatedSchema>;

// Webhooks

export const WebhookSchema = z
  .object({
    id,
    workspace_id: id,
    url: z.url(),
    events: z.array(webhookEventType),
    active: z.boolean(),
    failure_count: count,
    created_at: timestamp,
  })
  .meta({ id: "Webhook" });
export type Webhook = z.infer<typeof WebhookSchema>;

export const WebhookListSchema = z
  .object({ items: z.array(WebhookSchema) })
  .meta({ id: "WebhookList" });
export type WebhookList = z.infer<typeof WebhookListSchema>;

/** Whether `url` may be http or point at a private host depends on the environment, so the route checks that. */
export const CreateWebhookRequestSchema = z
  .object({
    workspace_id: id.optional(),
    url: z.url(),
    events: z.array(webhookEventType).min(1),
  })
  .meta({ id: "CreateWebhookRequest" });
export type CreateWebhookRequest = z.infer<typeof CreateWebhookRequestSchema>;

export const UpdateWebhookRequestSchema = z
  .object({
    url: z.url().optional(),
    events: z.array(webhookEventType).min(1).optional(),
    active: z.boolean().optional(), // true also resets failure_count
  })
  .meta({ id: "UpdateWebhookRequest" });
export type UpdateWebhookRequest = z.infer<typeof UpdateWebhookRequestSchema>;

/** The only response that carries the signing secret. */
export const WebhookCreatedSchema = WebhookSchema.extend({ secret: z.string() }).meta({
  id: "WebhookCreated",
});
export type WebhookCreated = z.infer<typeof WebhookCreatedSchema>;

export const WebhookDeliverySchema = z
  .object({
    id,
    webhook_id: id,
    event_type: webhookEventType,
    status: z.enum(["pending", "ok", "failed", "dead"]),
    attempts: count,
    next_attempt_at: timestamp.optional(),
    response_code: z.number().int().optional(),
    created_at: timestamp,
  })
  .meta({ id: "WebhookDelivery" });
export type WebhookDelivery = z.infer<typeof WebhookDeliverySchema>;

export const WebhookDeliveryListSchema = z
  .object({ items: z.array(WebhookDeliverySchema), next_cursor: z.string().optional() })
  .meta({ id: "WebhookDeliveryList" });
export type WebhookDeliveryList = z.infer<typeof WebhookDeliveryListSchema>;

// Admin: the snake_case forms of BoardRoomStats and WorkspaceMeterStats

export const BoardStatsSchema = z
  .object({
    board_id: id.optional(), // absent until the room has seen its first ticket
    workspace_id: id.optional(),
    sockets: count,
    editors: count,
    pending_bytes: count,
    size_bytes: count,
    snapshot_seq: count,
    snapshot_key: z.string().optional(),
    update_rows: count,
    db_bytes: count,
    engine_loaded: z.boolean(),
  })
  .meta({ id: "BoardStats" });
export type BoardStats = z.infer<typeof BoardStatsSchema>;

export const MeterStatsSchema = z
  .object({
    workspace_id: id.optional(),
    plan_id: z.string().optional(),
    counters: z.array(
      z.object({
        feature_key: z.string(),
        period_start: z.string(), // a UTC date such as 2026-12-01
        qty: count,
        dirty: z.boolean(),
      }),
    ),
    entitlements_fetched_at: count.optional(), // epoch milliseconds, as in WorkspaceMeterStats
    alarm_at: count.optional(),
  })
  .meta({ id: "MeterStats" });
export type MeterStats = z.infer<typeof MeterStatsSchema>;
