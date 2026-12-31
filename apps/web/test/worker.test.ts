import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { WebEnv } from "../src/env";
import worker from "../src/worker";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ORIGIN = "http://localhost:8787";
const spa = {
  fetch: async () => new Response("spa", { headers: { "content-type": "text/html" } }),
} as unknown as Fetcher;
const direct = (
  path: string,
  over: Partial<WebEnv>,
  init?: RequestInit<IncomingRequestCfProperties>,
) =>
  worker.fetch?.(
    new Request(`${ORIGIN}${path}`, init),
    { ...env, ...over },
    createExecutionContext(),
  ) as Promise<Response>;

describe("qj-web front door", () => {
  it("answers /healthz itself with every check skipped", async () => {
    const res = await exports.default.fetch(`${ORIGIN}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      runtime: "cloudflare",
      checks: { postgres: "skip", blobs: "skip", queue: "skip" },
    });
  });

  it("serves runtime configuration at /.well-known/quincejam.json", async () => {
    const res = await exports.default.fetch(`${ORIGIN}/.well-known/quincejam.json`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      api_url: "http://localhost:5173/api",
      rt_url: "http://localhost:5173/rt",
      web_url: "http://localhost:5173",
      version: expect.stringMatching(/\S/),
      runtime: "cloudflare",
    });
  });

  it("forwards /api, /rt and /jobs with the prefix stripped and the request intact", async () => {
    const res = await exports.default.fetch(`${ORIGIN}/api/v1/boards?limit=2`, {
      method: "POST",
      body: "payload",
      headers: { "X-QJ-Request-Id": "r-1" },
    });
    expect(await res.json()).toEqual({
      svc: "api",
      path: "/v1/boards",
      search: "?limit=2",
      method: "POST",
      body: "payload",
      reqId: "r-1",
    });
    const rt = await (await exports.default.fetch(`${ORIGIN}/rt/healthz`)).json<{
      svc: string;
      path: string;
      reqId: string;
    }>();
    expect(rt).toMatchObject({ svc: "rt", path: "/healthz" });
    expect(rt.reqId).toMatch(UUID_V7); // minted at the front door when the client sent none
    const jobs = await (await exports.default.fetch(`${ORIGIN}/jobs/healthz`)).json();
    expect(jobs).toMatchObject({ svc: "jobs", path: "/healthz" });
  });

  it("treats the prefix as a whole path segment", async () => {
    const bare = await (await exports.default.fetch(`${ORIGIN}/api`)).json();
    expect(bare).toMatchObject({ svc: "api", path: "/" });
    const lookalike = await direct("/apix/y", { ASSETS: spa });
    expect(await lookalike.text()).toBe("spa");
  });

  it("returns the standard 404 body when the service binding is absent", async () => {
    for (const [path, over] of [
      ["/api/healthz", { API: undefined }],
      ["/rt/healthz", { RT: undefined }],
      ["/jobs/healthz", { JOBS: undefined }],
    ] as const) {
      const res = await direct(path, over);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ code: "NOT_FOUND", message: "Not found" });
    }
  });

  it("passes a WebSocket upgrade through unchanged", async () => {
    let upgrade: string | null = null;
    const RT = {
      fetch: async (request: Request) => {
        upgrade = request.headers.get("Upgrade");
        return new Response(null, { status: 101, webSocket: new WebSocketPair()[0] });
      },
    } as unknown as Fetcher;
    const res = await direct(
      "/rt/v1/boards/b1/ws?ticket=t",
      { RT },
      { headers: { Upgrade: "websocket" } },
    );
    expect(res.status).toBe(101);
    expect(res.webSocket).not.toBeNull();
    expect(upgrade).toBe("websocket");
  });

  it("hands everything else to the asset binding", async () => {
    const res = await direct("/boards/123", { ASSETS: spa });
    expect(await res.text()).toBe("spa");
  });
});
