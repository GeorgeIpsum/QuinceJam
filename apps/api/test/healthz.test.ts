import { env, exports } from "cloudflare:workers";
import type { HealthzBody } from "@quincejam/log";
import { describe, expect, it } from "vitest";
// Loads the module graph while the file is collected, so the first request does not pay for it
// inside its test timeout.
import "./entry";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("qj-api skeleton", () => {
  it("GET /healthz is shallow and reports the runtime and a version", async () => {
    const res = await exports.default.fetch("https://api.test/healthz");
    expect(res.status).toBe(200);
    const body = await res.json<HealthzBody>();
    expect(body.runtime).toBe("cloudflare");
    expect(body.version).toMatch(/\S/);
    expect(body.checks).toEqual({ postgres: "skip", blobs: "skip", queue: "skip" });
    expect(res.headers.get("X-QJ-Request-Id")).toMatch(UUID_V7);
  });

  it("answers any other path with the standard 404 body", async () => {
    const res = await exports.default.fetch("https://api.test/v1/nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: "NOT_FOUND", message: "Not found" });
  });

  it("is bound to everything index 4.4 names for development", () => {
    expect(Object.keys(env)).toEqual(
      expect.arrayContaining([
        "HYPERDRIVE",
        "HYPERDRIVE_NOCACHE",
        "BLOBS",
        "EVENTS",
        "WEBHOOKS",
        "BOARD_ROOM",
        "WORKSPACE_METER",
        "SIGNALING",
        "RL_AUTH",
        "RL_API_FREE",
        "RL_API_PRO",
        "METRICS",
        "VERSION",
      ]),
    );
    expect(env.QJ_ENV).toBe("test");
    expect(env.QJ_RUNTIME).toBe("cloudflare");
  });
});
