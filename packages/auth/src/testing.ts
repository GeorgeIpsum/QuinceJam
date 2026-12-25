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
