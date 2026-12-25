import { mergeConfig, type ViteUserConfig } from "vitest/config";

/**
 * Vitest preset for tests that run in plain Node. `overrides` is merged key by key, except that a
 * given `overrides.test.include` replaces the default include: `mergeConfig` concatenates arrays,
 * and a caller that names its own directory must not also collect the default ones.
 */
export function nodeProject(overrides?: ViteUserConfig): ViteUserConfig {
  const defaults: ViteUserConfig = {
    test: { environment: "node", include: ["src/**/*.test.ts", "test/**/*.test.ts"] },
  };
  const merged: ViteUserConfig = mergeConfig(defaults, overrides ?? {});
  if (merged.test && overrides?.test?.include) merged.test.include = overrides.test.include;
  return merged;
}
