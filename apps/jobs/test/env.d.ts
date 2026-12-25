import type { JobsEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends JobsEnv {}
    interface GlobalProps {
      mainModule: typeof import("./entry");
    }
  }
}
