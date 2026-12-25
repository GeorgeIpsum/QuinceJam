import { describe, expect, it } from "vitest";
import { createLogger, type LogLevel } from "./index";

function capture(level?: LogLevel) {
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({ svc: "api" }, { level, sink: (line) => lines.push(JSON.parse(line)) });
  return { log, lines };
}

describe("createLogger", () => {
  it("writes one JSON line per call with lvl, msg, ts, svc and the spec fields", () => {
    const { log, lines } = capture();
    log.info("request", {
      reqId: "r1",
      wid: "w1",
      bid: "b1",
      uid: "u1",
      ms: 12,
      route: "/v1/boards",
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      lvl: "info",
      msg: "request",
      svc: "api",
      reqId: "r1",
      wid: "w1",
      bid: "b1",
      uid: "u1",
      ms: 12,
      route: "/v1/boards",
    });
    expect(Object.keys(lines[0] ?? {}).slice(0, 4)).toEqual(["lvl", "msg", "ts", "svc"]);
    expect(lines[0]?.ts).toBeTypeOf("number");
  });

  it("defaults to level info and honours an explicit level", () => {
    const a = capture();
    a.log.debug("hidden");
    a.log.warn("shown");
    expect(a.lines.map((l) => l.msg)).toEqual(["shown"]);
    const b = capture("debug");
    b.log.debug("d");
    expect(b.lines.map((l) => l.lvl)).toEqual(["debug"]);
    const c = capture("error");
    c.log.warn("w");
    c.log.error("e");
    expect(c.lines.map((l) => l.lvl)).toEqual(["error"]);
  });

  it("child loggers add fields and call fields win", () => {
    const { log, lines } = capture();
    log.child({ reqId: "r1", wid: "w1" }).info("m", { wid: "w2" });
    expect(lines[0]).toMatchObject({ svc: "api", reqId: "r1", wid: "w2" });
  });

  it("serializes err as name, message and stack", () => {
    const { log, lines } = capture();
    log.error("failed", { err: new TypeError("bad") });
    log.error("failed", { err: "plain" });
    expect(lines[0]?.err).toMatchObject({
      name: "TypeError",
      message: "bad",
      stack: expect.stringContaining("TypeError: bad"),
    });
    expect(lines[1]?.err).toEqual({ message: "plain" });
  });

  it("never throws on fields JSON cannot encode", () => {
    const { log, lines } = capture();
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(() => log.info("circular", { loop })).not.toThrow();
    expect(() => log.info("bigint", { n: 10n })).not.toThrow();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      lvl: "info",
      msg: "circular",
      svc: "api",
      logErr: "unserializable",
    });
  });

  it("never throws on a failing sink or on fields that throw when read", () => {
    const broken = createLogger(
      { svc: "api" },
      {
        sink: () => {
          throw new Error("sink down");
        },
      },
    );
    expect(() => broken.info("m")).not.toThrow();

    const { log, lines } = capture();
    const hostile = {
      get wid(): string {
        throw new Error("unreadable");
      },
    };
    expect(() => log.info("call", hostile)).not.toThrow();
    expect(() => log.child(hostile).info("child")).not.toThrow();
    expect(lines.map((l) => l.msg)).toEqual(["call", "child"]);
  });
});
