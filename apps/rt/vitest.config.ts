import { workersProject } from "@quincejam/config/vitest/workers";
import { mergeConfig } from "vitest/config";

const project = workersProject({
  wranglerConfigPath: "./wrangler.jsonc",
  database: true,
  miniflare: {
    // `miniflare` is merged last, so this object replaces the preset's bindings: QJ_ENV must be
    // repeated.
    bindings: {
      QJ_ENV: "test",
      QJ_RUNTIME: "cloudflare",
      PUBLIC_WEB_URL: "http://web.test",
      PUBLIC_API_URL: "http://api.test",
      PUBLIC_RT_URL: "http://rt.test",
      TICKET_SECRET: "test-ticket-secret-0123456789abcdef0123456789abcd", // TEST_TICKET_SECRET
      TICKET_SECRET_PREV: "prev-ticket-secret-0123456789abcdef0123456789abcd",
      INTERNAL_TOKEN: "test-internal-token",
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
