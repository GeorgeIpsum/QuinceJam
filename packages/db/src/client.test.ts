import { sql } from "drizzle-orm";
import { expect, inject, test } from "vitest";
import { createDb, type DbClient } from "./index";

const url = inject("databaseUrl");
const env = {
  HYPERDRIVE: { connectionString: `${url}?application_name=qj-cached` },
  HYPERDRIVE_NOCACHE: { connectionString: `${url}?application_name=qj-nocache` },
};
const appName = async (c: DbClient) => {
  try {
    return (await c.db.execute(sql`select current_setting('application_name') as n`))[0]?.n;
  } finally {
    await c.close();
  }
};

test("mode picks the binding", async () => {
  expect(await appName(createDb(env, "cached"))).toBe("qj-cached");
  expect(await appName(createDb(env, "nocache"))).toBe("qj-nocache");
});

test("nocache falls back to HYPERDRIVE when HYPERDRIVE_NOCACHE is absent", async () => {
  expect(await appName(createDb({ HYPERDRIVE: env.HYPERDRIVE }, "nocache"))).toBe("qj-cached");
});

test("uses the options Hyperdrive requires", async () => {
  const c = createDb(env, "cached");
  const options = (c.db as unknown as { $client: { options: Record<string, unknown> } }).$client
    .options;
  expect([options.max, options.fetch_types, options.prepare]).toEqual([5, false, true]);
  await c.close();
});

test("close ends the client", async () => {
  const c = createDb(env, "cached");
  await c.db.execute(sql`select 1`);
  await c.close();
  await expect(c.db.execute(sql`select 1`)).rejects.toThrow();
});
