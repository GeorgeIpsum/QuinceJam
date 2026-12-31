import { describe, expect, it, vi } from "vitest";
import { type MetricName, metric, sentryDurableObject, withSentry } from "./index";

describe("metric", () => {
  it("is a no-op without the binding", () => {
    expect(() => metric({}, "ws_connect", 1)).not.toThrow();
  });

  it("writes one data point in the contract layout", () => {
    const writeDataPoint = vi.fn();
    metric({ METRICS: { writeDataPoint } }, "update_bytes", 512, { wid: "w1", bid: "b1" });
    metric({ METRICS: { writeDataPoint } }, "meter_check", 1, { wid: "w1", ok: false });
    expect(writeDataPoint.mock.calls).toEqual([
      [{ indexes: ["update_bytes"], blobs: ["update_bytes", "w1", "b1", "1"], doubles: [512] }],
      [{ indexes: ["meter_check"], blobs: ["meter_check", "w1", "", "0"], doubles: [1] }],
    ]);
  });

  it("accepts the six metric names of the spec and swallows a throwing binding", () => {
    const names: MetricName[] = [
      "ws_connect",
      "update_bytes",
      "flush_ms",
      "snapshot_ms",
      "meter_check",
      "hyperdrive_ms",
    ];
    const METRICS = {
      writeDataPoint: () => {
        throw new Error("analytics down");
      },
    };
    for (const name of names) expect(() => metric({ METRICS }, name, 1)).not.toThrow();
    // @ts-expect-error unknown metric names do not compile
    metric({}, "not_a_metric", 1);
  });
});

describe("sentry pass-throughs", () => {
  it("return their argument unchanged", () => {
    const handler = { fetch: async () => new Response("ok") };
    class Room {}
    expect(withSentry(handler)).toBe(handler);
    expect(sentryDurableObject(Room)).toBe(Room);
  });
});
