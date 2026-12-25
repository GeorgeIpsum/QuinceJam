import { workersProject } from "@quincejam/config/vitest/workers";

export default workersProject({
  wranglerConfigPath: "./wrangler.jsonc",
  main: "./test/entry.ts",
  miniflare: {
    durableObjects: {
      BOARD_ROOM: "FakeBoardRoom",
      WORKSPACE_METER: "FakeWorkspaceMeter",
      SIGNALING: "FakeSignaling",
    },
  },
});
