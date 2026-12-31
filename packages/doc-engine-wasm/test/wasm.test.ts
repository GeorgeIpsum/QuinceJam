import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import init, { schemaVersion } from "../pkg/qj_doc.js";

it("loads the built module and reports board schema version 0", async () => {
  await init({ module_or_path: await readFile(new URL("../pkg/qj_doc_bg.wasm", import.meta.url)) });
  expect(schemaVersion()).toBe(0); // must equal DOC_SCHEMA_VERSION in @quincejam/protocol/constants
});

it("commits the generated declarations", async () => {
  const dts = await readFile(new URL("../pkg/qj_doc.d.ts", import.meta.url), "utf8");
  expect(dts).toContain("export function schemaVersion(): number;");
  expect(dts).toContain("export default function __wbg_init");
});
