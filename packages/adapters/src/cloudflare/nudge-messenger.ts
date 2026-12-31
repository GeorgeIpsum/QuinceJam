import { createNudgeClient, type NudgeClient } from "@tilli.dev/nudge.js";
import type { AdaptersEnv, Messenger, MessengerDriver } from "../index";

export function nudgeMessengerWith(client: NudgeClient, driver: MessengerDriver): Messenger {
  return {
    driver,
    async send({ template, channel, to, tags, idempotencyKey }) {
      const result = await client.sendByTemplate({
        externalRef: template,
        channel,
        to: channel === "email" ? { email: to } : { phone: to },
        mergeTags: { app_name: "QuinceJam", ...tags },
        idempotencyKey,
      });
      return { id: result.notificationLogId };
    },
  };
}

export function createNudgeMessenger(env: AdaptersEnv): Messenger {
  if (!env.NUDGE_API_KEY) throw new Error("NUDGE_API_KEY is not set");
  const client = createNudgeClient({ apiKey: env.NUDGE_API_KEY, baseUrl: env.NUDGE_BASE_URL });
  return nudgeMessengerWith(client, "nudge");
}
