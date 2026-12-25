import { afterEach, describe, expect, it, vi } from "vitest";
import { type HealthzBody, healthz } from "./index";

const env = { QJ_RUNTIME: "cloudflare", QJ_VERSION: "1.2.3" };
const shallow = () => new Request("https://x/healthz");
const deep = () => new Request("https://x/healthz?deep=1");
const body = (res: Response) => res.json() as Promise<HealthzBody>;

describe("healthz", () => {
  afterEach(() => vi.useRealTimers());

  it("is shallow by default: nothing runs and the three standard names are present", async () => {
    const check = vi.fn(async () => true);
    const res = await healthz(shallow(), env, { postgres: check, do: check });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await body(res)).toEqual({
      version: "1.2.3",
      runtime: "cloudflare",
      checks: { postgres: "skip", blobs: "skip", queue: "skip", do: "skip" },
    });
    expect(check).not.toHaveBeenCalled();
  });

  it("deep=1 runs the checks: true is ok, false and a throw are fail, any fail is 503", async () => {
    const ok = await healthz(deep(), env, { postgres: async () => true });
    expect(ok.status).toBe(200);
    expect((await body(ok)).checks).toEqual({ postgres: "ok", blobs: "skip", queue: "skip" });

    const bad = await healthz(deep(), env, {
      postgres: async () => true,
      blobs: async () => false,
      queue: async () => {
        throw new Error("queue down");
      },
    });
    expect(bad.status).toBe(503);
    expect((await body(bad)).checks).toEqual({ postgres: "ok", blobs: "fail", queue: "fail" });
  });

  it("resolves the version as VERSION.id, then QJ_VERSION, then dev", async () => {
    const version = async (e: Parameters<typeof healthz>[1]) =>
      (await body(await healthz(shallow(), e))).version;
    expect(
      await version({ QJ_RUNTIME: "cloudflare", VERSION: { id: "v-abc" }, QJ_VERSION: "1.2.3" }),
    ).toBe("v-abc");
    expect(
      await version({ QJ_RUNTIME: "cloudflare", VERSION: { id: "" }, QJ_VERSION: "1.2.3" }),
    ).toBe("1.2.3");
    expect(await version({ QJ_RUNTIME: "selfhost" })).toBe("dev");
  });

  it("reports a check that never settles as fail after 5000 ms", async () => {
    vi.useFakeTimers();
    const pending = healthz(deep(), env, { postgres: () => new Promise<boolean>(() => {}) });
    await vi.advanceTimersByTimeAsync(5000);
    const res = await pending;
    expect(res.status).toBe(503);
    expect((await body(res)).checks.postgres).toBe("fail");
  });
});
