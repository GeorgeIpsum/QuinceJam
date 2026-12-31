import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { mintTestTicket, TEST_TICKET_SECRET } from "@quincejam/auth/testing";
import { type MintTicketInput, mintTicket } from "@quincejam/auth/ticket";
import { uuidv7 } from "uuidv7";
import { expect } from "vitest";
import type { BoardRoom } from "../../src/board/room";
import type { WorkspaceMeter } from "../../src/meter/meter";
import type { Signaling } from "../../src/signaling/signaling";
import type { Bucket } from "../../src/ws/bucket";
import { attachmentOf } from "../../src/ws/sockets";
import { TestSocket } from "./socket";

export type Who = Partial<Omit<MintTicketInput, "bid">>;

export function boardDo(boardId: string): DurableObjectStub<BoardRoom> {
  return stubOf<BoardRoom>(env.BOARD_ROOM, boardId);
}

export function meterDo(workspaceId: string): DurableObjectStub<WorkspaceMeter> {
  return stubOf<WorkspaceMeter>(env.WORKSPACE_METER, workspaceId);
}

export function signalDo(roomId: string): DurableObjectStub<Signaling> {
  return stubOf<Signaling>(env.SIGNALING, roomId);
}

/** A board belongs to one workspace, so tickets for the same board must agree on it. */
const workspaces = new Map<string, string>();

function workspaceOf(boardId: string): string {
  const known = workspaces.get(boardId);
  if (known !== undefined) return known;
  const created = uuidv7();
  workspaces.set(boardId, created);
  return created;
}

/** The claims of a hosted editor without limits, unless `who` overrides them. */
export function claims(bid: string, who: Who = {}): MintTicketInput {
  return {
    sub: uuidv7(),
    wid: workspaceOf(bid),
    cid: uuidv7(),
    role: "editor",
    anon: false,
    mode: "hosted",
    lim: { editors: null, bytes: null },
    ...who,
    bid,
  };
}

export function ticket(bid: string, who?: Who, secret?: string): Promise<string> {
  return mintTestTicket(claims(bid, who), secret);
}

/** A ticket issued at `iat`, in epoch seconds, whatever the clock says. */
export async function ticketAt(bid: string, iat: number, who?: Who): Promise<string> {
  const minted = await mintTicket(
    claims(bid, who),
    { TICKET_SECRET: TEST_TICKET_SECRET },
    { now: iat },
  );
  return minted.ticket;
}

/** The time up to which the room refuses tickets, in epoch seconds; null when it refuses none. */
export async function revokedBefore(boardId: string): Promise<number | null> {
  const [row] = await sqlAll<{ v: number }>(
    boardDo(boardId),
    "SELECT v FROM meta WHERE k = 'revoked_before'",
  );
  return row?.v ?? null;
}

/** Sends a WebSocket upgrade straight to the object, without the Worker in front of it. */
export function upgrade(
  stub: DurableObjectStub,
  path: string,
  ticket: string,
  rid?: string,
): Promise<Response> {
  const query = `ticket=${ticket}${rid === undefined ? "" : `&rid=${rid}`}`;
  return stub.fetch(`http://rt.test${path}?${query}`, { headers: { Upgrade: "websocket" } });
}

/** Opens a board socket and leaves its HELLO unread. */
export async function open(boardId: string, who?: Who, rid?: string): Promise<TestSocket> {
  const token = await ticket(boardId, who);
  return accept(await upgrade(boardDo(boardId), `/v1/boards/${boardId}/ws`, token, rid));
}

/** Opens a signaling socket, in mode "peer" by default, and leaves its HELLO unread. */
export async function openSignal(roomId: string, who?: Who): Promise<TestSocket> {
  const token = await ticket(roomId, { mode: "peer", ...who });
  return accept(await upgrade(signalDo(roomId), `/v1/rooms/${roomId}/signal`, token));
}

/** Runs a query inside the object; BLOB columns come back as Uint8Array. */
export function sqlAll<T = Record<string, unknown>>(
  stub: DurableObjectStub,
  query: string,
  ...bindings: unknown[]
): Promise<T[]> {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec(query, ...bindings)
      .toArray()
      .map((row) => {
        const columns = Object.entries(row).map(([name, value]) => [
          name,
          value instanceof ArrayBuffer ? new Uint8Array(value) : value,
        ]);
        return Object.fromEntries(columns) as T;
      }),
  );
}

