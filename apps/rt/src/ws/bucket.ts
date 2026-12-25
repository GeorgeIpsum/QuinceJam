import { FRAMES_PER_SECOND } from "@quincejam/protocol/constants";

/** Plain data, so it can live in a WebSocket attachment. */
export interface Bucket {
  /** Tokens left; fractional between refills. */
  t: number;
  /** Time of the last refill in ms. */
  at: number;
}

export function newBucket(now: number): Bucket {
  return { t: FRAMES_PER_SECOND, at: now };
}

export function takeToken(b: Bucket, now: number): { ok: boolean; bucket: Bucket } {
  // The clock can go backwards after a wake on another machine: then nothing is refilled.
  const elapsed = Math.max(0, now - b.at);
  const tokens = Math.min(FRAMES_PER_SECOND, b.t + (elapsed * FRAMES_PER_SECOND) / 1000);
  const ok = tokens >= 1;
  return { ok, bucket: { t: ok ? tokens - 1 : tokens, at: b.at + elapsed } };
}
