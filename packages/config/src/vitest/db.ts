import { nodeProject } from "@quincejam/config/vitest/node";
import { mergeConfig, type ViteUserConfig } from "vitest/config";

declare module "vitest" {
  interface ProvidedContext {
    databaseUrl: string;
  }
}

/** `nodeProject` plus the global setup that provides `databaseUrl`. Same merge rule. */
export function dbProject(overrides?: ViteUserConfig): ViteUserConfig {
  return mergeConfig(
    { test: { globalSetup: ["@quincejam/db/testing/global-setup"] } },
    nodeProject(overrides),
  );
}