/**
 * A native promise for the call. An RpcPromise is a proxy: `expect` reads properties of it, and each
 * of those becomes a promise of its own that rejects unhandled when the call fails.
 */
export async function settled<T>(call: Promise<T>): Promise<T> {
  return call;
}

/**
 * Milliseconds until the armed alarm, or null. The answer shrinks with every moment the test took
 * to ask, so it is for "armed or not" and for upper bounds; `expectAlarm` checks a delay.
 */
export function alarmIn(stub: DurableObjectStub): Promise<number | null> {
  return runInDurableObject(stub, async (_instance, state) => {
    const at = await state.storage.getAlarm();
    return at === null ? null : at - Date.now();
  });
}

/** The time on the clock of the object, which is the clock its alarms are armed by. */
export function clockOf(stub: DurableObjectStub): Promise<number> {
  return runInDurableObject(stub, () => Date.now());
}

/**
 * Asserts that the alarm was armed `delayMs` after some moment between `since`, a reading of
 * `clockOf`, and now. Neither bound assumes how long the test took to get here: a slow machine
 * widens the span between them and cannot fail the assertion.
 */
export async function expectAlarm(
  stub: DurableObjectStub,
  delayMs: number,
  since: number,
): Promise<void> {
  const { at, now } = await runInDurableObject(stub, async (_instance, state) => {
    const armed = await state.storage.getAlarm();
    return { at: armed, now: Date.now() };
  });
  expect(at, "the alarm is not armed").not.toBeNull();
  expect(at, "the alarm goes off too early").toBeGreaterThanOrEqual(since + delayMs);
  expect(at, "the alarm goes off too late").toBeLessThanOrEqual(now + delayMs);
}

/**
 * A time no clock reaches. `takeToken` refills for the time since the last refill and for none when
 * that lies ahead, so a bucket last refilled then keeps exactly the tokens it has.
 */
export const NEVER = 8.64e15;

/** Replaces the token bucket of the one socket of client `cid`. */
export function setBucket(
  stub: DurableObjectStub,
  cid: string,
  change: (bucket: Bucket) => Bucket,
): Promise<void> {
  return runInDurableObject(stub, (_instance, state) => {
    const ws = socketOf(state, cid);
    const attachment = attachmentOf(ws);
    ws.serializeAttachment({ ...attachment, bucket: change(attachment.bucket) });
  });
}

/** The token bucket of the one socket of client `cid`, as its last message left it. */
export function bucketOf(stub: DurableObjectStub, cid: string): Promise<Bucket> {
  return runInDurableObject(stub, (_instance, state) => attachmentOf(socketOf(state, cid)).bucket);
}

/**
 * A request body of unknown length, so it is sent without Content-Length. `pulled` counts the chunks
 * that were asked for, which shows how far the receiver read.
 */
export function streamOf(chunks: Uint8Array[]): {
  body: ReadableStream<Uint8Array>;
  state: { pulled: number };
} {
  const state = { pulled: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[state.pulled++];
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  });
  return { body, state };
}

/** 64 MiB in chunks of 64 KiB: 16 of them fill one frame of MAX_FRAME_BYTES. */
export function endlessStream() {
  return streamOf(Array.from({ length: 1_024 }, () => new Uint8Array(65_536)));
}

function socketOf(state: DurableObjectState, cid: string): WebSocket {
  const [ws, ...others] = state.getWebSockets(`c:${cid}`);
  if (!ws || others.length > 0) throw new Error(`Expected one socket of client ${cid}`);
  return ws;
}

function stubOf<T extends Rpc.DurableObjectBranded>(
  ns: DurableObjectNamespace,
  name: string,
): DurableObjectStub<T> {
  return ns.get(ns.idFromName(name)) as DurableObjectStub<T>;
}

async function accept(res: Response): Promise<TestSocket> {
  if (res.status !== 101) expect.fail(`Expected a 101, got ${res.status}: ${await res.text()}`);
  if (!res.webSocket) throw new Error("The 101 response carries no WebSocket");
  return new TestSocket(res.webSocket);
}
