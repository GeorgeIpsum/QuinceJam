import { describe, expect, it } from "vitest";
import { readJson, readText } from "./helpers";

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
    expect(feature("go:1")).toEqual({ version: "1.25" });
    expect(readText("go.work")).toContain("go 1.25");
    expect(feature("docker-in-docker:2")).toEqual({}); // pnpm db:up and pnpm selfhost:up run compose
  });

  it("installs from the lockfile, honors rust-toolchain.toml and forwards the two dev ports", () => {
    for (const part of [
      "rustup toolchain install",
      "cargo install cargo-watch --locked",
      "pnpm install --frozen-lockfile",
    ]) {
      expect(dc.postCreateCommand, part).toContain(part);
    }
    expect(dc.forwardPorts).toEqual([5173, 8787]);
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
