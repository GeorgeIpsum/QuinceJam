import { z } from "zod";

export const WEBHOOK_EVENT_TYPES = [
  "ping",
  "board.created",
  "board.updated",
  "board.deleted",
  "board.snapshotted",
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export const WebhookPayloadSchema = z
  .object({
    id: z.uuid(), // the webhook_deliveries id
    type: z.enum(WEBHOOK_EVENT_TYPES),
    created_at: z.iso.datetime(),
    workspace_id: z.uuid(),
    data: z.record(z.string(), z.unknown()),
  })
  .meta({ id: "WebhookPayload" });
export type WebhookPayload = z.infer<typeof WebhookPayloadSchema>;

export const WEBHOOK_HEADERS = {
  signature: "X-QJ-Signature",
  event: "X-QJ-Event",
  delivery: "X-QJ-Delivery",
} as const;
export const WEBHOOK_MAX_ATTEMPTS = 8;
export const WEBHOOK_DISABLE_AFTER_FAILURES = 8;

const DEFAULT_TOLERANCE_SECONDS = 300;
const SIGNATURE_HEADER = /^t=(\d+),v1=[0-9a-f]{64}$/;
const encoder = new TextEncoder();

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) throw new TypeError("expected a hex string");
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/** Looks at every character, so the time taken does not tell where two strings differ. */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** key = the hex-decoded secret_hash column. Returns "t=<unix seconds>,v1=<hex HMAC-SHA256(key, `${t}.${body}`)>". */
export async function signWebhook(
  secretHashHex: string,
  timestampSeconds: number,
  body: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    fromHex(secretHashHex),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signed = encoder.encode(`${timestampSeconds}.${body}`);
  return `t=${timestampSeconds},v1=${toHex(await crypto.subtle.sign("HMAC", key, signed))}`;
}

/** For receivers and tests: hashes the plain secret with SHA-256, then checks the header. */
export async function verifyWebhookSignature(
  secret: string,
  header: string,
  body: string,
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
): Promise<boolean> {
  const match = SIGNATURE_HEADER.exec(header);
  if (!match) return false;
  const timestamp = Number(match[1]);
  if (Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) return false;
  const secretHash = toHex(await crypto.subtle.digest("SHA-256", encoder.encode(secret)));
  return constantTimeEqual(await signWebhook(secretHash, timestamp, body), header);
}
