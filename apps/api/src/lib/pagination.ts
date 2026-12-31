import { QjError } from "@quincejam/protocol/errors";
import { z } from "zod";

const TimeCursorSchema = z.tuple([z.iso.datetime(), z.uuid()]);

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

/** The parts of a cursor for a list ordered by a time and then by id. */
export function decodeTimeCursor(cursor: string): [time: string, id: string] {
  const { success, data } = TimeCursorSchema.safeParse(decodeCursor(cursor, 2));
  if (!success) throw invalidCursor();
  return data;
}

function invalidCursor(): QjError {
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
