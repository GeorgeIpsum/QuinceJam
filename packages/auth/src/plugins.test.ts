import { createECDH } from "node:crypto";
import {
  boardAcl,
  boards,
  boardVersions,
  member,
  passkey,
  recordUsage,
  shareLinks,
  usageEvents,
  user,
} from "@quincejam/db";
import { makeBoard, makeShareLink, makeUser, makeWorkspace } from "@quincejam/db/testing";
import { eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, expect, it, vi } from "vitest";
import { createQjAuthClient } from "./client";
import { createAuth } from "./index";
import { linkAnonymousUser } from "./link-anonymous";
import { passkeyOptions, resolvePasskeyUser } from "./passkey-user";
import { auth, close, cookiesOf, db, env, fresh, lastMail, otpSignIn, post } from "./test-setup";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterAll(close);

type Registration = { challenge: string; cookie: string };

async function startRegistration(query: string, session?: string): Promise<Registration> {
  const res = await auth.handler(
    new Request(`http://api.test/auth/passkey/generate-register-options${query}`, {
      headers: session ? { cookie: session } : {},
    }),
  );
  expect(res.status).toBe(200);
  const { challenge } = (await res.json()) as { challenge: string };
  return { challenge, cookie: [session, cookiesOf(res)].filter(Boolean).join("; ") };
}

/** Answers the challenge as a software authenticator with a new ES256 key and no attestation. */
async function finishRegistration(
  { challenge, cookie }: Registration,
  extra: { createSession?: boolean } = {},
): Promise<Response> {
  const point = createECDH("prime256v1").generateKeys(); // 04 | x | y
  const id = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
  const hex = (value: string) => Buffer.from(value, "hex");
  const authData = Buffer.concat([
    Buffer.from(await crypto.subtle.digest("SHA-256", Buffer.from("web.test"))),
    hex("4500000000"), // flags: user present, user verified, credential included; counter 0
    Buffer.alloc(16), // aaguid
    hex("0020"), // credential id length
    id,
    hex("a5010203262001215820"), // COSE key {1: 2, 3: -7, -1: 1, -2: x, -3: y}
    point.subarray(1, 33),
    hex("225820"),
    point.subarray(33),
  ]);
  // CBOR {fmt: "none", attStmt: {}, authData}
  const attestationObject = Buffer.concat([
    hex("a3"),
    Buffer.from("cfmtdnonegattStmt"),
    hex("a0"),
    Buffer.from("hauthDataX"),
    Buffer.from([authData.length]),
    authData,
  ]);
  const clientData = { type: "webauthn.create", challenge, origin: "http://web.test" };
  const response = {
    id: id.toString("base64url"),
    rawId: id.toString("base64url"),
    type: "public-key",
    clientExtensionResults: {},
    response: {
      attestationObject: attestationObject.toString("base64url"),
      clientDataJSON: Buffer.from(JSON.stringify(clientData)).toString("base64url"),
      transports: ["internal"],
    },
  };
  return post(auth, "/passkey/verify-registration", { response, ...extra }, { cookie });
}

it("anonymous guests are real users who cannot create workspaces", async () => {
  const res = await post(auth, "/sign-in/anonymous", {});
  const { user: guest } = (await res.json()) as { user: { id: string } };
  expect((await db.select().from(user).where(eq(user.id, guest.id)))[0]?.isAnonymous).toBe(true);
  expect(await db.select().from(member).where(eq(member.userId, guest.id))).toEqual([]);
  const create = await post(
    auth,
    "/organization/create",
    { name: "X", slug: `x-${uuidv7()}` },
    { cookie: cookiesOf(res) },
  );
  expect(create.status).toBe(403);
});

