import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { auditEvents, boards, usageEvents } from "@quincejam/db";
import { blobKeys } from "@quincejam/db/keys";
import { makeMessage } from "@quincejam/protocol/queue";
import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterEach, beforeEach, expect, it } from "vitest";
import worker from "../../src/index";
import { handleQueue } from "../../src/queues/dispatch";
import {
  applyAuditRecord,
  applyBoardSnapshotted,
  applyUsageRecord,
  type EventOf,
} from "../../src/queues/event-handlers";
import { consumeEvents } from "../../src/queues/events";
import { InvalidMessageError } from "../../src/queues/runner";
import {
  fakeMessage,
  type Harness,
  harness,
  listKeys,
  only,
  seedWorkspace,
  snap,
} from "../helpers";

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.close());

const board = async (id: string) => {
  const rows = await h.db.select().from(boards).where(eq(boards.id, id));
  const row = rows[0];
  if (!row) throw new Error(`no board ${id}`);
  return row;
};

it("board.snapshotted writes the five snapshot columns, is repeatable, and never moves backwards", async () => {
  const { workspaceId, boardId } = await seedWorkspace(h.db);
  // A value no clock of this run can produce, so a write of `updated_at` is seen.
  await h.db.execute(
    sql`UPDATE boards SET updated_at = '2026-01-02T03:04:05.000Z' WHERE id = ${boardId}`,
  );
  const before = await board(boardId);
  const msg = snap(boardId, workspaceId, 3);
  expect(msg.key).toBe(`boards/${boardId}/snap/3.loro`);
  expect(await applyBoardSnapshotted(h.deps, msg)).toEqual({ applied: true, current: true });
  const row = await board(boardId);
  expect(row).toMatchObject({
    snapshotKey: msg.key,
    snapshotSeq: 3,
    sizeBytes: 4096,
    docFrontiers: [{ peer: "1", counter: 3 }],
    lastEditedAt: new Date("2026-12-25T10:00:00.000Z"),
  });
  expect(row.updatedAt).toEqual(before.updatedAt);
  expect(row.updatedAt).toEqual(new Date("2026-01-02T03:04:05.000Z"));
  expect(await applyBoardSnapshotted(h.deps, msg)).toEqual({ applied: false, current: true });
  expect(await applyBoardSnapshotted(h.deps, snap(boardId, workspaceId, 2, 1))).toEqual({
    applied: false,
    current: false,
  });
  expect(await board(boardId)).toEqual(row);
});

it("rejects a snapshot key of another board and ignores a wrong workspace or unknown board", async () => {
  const { workspaceId, boardId } = await seedWorkspace(h.db);
  const foreign = { ...snap(boardId, workspaceId, 1), key: blobKeys.boardSnapshot(uuidv7(), 1) };
  await expect(applyBoardSnapshotted(h.deps, foreign)).rejects.toBeInstanceOf(InvalidMessageError);
  expect(await applyBoardSnapshotted(h.deps, snap(boardId, uuidv7(), 1))).toEqual({
    applied: false,
    current: false,
  });
  expect(await applyBoardSnapshotted(h.deps, snap(uuidv7(), workspaceId, 1))).toEqual({
    applied: false,
    current: false,
  });
  expect((await board(boardId)).snapshotSeq).toBe(0);
});

it("board.snapshotted for a soft-deleted board is settled without a throw and is never current", async () => {
  const { workspaceId, boardId } = await seedWorkspace(h.db);
  const deletedAt = new Date("2026-12-25T09:00:00.000Z");
  await h.db.update(boards).set({ deletedAt }).where(eq(boards.id, boardId));
  // The room of a deleted board still flushes one last snapshot.
  const msg = snap(boardId, workspaceId, 2);
  expect(await applyBoardSnapshotted(h.deps, msg)).toEqual({ applied: true, current: false });
  expect(await applyBoardSnapshotted(h.deps, msg)).toEqual({ applied: false, current: false });
  expect(await board(boardId)).toMatchObject({ snapshotKey: msg.key, snapshotSeq: 2, deletedAt });

  const m = { id: "m1", timestamp: new Date(), attempts: 1, body: snap(boardId, workspaceId, 3) };
  const batch = createMessageBatch("qj-events", [m]);
  const ctx = createExecutionContext();
  await handleQueue(batch, env, ctx);
  const result = await getQueueResult(batch, ctx);
  expect(result.explicitAcks).toEqual(["m1"]);
  expect(result.retryMessages).toEqual([]);
  expect(await listKeys(h.deps, "dlq/")).toEqual([]);
});

