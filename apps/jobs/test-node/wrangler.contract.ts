import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";

// biome-ignore lint/suspicious/noExplicitAny: tests assert on untyped file content
type Block = any;

const text = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const { config, error } = ts.parseConfigFileTextToJson("wrangler.jsonc", text);
const consumer = (c: Block, queue: string) =>
  c.queues.consumers.find((x: Block) => x.queue === queue);

it("declares the consumers, producer and crons of index 4.6", () => {
  expect(error).toBeUndefined();
  expect(consumer(config, "qj-events")).toMatchObject({
    queue: "qj-events",
    max_batch_size: 100,
    max_batch_timeout: 5,
    max_retries: 5,
    dead_letter_queue: "qj-dlq",
  });
  expect(consumer(config, "qj-webhooks")).toMatchObject({
    queue: "qj-webhooks",
    max_batch_size: 10,
    max_retries: 8,
    retry_delay: 30,
    dead_letter_queue: "qj-dlq",
  });
  expect(consumer(config, "qj-dlq")).toMatchObject({
    queue: "qj-dlq",
    max_batch_size: 100,
    max_batch_timeout: 30,
    max_retries: 3,
  });
  expect(config.queues.producers).toEqual([{ binding: "WEBHOOKS", queue: "qj-webhooks" }]);
  expect(config.triggers.crons).toEqual(["*/5 * * * *", "0 3 * * *"]);
  expect(config.workers_dev).toBe(false);
  expect(config.compatibility_date).toBe("2026-07-30");
});

it("suffixes every queue name on staging, including the dead letter queue", () => {
  const staging = config.env.staging;
  expect(consumer(staging, "qj-events-staging").dead_letter_queue).toBe("qj-dlq-staging");
  expect(consumer(staging, "qj-webhooks-staging").dead_letter_queue).toBe("qj-dlq-staging");
  expect(consumer(staging, "qj-dlq-staging").max_retries).toBe(3);
  expect(staging.queues.producers).toEqual([{ binding: "WEBHOOKS", queue: "qj-webhooks-staging" }]);
});
