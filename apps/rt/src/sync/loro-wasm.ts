import { initSync } from "loro-crdt/web";
import wasmModule from "loro-crdt/web/loro_wasm_bg.wasm";

let initialized = false;

/** Idempotent. Must run before any `loro-crdt/web` class is constructed. */
export function ensureLoro(): void {
  if (initialized) return;
  // workerd forbids compiling wasm from bytes at runtime, so the bundler supplies a compiled module.
  initSync({ module: wasmModule });
  initialized = true;
}
