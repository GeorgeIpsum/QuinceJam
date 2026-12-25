import { env } from "cloudflare:workers";
import { EntitlementExceededError } from "@quincejam/entitlements";
import { QjError } from "@quincejam/protocol/errors";
import { workspaceMeterStub } from "@quincejam/protocol/rpc";
import { getFakeCalls, setFakeMeter } from "@quincejam/protocol/testing";
import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { externalAuthUrl } from "../src/lib/http";
import { onError, validate } from "../src/middleware/errors";
import { api, call, reset, rl, sent, signIn, UUID_V7 } from "./helpers";

beforeEach(() => reset());

it("healthz is shallow by default, deep on request, 503 when a check fails", async () => {
  const shallow = await api.get("/healthz");
  expect(shallow.json).toMatchObject({ version: expect.any(String), runtime: "cloudflare" });
  expect(Object.keys(shallow.json.checks).sort()).toEqual(["blobs", "postgres", "queue"]);
  const deep = await api.get("/healthz?deep=1", {}, { EVENTS: env.EVENTS }); // the real queue producer
  expect([deep.status, deep.json.checks]).toEqual([
    200,
    { postgres: "ok", blobs: "ok", queue: "ok" },
  ]);
  const broken = await api.get("/healthz?deep=1", {}, { BLOB_DRIVER: "s3", EVENTS: env.EVENTS });
  expect([broken.status, broken.json.checks.blobs]).toEqual([503, "fail"]);
});
it("limits the deep health check by IP and leaves the shallow one alone", async () => {
  expect((await api.get("/healthz")).status).toBe(200);
  expect((await api.get("/healthz?deep=0")).status).toBe(200);
  expect(rl.auth).toEqual([]);
  expect((await api.get("/healthz?deep=1")).status).toBe(200);
  expect(rl.auth).toEqual(["ip:203.0.113.9"]);
  expect(sent.events).toMatchObject([{ type: "health.ping" }]);

  rl.deny.add("auth");
  const denied = await api.get("/healthz?deep=1");
  expect([denied.status, denied.json, denied.headers.get("Retry-After")]).toEqual([
    429,
    { code: "RATE_LIMITED", message: "Too many requests" },
    "60",
  ]);
  expect(sent.events).toHaveLength(1); // the refused request ran no check
  expect((await api.get("/healthz")).status).toBe(200);
});
it("errors use the standard body", async () => {
  const missing = await api.get("/v1/nope");
  expect([missing.status, missing.json]).toEqual([
    404,
    { code: "NOT_FOUND", message: "Not found" },
  ]);
  const app = new Hono()
    .onError(onError)
    .get("/boom", () => {
      throw new Error("secret detail");
    })
    .get("/taken", () => {
      throw new QjError("CONFLICT", "taken");
    })
    .get("/quota", () => {
      throw new EntitlementExceededError("webhooks.max", 2, 2);
    })
    .post("/v", validate("json", z.object({ title: z.string() })), (c) => c.json({ ok: true }));
  const get = async (path: string) => {
    const r = await app.request(path);
    return [r.status, await r.json()];
  };
  const post = async (body: string) => {
    const r = await app.request("/v", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    return [
      r.status,
      (await r.json()) as { code: string; details?: { issues: { path: unknown[] }[] } },
    ] as const;
  };
  expect(await get("/boom")).toEqual([500, { code: "INTERNAL", message: "Internal error" }]);
  expect(await get("/taken")).toEqual([409, { code: "CONFLICT", message: "taken" }]);
  expect(await get("/quota")).toEqual([
    429,
    {
      code: "ENTITLEMENT_EXCEEDED",
      message: expect.any(String),
      feature_key: "webhooks.max",
      current: 2,
      limit: 2,
    },
  ]);
  const [status, invalid] = await post(JSON.stringify({ title: 1 }));
  expect([status, invalid.code, invalid.details?.issues[0]?.path]).toEqual([
    400,
    "VALIDATION_FAILED",
    ["title"],
  ]);
  expect((await post("{"))[1].code).toBe("BAD_REQUEST");
});
it("echoes the request id and refuses bodies over 1 MiB", async () => {
  expect(
    (await api.get("/healthz", { "X-QJ-Request-Id": "req-1" })).headers.get("X-QJ-Request-Id"),
  ).toBe("req-1");
  const big = await call("POST", "/v1/boards", {
    headers: { "content-type": "application/json", "content-length": "1048577" },
    body: {},
  });
  expect([big.status, big.json.code]).toEqual([413, "PAYLOAD_TOO_LARGE"]);
});
it("answers CORS for trusted origins only", async () => {
  const preflight = (origin: string) =>
    call("OPTIONS", "/v1/boards", {
      headers: {
        origin,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,x-qj-share-token",
      },
    });
  const ok = await preflight("http://web.test");
  expect([
    ok.headers.get("access-control-allow-origin"),
    ok.headers.get("access-control-allow-credentials"),
  ]).toEqual(["http://web.test", "true"]);
  expect(ok.headers.get("access-control-allow-headers")?.toLowerCase()).toContain(
    "x-qj-share-token",
  );
  expect(
    (await preflight("https://evil.example")).headers.get("access-control-allow-origin"),
  ).toBeNull();
  expect(
    (await api.get("/healthz", { origin: "http://web.test" })).headers
      .get("access-control-expose-headers")
      ?.toLowerCase(),
  ).toContain("set-auth-token");
});
it("serves Better Auth under /auth behind any front-door prefix", async () => {
  expect((await api.get("/auth/get-session")).status).toBe(200);
  expect(
    (await api.get("/auth/get-session", {}, { PUBLIC_API_URL: "http://localhost:5173/api" }))
      .status,
  ).toBe(200);
  expect(externalAuthUrl("http://internal/auth/get-session?x=1", "http://localhost:5173/api")).toBe(
    "http://localhost:5173/api/auth/get-session?x=1",
  );
  const u = await signIn();
  expect([u.userId, u.workspaceId, u.headers.authorization]).toEqual([
    expect.stringMatching(UUID_V7),
    expect.stringMatching(UUID_V7),
    expect.stringMatching(/^Bearer .+/),
  ]);
  expect((await api.get("/auth/get-session", u.headers)).json.user.id).toBe(u.userId);
});
it("emits hyperdrive_ms only for requests that opened a client", async () => {
  const writeDataPoint = vi.fn();
  const METRICS = { writeDataPoint } as unknown as AnalyticsEngineDataset;
  await api.get("/healthz", {}, { METRICS });
  expect(writeDataPoint).not.toHaveBeenCalled();
  await api.get("/auth/get-session", {}, { METRICS });
  expect(writeDataPoint.mock.calls).toMatchObject([[{ indexes: ["hyperdrive_ms"] }]]);
});
it("fake meter enforces free-plan defaults and can be steered", async () => {
  const meter = workspaceMeterStub(env.WORKSPACE_METER, "w1");
  const input = { workspaceId: "w1", feature: "boards.max_per_workspace" as const, delta: 1 };
  for (let i = 0; i < 3; i++) expect((await meter.check(input)).ok).toBe(true);
  expect(await meter.check(input)).toEqual({ ok: false, used: 3, limit: 3 });
  expect(await meter.check({ ...input, delta: -1 })).toEqual({ ok: true, used: 2, limit: 3 });
  setFakeMeter({ limits: { "boards.max_per_workspace": null } });
  expect(await meter.check({ ...input, delta: 5 })).toEqual({ ok: true, used: 7, limit: null });
  expect(
    (await meter.getEntitlements({ workspaceId: "w1" }))["board.max_concurrent_editors"].limit,
  ).toBe(5);
  expect(getFakeCalls().filter((c) => c.kind === "meter" && c.method === "check")).toHaveLength(6);
});
