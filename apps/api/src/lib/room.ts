import { boardRoomStub } from "@quincejam/protocol/rpc";
import type { Context } from "hono";
import type { AppEnv } from "../app-env";
import { defer } from "../middleware";
import type { BoardRow } from "./access";
import { retryOnce } from "./retry";

/**
 * Closes every live socket of a board and makes its room refuse the tickets issued so far. For a
 * change that takes access from people no query lists cheaply: the board was deleted, archived, or
 * is no longer visible to its workspace. Whoever keeps access gets a new ticket and connects again.
 *
 * Call it after the change is committed: before that, a closed client could still get a ticket for
 * its old role. It runs as deferred work, because repeating the request would not revoke again. A
 * call that fails twice is logged, and the open sockets keep their role until they reconnect.
 */
export function revokeAllSockets(c: Context<AppEnv>, board: Pick<BoardRow, "id">): void {
  const revoke = () => boardRoomStub(c.env.BOARD_ROOM, board.id).revokeAll({ reqId: c.var.reqId });
  defer(
    c,
    retryOnce(revoke).catch((err: unknown) => {
      c.var.log.error("could not revoke board sockets", { bid: board.id, err });
    }),
  );
}
