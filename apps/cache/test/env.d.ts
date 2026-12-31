import type { CacheEnv } from "../src/index";

declare global {
  namespace Cloudflare {
    interface Env extends CacheEnv {}
    interface GlobalProps {
      mainModule: typeof import("../src/index");
    }
  }
}
