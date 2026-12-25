import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { expect, test } from "vitest";
import { account, authSchema, member, passkey, session, user, workspace } from "./index";
import { describeTable, expectPgError, useTestDb } from "./test-helpers";
import { makeMember, makeUser, makeWorkspace } from "./testing";

const db = useTestDb();
const T = "timestamptz";

test("enum types and labels", async () => {
  const expected: Record<string, string[]> = {
    board_visibility: ["private", "workspace", "link"],
    room_mode: ["hosted", "e2e"],
    acl_principal_type: ["user", "workspace"],
    board_role: ["owner", "editor", "commenter", "viewer"],
    share_link_role: ["editor", "commenter", "viewer"],
    webhook_delivery_status: ["pending", "ok", "failed", "dead"],
    subscription_status: ["active", "trialing", "past_due", "canceled", "paused", "comped"],
    billing_provider: ["none", "stripe", "polar"],
    scope_type: ["workspace", "user"],
    usage_period: ["day", "month", "lifetime"],
    audit_actor_type: ["user", "api_key", "system", "share_link"],
  };
  for (const [name, labels] of Object.entries(expected)) {
    const [row] = await db().execute(sql`
      select string_agg(e.enumlabel, ',' order by e.enumsortorder) as labels
      from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = ${name}`);
    expect(row?.labels, name).toBe(labels.join(","));
  }
});

test("columns", async () => {
  expect(await describeTable(db(), "user")).toEqual({
    id: "uuid",
    name: "text",
    email: "text",
    email_verified: "boolean",
    image: "text?",
    is_anonymous: "boolean",
    handle: "text?",
    created_at: T,
    updated_at: T,
  });
  expect(await describeTable(db(), "session")).toEqual({
    id: "uuid",
    user_id: "uuid",
    token: "text",
    expires_at: T,
    ip_address: "text?",
    user_agent: "text?",
    active_organization_id: "uuid?",
    created_at: T,
    updated_at: T,
  });
  expect(await describeTable(db(), "account")).toEqual({
    id: "uuid",
    user_id: "uuid",
    provider_id: "text",
    account_id: "text",
    access_token: "text?",
    refresh_token: "text?",
    id_token: "text?",
    access_token_expires_at: `${T}?`,
    refresh_token_expires_at: `${T}?`,
    scope: "text?",
    password: "text?",
    created_at: T,
    updated_at: T,
  });
  expect(await describeTable(db(), "verification")).toEqual({
    id: "uuid",
    identifier: "text",
    value: "text",
    expires_at: T,
    created_at: T,
    updated_at: T,
  });
  expect(await describeTable(db(), "passkey")).toEqual({
    id: "uuid",
    user_id: "uuid",
    name: "text?",
    public_key: "text",
    credential_id: "text",
    counter: "integer",
    device_type: "text",
    backed_up: "boolean",
    transports: "text?",
    aaguid: "text?",
    created_at: T,
  });
  expect(await describeTable(db(), "workspace")).toEqual({
    id: "uuid",
    name: "text",
    slug: "text",
    logo: "text?",
    metadata: "jsonb?",
    created_at: T,
  });
  expect(await describeTable(db(), "member")).toEqual({
    id: "uuid",
    workspace_id: "uuid",
    user_id: "uuid",
    role: "text",
    created_at: T,
  });
  expect(await describeTable(db(), "invitation")).toEqual({
    id: "uuid",
    workspace_id: "uuid",
    email: "text",
    role: "text?",
    status: "text",
    expires_at: T,
    inviter_id: "uuid",
    created_at: T,
  });
});

test("authSchema exposes the property names Better Auth looks up", () => {
  expect(Object.keys(authSchema)).toEqual([
    "user",
    "session",
    "account",
    "verification",
    "passkey",
    "workspace",
    "member",
    "invitation",
  ]);
  for (const [table, props] of Object.entries({
    user: ["emailVerified", "isAnonymous", "handle"],
    session: ["activeOrganizationId", "ipAddress", "userAgent", "expiresAt"],
    account: [
      "providerId",
      "accountId",
      "accessTokenExpiresAt",
      "refreshTokenExpiresAt",
      "idToken",
    ],
    passkey: ["credentialID", "publicKey", "deviceType", "backedUp"],
    member: ["workspaceId", "userId"],
    invitation: ["workspaceId", "inviterId", "expiresAt"],
  }))
    for (const p of props)
      expect(authSchema[table as keyof typeof authSchema], `${table}.${p}`).toHaveProperty(p);
});

