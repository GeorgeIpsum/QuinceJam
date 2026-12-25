import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { blobKeys, parseBoardSnapshotKey } from "./keys";

test("key formats from spec 5.3 and index 5.2", () => {
  expect(blobKeys.boardSnapshot("b1", 42)).toBe("boards/b1/snap/42.loro");
  expect(blobKeys.boardSnapshotPrefix("b1")).toBe("boards/b1/snap/");
  expect(blobKeys.boardVersion("b1", "v1")).toBe("boards/b1/versions/v1.loro");
  expect(blobKeys.boardThumb("b1")).toBe("boards/b1/thumb.png");
  expect(blobKeys.upload("w1", "u1", "png")).toBe("uploads/w1/u1.png");
  expect(blobKeys.usageLedger("w1", "2026-12")).toBe("usage/w1/2026-12.ndjson");
  expect(blobKeys.auditExport("w1", "2026-12-25")).toBe("audit/w1/2026-12-25.ndjson");
  expect(blobKeys.exportZip("j1")).toBe("exports/j1.zip");
  expect(blobKeys.deadLetter("qj-events", "2026-12-25", "m1")).toBe(
    "dlq/qj-events/2026-12-25/m1.json",
  );
  expect(blobKeys.outbox("ab12")).toBe("outbox/ab12.json");
  expect(blobKeys.health("api")).toBe("_health/api.txt");
});

test("inputs that would produce a wrong key are rejected", () => {
  expect(blobKeys.upload("w1", "u1", ".PNG")).toBe("uploads/w1/u1.png");
  for (const ext of ["", "../x", "a/b", "tar.gz", "x".repeat(17)])
    expect(() => blobKeys.upload("w1", "u1", ext)).toThrow(RangeError);
  for (const seq of [-1, 1.5, Number.NaN])
    expect(() => blobKeys.boardSnapshot("b1", seq)).toThrow(RangeError);
  expect(() => blobKeys.usageLedger("w1", "2026-12-25")).toThrow(RangeError);
  expect(() => blobKeys.auditExport("w1", "2026-12")).toThrow(RangeError);
  expect(() => blobKeys.deadLetter("qj-events", "yesterday", "m1")).toThrow(RangeError);
});

test("parseBoardSnapshotKey round-trips and returns null for anything else", () => {
  expect(
    parseBoardSnapshotKey(blobKeys.boardSnapshot("0193c1a0-7b1e-7000-8000-000000000001", 7)),
  ).toEqual({ boardId: "0193c1a0-7b1e-7000-8000-000000000001", seq: 7 });
  for (const key of [
    "boards/b1/thumb.png",
    "boards/b1/snap/x.loro",
    "boards/b1/snap/-1.loro",
    "boards/b1/snap/7.loro.tmp",
    "boards/b1/versions/7.loro",
    "x/boards/b1/snap/7.loro",
    "boards//snap/7.loro",
  ]) {
    expect(parseBoardSnapshotKey(key)).toBeNull();
  }
});

test("keys.ts stays a pure module", () => {
  expect(readFileSync(new URL("./keys.ts", import.meta.url), "utf8")).not.toMatch(/^\s*import\s/m);
});
