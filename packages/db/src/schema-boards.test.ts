import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { sha256Hex } from "./hash";
import { boardAcl } from "./index";
import { describeTable, expectPgError, useTestDb } from "./test-helpers";
import { makeBoard, makeShareLink, makeUser, makeWorkspace } from "./testing";

const db = useTestDb();
const T = "timestamptz";
const indexDef = async (name: string) =>
  (await db().execute(sql`select pg_get_indexdef(${name}::regclass) as d`))[0]?.d;
const tenant = async () => {
  const owner = await makeUser(db());
  const ws = await makeWorkspace(db(), { ownerId: owner.id });
  return { owner, ws, board: await makeBoard(db(), { workspaceId: ws.id, createdBy: owner.id }) };
};

test("columns", async () => {
  expect(await describeTable(db(), "boards")).toEqual({
    id: "uuid",
    workspace_id: "uuid",
    title: "text",
    slug: "text",
    created_by: "uuid",
    visibility: "board_visibility",
    room_mode: "room_mode",
    doc_codec: "text",
    doc_schema_version: "integer",
    snapshot_key: "text?",
    snapshot_seq: "bigint",
    doc_frontiers: "jsonb?",
    size_bytes: "bigint",
    thumbnail_key: "text?",
    last_edited_at: `${T}?`,
    archived_at: `${T}?`,
    deleted_at: `${T}?`,
    created_at: T,
    updated_at: T,
  });
  expect(await describeTable(db(), "board_acl")).toEqual({
    board_id: "uuid",
    principal_type: "acl_principal_type",
    principal_id: "uuid",
    role: "board_role",
    granted_by: "uuid",
    created_at: T,
  });
  expect(await describeTable(db(), "share_links")).toEqual({
    id: "uuid",
    board_id: "uuid",
    token_hash: "text",
    role: "share_link_role",
    password_hash: "text?",
    allow_anonymous: "boolean",
    expires_at: `${T}?`,
    max_uses: "integer?",
    use_count: "integer",
    created_by: "uuid",
    revoked_at: `${T}?`,
    created_at: T,
  });
  expect(await describeTable(db(), "board_versions")).toEqual({
    id: "uuid",
    board_id: "uuid",
    label: "text",
    message: "text?",
    frontiers: "jsonb",
    snapshot_key: "text",
    author_id: "uuid",
    parent_version_id: "uuid?",
    created_at: T,
  });
});

test("board defaults", async () => {
  const { board } = await tenant();
  expect(board).toMatchObject({
    visibility: "private",
    roomMode: "hosted",
    docCodec: "loro-v1",
    docSchemaVersion: 0,
    snapshotKey: null,
    snapshotSeq: 0,
    docFrontiers: null,
    sizeBytes: 0,
    thumbnailKey: null,
    lastEditedAt: null,
    archivedAt: null,
    deletedAt: null,
  });
  expect(board.createdAt).toBeInstanceOf(Date);
});

test("boards.room_mode accepts hosted and e2e only", async () => {
  const { owner, ws } = await tenant();
  expect(
    (await makeBoard(db(), { workspaceId: ws.id, createdBy: owner.id, roomMode: "e2e" })).roomMode,
  ).toBe("e2e");
  await expectPgError(
    makeBoard(db(), { workspaceId: ws.id, createdBy: owner.id, roomMode: "peer" as never }),
    "22P02",
  );
});

test("indexes match a plain ORDER BY ... DESC", async () => {
  expect(await indexDef("boards_workspace_updated_idx")).toBe(
    "CREATE INDEX boards_workspace_updated_idx ON public.boards USING btree (workspace_id, updated_at DESC)",
  );
  expect(await indexDef("board_versions_board_created_idx")).toBe(
    "CREATE INDEX board_versions_board_created_idx ON public.board_versions USING btree (board_id, created_at DESC)",
  );
});

test("board_acl primary key is (board_id, principal_type, principal_id)", async () => {
  const { owner, board } = await tenant();
  const row = {
    boardId: board.id,
    principalType: "user",
    principalId: owner.id,
    role: "owner",
    grantedBy: owner.id,
  } as const;
  await db().insert(boardAcl).values(row);
  await expectPgError(
    db()
      .insert(boardAcl)
      .values({ ...row, role: "viewer" }),
    "23505",
  );
  await db()
    .insert(boardAcl)
    .values({ ...row, principalType: "workspace" });
});

test("share links: 32-byte base64url token stored as SHA-256 hex, unique hash, defaults", async () => {
  const { owner, board } = await tenant();
  const { row, token } = await makeShareLink(db(), { boardId: board.id, createdBy: owner.id });
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(row.tokenHash).toBe(await sha256Hex(token));
  expect(row).toMatchObject({
    role: "viewer",
    allowAnonymous: false,
    useCount: 0,
    passwordHash: null,
    expiresAt: null,
    maxUses: null,
    revokedAt: null,
  });
  await expectPgError(
    makeShareLink(db(), { boardId: board.id, createdBy: owner.id, tokenHash: row.tokenHash }),
    "23505",
  );
});

test("row-level security is on with one policy per table for app_user", async () => {
  const [row] = await db().execute(sql`
    select string_agg(tablename || ':' || policyname || ':' || cmd || ':' || array_to_string(roles, '+'), ',' order by tablename) as p
    from pg_policies where tablename in ('boards', 'board_acl', 'share_links', 'board_versions')`);
  expect(row?.p).toBe(
    ["board_acl", "board_versions", "boards", "share_links"]
      .map((t) => `${t}:${t}_workspace_isolation:ALL:app_user`)
      .join(","),
  );
});
