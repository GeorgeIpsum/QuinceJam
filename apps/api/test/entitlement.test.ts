import { boardAcl } from "@quincejam/db";
import { makeBoard, makeMember, makeUser, makeWorkspace } from "@quincejam/db/testing";
import { resolveEntitlements } from "@quincejam/entitlements";
import { QjError } from "@quincejam/protocol/errors";
import { getFakeCalls, setFakeMeter } from "@quincejam/protocol/testing";
import { beforeEach, expect, it } from "vitest";
import { boardRole, workspaceRole } from "../src/lib/access";
import { audit } from "../src/lib/events";
import { requireAuth, requireEntitlement } from "../src/middleware";
import { probe, reset, sent, signIn, testDb, UUID_V7 } from "./helpers";

const send = probe((app) =>
  app
    .post("/limit", requireAuth(), requireEntitlement("webhooks.max"), async (c) => {
      if ((await c.req.json<{ fail?: boolean }>()).fail) throw new QjError("CONFLICT");
      return c.json({ ok: true }, 201);
    })
    .post("/flag", requireAuth(), requireEntitlement("sharelinks.password"), (c) =>
      c.json({ ok: true }),
    )
    .post("/audit", requireAuth(), async (c) => {
      await audit(c, {
        workspaceId: c.var.principal?.workspaceId ?? "",
        action: "board.create",
        targetType: "board",
        targetId: "b1",
      });
      return c.body(null, 204);
    }),
);
const post = (path: string, body: unknown, headers: Record<string, string>) =>
  send(path, { method: "POST", body, headers: { ...headers, "X-QJ-Request-Id": "req-1" } });
const deltas = () =>
  getFakeCalls()
    .filter((c) => c.method === "check")
    .map((c) => (c.args[0] as { delta: number }).delta);
beforeEach(() => reset());

it("denies past the limit with the standard 429 body", async () => {
  const u = await signIn();
  expect([
    (await post("/limit", {}, u.headers)).status,
    (await post("/limit", {}, u.headers)).status,
  ]).toEqual([201, 201]);
  const res = await post("/limit", {}, u.headers);
  expect([res.status, res.json]).toEqual([
    429,
    {
      code: "ENTITLEMENT_EXCEEDED",
      message: expect.any(String),
      feature_key: "webhooks.max",
      current: 2,
      limit: 2,
    },
  ]);
  expect(getFakeCalls().find((c) => c.method === "check")?.args[0]).toEqual({
    workspaceId: u.workspaceId,
    feature: "webhooks.max",
    delta: 1,
    userId: u.userId,
  });
});
it("gives the reservation back when the handler fails, and reserves nothing for a foreign workspace", async () => {
  const [u, other] = [await signIn(), await signIn()];
  expect((await post("/limit", { workspace_id: other.workspaceId }, u.headers)).status).toBe(404);
  expect(deltas()).toEqual([]);
  expect((await post("/limit", { fail: true }, u.headers)).status).toBe(409);
  expect(deltas()).toEqual([1, -1]);
  expect([
    (await post("/limit", {}, u.headers)).status,
    (await post("/limit", {}, u.headers)).status,
  ]).toEqual([201, 201]);
});
it("checks flags through the resolved entitlements", async () => {
  const u = await signIn();
  const denied = await post("/flag", {}, u.headers); // free plan: sharelinks.password is false
  expect([denied.status, denied.json.feature_key]).toEqual([429, "sharelinks.password"]);
  setFakeMeter({ entitlements: resolveEntitlements({ plan: { id: "pro", features: {} } }) });
  expect((await post("/flag", {}, u.headers)).status).toBe(200);
});
it("audit sends one audit.record with actor, ip, user agent and request id", async () => {
  const u = await signIn();
  await post("/audit", {}, u.headers);
  expect(sent.events).toEqual([
    {
      id: expect.stringMatching(UUID_V7),
      v: 1,
      ts: expect.any(Number),
      reqId: "req-1",
      type: "audit.record",
      workspaceId: u.workspaceId,
      actorType: "user",
      actorId: u.userId,
      action: "board.create",
      targetType: "board",
      targetId: "b1",
      ip: "203.0.113.9",
      userAgent: "vitest",
      createdAt: expect.any(Number),
    },
  ]);
});
it("board role is the highest of user ACL, workspace ACL, visibility and share link", async () => {
  const db = testDb();
  const [owner, mate, outsider] = [await makeUser(db), await makeUser(db), await makeUser(db)];
  const ws = await makeWorkspace(db, { ownerId: owner.id });
  await makeMember(db, { workspaceId: ws.id, userId: mate.id, role: "member" });
  const priv = await makeBoard(db, {
    workspaceId: ws.id,
    createdBy: owner.id,
    visibility: "private",
  });
  const open = await makeBoard(db, {
    workspaceId: ws.id,
    createdBy: owner.id,
    visibility: "workspace",
  });
  await db.insert(boardAcl).values([
    {
      boardId: priv.id,
      principalType: "user",
      principalId: owner.id,
      role: "owner",
      grantedBy: owner.id,
    },
    {
      boardId: priv.id,
      principalType: "user",
      principalId: outsider.id,
      role: "commenter",
      grantedBy: owner.id,
    },
    {
      boardId: open.id,
      principalType: "workspace",
      principalId: ws.id,
      role: "viewer",
      grantedBy: owner.id,
    },
  ]);
  const link = (boardId: string, role: "editor" | "viewer") => ({ id: "l", boardId, role });
  const role = (board: typeof priv, userId: string | null, shareLink?: ReturnType<typeof link>) =>
    boardRole(db, { board, userId, shareLink });
  expect(await role(priv, owner.id)).toBe("owner");
  expect(await role(priv, mate.id)).toBeNull(); // private, no ACL entry
  expect(await role(priv, outsider.id)).toBe("commenter"); // a user entry works without membership
  expect(await role(open, mate.id)).toBe("editor"); // visibility workspace beats the workspace entry
  expect(await role(open, outsider.id)).toBeNull(); // workspace entry and visibility are for members
  expect(await role(priv, outsider.id, link(priv.id, "editor"))).toBe("editor");
  expect(await role(priv, mate.id, link(open.id, "editor"))).toBeNull(); // a link for another board
  expect(await role(priv, null, link(priv.id, "viewer"))).toBe("viewer");
  expect([
    await workspaceRole(db, ws.id, owner.id),
    await workspaceRole(db, ws.id, mate.id),
    await workspaceRole(db, ws.id, outsider.id),
  ]).toEqual(["owner", "member", null]);
});
