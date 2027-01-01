import { uuidv7 } from "uuidv7";
import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { deadLetterMessageId, originQueue, parseDeadLetterKey } from "../../src/dead-letter";
import { baseQueueName } from "../../src/queues/dispatch";
import { eventsRetryDelaySeconds, InvalidMessageError, runMessages } from "../../src/queues/runner";
import { fakeMessage, type Harness, harness, readBlobText } from "../helpers";

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.close());

const Schema = z.object({
  id: z.uuid(),
  type: z.literal("t"),
  n: z.number(),
  reqId: z.string().optional(),
});
const body = (n: number) => ({ id: uuidv7(), type: "t" as const, n, reqId: `req-${n}` });

it.each([
  ["qj-events", "qj-events"],
  ["qj-events-staging", "qj-events"],
  ["qj-webhooks-staging", "qj-webhooks"],
  ["qj-dlq", "qj-dlq"],
  ["qj-dlq-staging", "qj-dlq"],
  ["other", null],
  ["qj-events-staging-staging", null],
])("baseQueueName(%s) is %s", (name, base) => expect(baseQueueName(name)).toBe(base));

it("backs off 5, 10, 80 and caps at 300 seconds", () => {
  expect([1, 2, 5, 10].map(eventsRetryDelaySeconds)).toEqual([5, 10, 80, 300]);
});

it("acks, retries with backoff, archives poison messages and keeps going", async () => {
  const good = fakeMessage(body(1));
  const boom = fakeMessage(body(2), { attempts: 3 });
  const poison = fakeMessage({ hello: "world" }, { id: "raw-1" });
  const invalid = fakeMessage(body(4));
  const later = fakeMessage(body(5));
  const counts = await runMessages(
    h.deps,
    { queue: "qj-events-staging", messages: [good, boom, poison, invalid, later] },
    {
      schema: Schema,
      concurrency: "serial",
      retryDelaySeconds: eventsRetryDelaySeconds,
      handle: async (m) => {
        if (m.n === 2) throw new Error("db down");
        if (m.n === 4) throw new InvalidMessageError("never valid");
        if (m.n === 5) return { retryAfterSeconds: 60 };
      },
    },
  );
  expect(counts).toEqual({ ack: 1, retry: 2, dead: 2 });
  expect(good.ack).toHaveBeenCalledOnce();
  expect(boom.retry).toHaveBeenCalledWith({ delaySeconds: 20 });
  expect(later.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
  expect(poison.ack).toHaveBeenCalledOnce();
  expect(invalid.ack).toHaveBeenCalledOnce();
  const archived = await readBlobText(h.deps, "dlq/qj-events/2026-12-25/raw-1.json");
  expect(JSON.parse(archived ?? "null")).toEqual({
    queue: "qj-events",
    message_id: "raw-1",
    reason: "invalid",
    attempts: 1,
    body: { hello: "world" },
    archived_at: "2026-12-25T12:00:00.000Z",
  });
  expect(
    await readBlobText(h.deps, `dlq/qj-events/2026-12-25/${invalid.body.id}.json`),
  ).not.toBeNull();
  const logged = h.lines.filter((l) => l.msg === "queue.message");
  expect(logged.map((l) => l.outcome)).toEqual(["ack", "retry", "dead", "dead", "retry"]);
  // An archived message is a warning that says why, without the values of the body.
  expect(logged.map((l) => l.lvl)).toEqual(["info", "error", "warn", "warn", "info"]);
  expect(logged.map((l) => l.reason)).toEqual([
    undefined,
    undefined,
    expect.stringMatching(/^schema: /),
    "never valid",
    undefined,
  ]);
  expect(JSON.stringify(logged[2])).not.toContain("world");
  expect(logged[0]).toMatchObject({
    queue: "qj-events",
    type: "t",
    id: good.body.id,
    reqId: "req-1",
  });
});

it("uses the consumer default delay when no backoff is configured", async () => {
  const boom = fakeMessage(body(2));
  await runMessages(
    h.deps,
    { queue: "qj-webhooks", messages: [boom] },
    {
      schema: Schema,
      concurrency: "parallel",
      handle: async () => {
        throw new Error("db down");
      },
    },
  );
  expect(boom.retry).toHaveBeenCalledWith();
});

it("parses and classifies dead-letter keys", () => {
  expect(parseDeadLetterKey("dlq/qj-webhooks/2026-11-24/abc.json")).toEqual({
    queue: "qj-webhooks",
    day: "2026-11-24",
    messageId: "abc",
  });
  expect(parseDeadLetterKey("usage/x/2026-11.ndjson")).toBeNull();
  expect(originQueue({ type: "webhook.deliver" })).toBe("qj-webhooks");
  expect(originQueue({ type: "board.snapshotted" })).toBe("qj-events");
  expect(originQueue("garbage")).toBe("unknown");
  expect(deadLetterMessageId({ id: "not-a-uuid" }, "m-9")).toBe("m-9");
});
