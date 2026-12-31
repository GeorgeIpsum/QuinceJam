import { nodeProject } from "@quincejam/config/vitest/node";

export default nodeProject({ test: { include: ["test-node/**/*.contract.ts"] } });
