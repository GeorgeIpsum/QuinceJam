export type MetricName =
  "ws_connect" | "update_bytes" | "flush_ms" | "snapshot_ms" | "meter_check" | "hyperdrive_ms";

/** Writes one Analytics Engine data point. No-op when METRICS is absent; never throws. */
export function metric(
  env: {
    METRICS?: {
      writeDataPoint(p: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void;
    };
  },
  name: MetricName,
  value: number,
  dims: { wid?: string; bid?: string; ok?: boolean } = {},
): void {
  try {
    env.METRICS?.writeDataPoint({
      indexes: [name],
      blobs: [name, dims.wid ?? "", dims.bid ?? "", dims.ok === false ? "0" : "1"],
      doubles: [value],
    });
  } catch {
    // Losing a data point is preferable to failing the request that emitted it.
  }
}
