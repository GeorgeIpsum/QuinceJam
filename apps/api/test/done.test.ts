import { getTestOutbox } from "@quincejam/adapters/testing";
import { TEST_TICKET_SECRET } from "@quincejam/auth/testing";
import { verifyTicket } from "@quincejam/auth/ticket";
import { usageEvents } from "@quincejam/db";
import { getFakeCalls } from "@quincejam/protocol/testing";
import { eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { expect, it } from "vitest";
import { api, bearer, reset, sent, testDb, UUID_V7 } from "./helpers";

it("sign-up, verify, sign-in, create a board, mint a ticket", async () => {
  reset();
  const creds = { email: `done-${uuidv7()}@example.test`, password: "correct horse battery" };

  expect((await api.post("/auth/sign-up/email", { ...creds, name: "Dana" })).status).toBe(200);
  expect((await api.post("/auth/sign-in/email", creds)).status).toBe(403);
  const mail = getTestOutbox().findLast((m) => m.to === creds.email);
  expect(mail?.template).toBe("verify-email");
  const link = new URL(mail?.tags.url ?? "");
  await api.get(link.pathname + link.search);
  const signedIn = await api.post("/auth/sign-in/email", creds);
  expect(signedIn.status).toBe(200);
  const headers = bearer(signedIn.headers.get("set-auth-token") ?? "");

  const me = (await api.get("/v1/me", headers)).json;
  expect(me).toMatchObject({
    user: { email_verified: true },
    workspaces: [{ role: "owner", plan_id: "free" }],
  });
  const workspaceId = me.workspaces[0].id;

  const created = await api.post("/v1/boards", { title: "First board" }, headers);
  const board = created.json;
  expect([created.status, board.workspace_id, board.room_mode, board.doc_codec]).toEqual([
    201,
    workspaceId,
    "hosted",
    "loro-v1",
  ]);
  expect((await api.get("/v1/boards", headers)).json.items).toMatchObject([{ id: board.id }]);

  const minted = await api.post(`/v1/boards/${board.id}/ticket`, {}, headers);
  const claims = await verifyTicket(minted.json.ticket, { TICKET_SECRET: TEST_TICKET_SECRET });
  expect(minted.status).toBe(201);
  expect(claims).toMatchObject({
    sub: me.user.id,
    bid: board.id,
    wid: workspaceId,
    role: "owner",
    anon: false,
    mode: "hosted",
    lim: { editors: 5, bytes: 10_485_760 },
  });
  expect([claims.exp - claims.iat, claims.jti]).toEqual([60, expect.stringMatching(UUID_V7)]);
  expect(minted.json.ws_url).toBe(
    `ws://rt.test/v1/boards/${board.id}/ws?ticket=${minted.json.ticket}`,
  );

  expect(
    await testDb().select().from(usageEvents).where(eq(usageEvents.idempotencyKey, claims.jti)),
  ).toHaveLength(1);
  expect(
    getFakeCalls()
      .filter((c) => c.kind === "meter")
      .map((c) => c.method),
  ).toEqual(expect.arrayContaining(["check", "getEntitlements"]));
  expect(
    sent.events.map((m) =>
      m.type === "audit.record" ? m.action : m.type === "domain.event" ? m.eventType : m.type,
    ),
  ).toEqual(["board.create", "board.created"]);
});
