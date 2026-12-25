import { healthz, type Logger, requestId, withSentry } from "@quincejam/log";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";

export interface CacheEnv {
  R2_STORE: R2Bucket;
  TURBO_TOKEN?: string; // secret; every artifact request is refused while it is unset
  BUCKET_OBJECT_EXPIRATION_HOURS?: number | string;
  QJ_RUNTIME: "cloudflare";
  QJ_VERSION?: string;
  SENTRY_DSN?: string;
}

const TEAM = /^[A-Za-z0-9_-]{1,64}$/;
const HASH = /^[0-9a-f]{8,128}$/;
const BEARER = "Bearer ";
const DEFAULT_EXPIRATION_HOURS = 720;
const MS_PER_HOUR = 3_600_000;

const sha256 = (text: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

/** Fails closed: an unset or blank TURBO_TOKEN matches nothing. */
async function isAuthorized(header: string | undefined, token: string | undefined) {
  if (!token || !header?.startsWith(BEARER)) return false;
  // Digests have equal length, which timingSafeEqual requires, and hide the token's length.
  const [given, expected] = await Promise.all([sha256(header.slice(BEARER.length)), sha256(token)]);
  return crypto.subtle.timingSafeEqual(given, expected);
}

const requireToken = createMiddleware<{ Bindings: CacheEnv }>(async (c, next) => {
  if (!(await isAuthorized(c.req.header("Authorization"), c.env.TURBO_TOKEN))) {
    return c.json({ code: "UNAUTHENTICATED", message: "Invalid token" }, 401);
  }
  await next();
});

/** Sets c.var.key to the R2 key, or answers 400 before any R2 call. */
const artifactKey = createMiddleware<{ Variables: { key: string } }>(async (c, next) => {
  // A parameter that is present but empty is an error, not a request for the default team.
  const team = c.req.query("slug") ?? c.req.query("teamId") ?? "default";
  if (!TEAM.test(team)) return c.json({ code: "BAD_REQUEST", message: "Invalid team" }, 400);
  const hash = c.req.param("hash") ?? "";
  if (!HASH.test(hash)) {
    return c.json({ code: "BAD_REQUEST", message: "Invalid artifact hash" }, 400);
  }
  c.set("key", `${team}/${hash}`);
  await next();
});

const app = new Hono<{ Bindings: CacheEnv; Variables: { reqId: string; log: Logger } }>();

app.use(requestId("cache"));
app.get("/healthz", (c) => healthz(c.req.raw, c.env));

app.use("/v8/*", requireToken);
app.get("/v8/artifacts/status", (c) => c.json({ status: "enabled" }));
app.post("/v8/artifacts/events", (c) => c.json({}));

app.put("/v8/artifacts/:hash", artifactKey, async (c) => {
  const tag = c.req.header("x-artifact-tag");
  const duration = c.req.header("x-artifact-duration");
  await c.env.R2_STORE.put(c.var.key, c.req.raw.body, {
    customMetadata: { ...(tag && { tag }), ...(duration && { duration }) },
  });
  return c.json({ urls: [c.var.key] }, 202);
});

app.get("/v8/artifacts/:hash", artifactKey, async (c) => {
  // Hono routes HEAD through GET handlers; answer it without opening the object body.
  if (c.req.method === "HEAD") {
    return c.body(null, (await c.env.R2_STORE.head(c.var.key)) ? 200 : 404);
  }
  const object = await c.env.R2_STORE.get(c.var.key);
  if (!object) return c.notFound();
  const tag = object.customMetadata?.tag;
  return c.body(object.body, 200, {
    "content-type": "application/octet-stream",
    ...(tag && { "x-artifact-tag": tag }),
  });
});

app.notFound((c) => c.json({ code: "NOT_FOUND", message: "Not found" }, 404));

/** Deletes every artifact uploaded more than BUCKET_OBJECT_EXPIRATION_HOURS before `now`. */
export async function deleteExpired(env: CacheEnv, now: Date): Promise<{ deleted: number }> {
  const hours = Number(env.BUCKET_OBJECT_EXPIRATION_HOURS ?? DEFAULT_EXPIRATION_HOURS);
  const cutoff = now.getTime() - hours * MS_PER_HOUR;
  let deleted = 0;
  let cursor: string | undefined;
  do {
    const page = await env.R2_STORE.list({ cursor });
    const expired = page.objects.filter((o) => o.uploaded.getTime() < cutoff).map((o) => o.key);
    if (expired.length > 0) await env.R2_STORE.delete(expired);
    deleted += expired.length;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return { deleted };
}

export default withSentry<CacheEnv, ExportedHandler<CacheEnv>>({
  fetch: app.fetch,
  async scheduled(_controller, env) {
    await deleteExpired(env, new Date());
  },
});