it("linking re-points boards, ACL rows and usage to the real user", async () => {
  const email = fresh("link");
  const { user: real } = (await (await otpSignIn(auth, email)).json()) as { user: { id: string } };
  const anonRes = await post(auth, "/sign-in/anonymous", {});
  const { user: guest } = (await anonRes.json()) as { user: { id: string } };
  const owner = await makeUser(db);
  const ws = await makeWorkspace(db, { ownerId: owner.id });
  const b1 = await makeBoard(db, { workspaceId: ws.id, createdBy: guest.id });
  const b2 = await makeBoard(db, { workspaceId: ws.id, createdBy: owner.id });
  const b3 = await makeBoard(db, { workspaceId: ws.id, createdBy: owner.id });
  const acl = (
    boardId: string,
    principalId: string,
    role: "editor" | "viewer",
    grantedBy = owner.id,
  ) => ({ boardId, principalType: "user" as const, principalId, role, grantedBy });
  await db
    .insert(boardAcl)
    .values([
      acl(b1.id, guest.id, "editor"),
      acl(b2.id, guest.id, "editor"),
      acl(b2.id, real.id, "viewer"),
      acl(b3.id, guest.id, "viewer"),
      acl(b3.id, real.id, "editor"),
      acl(b1.id, owner.id, "viewer", guest.id),
    ]);
  const { row: link } = await makeShareLink(db, { boardId: b1.id, createdBy: guest.id });
  const versionId = uuidv7();
  await db.insert(boardVersions).values({
    id: versionId,
    boardId: b1.id,
    label: "v1",
    frontiers: [],
    snapshotKey: "snapshots/v1",
    authorId: guest.id,
  });
  const key = uuidv7();
  await recordUsage(db, {
    workspaceId: ws.id,
    featureKey: "board.session",
    qty: 1,
    idempotencyKey: key,
    userId: guest.id,
  });

  await otpSignIn(auth, email, { cookie: cookiesOf(anonRes) }); // sign in as the real user from the guest session

  expect((await db.select().from(boards).where(eq(boards.id, b1.id)))[0]?.createdBy).toBe(real.id);
  expect(await db.select().from(boardAcl).where(eq(boardAcl.principalId, guest.id))).toEqual([]);
  const roles = async () =>
    (await db.select().from(boardAcl).where(eq(boardAcl.principalId, real.id)))
      .map((r) => [r.boardId, r.role])
      .sort();
  const expected = [b1, b2, b3].map((b) => [b.id, "editor"]).sort(); // the higher role wins a conflict
  expect(await roles()).toEqual(expected);
  const granted = await db.select().from(boardAcl).where(eq(boardAcl.principalId, owner.id));
  expect(granted.map((r) => r.grantedBy)).toEqual([real.id]);
  const links = await db.select().from(shareLinks).where(eq(shareLinks.id, link.id));
  expect(links[0]?.createdBy).toBe(real.id);
  const versions = await db.select().from(boardVersions).where(eq(boardVersions.id, versionId));
  expect(versions[0]?.authorId).toBe(real.id);
  const usage = await db.select().from(usageEvents).where(eq(usageEvents.idempotencyKey, key));
  expect(usage[0]?.userId).toBe(real.id);
  expect(await db.select().from(user).where(eq(user.id, guest.id))).toEqual([]);

  await linkAnonymousUser(db, real.id, real.id); // the plugin also calls it when the user stays the same
  expect(await roles()).toEqual(expected);
});

it("invitations expire after 48 hours and go out as workspace-invite", async () => {
  const res = await otpSignIn(auth, fresh("inv"));
  const { user: inviter } = (await res.json()) as {
    user: { id: string; name: string; email: string };
  };
  const [m] = await db.select().from(member).where(eq(member.userId, inviter.id));
  const invitee = fresh("guest");
  const invited = await post(
    auth,
    "/organization/invite-member",
    { email: invitee, role: "member", organizationId: m?.workspaceId },
    { cookie: cookiesOf(res) },
  );
  const inv = (await invited.json()) as { id: string; expiresAt: string };
  expect(Math.abs(new Date(inv.expiresAt).getTime() - Date.now() - 172_800_000)).toBeLessThan(
    60_000,
  );
  expect(lastMail(invitee)).toEqual({
    template: "workspace-invite",
    channel: "email",
    to: invitee,
    idempotencyKey: `workspace-invite:${inv.id}`,
    tags: {
      url: `http://web.test/invite/${inv.id}`,
      workspace_name: "Personal",
      inviter_name: inviter.name || inviter.email,
    },
  });
});

