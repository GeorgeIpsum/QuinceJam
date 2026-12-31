import { DEFAULT_AI_MODEL } from "../cloudflare/workers-ai";
import type { AiPort } from "../index";

/** An enabled AI port that gives the same answer to every call. */
export function createTestAi(reply = "test reply"): AiPort {
  return {
    driver: "workers-ai",
    enabled: true,
    run: async ({ model = DEFAULT_AI_MODEL }) => ({ text: reply, model, units: 1 }),
  };
}
