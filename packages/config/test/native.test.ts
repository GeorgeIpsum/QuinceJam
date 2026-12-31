import { describe, expect, it } from "vitest";
import { readText } from "./helpers";

describe("Cargo workspace", () => {
  it("is a virtual workspace named qj-cargo on resolver 3", () => {
    const toml = readText("Cargo.toml");
    expect(toml).toContain('members = ["crates/*"]');
    expect(toml).toContain('resolver = "3"');
    expect(toml).toMatch(/\[workspace\.metadata\]\nname = "qj-cargo"/);
    expect(toml).not.toMatch(/^\[package\]/m);
  });

  it("pins the shared dependency versions of index 3.2", () => {
    const toml = readText("Cargo.toml");
    for (const line of [
      'loro = "=1.17.1"',
      'wasm-bindgen = "0.2.131"',
      'serde = "1"',
      'serde_json = "1"',
      'clap = "4.6"',
      'reqwest = "0.13"',
      'tokio = "1"',
      'tokio-tungstenite = "0.30"',
      'progenitor = "0.17.1"',
      'progenitor-client = "0.17.1"',
      'rmp-serde = "1.3"',
      'typify = "0.11"',
    ]) {
      expect(toml).toContain(line);
    }
  });

  it("pins one exact Rust release with the wasm32 target", () => {
    const toml = readText("rust-toolchain.toml");
    // Not `stable`, which is a new compiler on the day it is published. Dependabot's
    // rust-toolchain ecosystem proposes the next release, so the number is not repeated here.
    expect(toml).toMatch(/^channel = "\d+\.\d+\.\d+"$/m);
    expect(toml).toContain('targets = ["wasm32-unknown-unknown"]');
  });

  it("locks the whole Loro engine to the line loro 1.17.1 shipped with", () => {
    const lock = readText("Cargo.lock");
    const version = (name: string) =>
      lock.match(new RegExp(`name = "${name}"\\nversion = "([^"]+)"`))?.[1];
    expect(version("loro")).toBe("1.17.1");
    expect(version("loro-internal")).toBe("1.17.1");
    expect(version("loro-common")).toBe("1.17.0");
    expect(version("loro-kv-store")).toBe("1.17.0");
    expect(version("loro-delta")).toBe("1.13.0");
    expect(version("loro_fractional_index")).toBe("1.13.0");
  });

  it("declares the three crates with their kinds", () => {
    expect(readText("crates/qj-doc/Cargo.toml")).toContain('crate-type = ["cdylib", "rlib"]');
    expect(readText("crates/qj-doc/Cargo.toml")).toContain('wasm = ["dep:wasm-bindgen"]');
    expect(readText("crates/qj-sdk/Cargo.toml")).toContain('name = "qj-sdk"');
    expect(readText("crates/qj-cli/Cargo.toml")).toMatch(/\[\[bin\]\]\nname = "qj"/);
  });

  it("declares the license once, and every crate inherits it", () => {
    expect(readText("Cargo.toml")).toMatch(
      /\[workspace\.package\]\n(?:[^[\n].*\n)*license = "GPL-3\.0-only"\n/,
    );
    for (const crate of ["qj-doc", "qj-sdk", "qj-cli"]) {
      const toml = readText(`crates/${crate}/Cargo.toml`);
      expect(toml, crate).toContain("license.workspace = true\n");
      expect(toml, crate).not.toMatch(/^license(-file)? *=/m);
    }
  });
});

describe("Go workspace", () => {
  // An exact patch release of a supported Go line: setup-go installs exactly this one, and
  // govulncheck scans its standard library. A bare `go 1.26` would float to the newest patch.
  it("pins Go 1.26.12 and the three modules", () => {
    const work = readText("go.work");
    expect(work).toMatch(/^go 1\.26\.12$/m);
    expect(work).not.toMatch(/^toolchain /m); // one version, not a minimum plus a toolchain
    for (const dir of ["./go/sdk", "./go/loadgen", "./go/mailrelay"]) expect(work).toContain(dir);
  });

  it.each([["sdk"], ["loadgen"], ["mailrelay"]])(
    "go/%s is a module under the repository path",
    (name) => {
      const mod = readText(`go/${name}/go.mod`);
      expect(mod).toContain(`module github.com/GeorgeIpsum/QuinceJam/go/${name}\n`);
      expect(mod).toMatch(/^go 1\.26\.12$/m);
      expect(mod).not.toMatch(/^toolchain /m);
    },
  );
});
