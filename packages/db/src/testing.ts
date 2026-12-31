// Other packages import this file inside workerd and type-check it without @types/node, so it has
// no static import of `node:*` or of the migrator, and reaches Node globals through local types.
import type { PlanId } from "@quincejam/entitlements";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import { uuidv7 } from "uuidv7";
// Type-only: loads the module that the declaration below augments.
import type {} from "vitest";
import { createDbFromUrl, type Db, type DbOrTx } from "./client";
import { sha256Hex } from "./hash";
import {
  apiKeys,
  boards,
  member,
  shareLinks,
  subscriptions,
  user,
  webhooks,
  workspace,
} from "./schema";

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

/**
 * Empties every table of schema `public` except the seeded `plans` and `plan_features`, and restarts
 * identity columns. Partitions are emptied through their parent.
 */
export async function truncateAll(db: Db): Promise<void> {
  const tables = await db.execute<{ name: string }>(sql`
    select c.relname as name
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition
      and c.relname not in ('plans', 'plan_features')`);
  const names = tables.map(({ name }) => sql`public.${sql.identifier(name)}`);
  await db.execute(sql`truncate ${sql.join(names, sql`, `)} restart identity cascade`);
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

/** Also inserts the owner's `member` row and, with `planId`, a comped subscription to that plan. */
export async function makeWorkspace(
  db: DbOrTx,
  input: { ownerId: string; planId?: PlanId } & Partial<typeof workspace.$inferInsert>,
): Promise<typeof workspace.$inferSelect> {
  const { ownerId, planId, ...overrides } = input;
  const id = overrides.id ?? uuidv7();
  const rows = await db
    .insert(workspace)
    .values({ name: "Workspace", slug: `ws-${id}`, ...overrides, id })
    .returning();
  await db.insert(member).values({ id: uuidv7(), workspaceId: id, userId: ownerId, role: "owner" });
  if (planId) {
    await db
      .insert(subscriptions)
      .values({ id: uuidv7(), workspaceId: id, planId, status: "comped" });
  }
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

/** Inserts only the board row, without a `board_acl` row for its creator. */
export async function makeBoard(
  db: DbOrTx,
  input: { workspaceId: string; createdBy: string } & Partial<typeof boards.$inferInsert>,
): Promise<typeof boards.$inferSelect> {
  const id = input.id ?? uuidv7();
  const rows = await db
    .insert(boards)
    .values({ title: "Board", slug: `board-${id}`, ...input, id })
    .returning();
  return firstRow(rows);
}

/** Returns the plain token too; the row holds only its hash. */
export async function makeShareLink(
  db: DbOrTx,
  input: {
    boardId: string;
    createdBy: string;
    role?: "editor" | "commenter" | "viewer";
  } & Partial<typeof shareLinks.$inferInsert>,
): Promise<{ row: typeof shareLinks.$inferSelect; token: string }> {
  const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const rows = await db
    .insert(shareLinks)
    .values({
      tokenHash: await sha256Hex(token),
      role: "viewer",
      ...input,
      id: input.id ?? uuidv7(),
    })
    .returning();
  return { row: firstRow(rows), token };
}

/** Returns the plain key too; the row holds only its prefix and hash. */
export async function makeApiKey(
  db: DbOrTx,
  input: { workspaceId: string; userId: string; scopes?: string[] },
): Promise<{ row: typeof apiKeys.$inferSelect; key: string }> {
  const prefix = randomPrefix();
  const key = `qj_test_${prefix}_${randomHex(32)}`;
  const rows = await db
    .insert(apiKeys)
    .values({
      name: "Test key",
      scopes: ["boards:read", "boards:write"],
      ...input,
      id: uuidv7(),
      prefix,
      keyHash: await sha256Hex(key),
    })
    .returning();
  return { row: firstRow(rows), key };
}

/** Returns the plain secret too, which matches the row unless `secretHash` is overridden. */
export async function makeWebhook(
  db: DbOrTx,
  input: { workspaceId: string; events?: string[] } & Partial<typeof webhooks.$inferInsert>,
): Promise<{ row: typeof webhooks.$inferSelect; secret: string }> {
  const secret = `whsec_${randomHex(32)}`;
  const rows = await db
    .insert(webhooks)
    .values({
      url: "https://example.test/hook",
      secretHash: await sha256Hex(secret),
      events: ["ping", "board.created", "board.updated", "board.deleted", "board.snapshotted"],
      ...input,
      id: input.id ?? uuidv7(),
    })
    .returning();
  return { row: firstRow(rows), secret };
}

/** Eight characters of [a-z0-9]. */
function randomPrefix(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (byte) => alphabet.charAt(byte % alphabet.length)).join("");
}

function randomHex(byteCount: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteCount));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function firstRow<T>(rows: T[]): T {
  const [row] = rows;
  if (!row) throw new Error("The insert returned no row");
  return row;
}
