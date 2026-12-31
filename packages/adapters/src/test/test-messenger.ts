import { createFakeTransport, createNudgeClient } from "@tilli.dev/nudge.js";
import { nudgeMessengerWith } from "../cloudflare/nudge-messenger";
import type { MessageTemplate, Messenger, MessengerSendInput } from "../index";

const TEMPLATE_TAGS: Record<MessageTemplate, string[]> = {
  "magic-link": ["url"],
  "email-otp": ["code", "purpose"],
  "verify-email": ["url"],
  "reset-password": ["url"],
  "workspace-invite": ["url", "workspace_name", "inviter_name"],
  mention: ["url", "board_title", "actor_name"],
};

const outbox: MessengerSendInput[] = [];

/** Messages sent through any test messenger of this isolate, oldest first. */
export function getTestOutbox(): MessengerSendInput[] {
  return outbox;
}

export function resetTestOutbox(): void {
  outbox.length = 0;
}

/** Records messages; an unknown template or a wrong set of tags is refused, as Nudge would. */
export function createTestMessenger(): Messenger {
  const transport = createFakeTransport({
    templates: Object.entries(TEMPLATE_TAGS).map(([externalRef, tags]) => ({
      externalRef,
      channel: "email" as const,
      mergeTags: ["app_name", ...tags],
    })),
  });
  const inner = nudgeMessengerWith(createNudgeClient({ apiKey: "test", transport }), "test");
  return {
    driver: inner.driver,
    async send(input) {
      const result = await inner.send(input);
      outbox.push(input);
      return result;
    },
  };
}
