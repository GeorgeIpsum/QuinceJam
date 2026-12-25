import {
  SNAPSHOT_ACTIVITY_MS,
  SNAPSHOT_MAX_UPDATE_BYTES,
  SNAPSHOT_MAX_UPDATE_ROWS,
} from "../constants";

/** `rows`, `bytes` and `oldestTs` describe the update rows that are not in a snapshot yet. */
export function shouldSnapshot(i: {
  rows: number;
  bytes: number;
  oldestTs: number | null;
  now: number;
  sockets: number;
}): boolean {
  return (
    i.rows >= SNAPSHOT_MAX_UPDATE_ROWS ||
    i.bytes >= SNAPSHOT_MAX_UPDATE_BYTES ||
    (i.oldestTs !== null && i.now - i.oldestTs >= SNAPSHOT_ACTIVITY_MS) ||
    (i.sockets === 0 && i.rows > 0)
  );
}
