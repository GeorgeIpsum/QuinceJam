import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getRequestId, type Logger, REQUEST_ID_HEADER, requestHeaders, requestId } from "./index";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const req = (id?: string) =>
  new Request("https://x/ok", { headers: id === undefined ? {} : { [REQUEST_ID_HEADER]: id } });

describe("request id", () => {
  it("uses the header name of the spec", () => {
    expect(REQUEST_ID_HEADER).toBe("X-QJ-Request-Id");
    expect(requestHeaders("r1")).toEqual({ "X-QJ-Request-Id": "r1" });
  });

  it("keeps a well-formed inbound id and mints a UUIDv7 otherwise", () => {
    expect(getRequestId(req("abc-123_X.y:z"))).toBe("abc-123_X.y:z");
    expect(getRequestId(req("a".repeat(128)))).toBe("a".repeat(128));
    expect(getRequestId(req())).toMatch(UUID_V7);
    expect(getRequestId(req())).not.toBe(getRequestId(req()));
  });

  it.each([["a".repeat(129)], ["has space"], ["<script>"], [""]])(
    "replaces the hostile id %j",
    (bad) => {
      expect(getRequestId(req(bad))).toMatch(UUID_V7);
    },
  );
});

describe("requestId middleware", () => {
  afterEach(() => vi.restoreAllMocks());

  function app() {
    const a = new Hono<{ Variables: { reqId: string; log: Logger } }>();
    a.use(requestId("api"));
    a.get("/ok", (c) => {
      c.var.log.info("inside");
      return c.json({ reqId: c.var.reqId });
    });
    a.get("/boom", () => {
      throw new Error("boom");
    });
    return a;
  }
  const spyLog = () => vi.spyOn(console, "log").mockImplementation(() => {});
  const lines = (spy: ReturnType<typeof spyLog>) =>
    spy.mock.calls.map(([line]) => JSON.parse(String(line)));

  it("sets c.var, echoes the header and logs one request line with ms", async () => {
    const spy = spyLog();
    const res = await app().request("/ok?x=1", { headers: { [REQUEST_ID_HEADER]: "r-1" } });
    expect(res.headers.get(REQUEST_ID_HEADER)).toBe("r-1");
    expect(await res.json()).toEqual({ reqId: "r-1" });
    const out = lines(spy);
    expect(out.map((l) => l.msg)).toEqual(["inside", "request"]);
    expect(out[0]).toMatchObject({ svc: "api", reqId: "r-1" });
    expect(out[1]).toMatchObject({
      lvl: "info",
      svc: "api",
      reqId: "r-1",
      method: "GET",
      path: "/ok",
      status: 200,
    });
    expect(out[1].ms).toBeTypeOf("number");
  });

  it.each([
    ["/v1/share/s3cret-Token_1", "/v1/share/[redacted]"],
    ["/v1/share/s3cret-Token_1/more", "/v1/share/[redacted]/more"],
    ["/v1/boards/b1/share-links/l1", "/v1/boards/b1/share-links/l1"],
  ])("logs %s as %s", async (path, logged) => {
    const spy = spyLog();
    await app().request(path);
    expect(lines(spy).at(-1)).toMatchObject({ msg: "request", path: logged });
  });

  it("still echoes the header and logs status 500 when the handler throws", async () => {
    const spy = spyLog();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await app().request("/boom");
    expect(res.status).toBe(500);
    expect(res.headers.get(REQUEST_ID_HEADER)).toMatch(UUID_V7);
    expect(lines(spy).at(-1)).toMatchObject({ msg: "request", status: 500, path: "/boom" });
  });
});
