import { workersProject } from "@quincejam/config/vitest/workers";
import { mergeConfig } from "vitest/config";

const project = workersProject({
  wranglerConfigPath: "./wrangler.jsonc",
  main: "./test/entry.ts",
  database: true,
  miniflare: {
    durableObjects: {
      BOARD_ROOM: "FakeBoardRoom",
      WORKSPACE_METER: "FakeWorkspaceMeter",
      SIGNALING: "FakeSignaling",
    },
    bindings: {
      QJ_ENV: "test",
      MESSENGER_DRIVER: "test",
      QJ_AI_DRIVER: "none",
      QJ_RUNTIME: "cloudflare",
      QJ_OUTBOX: "1",
      INTERNAL_TOKEN: "test-internal-token",
      PUBLIC_API_URL: "http://api.test",
      PUBLIC_WEB_URL: "http://web.test",
      PUBLIC_RT_URL: "http://rt.test",
      BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef",
      TICKET_SECRET: "test-ticket-secret-0123456789abcdef0123456789abcd",
    },
  },
});

export default mergeConfig(project, {
  test: {
    // The first request through the default export loads the whole module graph inside the test.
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
