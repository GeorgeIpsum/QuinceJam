import { type TicketClaims, verifyTicket } from "@quincejam/auth/ticket";
import type { RoomMode } from "@quincejam/protocol/constants";
import { QjError } from "@quincejam/protocol/errors";

/** The `ticket` query parameter, else the bearer token of the `Authorization` header. */
export function ticketFromRequest(request: Request): string | null {
  const query = new URL(request.url).searchParams.get("ticket");
  if (query) return query;
  const bearer = request.headers.get("Authorization")?.match(/^Bearer +(\S+)$/i);
  return bearer?.[1] ?? null;
}

/**
 * Throws QjError: TICKET_INVALID (missing, bad signature, or for another id than `expect.id`),
 * TICKET_EXPIRED, or ROOM_MODE_UNSUPPORTED when the mode is not in `expect.modes`.
 */
export async function authenticate(
  request: Request,
  env: { TICKET_SECRET: string; TICKET_SECRET_PREV?: string },
  expect: { id: string; modes: readonly RoomMode[] },
): Promise<TicketClaims> {
  const claims = await verifyTicket(ticketFromRequest(request), env);
  if (claims.bid !== expect.id) throw new QjError("TICKET_INVALID");
  if (!expect.modes.includes(claims.mode)) throw new QjError("ROOM_MODE_UNSUPPORTED");
  return claims;
}
