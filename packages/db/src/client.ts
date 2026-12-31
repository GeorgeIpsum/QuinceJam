import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

export type Db = PostgresJsDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbOrTx = Db | Tx;

export interface DbClient {
  db: Db;
  close(): Promise<void>;
}

/** The part of the Workers `Hyperdrive` binding this package reads. */
export interface HyperdriveLike {
  connectionString: string;
}

export interface DbEnv {
  HYPERDRIVE: HyperdriveLike;
  HYPERDRIVE_NOCACHE?: HyperdriveLike;
}

export type DbMode = "cached" | "nocache";

/**
 * One client per request or per Durable Object call. "nocache" falls back to HYPERDRIVE when
 * HYPERDRIVE_NOCACHE is absent.
 */
export function createDb(env: DbEnv, mode: DbMode): DbClient {
  const cached = env.HYPERDRIVE.connectionString;
  const url = mode === "nocache" ? (env.HYPERDRIVE_NOCACHE?.connectionString ?? cached) : cached;
  // The options of Cloudflare's Hyperdrive guide. Never set `prepare: false` or a `connection`
  // option that sets session state here.
  const client = postgres(url, { max: 5, fetch_types: false, prepare: true });
  return { db: drizzle(client, { schema }), close: () => client.end({ timeout: 5 }) };
}

/** Client for Node scripts, migrations and tests. */
export function createDbFromUrl(url: string, opts?: { max?: number }): DbClient {
  const client = postgres(url, { max: opts?.max ?? 4, fetch_types: false, onnotice: () => {} });
  return { db: drizzle(client, { schema }), close: () => client.end({ timeout: 5 }) };
}
