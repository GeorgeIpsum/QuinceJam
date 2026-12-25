import { env } from "cloudflare:workers";
import { TEST_TICKET_SECRET } from "@quincejam/auth/testing";
import { verifyTicket } from "@quincejam/auth/ticket";
import { uuidv7 } from "uuidv7";
import { expect, it } from "vitest";
import { ticket } from "./helpers/room";

it("test bindings are in place and tickets verify with them", async () => {
  expect(env.QJ_ENV).toBe("test");
  expect(env.TICKET_SECRET).toBe(TEST_TICKET_SECRET);
  expect(env.INTERNAL_TOKEN).toBe("test-internal-token");
  const bid = uuidv7();
  const c = await verifyTicket(await ticket(bid, { role: "viewer" }), env);
  expect(c).toMatchObject({
    bid,
    role: "viewer",
    mode: "hosted",
    anon: false,
    lim: { editors: null, bytes: null },
  });
  expect(c.exp - c.iat).toBe(60);
});
