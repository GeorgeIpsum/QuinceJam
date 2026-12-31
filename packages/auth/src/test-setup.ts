import type { AdaptersEnv, MessengerSendInput } from "@quincejam/adapters";
import { getTestOutbox } from "@quincejam/adapters/testing";
import { createDbFromUrl, type DbClient } from "@quincejam/db";
// Type-only: declares the `databaseUrl` that the global setup provides.
import type {} from "@quincejam/db/testing";
import { uuidv7 } from "uuidv7";
import { inject } from "vitest";
import { type Auth, type AuthEnv, createAuth } from "./index";

const url = inject("databaseUrl");

export const { db, close }: DbClient = createDbFromUrl(url);

export const env: AuthEnv & AdaptersEnv = {
  HYPERDRIVE: { connectionString: url },
  BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef",
  PUBLIC_API_URL: "http://api.test",
  PUBLIC_WEB_URL: "http://web.test",
  MESSENGER_DRIVER: "test",
  QJ_ENV: "test",
};

export const auth: Auth = createAuth(env, { db });

export function post(
  a: Auth,
  path: string,
  body: unknown,
  headers?: Record<string, string>,
): Promise<Response> {
  return a.handler(
    new Request(`http://api.test/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://web.test", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

/** The last message sent to that address; throws when there is none. */
export function lastMail(to: string): MessengerSendInput {
  const mail = getTestOutbox().findLast((message) => message.to === to);
  if (!mail) throw new Error(`No message was sent to ${to}`);
  return mail;
}

export function fresh(tag: string): string {
  return `${tag}-${uuidv7()}@example.test`;
}

export async function otpSignIn(
  a: Auth,
  email: string,
  headers?: Record<string, string>,
): Promise<Response> {
  await post(a, "/email-otp/send-verification-otp", { email, type: "sign-in" });
  return post(a, "/sign-in/email-otp", { email, otp: lastMail(email).tags.code }, headers);
}

/** The cookies a response sets, as one `Cookie` header value. */
export function cookiesOf(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";", 1)[0])
    .join("; ");
}
