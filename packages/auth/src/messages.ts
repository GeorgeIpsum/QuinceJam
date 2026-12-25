import { type AdaptersEnv, getMessenger, type MessengerSendInput } from "@quincejam/adapters";
import { sha256Hex } from "./credentials";
import type { AuthEnv } from "./index";

/**
 * Emails one auth message. `secret` makes the idempotency key unique per token or code; only its
 * hash is sent as the key. With `waitUntil` the send is handed over instead of awaited.
 */
export async function sendAuthMessage(
  env: AdaptersEnv,
  input: Pick<MessengerSendInput, "template" | "to" | "tags"> & { secret: string },
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<void> {
  await deliver(send(env, input), waitUntil);
}

/** Emails a workspace invitation, with the invitation id as its idempotency key. */
export async function sendInvitation(
  env: AdaptersEnv & Pick<AuthEnv, "PUBLIC_WEB_URL">,
  data: {
    id: string;
    email: string;
    organization: { name: string };
    inviter: { user: { name: string; email: string } };
  },
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<void> {
  const { id, email, organization, inviter } = data;
  const sending = getMessenger(env).send({
    template: "workspace-invite",
    channel: "email",
    to: email,
    tags: {
      url: `${env.PUBLIC_WEB_URL}/invite/${id}`,
      workspace_name: organization.name,
      inviter_name: inviter.user.name || inviter.user.email,
    },
    idempotencyKey: `workspace-invite:${id}`,
  });
  await deliver(sending, waitUntil);
}

async function deliver(
  sending: Promise<unknown>,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<void> {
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