it("usage.record inserts once per idempotency key and rejects unknown keys", async () => {
  const { workspaceId, userId, boardId } = await seedWorkspace(h.db);
  const msg = makeMessage<EventOf<"usage.record">>({
    type: "usage.record",
    workspaceId,
    userId,
    boardId,
    featureKey: "board.session",
    qty: 1,
    occurredAt: 1798192800000,
    idempotencyKey: "jti-1",
  });
  expect(await applyUsageRecord(h.deps, msg)).toEqual({ inserted: true });
  expect(await applyUsageRecord(h.deps, msg)).toEqual({ inserted: false });
  const rows = await h.db
    .select()
    .from(usageEvents)
    .where(eq(usageEvents.workspaceId, workspaceId));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    featureKey: "board.session",
    qty: 1,
    idempotencyKey: "jti-1",
    occurredAt: new Date(1798192800000),
  });
  await expect(
    applyUsageRecord(h.deps, { ...msg, featureKey: "boards.max_per_workspace" }),
  ).rejects.toBeInstanceOf(InvalidMessageError);
});

it("audit.record is keyed on the message id", async () => {
  const { workspaceId, userId, boardId } = await seedWorkspace(h.db);
  const msg = makeMessage<EventOf<"audit.record">>({
    type: "audit.record",
    workspaceId,
    actorType: "user",
    actorId: userId,
    action: "board.create",
    targetType: "board",
    targetId: boardId,
    createdAt: 1798192800000,
  });
  expect(await applyAuditRecord(h.deps, msg)).toEqual({ inserted: true });
  expect(await applyAuditRecord(h.deps, msg)).toEqual({ inserted: false });
  const rows = await h.db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.workspaceId, workspaceId));
  expect(rows.map((r) => [r.id, r.action, r.createdAt.toISOString()])).toEqual([
    [msg.id, "board.create", "2026-12-25T10:00:00.000Z"],
  ]);
});

it("the consumer stores usage.record and audit.record with every field of the message", async () => {
  const { workspaceId, userId, boardId } = await seedWorkspace(h.db);
  const usage = makeMessage<EventOf<"usage.record">>({
    type: "usage.record",
    workspaceId,
    userId,
    boardId,
    featureKey: "board.session",
    qty: 2,
    occurredAt: 1798192800000,
    idempotencyKey: "jti-9",
    meta: { source: "ticket" },
  });
  const audit = makeMessage<EventOf<"audit.record">>({
    type: "audit.record",
    workspaceId,
    actorType: "api_key",
    actorId: "key-1",
    action: "board.update",
    targetType: "board",
    targetId: boardId,
    ip: "203.0.113.7",
    userAgent: "ua/1",
    meta: { k: "v" },
    createdAt: 1798192800000,
  });
  const batch = createMessageBatch("qj-events", [
    { id: "u1", timestamp: new Date(), attempts: 1, body: usage },
    { id: "a1", timestamp: new Date(), attempts: 1, body: audit },
  ]);
  const ctx = createExecutionContext();
  await handleQueue(batch, env, ctx);
  expect((await getQueueResult(batch, ctx)).explicitAcks).toEqual(["u1", "a1"]);
  expect(
    only(await h.db.select().from(usageEvents).where(eq(usageEvents.workspaceId, workspaceId))),
  ).toMatchObject({
    userId,
    boardId,
    featureKey: "board.session",
    qty: 2,
    idempotencyKey: "jti-9",
    meta: { source: "ticket" },
  });
  expect(
    only(await h.db.select().from(auditEvents).where(eq(auditEvents.workspaceId, workspaceId))),
  ).toMatchObject({
    id: audit.id,
    actorType: "api_key",
    actorId: "key-1",
    action: "board.update",
    targetType: "board",
    targetId: boardId,
    ip: "203.0.113.7",
    userAgent: "ua/1",
    meta: { k: "v" },
  });
});

