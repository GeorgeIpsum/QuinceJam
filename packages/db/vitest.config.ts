import { dbProject } from "@quincejam/config/vitest/db";

export default dbProject({
  test: {
    // Some tests create and migrate their own database, which takes more than the default 5 s when
    // the whole monorepo gate runs at once.
    testTimeout: 30_000,
  },
});
