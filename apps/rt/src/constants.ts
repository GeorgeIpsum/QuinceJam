/** Delay between the first unsaved update and the alarm that flushes it. */
export const FLUSH_DELAY_MS = 2_000;

// A snapshot runs when any one of these is reached.
export const SNAPSHOT_MAX_UPDATE_ROWS = 200;
export const SNAPSHOT_MAX_UPDATE_BYTES = 1_000_000;
/** Age of the oldest update row that is not in a snapshot yet. */
export const SNAPSHOT_ACTIVITY_MS = 60_000;

/** Keeps every BLOB below the 2 MB limit of a SQLite row. */
export const SNAPSHOT_CHUNK_BYTES = 900_000;
export const BLOB_RETRY_MS = 30_000;

/** Platform limit of a serialized WebSocket attachment. */
export const ATTACHMENT_MAX_BYTES = 16_384;

export const ENT_CACHE_TTL_MS = 300_000;
export const METER_FLUSH_MS = 60_000;
/** The `period_start` of counters that never reset. */
export const LIFETIME_PERIOD_START = "1970-01-01";
