import { describe, expect, it } from "vitest";
import { readJson, readText, readYaml } from "./helpers";

describe("devcontainer", () => {
  const dc = readJson(".devcontainer/devcontainer.json");
  const feature = (name: string) => dc.features[`ghcr.io/devcontainers/features/${name}`];

  it("provides the toolchain of spec section 13 at the pinned versions", () => {
    expect(feature("node:1")).toEqual({
      version: readText(".node-version").trim(),
      pnpmVersion: readJson("package.json").packageManager.replace("pnpm@", ""),
    });
    expect(feature("rust:1")).toEqual({
      version: "stable",
      profile: "minimal",
      targets: "wasm32-unknown-unknown",
    });
    // The exact patch release of go.work, as the Node feature follows .node-version.
    const go = readText("go.work").match(/^go (\d+\.\d+\.\d+)$/m)?.[1];
    expect(go).toBeDefined();
    expect(feature("go:1")).toEqual({ version: go });
    expect(feature("docker-in-docker:2")).toEqual({}); // pnpm db:up and pnpm selfhost:up run compose
  });

  const script = readText(".devcontainer/post-create.sh");
  const pinned = (name: string) => script.match(new RegExp(`^${name}=(\\S+)`, "m"))?.[1];

  it("installs from the lockfile, honors rust-toolchain.toml and forwards the two dev ports", () => {
    expect(dc.postCreateCommand).toBe("bash .devcontainer/post-create.sh");
    const lines = script.split("\n");
    expect(lines).toContain("set -euo pipefail");
    for (const part of [
      "rustup toolchain install",
      'cargo install wasm-pack --version "$WASM_PACK_VERSION" --locked',
      'cargo install wasm-bindgen-cli --version "$WASM_BINDGEN_VERSION" --locked',
      'cargo install cargo-watch --version "$CARGO_WATCH_VERSION" --locked',
      "pnpm install --frozen-lockfile",
    ]) {
      expect(
        lines.some((line) => line.startsWith(part)),
        part,
      ).toBe(true);
    }
    expect(dc.forwardPorts).toEqual([5173, 8787]);
  });

  it("pins every tool of the post-create script to the version CI uses", () => {
    const env = (step: string) =>
      (
        readYaml(".github/workflows/ci.yml").jobs.verify.steps as { name?: string; env?: object }[]
      ).find((s) => s.name === step)?.env as Record<string, string | number>;
    expect(pinned("WASM_PACK_VERSION")).toBe(env("wasm-pack").WASM_PACK_VERSION);
    expect(pinned("WASM_BINDGEN_VERSION")).toBe(env("wasm-bindgen").WASM_BINDGEN_VERSION);
    expect(pinned("WASM_BINDGEN_VERSION")).toBe(
      readText("Cargo.lock").match(/name = "wasm-bindgen"\nversion = "([^"]+)"/)?.[1],
    );
    expect(pinned("BINARYEN_VERSION")).toBe(String(env("wasm-opt").BINARYEN_VERSION));
    expect(pinned("CARGO_WATCH_VERSION")).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pinned("UV_VERSION")).toMatch(/^\d+\.\d+\.\d+$/);
    // The x86_64 archive of binaryen is the one CI checks.
    expect(script).toContain(`BINARYEN_SHA256=${env("wasm-opt").BINARYEN_SHA256}`);
  });

  it("runs no remote script and checks every archive against a SHA-256", () => {
    // `curl ... | sh` runs whatever the server sends that day.
    expect(script).not.toMatch(/\|\s*(sudo\s+)?(ba|z)?sh\b/);
    const lines = script.split("\n");
    const curls = lines.filter((line) => /\bcurl\b/.test(line));
    // One download, inside fetch(), and the checksum is the next command.
    expect(curls).toEqual(['  curl -fsSLo "$tmp/$3" "$1"']);
    expect(lines[lines.indexOf(curls[0] as string) + 1]).toBe(
      '  echo "$2  $tmp/$3" | sha256sum -c -',
    );
    for (const sum of script.matchAll(/^\s*(?:BINARYEN|UV)_SHA256=(\S+)$/gm)) {
      expect(sum[1]).toMatch(/^[0-9a-f]{64}$/);
    }
    expect([...script.matchAll(/_SHA256=/g)]).toHaveLength(4); // two archives, two architectures
  });

  it("pins the base image by tag and digest", () => {
    // Dependabot's devcontainers ecosystem updates features only: this one is bumped by hand.
    expect(dc.image).toMatch(
      /^mcr\.microsoft\.com\/devcontainers\/base:ubuntu-24\.04@sha256:[0-9a-f]{64}$/,
    );
  });

  it("keeps the container's pnpm store out of git and locks every feature", () => {
    expect(readText(".gitignore").split("\n")).toContain(".pnpm-store/");
    const lock = readJson(".devcontainer/devcontainer-lock.json");
    expect(Object.keys(lock.features).sort()).toEqual(Object.keys(dc.features).sort());
  });
});

describe("CONTRIBUTING.md", () => {
  const doc = readText("CONTRIBUTING.md");

  it("states every dev-loop choice of spec section 13", () => {
    for (const phrase of [
      "corepack enable",
      "rustup",
      ".devcontainer/devcontainer.json",
      "--persist-to",
      "http://localhost:5173",
      ".dev.vars.example",
      "localConnectionString",
      "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=",
      "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_NOCACHE=",
      "R2 simulator",
      "BLOB_DRIVER=s3",
      "MESSENGER_DRIVER=console",
      "QJ_AI_DRIVER=none",
      "Ollama",
      "cargo watch -x 'test -p qj-doc'",
      "lefthook",
    ])
      expect(doc, phrase).toContain(phrase);
  });

  it("names every root script", () => {
    for (const name of Object.keys(readJson("package.json").scripts))
      expect(doc, name).toContain(`pnpm ${name}`);
  });

  it("contains no em dash", () => {
    expect(doc).not.toContain("\u2014");
  });
});
