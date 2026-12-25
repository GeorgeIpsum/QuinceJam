import { expect, it } from "vitest";
import { LoroEngineFactory } from "../src/sync/loro-engine";
import { edit, newDoc, textOf } from "./helpers/loro";

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code ?? "threw";
  }
  return null;
};

it("codec is loro-v1", () => expect(LoroEngineFactory.codec).toBe("loro-v1"));

it("ingest accepts a new update, ignores a duplicate, rejects garbage", () => {
  const e = LoroEngineFactory.loadFrom(null, []);
  const u = edit(newDoc(1), "hello");
  expect(e.ingest(u, "u1")).toEqual({ accepted: true, broadcast: true });
  expect(e.ingest(u, "u1")).toEqual({ accepted: true, broadcast: false });
  expect(e.ingest(new Uint8Array([1, 2, 3, 4]), "u1")).toEqual({
    accepted: false,
    broadcast: false,
  });
  expect(e.ingest(new Uint8Array(0), "u1")).toEqual({ accepted: false, broadcast: false });
  expect(e.ingest(u.slice(0, u.length - 3), "u1")).toEqual({ accepted: false, broadcast: false });
  expect(textOf([e.snapshot()])).toBe("hello");
});

it("an update with missing dependencies is relayed but does not advance the version", () => {
  const d = newDoc(1);
  edit(d, "a");
  const second = edit(d, "b");
  const e = LoroEngineFactory.loadFrom(null, []);
  const before = e.versionVector();
  expect(e.ingest(second, "u1")).toEqual({ accepted: true, broadcast: true });
  expect(e.versionVector()).toEqual(before);
});

it("since returns what the peer lacks; zero-length bytes mean nothing", () => {
  const d = newDoc(1);
  const u1 = edit(d, "one ");
  const e = LoroEngineFactory.loadFrom(null, [u1]);
  const after1 = e.versionVector();
  e.ingest(edit(d, "two"), "u1");
  expect(textOf([u1, e.since(after1) as Uint8Array])).toBe("one two");
  expect(textOf([e.since(new Uint8Array(0)) as Uint8Array])).toBe("one two");
  expect(codeOf(() => e.since(Uint8Array.of(255, 255, 255)))).toBe("BAD_FRAME");
});

it("since returns null when the vector predates a shallow snapshot", () => {
  const d = newDoc(1);
  edit(d, "old ");
  edit(d, "new");
  const shallow = d.export({ mode: "shallow-snapshot", frontiers: d.oplogFrontiers() });
  const e = LoroEngineFactory.loadFrom(shallow, []);
  expect(e.since(new Uint8Array(0))).toBeNull();
  expect(e.since(e.versionVector())).not.toBeNull();
});

it("loadFrom(snapshot, updates) reproduces state with contract-shaped frontiers and vector", () => {
  const d = newDoc(7);
  const e1 = LoroEngineFactory.loadFrom(null, [edit(d, "x")]);
  const e2 = LoroEngineFactory.loadFrom(e1.snapshot(), [edit(d, "y")]);
  expect(textOf([e2.snapshot()])).toBe("xy");
  expect(e2.frontiers()).toEqual([{ peer: "7", counter: 1 }]);
  expect(e2.versionVector()).toEqual(d.oplogVersion().encode());
  expect(() => LoroEngineFactory.loadFrom(new Uint8Array([9, 9, 9]), [])).toThrow();
});
