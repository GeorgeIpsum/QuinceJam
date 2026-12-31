import { workersProject } from "@quincejam/config/vitest/workers";

export default workersProject({
  wranglerConfigPath: "./wrangler.jsonc",
  miniflare: { bindings: { TURBO_TOKEN: "test-turbo-token" } },
});