it("social sign-in exists only with both the id and the secret", async () => {
  const providers = (extra: object) =>
    Object.keys(createAuth({ ...env, ...extra }, { db }).options.socialProviders ?? {});
  expect([providers({}), providers({ GOOGLE_CLIENT_ID: "id" })]).toEqual([[], []]);
  const both = {
    GOOGLE_CLIENT_ID: "id",
    GOOGLE_CLIENT_SECRET: "s",
    GITHUB_CLIENT_ID: "id",
    GITHUB_CLIENT_SECRET: "s",
  };
  expect(providers(both)).toEqual(["google", "github"]);
  const res = await post(createAuth({ ...env, ...both }, { db }), "/sign-in/social", {
    provider: "google",
    callbackURL: "http://web.test/",
  });
  expect(((await res.json()) as { url: string }).url).toMatch(/^https:\/\/accounts\.google\.com\//);
});

it("a passkey can be the first credential, and a used handle cannot add a second one", async () => {
  expect(passkeyOptions(env, db)).toMatchObject({
    rpID: "web.test",
    rpName: "QuinceJam",
    origin: "http://web.test",
    registration: { requireSession: false },
  });
  const handle = crypto.randomUUID();
  // Overlapping and repeated options calls (a cancelled ceremony retried) resolve the same user.
  const [first, overlapping] = await Promise.all([
    resolvePasskeyUser(db, handle),
    resolvePasskeyUser(db, handle),
  ]);
  expect(overlapping).toEqual(first);
  expect(await resolvePasskeyUser(db, handle)).toEqual(first);
  const [row] = await db.select().from(user).where(eq(user.id, first.id));
  expect(row).toMatchObject({
    id: expect.stringMatching(UUID_V7),
    email: `pk-${handle}@passkey.invalid`,
    emailVerified: true,
    isAnonymous: false,
  });
  expect(await db.select().from(member).where(eq(member.userId, first.id))).toHaveLength(1);
  await db.insert(passkey).values({
    id: uuidv7(),
    userId: first.id,
    publicKey: "pk",
    credentialID: uuidv7(),
    counter: 0,
    deviceType: "singleDevice",
    backedUp: false,
    createdAt: new Date(),
  });
  for (const bad of [handle, null, undefined, "", "someone@example.test"]) {
    await expect(resolvePasskeyUser(db, bad)).rejects.toThrow();
  }
});

it("a handle's pending challenge cannot add a passkey once the user has one", async () => {
  const handle = crypto.randomUUID();
  const victim = await startRegistration(`?context=${handle}`);
  const attacker = await startRegistration(`?context=${handle}`); // before the first passkey is saved

  const saved = await finishRegistration(victim, { createSession: true });
  expect(saved.status).toBe(200);
  const { user: owner } = (await saved.json()) as { user: { id: string } };
  const passkeys = () => db.select().from(passkey).where(eq(passkey.userId, owner.id));
  expect(await passkeys()).toHaveLength(1);

  expect((await finishRegistration(attacker)).status).toBe(400);
  expect(await passkeys()).toHaveLength(1);

  // The signed-in owner can still add another one.
  const cookie = cookiesOf(saved);
  const second = await startRegistration("", cookie);
  expect((await finishRegistration(second)).status).toBe(200);
  expect(await passkeys()).toHaveLength(2);
});

it("the browser client targets <api>/auth", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(null));
  await createQjAuthClient("http://api.test").getSession();
  expect(String(fetchSpy.mock.calls[0]?.[0])).toMatch(/^http:\/\/api\.test\/auth\/get-session/);
  fetchSpy.mockRestore();
});
