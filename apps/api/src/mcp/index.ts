import { QjError } from "@quincejam/protocol/errors";
import { Hono } from "hono";
import type { AppEnv } from "../app-env";

/** Placeholder until Plan 06. */
export const mcpApp = new Hono<AppEnv>().all("*", () => {
  throw new QjError("NOT_IMPLEMENTED", "MCP arrives with Plan 06");
});
