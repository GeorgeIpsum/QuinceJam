import { describe, expect, it } from "vitest";
import { readJson } from "./helpers";

const MEMBERS: [dir: string, name: string, exportKeys: string[]][] = [
  ["apps/web", "@quincejam/web", []],
  ["apps/api", "@quincejam/api", []],
  ["apps/rt", "@quincejam/rt", []],
  ["apps/jobs", "@quincejam/jobs", []],
  ["apps/cache", "@quincejam/cache", []],
  ["apps/selfhost", "@quincejam/selfhost", []],
  [
    "packages/config",
    "@quincejam/config",
    [
      "./biome.json",
      "./tsconfig.base.json",
      "./tsconfig.web.json",
      "./tsconfig.worker.json",
      "./vitest/db",
      "./vitest/node",
      "./vitest/workers",
    ],
  ],
  ["packages/log", "@quincejam/log", ["."]],
  [
    "packages/db",
    "@quincejam/db",
    [".", "./keys", "./schema", "./testing", "./testing/global-setup"],
  ],
  ["packages/entitlements", "@quincejam/entitlements", ["."]],
  ["packages/auth", "@quincejam/auth", [".", "./client", "./testing", "./ticket"]],
  ["packages/adapters", "@quincejam/adapters", [".", "./testing"]],
  [
    "packages/protocol",
    "@quincejam/protocol",
    ["./constants", "./dto", "./errors", "./frames", "./queue", "./rpc", "./testing", "./webhooks"],
  ],
  ["packages/do-schema", "@quincejam/do-schema", ["."]],
  ["packages/doc-engine-wasm", "@quincejam/doc-engine-wasm", [".", "./pkg/qj_doc_bg.wasm"]],
  ["sdks/ts", "@quincejam/sdk", [".", "./realtime"]],
  ["tools/gen", "@quincejam/gen", []],
  ["tools/scripts", "@quincejam/scripts", []],
];

// Index 3.1, "Allowed dependency directions". @quincejam/config is a dev-time preset every member may use.
const ALLOWED: Record<string, string[]> = {
  config: [],
  log: [],
  entitlements: [],
  "do-schema": [],
  "doc-engine-wasm": [],
  db: ["entitlements"],
  protocol: ["entitlements"],
  adapters: ["protocol", "log", "db"],
  auth: ["db", "protocol", "adapters", "entitlements", "log"],
  api: ["auth", "db", "protocol", "adapters", "entitlements", "log"],
  rt: ["auth", "db", "protocol", "adapters", "entitlements", "do-schema", "log"],
  jobs: ["db", "protocol", "adapters", "entitlements", "log"],
  web: ["sdk", "auth", "protocol", "doc-engine-wasm", "log"],
  sdk: ["protocol"],
  cache: ["log"],
};

describe.each(MEMBERS)("%s", (dir, name, exportKeys) => {
  const pkg = readJson(`${dir}/package.json`);

  it(`is named ${name} and is an ES module`, () => {
    expect(pkg.name).toBe(name);
    expect(pkg.type).toBe("module");
  });

  it("declares the license of the repository", () => {
    expect(pkg.license).toBe("GPL-3.0-only");
  });

  it("exposes exactly the subpaths of index 3.1", () => {
    expect(Object.keys(pkg.exports ?? {}).sort()).toEqual(exportKeys);
  });

  it("takes every version from the catalog or the workspace", () => {
    for (const v of Object.values({ ...pkg.dependencies, ...pkg.devDependencies })) {
      expect(v).toMatch(/^(catalog:|workspace:\*)$/);
    }
  });

  it("depends only on the workspace packages it is allowed to", () => {
    const allowed = ALLOWED[name.replace("@quincejam/", "")];
    if (!allowed) return; // selfhost, gen and scripts are unconstrained
    const used = Object.keys({
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.peerDependencies,
    })
      .filter((d) => d.startsWith("@quincejam/") && d !== "@quincejam/config")
      .map((d) => d.replace("@quincejam/", ""));
    expect(allowed).toEqual(expect.arrayContaining(used));
  });
});
