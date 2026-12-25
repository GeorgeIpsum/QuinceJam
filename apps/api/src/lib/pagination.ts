import { QjError } from "@quincejam/protocol/errors";

/** An opaque cursor: base64url of the JSON array `parts`. */
export function encodeCursor(parts: string[]): string {
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

/** The `length` strings in a cursor. The caller must still check what each of them means. */
export function decodeCursor(cursor: string, length: number): string[] {
  const parts = parse(cursor);
  if (
    !Array.isArray(parts) ||
    parts.length !== length ||
    !parts.every((part) => typeof part === "string")
  ) {
    throw invalidCursor();
  }
  return parts;
}

export function invalidCursor(): QjError {
  return new QjError("BAD_REQUEST", "invalid cursor");
}

function parse(cursor: string): unknown {
  try {
    const binary = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw invalidCursor();
  }
}
