const MAX_LENGTH = 48;

/** Lowercase words of a-z and 0-9 joined by "-"; `fallback` when `input` has none. */
export function slugify(input: string, fallback: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "")
    .slice(0, MAX_LENGTH)
    .replace(/-$/, "");
  return slug || fallback;
}

/** Whether Postgres refused a duplicate key. Drizzle wraps the driver's error as its `cause`. */
export function isUniqueViolation(e: unknown): boolean {
  return codeOf(e) === "23505" || codeOf((e as { cause?: unknown } | null)?.cause) === "23505";
}

function codeOf(e: unknown): unknown {
  return (e as { code?: unknown } | null | undefined)?.code;
}
