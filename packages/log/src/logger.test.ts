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

  it("keeps the bound values of a failed query out of the line and says why it failed", () => {
    const { log, lines } = capture();
    const cause = Object.assign(
      new Error('duplicate key value violates unique constraint "audit_events_pkey"'),
      { code: "23505", detail: "Key (id)=(0193-secret) already exists." },
    );
    // The shape of Drizzle's query error: the statement, then every bound value.
    const query = 'Failed query: insert into "audit_events" ("ip", "meta") values ($1, $$2)';
    log.error("queue.message", {
      err: new Error(`${query}\nparams: 203.0.113.7,{"k":"v"}`, { cause }),
    });
    expect(JSON.stringify(lines[0])).not.toContain("203.0.113.7");
    expect(JSON.stringify(lines[0])).not.toContain("0193-secret");
    expect(lines[0]?.err).toEqual({
      name: "Error",
      message: query,
      stack: expect.stringMatching(/^Error: Failed query: .*\(\$1, \$\$2\)\n\s+at /),
      cause: {
        name: "Error",
        message: 'duplicate key value violates unique constraint "audit_events_pkey"',
        code: "23505",
      },
    });

    // Any other error keeps its text, and a cause that is not an Error is named as it is.
    log.error("failed", { err: new Error("bad\nparams: kept", { cause: "socket closed" }) });
    expect(lines[1]?.err).toMatchObject({
      message: "bad\nparams: kept",
      cause: { message: "socket closed" },
    });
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
