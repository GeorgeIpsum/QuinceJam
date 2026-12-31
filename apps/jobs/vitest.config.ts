import { workersProject } from "@quincejam/config/vitest/workers";
import { mergeConfig } from "vitest/config";

const project = workersProject({
  wranglerConfigPath: "./wrangler.jsonc",
  main: "./test/entry.ts",
  database: true,
  // No `bindings` here: the preset merges `miniflare` last and would lose QJ_ENV "test".
  miniflare: {
    durableObjects: { BOARD_ROOM: "FakeBoardRoom", WORKSPACE_METER: "FakeWorkspaceMeter" },
  },
});

export default mergeConfig(project, {
  test: {
    include: ["test/**/*.test.ts"],
    // The rollup watermark, the anonymous purge and the dead-letter prefix are global state.
    fileParallelism: false,
    // The first call through the default export loads the whole module graph inside the test.
    testTimeout: 30_000,
    // Closing a postgres.js 3.4.11 client in workerd cancels the pending read of a socket whose
    // listeners are already gone, and the driver leaves that rejection unhandled. The connection is
    // closed by then, so only this one error is ignored; every other one still fails the run.
    onUnhandledError(error: { message?: string; stack?: string }): boolean | undefined {
      const fromDriver = error.stack?.includes("/postgres/cf/polyfills.js");
      if (error.message === "Stream was cancelled." && fromDriver) return false;
    },
  },
});