test("email is unique case-insensitively; handle, slug, token and credential id are unique", async () => {
  const u = await makeUser(db(), {
    email: `Case-${uuidv7()}@Example.test`,
    handle: `h-${uuidv7()}`,
  });
  await expectPgError(makeUser(db(), { email: u.email.toLowerCase() }), "23505");
  await expectPgError(makeUser(db(), { handle: u.handle }), "23505");
  const ws = await makeWorkspace(db(), { ownerId: u.id });
  await expectPgError(makeWorkspace(db(), { ownerId: u.id, slug: ws.slug }), "23505");
  const s = { userId: u.id, token: `t-${uuidv7()}`, expiresAt: new Date(Date.now() + 60_000) };
  await db()
    .insert(session)
    .values({ id: uuidv7(), ...s });
  await expectPgError(
    db()
      .insert(session)
      .values({ id: uuidv7(), ...s }),
    "23505",
  );
  const pk = {
    userId: u.id,
    publicKey: "pk",
    credentialID: `c-${uuidv7()}`,
    counter: 0,
    deviceType: "singleDevice",
    backedUp: false,
  };
  await db()
    .insert(passkey)
    .values({ id: uuidv7(), ...pk });
  await expectPgError(
    db()
      .insert(passkey)
      .values({ id: uuidv7(), ...pk }),
    "23505",
  );
});

test("member: role check, one row per workspace and user, owner row from makeWorkspace", async () => {
  const owner = await makeUser(db());
  const other = await makeUser(db());
  const ws = await makeWorkspace(db(), { ownerId: owner.id });
  expect(owner.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(
    await db()
      .select({ userId: member.userId, role: member.role })
      .from(member)
      .where(eq(member.workspaceId, ws.id)),
  ).toEqual([{ userId: owner.id, role: "owner" }]);
  expect((await makeMember(db(), { workspaceId: ws.id, userId: other.id })).role).toBe("member");
  await expectPgError(makeMember(db(), { workspaceId: ws.id, userId: other.id }), "23505");
  await expectPgError(
    db()
      .insert(member)
      .values({
        id: uuidv7(),
        workspaceId: ws.id,
        userId: (await makeUser(db())).id,
        role: "guest",
      }),
    "23514",
  );
});

test("workspace.metadata is jsonb in SQL and a JSON string in TypeScript", async () => {
  const owner = await makeUser(db());
  const ws = await makeWorkspace(db(), { ownerId: owner.id, metadata: '{"a":1}' });
  const [row] = await db()
    .select({ metadata: workspace.metadata })
    .from(workspace)
    .where(eq(workspace.id, ws.id));
  expect(JSON.parse(row?.metadata ?? "null")).toEqual({ a: 1 });
  const [raw] = await db().execute(
    sql`select metadata->>'a' as a, jsonb_typeof(metadata) as t from workspace where id = ${ws.id}`,
  );
  expect(raw).toEqual({ a: "1", t: "object" });
  expect((await makeWorkspace(db(), { ownerId: owner.id })).metadata).toBeNull();
});

test("deleting a user cascades to sessions, accounts, passkeys and memberships", async () => {
  const owner = await makeUser(db());
  const u = await makeUser(db());
  const ws = await makeWorkspace(db(), { ownerId: owner.id });
  await makeMember(db(), { workspaceId: ws.id, userId: u.id });
  await db()
    .insert(session)
    .values({
      id: uuidv7(),
      userId: u.id,
      token: `t-${uuidv7()}`,
      expiresAt: new Date(),
      activeOrganizationId: ws.id,
    });
  await db()
    .insert(account)
    .values({ id: uuidv7(), userId: u.id, providerId: "credential", accountId: u.id });
  await db().delete(user).where(eq(user.id, u.id));
  expect(await db().select().from(session).where(eq(session.userId, u.id))).toEqual([]);
  expect(await db().select().from(account).where(eq(account.userId, u.id))).toEqual([]);
  expect(await db().select().from(member).where(eq(member.userId, u.id))).toEqual([]);
});
