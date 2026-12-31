import { blobKeys } from "@quincejam/db/keys";
import { type AdaptersEnv, getBlobs, type Messenger } from "./index";

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Also stores the last message per recipient as a blob, so smoke tests can read codes and links. */
export function withOutbox(inner: Messenger, env: AdaptersEnv): Messenger {
  return {
    driver: inner.driver,
    async send(input) {
      const result = await inner.send(input);
      const key = blobKeys.outbox(await sha256Hex(input.to.toLowerCase()));
      await getBlobs(env).put(key, JSON.stringify(input), { contentType: "application/json" });
      return result;
    },
  };
}
