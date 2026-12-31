/** The WebCrypto PBKDF2 ceiling in Workers. */
export const SHARE_PASSWORD_ITERATIONS = 100_000;

const SECRET_BYTES = 32;
const SALT_BYTES = 16;
const HASH_BITS = 256;
const PREFIX_LENGTH = 8;
const PREFIX_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
// Bytes at or above this would favour the first letters of the alphabet.
const PREFIX_BYTE_LIMIT = 256 - (256 % PREFIX_ALPHABET.length);

const API_KEY = /^qj_(live|test)_([a-z0-9]{8})_[0-9a-f]{64}$/;
const PASSWORD_HASH = /^pbkdf2\$sha256\$([1-9]\d*)\$([A-Za-z0-9_-]{22})\$([A-Za-z0-9_-]{43})$/;

const encoder = new TextEncoder();

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return toHex(new Uint8Array(digest));
}

/** Walks the longer string, so the time taken does not tell where two strings differ. */
export function timingSafeEqual(a: string, b: string): boolean {
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  // Past the end charCodeAt gives NaN, which the bitwise operators read as 0.
  for (let i = 0; i < length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** `keyHash` covers the whole key string, not only its secret part. */
export async function generateApiKey(
  mode: "live" | "test",
): Promise<{ key: string; prefix: string; keyHash: string }> {
  const prefix = randomPrefix();
  const key = `qj_${mode}_${prefix}_${toHex(randomBytes(SECRET_BYTES))}`;
  return { key, prefix, keyHash: await sha256Hex(key) };
}

/** Checks the format only; `null` means the value is not an API key. */
export function parseApiKey(value: string): { mode: "live" | "test"; prefix: string } | null {
  const [, mode, prefix] = API_KEY.exec(value) ?? [];
  if (!mode || !prefix) return null;
  return { mode: mode === "live" ? "live" : "test", prefix };
}

export async function generateShareToken(): Promise<{ token: string; tokenHash: string }> {
  const token = toBase64Url(randomBytes(SECRET_BYTES));
  return { token, tokenHash: await sha256Hex(token) };
}

export async function generateWebhookSecret(): Promise<{ secret: string; secretHash: string }> {
  const secret = `whsec_${toHex(randomBytes(SECRET_BYTES))}`;
  return { secret, secretHash: await sha256Hex(secret) };
}

/** Returns `pbkdf2$sha256$<iterations>$<salt b64url>$<hash b64url>`. */
export async function hashSharePassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await pbkdf2(password, salt, SHARE_PASSWORD_ITERATIONS);
  return `pbkdf2$sha256$${SHARE_PASSWORD_ITERATIONS}$${toBase64Url(salt)}$${hash}`;
}

/** Uses the iteration count in `stored`. A value in any other format never matches. */
export async function verifySharePassword(password: string, stored: string): Promise<boolean> {
  const [, iterations, salt, hash] = PASSWORD_HASH.exec(stored) ?? [];
  if (!iterations || !salt || !hash) return false;
  return timingSafeEqual(await pbkdf2(password, fromBase64Url(salt), Number(iterations)), hash);
}

async function pbkdf2(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    HASH_BITS,
  );
  return toBase64Url(new Uint8Array(bits));
}

function randomPrefix(): string {
  let prefix = "";
  while (prefix.length < PREFIX_LENGTH) {
    for (const byte of randomBytes(PREFIX_LENGTH - prefix.length)) {
      if (byte < PREFIX_BYTE_LIMIT) prefix += PREFIX_ALPHABET.charAt(byte % PREFIX_ALPHABET.length);
    }
  }
  return prefix;
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(length));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
