import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, inject } from "vitest";
import { createDbFromUrl, type Db, type DbClient } from "./client";

/** Opens a client on the run's test database for the calling file; call the result inside tests. */
export function useTestDb(opts?: { max?: number }): () => Db {
  let client: DbClient | undefined;
  beforeAll(() => {
    client = createDbFromUrl(inject("databaseUrl"), opts);
  });
  afterAll(() => client?.close());
  return () => {
    if (!client)
      throw new Error("useTestDb: the database is only available inside tests and hooks");
    return client.db;
  };
}

/** Column name to normalized type in column order, with a "?" suffix when nullable. */
export async function describeTable(db: Db, table: string): Promise<Record<string, string>> {
  const columns = await db.execute<{ name: string; type: string; nullable: boolean }>(sql`
    select attname as name, format_type(atttypid, atttypmod) as type, not attnotnull as nullable
    from pg_attribute
    where attrelid = ${`public.${table}`}::text::regclass and attnum > 0 and not attisdropped
    order by attnum`);
  return Object.fromEntries(
    columns.map((c) => [c.name, normalizeType(c.type) + (c.nullable ? "?" : "")]),
  );
}

export function normalizeType(sqlType: string): string {
  return sqlType
    .replace("timestamp with time zone", "timestamptz")
    .replace(/^character\(/, "char(");
}

/** SQLSTATE of a driver error, looking through Drizzle's wrapper first. */
export function pgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } } | null | undefined;
  return e?.cause?.code ?? e?.code;
}

export async function expectPgError(promise: PromiseLike<unknown>, code: string): Promise<void> {
  const outcome = await Promise.resolve(promise).then(
    () => ({ rejected: false as const }),
    (err: unknown) => ({ rejected: true as const, err }),
  );
  if (!outcome.rejected) {
    expect.fail(`expected the query to fail with SQLSTATE ${code}, but it succeeded`);
  }
  expect(pgCode(outcome.err), String(outcome.err)).toBe(code);
}
