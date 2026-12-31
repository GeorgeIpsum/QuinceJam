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

/**
 * Sends `perTick` frames every `tickMs` to a new bucket. Returns the number of the first frame that
 * is refused, or null when all `frames` pass.
 */
function firstRefused(frames: number, tickMs: number, perTick = 1): number | null {
  let b = newBucket(0);
  for (let i = 0; i < frames; i++) {
    const r = takeToken(b, Math.floor(i / perTick) * tickMs);
    if (!r.ok) return i + 1;
    b = r.bucket;
  }
  return null;
}

it("token bucket: a steady 120 frames per second always passes, a faster stream runs dry", () => {
  // Three frames every 25 ms are 120 a second, four are 160.
  expect(firstRefused(120_000, 25, 3)).toBeNull();
  // Each tick takes one token more than it refills: 117 ticks pass, the next has 3 tokens for 4.
  expect(firstRefused(120_000, 25, 4)).toBe(117 * 4 + 4);
});

it("token bucket: whether a burst runs it dry depends on the time the frames take", () => {
  // Why no test may send a burst over a socket and wait for the close: the same 400 frames empty
  // the bucket or not with the speed of the machine that handles them.
  expect(firstRefused(400, 0)).toBe(121);
  expect(firstRefused(400, 5)).toBe(299); // 200 a second: each frame costs 0.4 tokens net
  expect(firstRefused(400, 6)).toBeNull(); // 167 a second: 0.28 net, and 399 frames take 112
});
