import { expect, it } from "vitest";
import * as cred from "./credentials";

it("API keys are qj_<mode>_<8 chars>_<64 hex> and hash the whole string", async () => {
  expect(await cred.sha256Hex("abc")).toBe(
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  const live = await cred.generateApiKey("live");
  expect(live.key).toMatch(/^qj_live_[a-z0-9]{8}_[0-9a-f]{64}$/);
  expect([live.prefix, live.keyHash]).toEqual([
    live.key.split("_")[2],
    await cred.sha256Hex(live.key),
  ]);
  expect((await cred.generateApiKey("test")).key).toMatch(/^qj_test_[a-z0-9]{8}_[0-9a-f]{64}$/);
  expect(cred.parseApiKey(live.key)).toEqual({ mode: "live", prefix: live.prefix });
  for (const bad of [
    "qj_live_short_00",
    `qj_prod_abcdefgh_${"0".repeat(64)}`,
    "session-token",
    "",
  ]) {
    expect(cred.parseApiKey(bad)).toBeNull();
  }
});

it("share tokens are 32 random bytes in base64url; webhook secrets are whsec_<64 hex>; both stored as SHA-256", async () => {
  const { token, tokenHash } = await cred.generateShareToken();
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(tokenHash).toBe(await cred.sha256Hex(token));
  const { secret, secretHash } = await cred.generateWebhookSecret();
  expect(secret).toMatch(/^whsec_[0-9a-f]{64}$/);
  expect(secretHash).toBe(await cred.sha256Hex(secret));
});

it("link passwords use salted PBKDF2", async () => {
  const stored = await cred.hashSharePassword("hunter2hunter2");
  expect(stored).toMatch(/^pbkdf2\$sha256\$100000\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
  expect(await cred.hashSharePassword("hunter2hunter2")).not.toBe(stored);
  expect([
    await cred.verifySharePassword("hunter2hunter2", stored),
    await cred.verifySharePassword("hunter3hunter3", stored),
    await cred.verifySharePassword("x", "not-a-hash"),
  ]).toEqual([true, false, false]);
  expect([
    cred.timingSafeEqual("ab", "ab"),
    cred.timingSafeEqual("ab", "ac"),
    cred.timingSafeEqual("ab", "abc"),
  ]).toEqual([true, false, false]);
});
