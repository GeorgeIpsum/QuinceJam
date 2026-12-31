import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export function workersProject(opts: {
  wranglerConfigPath: string;
  main?: string;
  database?: boolean; // true: adds the global setup and points both Hyperdrive bindings at the test database
  miniflare?: Record<string, unknown>; // merged last
}) {
  return defineConfig({
    plugins: [
      cloudflareTest(({ inject }) => ({
        main: opts.main,
        wrangler: { configPath: opts.wranglerConfigPath },
        miniflare: {
          ...(opts.database
            ? {
                hyperdrives: {
                  HYPERDRIVE: inject("databaseUrl"),
                  HYPERDRIVE_NOCACHE: inject("databaseUrl"),
                },
              }
            : {}),
          bindings: { QJ_ENV: "test", MESSENGER_DRIVER: "test", QJ_AI_DRIVER: "none" },
          ...opts.miniflare,
        },
      })),
    ],
    test: { globalSetup: opts.database ? ["@quincejam/db/testing/global-setup"] : [] },
  });
}
