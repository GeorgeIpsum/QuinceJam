import { env } from "cloudflare:workers";
import { getBlobs } from "@quincejam/adapters";
import { type Db, webhookDeliveries, webhooks } from "@quincejam/db";
import { blobKeys } from "@quincejam/db/keys";
import {
  makeBoard,
  makeUser,
  makeWebhook,
  makeWorkspace,
  truncateAll,
} from "@quincejam/db/testing";
import { createLogger } from "@quincejam/log";
import { makeMessage, type WebhooksMessage } from "@quincejam/protocol/queue";
import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { type Mock, vi } from "vitest";
import { createDeps, type DepsOverrides, type JobsDeps, type WebhooksProducer } from "../src/deps";
import type { EventOf } from "../src/queues/event-handlers";

/** The clock of every harness. In seconds: 1798200000. */
export const NOW = new Date("2026-12-25T12:00:00.000Z");

export interface Harness {
  deps: JobsDeps;
  db: Db;
  /** Everything passed to `deps.webhooks.send` or `sendBatch`. */
  sent: WebhooksMessage[];
  /** Parsed log lines. */
  lines: Record<string, unknown>[];
  /** URLs the default `fetch` was called with. `close()` rejects unless it is empty. */
  fetched: string[];
  close(): Promise<void>;
}

let last: Harness | undefined;

/**
 * Closes the harness it returned last time (a test may call it again with overrides), then empties
 * the database, `job_state` and the bucket and builds deps with a fixed clock, a recording
 * producer, a recording logger, a `fetch` that rejects and a meter that flushes nothing. Seed
 * after calling it, never before.
 *
 * The code under test turns a rejected `fetch` into an ordinary failed attempt, so the default
 * also records its calls and `close()` rejects when there were any: a test that means to make a
 * request passes its own `fetch`.
 */
export async function harness(overrides: DepsOverrides = {}): Promise<Harness> {
  await last?.close();

  const reqId = uuidv7();
  const sent: WebhooksMessage[] = [];
  const lines: Record<string, unknown>[] = [];
  const fetched: string[] = [];
  const webhooks: WebhooksProducer = {
    async send(message) {
      sent.push(message);
    },
    async sendBatch(messages) {
      for (const { body } of messages) sent.push(body);
    },
  };
  const { deps, close } = createDeps(env, {
    reqId,
    now: () => NOW,
    webhooks,
    log: createLogger({ svc: "jobs", reqId }, { sink: (line) => lines.push(JSON.parse(line)) }),
    fetch: async (input) => {
      fetched.push(input);
      throw new Error("unexpected fetch");
    },
    meter: () => ({ flush: async () => ({ flushed: 0 }) }),
    ...overrides,
  });

  let closed: Promise<void> | undefined;
  const created: Harness = {
    deps,
    db: deps.db,
    sent,
    lines,
    fetched,
    close() {
      closed ??= close().then(() => {
        if (fetched.length > 0) throw new Error(`unexpected fetch: ${fetched.join(", ")}`);
      });
      return closed;
    },
  };
  last = created;

  await truncateAll(deps.db);
  await deps.db.execute(sql`DELETE FROM job_state`);
  await emptyBucket();
  return created;
}

/** Through the binding's own driver: `overrides.blobs` may be a stand-in that lists nothing. */
async function emptyBucket(): Promise<void> {
  const blobs = getBlobs(env);
  for (;;) {
    const { objects } = await blobs.list({ prefix: "" });
    if (objects.length === 0) return;
    await blobs.delete(objects.map(({ key }) => key));
  }
}

export function fakeMessage<T>(
  body: T,
  opts: { id?: string; attempts?: number } = {},
): Message<T> & { ack: Mock<() => void>; retry: Mock<(o?: QueueRetryOptions) => void> } {
  return {
    id: opts.id ?? uuidv7(),
    timestamp: NOW,
    body,
    attempts: opts.attempts ?? 1,
    ack: vi.fn<() => void>(),
    retry: vi.fn<(o?: QueueRetryOptions) => void>(),
  };
}

/** One user who owns one workspace with one board. */
export async function seedWorkspace(
  db: Db,
): Promise<{ userId: string; workspaceId: string; boardId: string }> {
  const { id: userId } = await makeUser(db);
  const { id: workspaceId } = await makeWorkspace(db, { ownerId: userId });
  const { id: boardId } = await makeBoard(db, { workspaceId, createdBy: userId });
  return { userId, workspaceId, boardId };
}

/** SHA-256 of the text as hex: what `webhooks.secret_hash` holds for a plain secret. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function readBlobText(deps: JobsDeps, key: string): Promise<string | null> {
  const object = await deps.blobs.get(key);
  return object ? object.text() : null;
}

/** Every key under the prefix, sorted; follows the cursor. */
export async function listKeys(deps: JobsDeps, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await deps.blobs.list({ prefix, cursor });
    for (const { key } of page.objects) keys.push(key);
    cursor = page.cursor ?? undefined;
  } while (cursor);
  return keys.sort();
}

/** A `board.snapshotted` message as the room sends it. `editedAt` is 2026-12-25T10:00:00.000Z. */
export const snap = (boardId: string, workspaceId: string, seq: number, sizeBytes = 4096) =>
  makeMessage<EventOf<"board.snapshotted">>({
    type: "board.snapshotted",
    boardId,
    workspaceId,
    key: blobKeys.boardSnapshot(boardId, seq),
    seq,
    sizeBytes,
    frontiers: [{ peer: "1", counter: seq }],
    editedAt: 1798192800000,
  });

/** The harness `harness()` returned last: the seeding helpers below write through it. */
function current(): Harness {
  if (!last) throw new Error("call harness() first");
  return last;
}

export const only = <T>(rows: T[]): T => {
  const row = rows[0];
  if (rows.length !== 1 || row === undefined) throw new Error(`expected 1 row, got ${rows.length}`);
  return row;
};

/** A workspace, a webhook on `board.created` and one `pending` delivery for it, unattempted. */
export async function seedDelivery(
  hook: Partial<typeof webhooks.$inferInsert> = {},
  delivery: Partial<typeof webhookDeliveries.$inferInsert> = {},
) {
  const { db } = current();
  const { workspaceId } = await seedWorkspace(db);
  const { row, secret } = await makeWebhook(db, {
    workspaceId,
    events: ["board.created"],
    url: "https://hooks.example.test/in",
    ...hook,
  });
  const id = uuidv7();
  const payload = {
    id,
    type: "board.created",
    created_at: NOW.toISOString(),
    workspace_id: workspaceId,
    data: {},
  };
  await db.insert(webhookDeliveries).values({
    id,
    webhookId: row.id,
    eventType: "board.created",
    payload,
    status: "pending",
    attempts: 0,
    ...delivery,
  });
  return { id, hookId: row.id, workspaceId, secret };
}

export const delivery = (id: string) =>
  current().db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, id)).then(only);

export const hook = (id: string) =>
  current().db.select().from(webhooks).where(eq(webhooks.id, id)).then(only);
