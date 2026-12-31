import { runInDurableObject } from "cloudflare:test";
import { migrateBoardRoom } from "@quincejam/do-schema";
import { uuidv7 } from "uuidv7";
import { expect, it } from "vitest";
import { BoardStore } from "../src/board/store";
import { boardDo } from "./helpers/room";

const withStore = <R>(fn: (s: BoardStore, sql: SqlStorage) => R) =>
  runInDurableObject(boardDo(uuidv7()), (_i, state) => {
    migrateBoardRoom(state.storage.sql);
    return fn(new BoardStore(state.storage), state.storage.sql);
  });
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return null;
};

it("starts empty, records identity, appends update rows with explicit seq", () =>
  withStore((s, sql) => {
    expect(s.meta()).toEqual({
      boardId: null,
      workspaceId: null,
      codec: null,
      schemaVersion: null,
      snapshotSeq: 0,
      snapshotVv: null,
      snapshotKey: null,
      sizeBytes: 0,
      flushedVv: null,
      snapshotAt: null,
      revokedBefore: null,
    });
    expect(s.load()).toEqual({ snapshot: null, updates: [] });
    const [b, w] = [uuidv7(), uuidv7()];
    s.setIdentity(b, w);
    s.setIdentity(b, w);
    expect(s.meta()).toMatchObject({
      boardId: b,
      workspaceId: w,
      codec: "loro-v1",
      schemaVersion: 0,
    });
    expect(code(() => s.setIdentity(uuidv7(), w))).toBe("TICKET_INVALID");
    expect(code(() => s.setIdentity(b, uuidv7()))).toBe("TICKET_INVALID");
    expect(s.appendUpdate(Uint8Array.of(1, 2, 3), "u1", Uint8Array.of(9), 1_000)).toBe(1);
    expect(s.appendUpdate(Uint8Array.of(4), "multi", Uint8Array.of(8), 2_000)).toBe(2);
    expect(
      sql.exec("SELECT seq, author, ts, length(bytes) AS n FROM updates ORDER BY seq").toArray(),
    ).toEqual([
      { seq: 1, author: "u1", ts: 1_000, n: 3 },
      { seq: 2, author: "multi", ts: 2_000, n: 1 },
    ]);
    expect(s.meta()).toMatchObject({ sizeBytes: 4, flushedVv: Uint8Array.of(8) });
    expect(s.updateStats()).toEqual({ rows: 2, bytes: 4, oldestTs: 1_000 });
    expect(s.lastSeq()).toBe(2);
    expect(s.load()).toEqual({
      snapshot: null,
      updates: [Uint8Array.of(1, 2, 3), Uint8Array.of(4)],
    });
  }));

it("writeSnapshot chunks at 900,000 bytes, drops folded rows, keeps seq monotonic", () =>
  withStore((s, sql) => {
    const b = uuidv7();
    s.setIdentity(b, uuidv7());
    s.appendUpdate(Uint8Array.of(1), "u1", Uint8Array.of(1), 1_000);
    s.appendUpdate(Uint8Array.of(2), "u1", Uint8Array.of(2), 2_000);
    const snap = new Uint8Array(2_000_001).fill(7);
    snap.set([1, 2, 3, 4], 899_998); // across the first chunk boundary, so chunk order matters
    s.writeSnapshot(snap, 2, Uint8Array.of(5), 3_000);
    expect(
      sql.exec("SELECT part, length(bytes) AS n FROM snapshot ORDER BY part").toArray(),
    ).toEqual([
      { part: 0, n: 900_000 },
      { part: 1, n: 900_000 },
      { part: 2, n: 200_001 },
    ]);
    expect(s.updateStats()).toEqual({ rows: 0, bytes: 0, oldestTs: null });
    expect(s.meta()).toMatchObject({
      snapshotSeq: 2,
      snapshotVv: Uint8Array.of(5),
      flushedVv: Uint8Array.of(5),
      sizeBytes: 2_000_001,
      snapshotAt: 3_000,
      snapshotKey: null,
    });
    expect(s.load()).toEqual({ snapshot: snap, updates: [] });
    expect(s.snapshotUploadPending()).toBe(true);
    s.setSnapshotKey(`boards/${b}/snap/2.loro`);
    expect(s.snapshotUploadPending()).toBe(false);
    expect(s.appendUpdate(Uint8Array.of(3), "u1", Uint8Array.of(6), 4_000)).toBe(3); // not 1
    expect(s.meta().sizeBytes).toBe(2_000_002);
    s.writeSnapshot(Uint8Array.of(1, 2), 3, Uint8Array.of(6), 5_000);
    expect(sql.exec("SELECT count(*) AS n FROM snapshot").one().n).toBe(1);
    expect(s.snapshotUploadPending()).toBe(true);
    expect(
      sql
        .exec("SELECT k FROM meta ORDER BY k")
        .toArray()
        .map((r) => r.k),
    ).toEqual([
      "board_id",
      "codec",
      "flushed_vv",
      "schema_version",
      "size_bytes",
      "snapshot_at",
      "snapshot_key",
      "snapshot_seq",
      "snapshot_vv",
      "workspace_id",
    ]);
    expect(
      sql
        .exec("SELECT k FROM meta WHERE typeof(v) = 'integer' ORDER BY k")
        .toArray()
        .map((r) => r.k),
    ).toEqual(["schema_version", "size_bytes", "snapshot_at", "snapshot_seq"]);
  }));
