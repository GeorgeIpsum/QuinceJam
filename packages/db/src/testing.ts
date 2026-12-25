// Other packages import this file inside workerd and type-check it without @types/node, so it has
// no static import of `node:*` or of the migrator, and reaches Node globals through local types.
import type { PlanId } from "@quincejam/entitlements";
import postgres from "postgres";
import { uuidv7 } from "uuidv7";
// Type-only: loads the module that the declaration below augments.
import type {} from "vitest";
import { createDbFromUrl, type Db, type DbOrTx } from "./client";
import { member, user, workspace } from "./schema";

declare module "vitest" {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

const DEFAULT_ADMIN_URL = "postgres://qj:qj@127.0.0.1:54329/postgres";

/** Creates an empty database with a random name and applies every migration. Node only. */
export async function createTestDatabase(): Promise<{
  url: string;
  db: Db;
  close(): Promise<void>;
  drop(): Promise<void>;
}> {
  const { process } = globalThis as { process?: { env: Record<string, string | undefined> } };
  const adminUrl = process?.env.TEST_DATABASE_URL ?? DEFAULT_ADMIN_URL;
  const name = `qj_test_${crypto.randomUUID().slice(-12)}`;
  await runAsAdmin(adminUrl, `CREATE DATABASE ${name}`);

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const { db, close } = createDbFromUrl(url.href);
  const drop = async () => {
    await close();
    await runAsAdmin(adminUrl, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  };

  try {
    const { migrate } = await import("drizzle-orm/postgres-js/migrator");
    await migrate(db, { migrationsFolder: await migrationsFolder() });
  } catch (err) {
    await drop();
    throw err;
  }
  return { url: url.href, db, close, drop };
}

async function migrationsFolder(): Promise<string> {
  const nodeUrl = "node:url";
  const { fileURLToPath }: { fileURLToPath(url: URL): string } = await import(
    /* @vite-ignore */ nodeUrl
  );
  const { url } = import.meta as unknown as { url: string };
  return fileURLToPath(new URL("../migrations", url));
}

/** Runs one statement on a short-lived connection; CREATE and DROP DATABASE need autocommit. */
async function runAsAdmin(adminUrl: string, statement: string): Promise<void> {
  const admin = postgres(adminUrl, { max: 1, connect_timeout: 3, onnotice: () => {} });
  try {
    await admin.unsafe(statement);
  } catch (err) {
    // The server answered, so it is reachable and its own message is the useful one.
    if (err instanceof postgres.PostgresError) throw err;
    const { hostname, port } = new URL(adminUrl);
    throw new Error(
      `Postgres is not reachable at ${hostname}:${port || "5432"}. Run "pnpm db:up" first.`,
      { cause: err },
    );
  } finally {
    await admin.end({ timeout: 5 });
  }
}

export async function makeUser(
  db: DbOrTx,
  overrides?: Partial<typeof user.$inferInsert>,
): Promise<typeof user.$inferSelect> {
  const id = overrides?.id ?? uuidv7();
  const rows = await db
    .insert(user)
    .values({
      name: "Test User",
      email: `user-${id}@example.test`,
      emailVerified: true,
      ...overrides,
      id,
    })
    .returning();
  return firstRow(rows);
}

/** Also inserts the owner's `member` row. `planId` has no effect yet. */
export async function makeWorkspace(
  db: DbOrTx,
  input: { ownerId: string; planId?: PlanId } & Partial<typeof workspace.$inferInsert>,
): Promise<typeof workspace.$inferSelect> {
  const { ownerId, planId: _planId, ...overrides } = input;
  const id = overrides.id ?? uuidv7();
  const rows = await db
    .insert(workspace)
    .values({ name: "Workspace", slug: `ws-${id}`, ...overrides, id })
    .returning();
  await db.insert(member).values({ id: uuidv7(), workspaceId: id, userId: ownerId, role: "owner" });
  return firstRow(rows);
}

export async function makeMember(
  db: DbOrTx,
  input: { workspaceId: string; userId: string; role?: "owner" | "admin" | "member" },
): Promise<typeof member.$inferSelect> {
  const rows = await db
    .insert(member)
    .values({ role: "member", ...input, id: uuidv7() })
    .returning();
  return firstRow(rows);
}

function firstRow<T>(rows: T[]): T {
  const [row] = rows;
  if (!row) throw new Error("The insert returned no row");
  return row;
}
