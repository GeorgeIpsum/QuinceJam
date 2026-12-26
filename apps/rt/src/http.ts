import { REQUEST_ID_HEADER } from "@quincejam/protocol/constants";
import { QjError, toErrorBody } from "@quincejam/protocol/errors";
import { uuidv7 } from "uuidv7";

const WELL_FORMED_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function errorResponse(e: unknown): Response {
  const { status, body } = toErrorBody(e);
  return Response.json(body, { status });
}

/**
 * The request id header, else the query parameter `rid` (browsers cannot set headers on a
 * WebSocket), else a new UUIDv7. A malformed id counts as absent: the value ends up in logs, queue
 * messages and socket attachments.
 */
export function requestIdOf(request: Request): string {
  const inbound = [
    request.headers.get(REQUEST_ID_HEADER),
    new URL(request.url).searchParams.get("rid"),
  ];
  return inbound.find((id) => id !== null && WELL_FORMED_ID.test(id)) ?? uuidv7();
}

/** Throws a BAD_REQUEST with status 426 unless the request asks for a WebSocket. */
export function upgradeRequired(request: Request): void {
  if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") return;
  throw new QjError("BAD_REQUEST", "expected a WebSocket upgrade", { status: 426 });
}

/** Throws PAYLOAD_TOO_LARGE when the request declares a body of more than `limit` bytes. */
export function refuseOversized(request: Request, limit: number): void {
  // No header gives NaN, which refuses nothing: such a body is measured while it is read.
  if (Number(request.headers.get("Content-Length")) > limit) throw new QjError("PAYLOAD_TOO_LARGE");
}

/**
 * Reads a request body of at most `limit` bytes. A longer one is PAYLOAD_TOO_LARGE, and the rest of
 * it is never read: a body without Content-Length must not be buffered whole.
 */
export async function readBody(request: Request, limit: number): Promise<Uint8Array> {
  refuseOversized(request, limit);
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      size += next.value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => {}); // the sender may be gone already
        throw new QjError("PAYLOAD_TOO_LARGE");
      }
      chunks.push(next.value);
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
