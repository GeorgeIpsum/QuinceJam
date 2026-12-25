import { getTestOutbox } from "@quincejam/adapters/testing";
import { uuidv7 } from "uuidv7";
import { type MintTicketInput, mintTicket } from "./ticket";

export const TEST_TICKET_SECRET = "test-ticket-secret-0123456789abcdef0123456789abcd";

/** Mints an editor ticket for a fresh hosted board, unless overridden. */
export async function mintTestTicket(
  overrides?: Partial<MintTicketInput>,
  secret: string = TEST_TICKET_SECRET,
): Promise<string> {
  const { ticket } = await mintTicket(
    {
      sub: uuidv7(),
      bid: uuidv7(),
      wid: uuidv7(),
      cid: uuidv7(),
      role: "editor",
      anon: false,
      mode: "hosted",
      lim: { editors: 5, bytes: 10_485_760 },
      ...overrides,
    },
    { TICKET_SECRET: secret },
  );
  return ticket;
}

/**
 * Signs a user in through `app` with an email code, creating the user on first use, and returns the
 * headers of an authenticated JSON request. Needs `MESSENGER_DRIVER: "test"`.
 */
export async function signInTestUser(
  app: {
    request(input: string, init?: RequestInit, env?: unknown): Response | Promise<Response>;
  },
  env: { PUBLIC_API_URL: string },
  opts?: { email?: string },
): Promise<{ userId: string; headers: Headers }> {
  const email = opts?.email ?? `user-${uuidv7()}@example.test`;
  const post = async (path: string, body: unknown) => {
    const init = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    };
    const res = await app.request(`${env.PUBLIC_API_URL}/auth${path}`, init, env);
    if (!res.ok) throw new Error(`POST /auth${path} answered ${res.status}: ${await res.text()}`);
    return res;
  };

  await post("/email-otp/send-verification-otp", { email, type: "sign-in" });
  const otp = getTestOutbox().findLast((message) => message.to === email)?.tags.code;
  if (!otp) throw new Error(`No sign-in code was sent to ${email}`);
  const res = await post("/sign-in/email-otp", { email, otp });
  const token = res.headers.get("set-auth-token");
  if (!token) throw new Error("The sign-in returned no set-auth-token header");
  const { user } = (await res.json()) as { user: { id: string } };
  return {
    userId: user.id,
    headers: new Headers({
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    }),
  };
}
