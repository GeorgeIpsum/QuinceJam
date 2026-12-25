import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/client";
import {
  anonymousClient,
  emailOTPClient,
  magicLinkClient,
  organizationClient,
} from "better-auth/client/plugins";

/** The browser client. The return type is inferred, because it carries the plugins' methods. */
export function createQjAuthClient(apiUrl: string) {
  return createAuthClient({
    baseURL: `${apiUrl}/auth`,
    plugins: [
      organizationClient(),
      magicLinkClient(),
      emailOTPClient(),
      anonymousClient(),
      passkeyClient(),
    ],
  });
}
