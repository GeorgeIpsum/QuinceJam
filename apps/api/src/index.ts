import { withSentry } from "@quincejam/log";
import { createApp } from "./app";
import type { ApiEnv } from "./env";

const app = createApp();

export default withSentry<ApiEnv, ExportedHandler<ApiEnv>>({
  fetch: (req, env, ctx) => app.fetch(req, env, ctx),
});
