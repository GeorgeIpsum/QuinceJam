import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { mintTestTicket } from "@quincejam/auth/testing";
import type { MintTicketInput } from "@quincejam/auth/ticket";
import { uuidv7 } from "uuidv7";
import { expect } from "vitest";
import type { BoardRoom } from "../../src/board/room";
import type { WorkspaceMeter } from "../../src/meter/meter";
import type { Signaling } from "../../src/signaling/signaling";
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

/** Milliseconds until the armed alarm, or null. */
export function alarmIn(stub: DurableObjectStub): Promise<number | null> {
  return runInDurableObject(stub, async (_instance, state) => {
    const at = await state.storage.getAlarm();
    return at === null ? null : at - Date.now();
  });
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
