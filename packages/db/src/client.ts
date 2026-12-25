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

/** Client for Node scripts, migrations and tests. */
export function createDbFromUrl(url: string, opts?: { max?: number }): DbClient {
  const client = postgres(url, { max: opts?.max ?? 4, fetch_types: false, onnotice: () => {} });
  return { db: drizzle(client, { schema }), close: () => client.end({ timeout: 5 }) };
}
