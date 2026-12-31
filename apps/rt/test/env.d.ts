import type { RtEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends RtEnv {}
    interface GlobalProps {
      mainModule: typeof import("../src/index");
    }
  }
}
