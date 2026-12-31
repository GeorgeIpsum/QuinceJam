import { createLogger } from "@quincejam/log";
import type { AdaptersEnv, Messenger } from "../index";

/** Prints each message as one log line instead of sending it. The self-host smoke reads the link from it. */
export function createConsoleMessenger(_env: AdaptersEnv): Messenger {
  const log = createLogger({ svc: "messenger" });
  return {
    driver: "console",
    async send({ template, to, tags }) {
      log.info("messenger.console", { template, to, tags });
      return { id: null };
    },
  };
}
