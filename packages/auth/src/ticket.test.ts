import { readFileSync } from "node:fs";
import { decodeJwt, decodeProtectedHeader, SignJWT } from "jose";
import { expect, it } from "vitest";
import { mintTestTicket, TEST_TICKET_SECRET } from "./testing";
import {
  canEdit,
  type MintTicketInput,
  mintTicket,
  TICKET_AUDIENCE,
  TICKET_ISSUER,
  TICKET_TTL_SECONDS,
  verifyTicket,
} from "./ticket";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const env = { TICKET_SECRET: "s".repeat(48) };
const input: MintTicketInput = {
  sub: "u1",
  bid: "b1",
  wid: "w1",
  role: "editor",
  cid: "c1",
  anon: false,
  mode: "hosted",
  lim: { editors: 5, bytes: 10_485_760 },
};
const T0 = 1_800_000_000;

it("mints the claims of spec section 6 and expires exactly at exp", async () => {
  const { ticket, claims } = await mintTicket(input, env, { now: T0 });
  expect(claims).toEqual({
    ...input,
    jti: expect.stringMatching(UUID_V7),
    iat: T0,
    exp: T0 + 60,
  });
  expect(decodeProtectedHeader(ticket)).toEqual({ alg: "HS256", typ: "JWT" });
  expect(decodeJwt(ticket)).toMatchObject({ iss: "qj-api", aud: "qj-rt" });
  expect([TICKET_TTL_SECONDS, TICKET_ISSUER, TICKET_AUDIENCE]).toEqual([60, "qj-api", "qj-rt"]);
  expect(await verifyTicket(ticket, env, { now: T0 + 59 })).toEqual(claims);
  await expect(verifyTicket(ticket, env, { now: T0 + 60 })).rejects.toMatchObject({
    code: "TICKET_EXPIRED",
    status: 401,
  });
});

it("accepts the previous secret during rotation", async () => {
  const { ticket } = await mintTicket(input, env, { now: T0 });
  const rotated = { TICKET_SECRET: "n".repeat(48), TICKET_SECRET_PREV: env.TICKET_SECRET };
  expect((await verifyTicket(ticket, rotated, { now: T0 })).sub).toBe("u1");
  await expect(
    verifyTicket(ticket, { TICKET_SECRET: "n".repeat(48) }, { now: T0 }),
  ).rejects.toMatchObject({ code: "TICKET_INVALID" });
});

it("rejects everything that is not a well-formed ticket", async () => {
  const sign = (claims: Record<string, unknown>, aud: string) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer("qj-api")
      .setAudience(aud)
      .setIssuedAt(T0)
      .setExpirationTime(T0 + 60)
      .sign(new TextEncoder().encode(env.TICKET_SECRET));
  const { bid: _bid, ...noBoard } = input;
  const bad = [
    null,
    undefined,
    "",
    "garbage",
    await sign({ ...input, jti: "j" }, "other"),
    await sign({ ...noBoard, jti: "j" }, "qj-rt"),
    await sign({ ...input, role: "root", jti: "j" }, "qj-rt"),
  ];
  for (const ticket of bad) {
    await expect(verifyTicket(ticket, env, { now: T0 })).rejects.toMatchObject({
      code: "TICKET_INVALID",
      status: 401,
    });
  }
});

it("canEdit is owner or editor; the test helper mints verifiable tickets", async () => {
  expect((["owner", "editor", "commenter", "viewer"] as const).map(canEdit)).toEqual([
    true,
    true,
    false,
    false,
  ]);
  expect(TEST_TICKET_SECRET).toBe("test-ticket-secret-0123456789abcdef0123456789abcd");
  expect(
    await verifyTicket(await mintTestTicket({ role: "viewer" }), {
      TICKET_SECRET: TEST_TICKET_SECRET,
    }),
  ).toMatchObject({ role: "viewer", mode: "hosted", anon: false });
});

it("ticket.ts stays importable without Better Auth or postgres", () => {
  const src = readFileSync(new URL("./ticket.ts", import.meta.url), "utf8");
  const specifiers = new Set([...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]));
  expect([...specifiers].sort()).toEqual([
    "@quincejam/protocol/constants",
    "@quincejam/protocol/errors",
    "jose",
    "uuidv7",
  ]);
});
