import type { WebEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends WebEnv {}
    interface GlobalProps {
      mainModule: typeof import("../src/worker");
    }
  }
}
