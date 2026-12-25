// Rebuilds the wasm module with the dev profile whenever crates/qj-doc changes.
import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { fileURLToPath } from "node:url";

const DEBOUNCE_MS = 200;
const packageDir = fileURLToPath(new URL("..", import.meta.url));
const crateDir = fileURLToPath(new URL("../../../crates/qj-doc", import.meta.url));

/** @type {import("node:child_process").ChildProcess | undefined} */
let running;
let rerunQueued = false;
/** @type {NodeJS.Timeout | undefined} */
let debounce;

function build() {
  if (running) {
    rerunQueued = true;
    return;
  }
  // Its own process group, so that stop() also reaches wasm-pack and cargo below pnpm.
  const child = spawn("pnpm", ["run", "build:dev"], {
    cwd: packageDir,
    stdio: "inherit",
    detached: true,
  });
  running = child;
  child.once("error", (error) => finish(`could not start: ${error.message}`));
  child.once("exit", (code, signal) => finish(`exited with code ${code ?? signal}`));
}

/** @param {string} outcome */
function finish(outcome) {
  running = undefined;
  console.log(`[doc-engine-wasm] build:dev ${outcome}`);
  if (rerunQueued) {
    rerunQueued = false;
    build();
  }
}

function onChange() {
  clearTimeout(debounce);
  debounce = setTimeout(build, DEBOUNCE_MS);
}

function stop() {
  if (running?.pid) {
    try {
      process.kill(-running.pid, "SIGTERM");
    } catch {
      // The build ended between the check and the signal.
    }
  }
  process.exit(0);
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);

watch(`${crateDir}/src`, { recursive: true }, onChange);
// Watched through its directory: editors replace the file on save, which ends a watch on the file.
watch(crateDir, (_event, filename) => {
  if (filename === null || filename === "Cargo.toml") onChange();
});
build();
