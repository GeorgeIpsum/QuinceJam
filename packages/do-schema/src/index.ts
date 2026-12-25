/** One entry per schema version, in order; each entry is the list of statements of that version. */
type Migrations = readonly (readonly string[])[];

const BOARD_ROOM_MIGRATIONS: Migrations = [
  [
    "CREATE TABLE meta (k TEXT PRIMARY KEY, v BLOB)",
    `CREATE TABLE updates (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      bytes BLOB NOT NULL,
      author TEXT NOT NULL,
      ts INTEGER NOT NULL
    )`,
    "CREATE TABLE snapshot (part INTEGER PRIMARY KEY, bytes BLOB NOT NULL)",
  ],
];

const WORKSPACE_METER_MIGRATIONS: Migrations = [
  [
    `CREATE TABLE counters (
      feature_key TEXT NOT NULL,
      period_start TEXT NOT NULL,
      qty INTEGER NOT NULL DEFAULT 0,
      dirty INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (feature_key, period_start)
    )`,
    "CREATE TABLE ent_cache (k TEXT PRIMARY KEY, json TEXT NOT NULL, fetched_at INTEGER NOT NULL)",
  ],
];

// Signaling holds no data: version 1 has no tables of its own.
const SIGNALING_MIGRATIONS: Migrations = [[]];

export const BOARD_ROOM_SCHEMA_VERSION = BOARD_ROOM_MIGRATIONS.length;
export const WORKSPACE_METER_SCHEMA_VERSION = WORKSPACE_METER_MIGRATIONS.length;

export function migrateBoardRoom(sql: SqlStorage): void {
  migrate(sql, BOARD_ROOM_MIGRATIONS);
}

export function migrateWorkspaceMeter(sql: SqlStorage): void {
  migrate(sql, WORKSPACE_METER_MIGRATIONS);
}

export function migrateSignaling(sql: SqlStorage): void {
  migrate(sql, SIGNALING_MIGRATIONS);
}

function migrate(sql: SqlStorage, migrations: Migrations): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS schema_version (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL
    )`,
  );
  const [row] = sql.exec<{ version: number }>("SELECT version FROM schema_version").toArray();
  const stored = row?.version ?? 0;
  // Also true after a rollback to older code: the row must keep the newer version.
  if (stored >= migrations.length) return;
  for (const statements of migrations.slice(stored)) {
    for (const statement of statements) sql.exec(statement);
  }
  sql.exec(
    `INSERT INTO schema_version (id, version) VALUES (1, ?)
     ON CONFLICT (id) DO UPDATE SET version = excluded.version`,
    migrations.length,
  );
}
