import { createHash, createHmac } from "node:crypto";
import { EntitlementExceededError } from "@quincejam/entitlements";
import { expect, it, vi } from "vitest";
import * as C from "./constants";
import { ERROR_STATUS, isQjError, QjError, toErrorBody, WS_CLOSE } from "./errors";
import {
  type EventsMessage,
  EventsMessageSchema,
  makeMessage,
  WebhooksMessageSchema,
} from "./queue";
import { boardRoomStub, signalingStub, workspaceMeterStub } from "./rpc";
import * as W from "./webhooks";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

it("pins every code to its status", () => {
  expect(ERROR_STATUS).toEqual({
    BAD_REQUEST: 400,
    VALIDATION_FAILED: 400,
    BAD_FRAME: 400,
    BAD_UPDATE: 400,
    ROOM_MODE_UNSUPPORTED: 400,
    UNAUTHENTICATED: 401,
    TICKET_INVALID: 401,
    TICKET_EXPIRED: 401,
    SHARE_LINK_INVALID: 401,
    SHARE_LINK_PASSWORD_REQUIRED: 401,
    REVOKED: 401,
    FORBIDDEN: 403,
    READ_ONLY: 403,
    EMAIL_NOT_VERIFIED: 403,
    NOT_FOUND: 404,
    CONFLICT: 409,
    ROOM_NOT_OPEN: 409,
    ROOM_HOST_TAKEN: 409,
    PAYLOAD_TOO_LARGE: 413,
    RATE_LIMITED: 429,
    ENTITLEMENT_EXCEEDED: 429,
    INTERNAL: 500,
    NOT_IMPLEMENTED: 501,
    CAPABILITY_DISABLED: 501,
    UPSTREAM_FAILED: 502,
  });
});
it("QjError, entitlement denials and unknown errors share one body shape", () => {
  const e = new QjError("NOT_FOUND", "no board", { details: { id: "x" } });
  expect([e.status, e.toBody()]).toEqual([
    404,
    { code: "NOT_FOUND", message: "no board", details: { id: "x" } },
  ]);
  expect(new QjError("CONFLICT").toBody()).toEqual({ code: "CONFLICT", message: "CONFLICT" });
  expect(new QjError("INTERNAL", "x", { status: 503 }).status).toBe(503);
  const denied = new EntitlementExceededError("boards.max_per_workspace", 3, 3);
  expect(isQjError(denied)).toBe(true);
  expect(toErrorBody(denied)).toEqual({
    status: 429,
    body: {
      code: "ENTITLEMENT_EXCEEDED",
      message: denied.message,
      feature_key: "boards.max_per_workspace",
      current: 3,
      limit: 3,
    },
  });
  expect(toErrorBody(new Error("pg password leaked"))).toEqual({
    status: 500,
    body: { code: "INTERNAL", message: "Internal error" },
  });
  expect(isQjError({ code: "X", status: 400 })).toBe(false);
});
it("close codes and constants", () => {
  expect(WS_CLOSE).toEqual({
    UNAUTHORIZED: 4401,
    ROOM_CLOSED: 4410,
    RATE: 1008,
    TOO_LARGE: 1009,
    INTERNAL: 1011,
  });
  expect([
    C.DOC_CODEC,
    C.DOC_SCHEMA_VERSION,
    C.PROTOCOL_VERSION,
    C.MAX_FRAME_BYTES,
    C.FRAMES_PER_SECOND,
  ]).toEqual(["loro-v1", 0, 1, 1_048_576, 120]);
  expect([
    C.REQUEST_ID_HEADER,
    C.INTERNAL_TOKEN_HEADER,
    C.SHARE_TOKEN_HEADER,
    C.SHARE_PASSWORD_HEADER,
  ]).toEqual(["X-QJ-Request-Id", "X-QJ-Internal-Token", "X-QJ-Share-Token", "X-QJ-Share-Password"]);
  expect(C.QUEUE_NAMES).toEqual({ events: "qj-events", webhooks: "qj-webhooks", dlq: "qj-dlq" });
});
it("stubs address objects by name and makeMessage fills the envelope", () => {
  const ns = { idFromName: (n: string) => `id:${n}`, get: (id: never) => ({ id }) };
  expect([boardRoomStub(ns, "b1"), workspaceMeterStub(ns, "w1"), signalingStub(ns, "r1")]).toEqual([
    { id: "id:b1" },
    { id: "id:w1" },
    { id: "id:r1" },
  ]);
  const m = makeMessage<Extract<EventsMessage, { type: "health.ping" }>>({
    type: "health.ping",
    reqId: "r",
  });
  expect(m).toEqual({
    type: "health.ping",
    reqId: "r",
    id: expect.stringMatching(UUID_V7),
    v: 1,
    ts: expect.any(Number),
  });
  expect(Math.abs(m.ts - Date.now())).toBeLessThan(1000);
  expect(EventsMessageSchema.parse(m)).toEqual(m);
  expect(() => EventsMessageSchema.parse({ ...m, v: 2 })).toThrow();
  expect(() => WebhooksMessageSchema.parse({ ...m, type: "webhook.deliver" })).toThrow(); // deliveryId missing
});
it("webhook constants and signature (HMAC key is the stored hash)", async () => {
  expect(W.WEBHOOK_EVENT_TYPES).toEqual([
    "ping",
    "board.created",
    "board.updated",
    "board.deleted",
    "board.snapshotted",
  ]);
  expect(W.WEBHOOK_HEADERS).toEqual({
    signature: "X-QJ-Signature",
    event: "X-QJ-Event",
    delivery: "X-QJ-Delivery",
  });
  expect([W.WEBHOOK_MAX_ATTEMPTS, W.WEBHOOK_DISABLE_AFTER_FAILURES]).toEqual([8, 8]);
  const secret = `whsec_${"ab".repeat(32)}`;
  const hash = createHash("sha256").update(secret).digest("hex"); // node:crypto, as an independent implementation
  const body = '{"id":"1"}';
  const mac = createHmac("sha256", Buffer.from(hash, "hex"))
    .update(`1700000000.${body}`)
    .digest("hex");
  const header = await W.signWebhook(hash, 1_700_000_000, body);
  expect(header).toBe(`t=1700000000,v1=${mac}`);
  vi.useFakeTimers();
  vi.setSystemTime(new Date(1_700_000_100_000));
  expect(await W.verifyWebhookSignature(secret, header, body)).toBe(true);
  expect(await W.verifyWebhookSignature(secret, header, `${body} `)).toBe(false);
  expect(await W.verifyWebhookSignature(secret, header, body, 60)).toBe(false); // 100 s old
  vi.useRealTimers();
});
