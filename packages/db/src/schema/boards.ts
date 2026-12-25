import {
  type AnyPgColumn,
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { user, workspace } from "./auth";
import { createdAt, tstz, updatedAt } from "./columns";
import { aclPrincipalType, boardRole, boardVisibility, roomMode, shareLinkRole } from "./enums";
import { boardChildPolicy, workspacePolicy } from "./policies";

/** Loro document frontiers: the last operation seen from each peer. */
type Frontiers = { peer: string; counter: number }[];

// Descending index columns use `.desc().nullsFirst()`, Postgres's default for DESC. With `.desc()`
// alone drizzle-kit emits NULLS LAST, which a plain `ORDER BY x DESC` cannot use.

export const boards = pgTable(
  "boards",
  {
    id: uuid("id").primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    slug: text("slug").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => user.id),
    visibility: boardVisibility("visibility").notNull().default("private"),
    roomMode: roomMode("room_mode").notNull().default("hosted"),
    docCodec: text("doc_codec").notNull().default("loro-v1"),
    docSchemaVersion: integer("doc_schema_version").notNull().default(0),
    snapshotKey: text("snapshot_key"),
    snapshotSeq: bigint("snapshot_seq", { mode: "number" }).notNull().default(0),
    docFrontiers: jsonb("doc_frontiers").$type<Frontiers>(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
    thumbnailKey: text("thumbnail_key"),
    lastEditedAt: tstz("last_edited_at"),
    archivedAt: tstz("archived_at"),
    deletedAt: tstz("deleted_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("boards_workspace_updated_idx").on(t.workspaceId, t.updatedAt.desc().nullsFirst()),
    workspacePolicy("boards", t.workspaceId),
  ],
);

export const boardAcl = pgTable(
  "board_acl",
  {
    boardId: uuid("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    principalType: aclPrincipalType("principal_type").notNull(),
    /** A user id or a workspace id, depending on `principalType`, so it has no foreign key. */
    principalId: uuid("principal_id").notNull(),
    role: boardRole("role").notNull(),
    grantedBy: uuid("granted_by")
      .notNull()
      .references(() => user.id),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.boardId, t.principalType, t.principalId] }),
    index("board_acl_principal_idx").on(t.principalType, t.principalId),
    boardChildPolicy("board_acl", t.boardId),
  ],
);

export const shareLinks = pgTable(
  "share_links",
  {
    id: uuid("id").primaryKey(),
    boardId: uuid("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    role: shareLinkRole("role").notNull(),
    passwordHash: text("password_hash"),
    allowAnonymous: boolean("allow_anonymous").notNull().default(false),
    expiresAt: tstz("expires_at"),
    maxUses: integer("max_uses"),
    useCount: integer("use_count").notNull().default(0),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => user.id),
    revokedAt: tstz("revoked_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("share_links_board_id_idx").on(t.boardId),
    boardChildPolicy("share_links", t.boardId),
  ],
);

export const boardVersions = pgTable(
  "board_versions",
  {
    id: uuid("id").primaryKey(),
    boardId: uuid("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    message: text("message"),
    frontiers: jsonb("frontiers").$type<Frontiers>().notNull(),
    snapshotKey: text("snapshot_key").notNull(),
    authorId: uuid("author_id")
      .notNull()
      .references(() => user.id),
    parentVersionId: uuid("parent_version_id").references((): AnyPgColumn => boardVersions.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
  },
  (t) => [
    index("board_versions_board_created_idx").on(t.boardId, t.createdAt.desc().nullsFirst()),
    boardChildPolicy("board_versions", t.boardId),
  ],
);
