import { blobKeys } from "@quincejam/db/keys";
import { DOC_CODEC, DOC_SCHEMA_VERSION } from "@quincejam/protocol/constants";
import { QjError } from "@quincejam/protocol/errors";
import { SNAPSHOT_CHUNK_BYTES } from "../constants";

export interface BoardMeta {
  boardId: string | null;
  workspaceId: string | null;
  codec: string | null;
  schemaVersion: number | null;
  snapshotSeq: number;
  snapshotVv: Uint8Array | null;
  snapshotKey: string | null;
  sizeBytes: number;
  flushedVv: Uint8Array | null;
  snapshotAt: number | null;
  /** Epoch seconds. A ticket issued then or earlier is refused; null when none is. */
  revokedBefore: number | null;
}

type MetaKey =
  | "board_id"
  | "workspace_id"
  | "codec"
  | "schema_version"
  | "snapshot_seq"
  | "snapshot_vv"
  | "snapshot_key"
  | "size_bytes"
  | "flushed_vv"
  | "snapshot_at"
  | "revoked_before";

/** The persisted state of one board. Expects the tables of `migrateBoardRoom`. */
export class BoardStore {
  private readonly sql: SqlStorage;

  constructor(private readonly storage: DurableObjectStorage) {
    this.sql = storage.sql;
  }

  meta(): BoardMeta {
    const rows = this.sql.exec<{ k: string; v: SqlStorageValue }>("SELECT k, v FROM meta");
    const values = new Map([...rows].map(({ k, v }) => [k, v]));
    const text = (k: MetaKey) => (values.get(k) ?? null) as string | null;
    const integer = (k: MetaKey) => (values.get(k) ?? null) as number | null;
    const blob = (k: MetaKey) => {
      const value = values.get(k) as ArrayBuffer | undefined;
      return value ? new Uint8Array(value) : null;
    };
    return {
      boardId: text("board_id"),
      workspaceId: text("workspace_id"),
      codec: text("codec"),
      schemaVersion: integer("schema_version"),
      snapshotSeq: integer("snapshot_seq") ?? 0,
      snapshotVv: blob("snapshot_vv"),
      snapshotKey: text("snapshot_key"),
      sizeBytes: integer("size_bytes") ?? 0,
      flushedVv: blob("flushed_vv"),
      snapshotAt: integer("snapshot_at"),
      revokedBefore: integer("revoked_before"),
    };
  }

  /**
   * Writes board_id, workspace_id, codec and schema_version. Idempotent for the same ids; throws
   * TICKET_INVALID when another board or workspace is stored.
   */
  setIdentity(boardId: string, workspaceId: string): void {
    const stored = this.meta();
    if (stored.boardId !== null || stored.workspaceId !== null) {
      if (stored.boardId === boardId && stored.workspaceId === workspaceId) return;
      throw new QjError("TICKET_INVALID", "The ticket does not match this board");
    }
    this.storage.transactionSync(() => {
      this.setMeta("board_id", boardId);
      this.setMeta("workspace_id", workspaceId);
      this.setMeta("codec", DOC_CODEC);
      this.setMeta("schema_version", DOC_SCHEMA_VERSION);
    });
  }

  /** Refuses the tickets issued up to `at`, in epoch seconds. Never moves the time back. */
  revokeBefore(at: number): void {
    this.setMeta("revoked_before", Math.max(at, this.meta().revokedBefore ?? 0));
  }

  /** The highest seq ever persisted, also when its row was folded into a snapshot; 0 when empty. */
  lastSeq(): number {
    const { seq } = this.sql
      .exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM updates")
      .one();
    return Math.max(this.meta().snapshotSeq, seq ?? 0);
  }

  load(): { snapshot: Uint8Array | null; updates: Uint8Array[] } {
    const rows = this.sql.exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM updates ORDER BY seq");
    return {
      snapshot: this.snapshotBytes(),
      updates: [...rows].map((row) => new Uint8Array(row.bytes)),
    };
  }

  /** Adds one update row and returns its seq. */
  appendUpdate(bytes: Uint8Array, author: string, flushedVv: Uint8Array, ts: number): number {
    return this.storage.transactionSync(() => {
      const seq = this.lastSeq() + 1;
      this.sql.exec(
        "INSERT INTO updates (seq, bytes, author, ts) VALUES (?, ?, ?, ?)",
        seq,
        bytes,
        author,
        ts,
      );
      this.setMeta("flushed_vv", flushedVv);
      this.setMeta("size_bytes", this.meta().sizeBytes + bytes.length);
      return seq;
    });
  }

  /**
   * Replaces the snapshot and drops the update rows it contains (those up to `seq`). Leaves
   * snapshot_key alone, so `snapshotUploadPending` is true until `setSnapshotKey`.
   */
  writeSnapshot(bytes: Uint8Array, seq: number, vv: Uint8Array, ts: number): void {
    this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM snapshot");
      for (let part = 0; part * SNAPSHOT_CHUNK_BYTES < bytes.length; part++) {
        const start = part * SNAPSHOT_CHUNK_BYTES;
        this.sql.exec(
          "INSERT INTO snapshot (part, bytes) VALUES (?, ?)",
          part,
          bytes.subarray(start, start + SNAPSHOT_CHUNK_BYTES),
        );
      }
      this.sql.exec("DELETE FROM updates WHERE seq <= ?", seq);
      this.setMeta("snapshot_seq", seq);
      this.setMeta("snapshot_vv", vv);
      this.setMeta("flushed_vv", vv);
      this.setMeta("snapshot_at", ts);
      this.setMeta("size_bytes", bytes.length + this.updateStats().bytes);
    });
  }

  setSnapshotKey(key: string): void {
    this.setMeta("snapshot_key", key);
  }

  snapshotBytes(): Uint8Array | null {
    const rows = this.sql.exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM snapshot ORDER BY part");
    const chunks = [...rows].map((row) => new Uint8Array(row.bytes));
    if (chunks.length === 0) return null;
    const joined = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.length;
    }
    return joined;
  }

  /** True when the stored snapshot has not reached blob storage under its own key. */
  snapshotUploadPending(): boolean {
    const { n } = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM snapshot").one();
    const { boardId, snapshotSeq, snapshotKey } = this.meta();
    if (n === 0 || boardId === null) return false;
    return snapshotKey !== blobKeys.boardSnapshot(boardId, snapshotSeq);
  }

  /** Describes the update rows that are not in a snapshot yet. */
  updateStats(): { rows: number; bytes: number; oldestTs: number | null } {
    return this.sql
      .exec<{ rows: number; bytes: number; oldestTs: number | null }>(
        `SELECT count(*) AS rows, coalesce(sum(length(bytes)), 0) AS bytes, min(ts) AS oldestTs
         FROM updates`,
      )
      .one();
  }

  private setMeta(key: MetaKey, value: string | number | Uint8Array): void {
    // workerd binds every number as REAL, and the untyped column `v` would keep it that way.
    const placeholder = typeof value === "number" ? "CAST(? AS INTEGER)" : "?";
    this.sql.exec(
      `INSERT INTO meta (k, v) VALUES (?, ${placeholder})
       ON CONFLICT (k) DO UPDATE SET v = excluded.v`,
      key,
      value,
    );
  }
}
