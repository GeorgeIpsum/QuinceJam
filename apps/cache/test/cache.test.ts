import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import worker, { deleteExpired } from "../src/index";

// Do not rely on the pool's storage isolation: start every test from an empty bucket.
beforeEach(async () => {
  for (const { key } of (await env.R2_STORE.list()).objects) await env.R2_STORE.delete(key);
});

const AUTH = { Authorization: "Bearer test-turbo-token" };
const HASH = "0123456789abcdef";
const at = (path: string) => `https://cache.test${path}`;
const call = (path: string, init: RequestInit = {}) =>
  exports.default.fetch(at(path), {
    ...init,
    headers: { ...AUTH, ...(init.headers as Record<string, string>) },
  });
const put = (hash: string, body: string, team = "quincejam") =>
  call(`/v8/artifacts/${hash}?slug=${team}`, {
    method: "PUT",
    body,
    headers: {
      "Content-Type": "application/octet-stream",
      "x-artifact-tag": "sig-1",
      "x-artifact-duration": "1200",
    },
  });
const stored = async () => (await env.R2_STORE.list()).objects.map((o) => o.key);

describe("qj-cache", () => {
  it("serves /healthz without a token", async () => {
    expect((await exports.default.fetch(at("/healthz"))).status).toBe(200);
  });

  it("reports caching as enabled to an authenticated client", async () => {
    const res = await call("/v8/artifacts/status?slug=quincejam");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "enabled" });
  });

  it.each([
    ["GET", "/v8/artifacts/status"],
    ["GET", `/v8/artifacts/${HASH}`],
    ["HEAD", `/v8/artifacts/${HASH}`],
    ["PUT", `/v8/artifacts/${HASH}`],
    ["POST", "/v8/artifacts/events"],
  ])("rejects %s %s without the right bearer token", async (method, path) => {
    const badHeaders: Record<string, string>[] = [
      {},
      { Authorization: "Bearer wrong" },
      { Authorization: "test-turbo-token" },
    ];
    for (const headers of badHeaders) {
      const res = await exports.default.fetch(at(path), { method, headers });
      expect(res.status).toBe(401);
      if (method !== "HEAD") expect(await res.json()).toMatchObject({ code: "UNAUTHENTICATED" });
    }
    expect(await stored()).toEqual([]);
  });

  it("fails closed when TURBO_TOKEN is unset or blank", async () => {
    for (const TURBO_TOKEN of [undefined, ""]) {
      for (const Authorization of ["Bearer ", "Bearer undefined", "Bearer test-turbo-token"]) {
        const res = await worker.fetch?.(
          new Request(at("/v8/artifacts/status"), { headers: { Authorization } }),
          { ...env, TURBO_TOKEN },
          createExecutionContext(),
        );
        expect(res?.status).toBe(401);
      }
    }
  });

  it("stores an artifact per team and serves it back with its tag", async () => {
    const res = await put(HASH, "artifact-bytes");
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ urls: [`quincejam/${HASH}`] });
    expect(await stored()).toEqual([`quincejam/${HASH}`]);

    const got = await call(`/v8/artifacts/${HASH}?slug=quincejam`);
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("application/octet-stream");
    expect(got.headers.get("x-artifact-tag")).toBe("sig-1");
    expect(await got.text()).toBe("artifact-bytes");
    expect((await call(`/v8/artifacts/${HASH}?slug=quincejam`, { method: "HEAD" })).status).toBe(
      200,
    );

    expect((await call(`/v8/artifacts/${HASH}?slug=other`)).status).toBe(404);
    expect((await call(`/v8/artifacts/${HASH}?slug=other`, { method: "HEAD" })).status).toBe(404);
    expect((await call("/v8/artifacts/ffffffffffffffff?slug=quincejam")).status).toBe(404);
  });

  it.each([
    ["/v8/artifacts/..%2F..%2Fsecret?slug=quincejam"],
    ["/v8/artifacts/NOT-HEX?slug=quincejam"],
    ["/v8/artifacts/abc?slug=quincejam"],
    [`/v8/artifacts/${HASH}?slug=a%2Fb`],
    [`/v8/artifacts/${HASH}?slug=`],
  ])("rejects the unsafe name in %s before touching R2", async (path) => {
    const res = await call(path, { method: "PUT", body: "x" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "BAD_REQUEST" });
    expect(await stored()).toEqual([]);
  });

  it("accepts and discards analytics events", async () => {
    const res = await call("/v8/artifacts/events?slug=quincejam", { method: "POST", body: "[]" });
    expect(res.status).toBe(200);
  });

  it("deletes artifacts older than BUCKET_OBJECT_EXPIRATION_HOURS (720)", async () => {
    await put(HASH, "old");
    expect(await deleteExpired(env, new Date())).toEqual({ deleted: 0 });
    expect(await deleteExpired(env, new Date(Date.now() + 719 * 3_600_000))).toEqual({
      deleted: 0,
    });
    expect(await deleteExpired(env, new Date(Date.now() + 721 * 3_600_000))).toEqual({
      deleted: 1,
    });
    expect(await stored()).toEqual([]);
  });

  it("deletes expired artifacts on every page of the listing", async () => {
    for (const hash of ["aaaaaaaa", "bbbbbbbb", "cccccccc"]) await put(hash, "old");
    const onePerPage = {
      list: (options?: R2ListOptions) => env.R2_STORE.list({ ...options, limit: 1 }),
      delete: (keys: string | string[]) => env.R2_STORE.delete(keys),
    } as R2Bucket;
    const later = new Date(Date.now() + 721 * 3_600_000);
    expect(await deleteExpired({ ...env, R2_STORE: onePerPage }, later)).toEqual({ deleted: 3 });
    expect(await stored()).toEqual([]);
  });
});
