import { expect, it } from "vitest";
import { shouldSnapshot } from "../src/board/policy";
import * as C from "../src/constants";
import { newBucket, takeToken } from "../src/ws/bucket";

it("constants carry the spec values", () => {
  expect(C).toMatchObject({
    FLUSH_DELAY_MS: 2_000,
    SNAPSHOT_MAX_UPDATE_ROWS: 200,
    SNAPSHOT_MAX_UPDATE_BYTES: 1_000_000,
    SNAPSHOT_ACTIVITY_MS: 60_000,
    SNAPSHOT_CHUNK_BYTES: 900_000,
    BLOB_RETRY_MS: 30_000,
    ATTACHMENT_MAX_BYTES: 16_384,
    ENT_CACHE_TTL_MS: 300_000,
    METER_FLUSH_MS: 60_000,
    LIFETIME_PERIOD_START: "1970-01-01",
  });
});

it("shouldSnapshot: 200 rows, 1 MB, 60 s of activity, or an empty room with rows", () => {
  const base = { rows: 1, bytes: 10, oldestTs: 1_000, now: 2_000, sockets: 1 };
  expect(shouldSnapshot(base)).toBe(false);
  expect(shouldSnapshot({ ...base, rows: 199 })).toBe(false);
  expect(shouldSnapshot({ ...base, rows: 200 })).toBe(true);
  expect(shouldSnapshot({ ...base, bytes: 999_999 })).toBe(false);
  expect(shouldSnapshot({ ...base, bytes: 1_000_000 })).toBe(true);
  expect(shouldSnapshot({ ...base, now: 60_999 })).toBe(false);
  expect(shouldSnapshot({ ...base, now: 61_000 })).toBe(true);
  expect(shouldSnapshot({ ...base, sockets: 0 })).toBe(true);
  expect(shouldSnapshot({ rows: 0, bytes: 0, oldestTs: null, now: 9e12, sockets: 0 })).toBe(false);
});

it("token bucket: 120 frames per second, capped at 120, never refills backwards", () => {
  let b = newBucket(0);
  expect(b).toEqual({ t: 120, at: 0 });
  for (let i = 0; i < 120; i++) {
    const r = takeToken(b, 0);
    expect(r.ok).toBe(true);
    b = r.bucket;
  }
  expect(takeToken(b, 0)).toEqual({ ok: false, bucket: { t: 0, at: 0 } });
  expect(takeToken(b, 500)).toEqual({ ok: true, bucket: { t: 59, at: 500 } });
  expect(takeToken(b, 10_000)).toEqual({ ok: true, bucket: { t: 119, at: 10_000 } });
  expect(takeToken({ t: 0, at: 1_000 }, 900)).toEqual({ ok: false, bucket: { t: 0, at: 1_000 } });
});
