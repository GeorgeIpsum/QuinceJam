import { describe, expect, it } from "vitest";
import { notInputs, readJson, readText, readYaml } from "./helpers";

describe("root package.json", () => {
  const pkg = readJson("package.json");

  it("pins the package manager and the Node line", () => {
    expect(pkg.packageManager).toBe("pnpm@10.34.10");
    expect(pkg.engines.node).toBe(">=22.18.0 <23");
    expect(pkg.type).toBe("module");
    expect(readText(".node-version").trim()).toBe("22.24.0");
  });

  it("declares GPL-3.0-only, the license whose text the LICENSE file holds", () => {
    expect(pkg.license).toBe("GPL-3.0-only");
    const lines = readText("LICENSE").split("\n");
    expect(lines[0]?.trim()).toBe("GNU GENERAL PUBLIC LICENSE");
    expect(lines[1]?.trim()).toBe("Version 3, 29 June 2007");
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

  it("forces the workerd pair, patches what Miniflare 4 pins and leaves every other pnpm setting to pnpm-workspace.yaml", () => {
    // Build-script approvals live in allowBuilds, so that there is one list and it is strict.
    expect(pkg.pnpm).toEqual({
      overrides: {
        workerd: "1.20260730.1",
        miniflare: "4.20260730.0",
        // Miniflare 4.20260730.0 is the last 4.x and requires sharp 0.35.2, undici 7.28.0 and
        // ws 8.21.0 exactly, each with a high advisory. These are the patched versions of the
        // same release lines; they go away with the move to Miniflare 5.
        "miniflare>sharp": "0.35.6",
        "miniflare>undici": "7.30.5",
        "miniflare>ws": "8.23.4",
      },
    });
    const lock = readText("pnpm-lock.yaml");
    for (const patched of ["sharp@0.35.6", "undici@7.30.5", "ws@8.23.4"]) {
      expect(lock, patched).toContain(`\n  ${patched}:\n`);
    }
    for (const vulnerable of ["sharp@0.35.2", "undici@7.28.0", "ws@8.21.0"]) {
      expect(lock, vulnerable).not.toContain(`\n  ${vulnerable}:\n`);
    }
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
    expect(Object.keys(ws.catalog).length).toBeGreaterThanOrEqual(39);
    for (const v of Object.values(ws.catalog)) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
    // wasm-pack is a Rust tool: `cargo install` builds it from checksummed crates and CI takes a
    // release archive with a SHA-256. Its npm package downloads the binary with no checksum.
    expect(ws.catalog["wasm-pack"]).toBeUndefined();
    expect(readText("pnpm-lock.yaml")).not.toMatch(/^ {2}wasm-pack@/m);
  });

  it("refuses young versions, trust downgrades, exotic transitive sources and unreviewed build scripts", () => {
    expect(ws.minimumReleaseAge).toBe(4320); // three days, in minutes
    expect(ws.trustPolicy).toBe("no-downgrade");
    expect(ws.blockExoticSubdeps).toBe(true);
    expect(ws.strictDepBuilds).toBe(true);
    for (const escapeHatch of [
      "trustPolicyIgnoreAfter",
      "dangerouslyAllowAllBuilds",
      "onlyBuiltDependencies",
      "ignoredBuiltDependencies",
      "neverBuiltDependencies",
    ]) {
      expect(ws[escapeHatch], escapeHatch).toBeUndefined();
    }
  });

  it("excepts one version from the trust policy, the one the lockfile cannot avoid", () => {
    // Every @types/node 22 requires undici-types ~6.21.0; 6.21.0 is the only 6.21.x and was
    // published without the provenance earlier versions carry.
    expect(ws.trustPolicyExclude).toEqual(["undici-types@6.21.0"]);
    const lock = readYaml("pnpm-lock.yaml");
    const held = Object.keys(lock.packages).filter((k) => k.startsWith("undici-types@"));
    expect(held).toEqual(["undici-types@6.21.0"]);
    const dependents = Object.entries<{ dependencies?: Record<string, string> }>(lock.snapshots)
      .filter(([, snapshot]) => snapshot.dependencies?.["undici-types"] === "6.21.0")
      .map(([key]) => key.replace(/\(.*$/, ""));
    expect(dependents).toEqual([`@types/node@${ws.catalog["@types/node"]}`]);
    const lines = readText("pnpm-workspace.yaml").split("\n");
    expect(lines[lines.indexOf("trustPolicyExclude:") - 1]).toMatch(/^# \S/);
  });

  it("runs one install script, denies the other three by name and gives a reason for each", () => {
    expect(ws.allowBuilds).toEqual({
      esbuild: false,
      lefthook: true,
      "msgpackr-extract": false,
      workerd: false,
    });
    const lines = readText("pnpm-workspace.yaml").split("\n");
    const start = lines.indexOf("allowBuilds:");
    const next = lines.findIndex((l, i) => i > start && /^\S/.test(l)); // next top-level line
    const entries = lines
      .slice(start + 1, next === -1 ? undefined : next)
      .map((line, i, block) => ({ line, above: block[i - 1] ?? "" }))
      .filter(({ line }) => /^ {2}[^#\s]/.test(line));
    expect(entries).toHaveLength(Object.keys(ws.allowBuilds).length);
    for (const { line, above } of entries) expect(above, line).toMatch(/^ {2}# \S/);
  });

  it("ignores one advisory, on the zod 3 that only the vitest pool requires, with the reason", () => {
    expect(ws.auditConfig).toEqual({ ignoreGhsas: ["GHSA-mrhx-c7xc-m3w5"] });
    const lines = readText("pnpm-workspace.yaml").split("\n");
    const entry = lines.indexOf("    - GHSA-mrhx-c7xc-m3w5");
    expect(lines[entry - 1]).toMatch(/^ {4}# \S/);
    // The advisory covers every zod below 4.6.6. The lockfile holds one such version, and the
    // pool is its only dependent, so the ignore hides nothing a workspace package imports.
    const lock = readYaml("pnpm-lock.yaml");
    const zods = Object.keys(lock.packages).filter((k) => k.startsWith("zod@"));
    expect(zods.sort()).toEqual(["zod@3.25.76", "zod@4.6.7"]);
    const dependents = Object.entries<{ dependencies?: Record<string, string> }>(lock.snapshots)
      .filter(([, snapshot]) => snapshot.dependencies?.zod === "3.25.76")
      .map(([key]) => key.replace(/\(.*$/, ""));
    expect(dependents).toEqual(["@cloudflare/vitest-pool-workers@0.19.1"]);
    for (const importer of Object.values<Record<string, Record<string, { version: string }>>>(
      lock.importers,
    )) {
      for (const group of Object.values(importer)) {
        if (group.zod) expect(group.zod.version).toBe("4.6.7");
      }
    }
  });

  it("exempts from the release-age rule only exact versions that the lockfile holds", () => {
    const lock = readText("pnpm-lock.yaml");
    for (const entry of (ws.minimumReleaseAgeExclude ?? []) as string[]) {
      expect(entry).toMatch(/^(@[a-z0-9-]+\/)?[a-z0-9.-]+@\d+\.\d+\.\d+$/);
      expect(lock.includes(`\n  ${entry}:\n`) || lock.includes(`\n  '${entry}':\n`), entry).toBe(
        true,
      );
    }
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

  it("lists every file these tests read as an input of @quincejam/config#test", () => {
    // helpers.ts collects the paths each test file asks for and checks them when the file is
    // done. Here: that the check tells an input from any other file, and the two inputs that
    // were missing while the tests read them.
    expect(turbo.tasks["@quincejam/config#test"].inputs).toEqual(
      expect.arrayContaining([
        "$TURBO_DEFAULT$",
        "$TURBO_ROOT$/docs/repository-settings.md",
        "$TURBO_ROOT$/.devcontainer/post-create.sh",
      ]),
    );
    const inputs = [
      "turbo.json",
      "docs/repository-settings.md",
      ".devcontainer/post-create.sh",
      "./CONTRIBUTING.md",
      "packages/config/biome.json", // $TURBO_DEFAULT$
      "dev/compose.yml", // dev/**
      "dev/postgres/Dockerfile",
      "apps/api/wrangler.jsonc", // apps/*/wrangler.jsonc
      "apps/a-new-app/compose.dev.yaml", // apps/*/compose*.yaml
      ".git", // no file: only its presence is asked
    ];
    const others = [
      "README.md",
      "docs/another.md",
      ".devcontainer/Dockerfile",
      "apps/api/src/index.ts",
      "apps/api/deep/wrangler.jsonc", // * stays inside one name
      "apps/api/wrangler.jsonc.bak",
      "xturbo.json",
    ];
    expect(notInputs([...inputs, ...others])).toEqual([...others].sort());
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
