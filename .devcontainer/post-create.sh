#!/usr/bin/env bash
# postCreateCommand of the devcontainer: the tools that no devcontainer feature provides.
# Every tool is a pinned version. Cargo checks each crate it compiles against the
# registry checksum, and an archive is checked against a SHA-256 before anything
# in it runs. Dependabot does not read this file: bump the versions by hand, with
# the lines of CONTRIBUTING.md and .github/workflows/ci.yml that name the same tools.
set -euo pipefail

WASM_PACK_VERSION=0.15.2
# The version of the wasm-bindgen crate in Cargo.lock. wasm-pack uses no other.
WASM_BINDGEN_VERSION=0.2.131
CARGO_WATCH_VERSION=8.5.3
# The binaryen release that wasm-pack would download itself.
BINARYEN_VERSION=130
UV_VERSION=0.14.0

case "$(uname -m)" in
  x86_64)
    arch=x86_64
    BINARYEN_SHA256=0a18362361ad05465118cd8eeb72edaeec89de6894bc283576ef4e07aa3babcc
    UV_SHA256=5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9
    ;;
  aarch64 | arm64)
    arch=aarch64
    BINARYEN_SHA256=e6ae6e09ac40f4e14bc5be6f687c58e2995c84170013975fa641809dd3b480a0
    UV_SHA256=8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef
    ;;
  *)
    echo "post-create: no pinned archives for $(uname -m)" >&2
    exit 1
    ;;
esac

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# fetch <url> <sha256> <file>: download to $tmp/<file> and stop unless the checksum matches.
fetch() {
  curl -fsSLo "$tmp/$3" "$1"
  echo "$2  $tmp/$3" | sha256sum -c -
}

rustup toolchain install # installs what rust-toolchain.toml names
cargo install wasm-pack --version "$WASM_PACK_VERSION" --locked
cargo install wasm-bindgen-cli --version "$WASM_BINDGEN_VERSION" --locked
cargo install cargo-watch --version "$CARGO_WATCH_VERSION" --locked

# wasm-opt, which wasm-pack runs on a release build.
fetch "https://github.com/WebAssembly/binaryen/releases/download/version_${BINARYEN_VERSION}/binaryen-version_${BINARYEN_VERSION}-${arch}-linux.tar.gz" "$BINARYEN_SHA256" binaryen.tar.gz
tar -xzf "$tmp/binaryen.tar.gz" -C "$tmp" --strip-components=2 "binaryen-version_${BINARYEN_VERSION}/bin/wasm-opt"
sudo install -m 0755 "$tmp/wasm-opt" /usr/local/bin/wasm-opt

# uv, for `uvx zizmor` (CONTRIBUTING.md) and the Python SDK generator.
fetch "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${arch}-unknown-linux-gnu.tar.gz" "$UV_SHA256" uv.tar.gz
tar -xzf "$tmp/uv.tar.gz" -C "$tmp" --strip-components=1 "uv-${arch}-unknown-linux-gnu/uv" "uv-${arch}-unknown-linux-gnu/uvx"
sudo install -m 0755 "$tmp/uv" "$tmp/uvx" /usr/local/bin/

pnpm install --frozen-lockfile
