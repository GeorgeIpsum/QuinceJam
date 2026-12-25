import { type AdaptersEnv, getMessenger, type MessengerSendInput } from "@quincejam/adapters";
import { sha256Hex } from "./credentials";

/**
 * Emails one auth message. `secret` makes the idempotency key unique per token or code; only its
 * hash is sent as the key. With `waitUntil` the send is handed over instead of awaited.
 */
export async function sendAuthMessage(
  env: AdaptersEnv,
  input: Pick<MessengerSendInput, "template" | "to" | "tags"> & { secret: string },
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<void> {
  const sending = send(env, input);
  if (waitUntil) waitUntil(sending);
  else await sending;
}

async function send(
  env: AdaptersEnv,
  { secret, template, to, tags }: Parameters<typeof sendAuthMessage>[1],
): Promise<void> {
  const idempotencyKey = `${template}:${await sha256Hex(secret)}`;
  await getMessenger(env).send({ template, channel: "email", to, tags, idempotencyKey });
}
