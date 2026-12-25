import type { ApiEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends ApiEnv {}
    interface GlobalProps {
      mainModule: typeof import("./entry");
    }
  }
}
