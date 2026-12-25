import { describe, expect, it } from "vitest";
import { readJson, readText, readYaml } from "./helpers";

describe("root package.json", () => {
  const pkg = readJson("package.json");

  it("pins the package manager and the Node line", () => {
    expect(pkg.packageManager).toBe("pnpm@10.34.10");
    expect(pkg.engines.node).toBe(">=22.18.0 <23");
    expect(pkg.type).toBe("module");
    expect(readText(".node-version").trim()).toBe("22.24.0");
  });

  it("defines every root script of index section 7", () => {
    expect(pkg.scripts).toEqual({
      dev: "turbo run dev --filter=@quincejam/web --filter=@quincejam/doc-engine-wasm",
      build: "turbo run build",
      lint: "turbo run lint",
      check: "turbo run check",
      test: "turbo run test",
      "test:e2e": "pnpm --filter @quincejam/web test:e2e",
      format: "biome format --write . && cargo fmt --all && gofmt -w go",
      gen: "turbo run gen",
      "gen:check": "turbo run gen --force && bash tools/gen/check-drift.sh",
      "db:up": "docker compose -f dev/compose.yml up -d --wait postgres",
      "db:down": "docker compose -f dev/compose.yml down",
      "db:generate": "pnpm --filter @quincejam/db db:generate",
      "db:migrate": "pnpm --filter @quincejam/db db:migrate",
      "db:seed": "pnpm --filter @quincejam/db db:seed",
      "db:studio": "pnpm --filter @quincejam/db db:studio",
      "selfhost:dev": "pnpm --filter @quincejam/selfhost dev",
      "selfhost:up": "docker compose -f apps/selfhost/compose.yaml up --build -d",
      "selfhost:down": "docker compose -f apps/selfhost/compose.yaml down",
      size: "tsx tools/scripts/size-report.ts",
    });
  });

  it("forces the workerd pair and allows exactly four install scripts", () => {
    expect(pkg.pnpm.overrides).toEqual({ workerd: "1.20260730.1", miniflare: "4.20260730.0" });
    expect(pkg.pnpm.onlyBuiltDependencies).toEqual(["esbuild", "workerd", "lefthook", "wasm-pack"]);
  });

  it("takes every version from the catalog", () => {
    for (const v of Object.values({ ...pkg.dependencies, ...pkg.devDependencies })) {
      expect(v).toMatch(/^(catalog:|workspace:\*)$/);
    }
  });
});

describe("pnpm-workspace.yaml", () => {
  const ws = readYaml("pnpm-workspace.yaml");

  it("lists the workspace globs of index 3.1", () => {
    expect(ws.packages).toEqual(["apps/*", "packages/*", "sdks/ts", "tools/*"]);
  });

  it("pins exact catalog versions", () => {
    expect(ws.catalog).toMatchObject({
      turbo: "2.11.17",
      typescript: "5.9.3",
      "@biomejs/biome": "2.6.12",
      lefthook: "2.3.3",
      "wasm-pack": "0.15.2",
      wrangler: "4.116.0",
      miniflare: "4.20260730.0",
      workerd: "1.20260730.1",
      "@cloudflare/workers-types": "5.20260730.1",
      "@cloudflare/vitest-pool-workers": "0.19.1",
      vitest: "4.1.12",
      hono: "4.13.28",
      zod: "4.6.7",
      "better-auth": "1.7.32",
      "loro-crdt": "1.17.1",
      uuidv7: "1.2.1",
    });
    expect(Object.keys(ws.catalog).length).toBeGreaterThanOrEqual(40);
    for (const v of Object.values(ws.catalog)) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe("turbo.json", () => {
  const turbo = readJson("turbo.json");

  it("enables the three future flags", () => {
    expect(turbo.futureFlags).toEqual({
      experimentalCargoWorkspaces: true,
      experimentalGoWorkspaces: true,
      experimentalTaskCommand: true,
    });
  });

  it("defines the tasks of index section 7", () => {
    const t = turbo.tasks;
    expect(t.build.dependsOn).toEqual(["^build"]);
    expect(t.dev).toEqual({ cache: false, persistent: true });
    expect(t.lint).toBeDefined();
    expect(t.check.dependsOn).toEqual(["^build"]);
    expect(t.test.dependsOn).toEqual(["^build"]);
    expect(t["test:e2e"]).toEqual({ cache: false });
    expect(t.gen.dependsOn).toEqual(["^gen"]);
    expect(t.gen.inputs).toEqual(
      expect.arrayContaining(["$TURBO_ROOT$/spec/openapi.json", "$TURBO_ROOT$/spec/features.yaml"]),
    );
    expect(t["qj-doc#build"]).toEqual({ cache: true });
    expect(t["qj-sdk#build"]).toEqual({ cache: true }); // every library crate, spec section 4
    expect(t["@quincejam/api#gen"].dependsOn).toEqual(["^gen"]);
    expect(t["@quincejam/gen#gen"].dependsOn).toEqual([
      "@quincejam/api#gen",
      "@quincejam/protocol#gen",
    ]);
  });

  it("runs the dev loop as web plus two sidecars and never caches it", () => {
    const t = turbo.tasks;
    expect(t["@quincejam/web#dev"]).toEqual({
      cache: false,
      persistent: true,
      with: ["@quincejam/web#dev:workers"],
    });
    expect(t["@quincejam/web#dev:workers"]).toEqual({
      cache: false,
      persistent: true,
      dependsOn: ["@quincejam/web#build"],
    });
    expect(t["@quincejam/doc-engine-wasm#dev"]).toEqual({
      cache: false,
      persistent: true,
      dependsOn: ["build"],
    });
  });
});

describe("biome", () => {
  it("formats with 2 spaces, double quotes, semicolons, trailing commas, width 100", () => {
    const preset = readJson("packages/config/biome.json");
    expect(preset.formatter).toMatchObject({
      indentStyle: "space",
      indentWidth: 2,
      lineWidth: 100,
    });
    expect(preset.javascript.formatter).toMatchObject({
      quoteStyle: "double",
      semicolons: "always",
      trailingCommas: "all",
    });
    expect(readJson("biome.json").extends).toEqual(["@quincejam/config/biome.json"]);
  });
});

describe("lefthook.yml", () => {
  it("runs biome, cargo fmt --check, go vet and the affected type check before a commit", () => {
    const runs: string[] = readYaml("lefthook.yml")["pre-commit"].jobs.map(
      (j: { run: string }) => j.run,
    );
    expect(runs.some((r) => r.includes("biome check"))).toBe(true);
    expect(runs).toContain("cargo fmt --all --check");
    expect(runs.some((r) => r.startsWith("go vet "))).toBe(true);
    expect(runs).toContain("pnpm exec turbo run check --affected");
  });
});