it("a timestamp no Date can hold is archived as invalid at once, before any effect", async () => {
  const { workspaceId, userId, boardId } = await seedWorkspace(h.db);
  // One past the last millisecond a Date can hold; an integer, so the schema accepts it.
  const beyond = 8.64e15 + 1;
  const usage = makeMessage<EventOf<"usage.record">>({
    type: "usage.record",
    workspaceId,
    featureKey: "board.session",
    qty: 1,
    occurredAt: beyond,
    idempotencyKey: "jti-late",
  });
  const audit = makeMessage<EventOf<"audit.record">>({
    type: "audit.record",
    workspaceId,
    actorType: "user",
    actorId: userId,
    action: "board.create",
    targetType: "board",
    targetId: boardId,
    createdAt: beyond,
  });
  const messages = [
    fakeMessage({ ...snap(boardId, workspaceId, 1), ts: beyond }),
    fakeMessage({ ...snap(boardId, workspaceId, 2), editedAt: beyond }),
    fakeMessage(usage),
    fakeMessage(audit),
  ];
  expect(await consumeEvents(h.deps, { queue: "qj-events", messages })).toEqual({
    ack: 0,
    retry: 0,
    dead: 4,
  });
  for (const m of messages) {
    expect(m.ack).toHaveBeenCalledOnce();
    expect(m.retry).not.toHaveBeenCalled();
  }
  expect(await listKeys(h.deps, "dlq/qj-events/")).toHaveLength(4);
  expect((await board(boardId)).snapshotSeq).toBe(0);
  expect(h.sent).toEqual([]);
});

it("a failed insert is retried with a line that says why and holds none of the bound values", async () => {
  const { workspaceId, boardId } = await seedWorkspace(h.db);
  const audit = makeMessage<EventOf<"audit.record">>({
    type: "audit.record",
    workspaceId,
    actorType: "user",
    // Postgres refuses a NUL in text, so the insert fails in the database.
    actorId: "user\u0000id",
    action: "board.update",
    targetType: "board",
    targetId: boardId,
    ip: "203.0.113.7",
    userAgent: "ua/secret-agent",
    createdAt: 1798192800000,
  });
  const m = fakeMessage(audit, { attempts: 3 });
  expect(await consumeEvents(h.deps, { queue: "qj-events", messages: [m] })).toEqual({
    ack: 0,
    retry: 1,
    dead: 0,
  });
  expect(m.retry).toHaveBeenCalledWith({ delaySeconds: 20 });
  const line = only(h.lines.filter((l) => l.msg === "queue.message"));
  expect(line).toMatchObject({
    lvl: "error",
    outcome: "retry",
    err: {
      message: expect.stringMatching(/^Failed query: insert into "audit_events"/),
      cause: { message: expect.any(String), code: expect.any(String) },
    },
  });
  const text = JSON.stringify(line);
  expect(text).not.toContain("203.0.113.7");
  expect(text).not.toContain("ua/secret-agent");
});

it("the Worker acks a staging batch, archives a poison message and still handles the rest", async () => {
  const { workspaceId, boardId } = await seedWorkspace(h.db);
  const ping = makeMessage<EventOf<"health.ping">>({ type: "health.ping" });
  const batch = createMessageBatch("qj-events-staging", [
    { id: "m1", timestamp: new Date(), attempts: 1, body: ping },
    { id: "m2", timestamp: new Date(), attempts: 1, body: { type: "nonsense" } },
    { id: "m3", timestamp: new Date(), attempts: 1, body: snap(boardId, workspaceId, 1) },
  ]);
  const ctx = createExecutionContext();
  await worker.queue?.(batch, env, ctx);
  const result = await getQueueResult(batch, ctx);
  expect(result.explicitAcks).toEqual(["m1", "m2", "m3"]);
  expect(result.retryMessages).toEqual([]);
  expect((await board(boardId)).snapshotSeq).toBe(1);
  expect((await listKeys(h.deps, "dlq/qj-events/")).some((k) => k.endsWith("/m2.json"))).toBe(true);
});

it("retries the whole batch for a queue it does not know", async () => {
  const batch = createMessageBatch("qj-mystery", [
    { id: "m1", timestamp: new Date(), attempts: 1, body: {} },
  ]);
  const ctx = createExecutionContext();
  await handleQueue(batch, env, ctx);
  expect((await getQueueResult(batch, ctx)).retryBatch).toMatchObject({ retry: true });
});
