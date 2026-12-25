import { sql } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { useTestDb } from "./test-helpers";
import { createTestDatabase } from "./testing";

const db = useTestDb();
const one = async <T>(q: ReturnType<typeof sql>) => (await db().execute(q))[0] as T;

test("server is Postgres 18", async () => {
  const { v } = await one<{ v: number }>(
    sql`select current_setting('server_version_num')::int / 10000 as v`,
  );
  expect(v).toBe(18);
});

test("extensions: pg_partman in schema partman, vector, pg_stat_statements; no vector columns", async () => {
  const { exts } = await one<{ exts: string }>(sql`
    select string_agg(e.extname || '@' || n.nspname, ',' order by e.extname) as exts
    from pg_extension e join pg_namespace n on n.oid = e.extnamespace
    where e.extname in ('pg_partman', 'vector', 'pg_stat_statements')`);
  expect(exts).toBe("pg_partman@partman,pg_stat_statements@public,vector@public");
  await expect(db().execute(sql`select 1 from pg_stat_statements limit 1`)).resolves.toBeDefined();
  const { n } = await one<{ n: number }>(
    sql`select count(*)::int as n from information_schema.columns where udt_name = 'vector'`,
  );
  expect(n).toBe(0);
});

test("role app_user exists, cannot log in, and the migrating role may SET ROLE to it", async () => {
  const row = await one<{ login: boolean; can_set: boolean }>(sql`
    select rolcanlogin as login, pg_has_role(current_user, 'app_user', 'SET') as can_set from pg_roles where rolname = 'app_user'`);
  expect(row).toEqual({ login: false, can_set: true });
});

test("createTestDatabase gives isolated migrated databases, concurrently, and drop removes them", async () => {
  const [a, b] = await Promise.all([createTestDatabase(), createTestDatabase()]);
  expect(a.url).toMatch(/\/qj_test_[0-9a-f]{12}$/);
  expect(a.url).not.toBe(b.url);
  const name = a.url.split("/").pop();
  expect(
    (await a.db.execute(sql`select count(*)::int as n from drizzle.__drizzle_migrations`))[0]?.n,
  ).toBeGreaterThan(0);
  await a.drop();
  await b.drop();
  const { n } = await one<{ n: number }>(
    sql`select count(*)::int as n from pg_database where datname = ${name}`,
  );
  expect(n).toBe(0);
});

test("an unreachable Postgres fails fast and names the fix", async () => {
  vi.stubEnv("TEST_DATABASE_URL", "postgres://qj:qj@127.0.0.1:1/postgres");
  await expect(createTestDatabase()).rejects.toThrow(/pnpm db:up/);
  vi.unstubAllEnvs();
});
