import { env } from "cloudflare:workers";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createDeps } from "../src/deps";
import { getJobState, setJobState } from "../src/job-state";
import { type Harness, harness } from "./helpers";

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.close());

it("upserts and reads job_state values", async () => {
  expect(await getJobState(h.db, "usage.rollup.watermark")).toBeNull();
  await setJobState(h.db, "usage.rollup.watermark", { lastId: 7 });
  await setJobState(h.db, "usage.rollup.watermark", { lastId: 9 });
  expect(await getJobState<{ lastId: number }>(h.db, "usage.rollup.watermark")).toEqual({
    lastId: 9,
  });
});

it("builds deps on the nocache client with a late-bound fetch and a jobs logger", async () => {
  const { deps, close } = createDeps(env);
  expect(deps.reqId).toMatch(/^[0-9a-f-]{36}$/);
  expect((await deps.db.execute(sql`select 1 as one`))[0]).toEqual({ one: 1 });
  await close();
  h.deps.log.info("hello", { wid: "w" });
  expect(h.lines.at(-1)).toMatchObject({
    svc: "jobs",
    msg: "hello",
    wid: "w",
    reqId: h.deps.reqId,
  });
});
