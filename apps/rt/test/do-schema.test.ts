import { runInDurableObject } from "cloudflare:test";
import {
  BOARD_ROOM_SCHEMA_VERSION,
  migrateBoardRoom,
  migrateSignaling,
  migrateWorkspaceMeter,
  WORKSPACE_METER_SCHEMA_VERSION,
} from "@quincejam/do-schema";
import { uuidv7 } from "uuidv7";
import { expect, it } from "vitest";
import { boardDo, meterDo, signalDo } from "./helpers/room";

const cols = (sql: SqlStorage, table: string) =>
  sql
    .exec(`PRAGMA table_info(${table})`)
    .toArray()
    .map(({ name, type, pk }) => ({ name, type, pk }));
const version = (sql: SqlStorage) => sql.exec("SELECT version FROM schema_version").toArray();
const tables = (sql: SqlStorage) =>
  sql
    .exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
    )
    .toArray()
    .map((r) => r.name);

it("BoardRoom tables match spec 5.2 and migrate is idempotent", async () => {
  await runInDurableObject(boardDo(uuidv7()), (_i, state) => {
    const sql = state.storage.sql;
    migrateBoardRoom(sql);
    migrateBoardRoom(sql);
    expect(version(sql)).toEqual([{ version: BOARD_ROOM_SCHEMA_VERSION }]);
    expect(BOARD_ROOM_SCHEMA_VERSION).toBe(1);
    expect(tables(sql)).toEqual(["meta", "schema_version", "snapshot", "updates"]);
    expect(cols(sql, "meta")).toEqual([
      { name: "k", type: "TEXT", pk: 1 },
      { name: "v", type: "BLOB", pk: 0 },
    ]);
    expect(cols(sql, "updates")).toEqual([
      { name: "seq", type: "INTEGER", pk: 1 },
      { name: "bytes", type: "BLOB", pk: 0 },
      { name: "author", type: "TEXT", pk: 0 },
      { name: "ts", type: "INTEGER", pk: 0 },
    ]);
    expect(cols(sql, "snapshot")).toEqual([
      { name: "part", type: "INTEGER", pk: 1 },
      { name: "bytes", type: "BLOB", pk: 0 },
    ]);
    expect(
      String(sql.exec("SELECT sql FROM sqlite_master WHERE name = 'updates'").one().sql),
    ).toContain("AUTOINCREMENT");
  });
});

it("WorkspaceMeter tables match spec 5.2", async () => {
  await runInDurableObject(meterDo(uuidv7()), (_i, state) => {
    const sql = state.storage.sql;
    migrateWorkspaceMeter(sql);
    migrateWorkspaceMeter(sql);
    expect(version(sql)).toEqual([{ version: WORKSPACE_METER_SCHEMA_VERSION }]);
    expect(cols(sql, "counters")).toEqual([
      { name: "feature_key", type: "TEXT", pk: 1 },
      { name: "period_start", type: "TEXT", pk: 2 },
      { name: "qty", type: "INTEGER", pk: 0 },
      { name: "dirty", type: "INTEGER", pk: 0 },
    ]);
    expect(cols(sql, "ent_cache")).toEqual([
      { name: "k", type: "TEXT", pk: 1 },
      { name: "json", type: "TEXT", pk: 0 },
      { name: "fetched_at", type: "INTEGER", pk: 0 },
    ]);
  });
});

it("Signaling persists nothing but schema_version", async () => {
  await runInDurableObject(signalDo(uuidv7()), (_i, state) => {
    migrateSignaling(state.storage.sql);
    expect(tables(state.storage.sql)).toEqual(["schema_version"]);
  });
});
