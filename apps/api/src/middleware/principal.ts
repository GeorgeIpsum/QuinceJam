import {
  API_SCOPES,
  type Principal,
  parseApiKey,
  sha256Hex,
  timingSafeEqual,
  verifySharePassword,
} from "@quincejam/auth";
import { apiKeys, boards, shareLinks } from "@quincejam/db";
import { SHARE_PASSWORD_HEADER, SHARE_TOKEN_HEADER } from "@quincejam/protocol/constants";
import { isQjError, QjError } from "@quincejam/protocol/errors";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv } from "../app-env";
import { defer } from "./context";
import { limitRefusal, limitSharePassword } from "./rate-limit";

type SharedBoard = { workspaceId: string; shareLink: NonNullable<Principal["shareLink"]> };

/**
 * Sets `c.var.principal` from an API key, a session or a share-link token; `null` without any of
 * them. A credential that is present but not valid is an error, not `null`, and counts against
 * the budget of the caller's IP. Needs `context()`.
 */
export function principal(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    try {
      c.set("principal", await resolvePrincipal(c));
    } catch (err) {
      if (isQjError(err) && err.code !== "RATE_LIMITED") await limitRefusal(c);
      throw err;
    }
    await next();
  };
}

async function resolvePrincipal(c: Context<AppEnv>): Promise<Principal | null> {
  const caller = await authenticate(c);
  const shared = await resolveShareLink(c);
  return shared ? withShareLink(caller, shared) : caller;
}

async function authenticate(c: Context<AppEnv>): Promise<Principal | null> {
  const token = /^Bearer +(.+)$/i.exec(c.req.header("Authorization") ?? "")?.[1];
  if (token?.startsWith("qj_live_") || token?.startsWith("qj_test_")) {
    return authenticateApiKey(c, token);
  }
  return authenticateSession(c);
}

async function authenticateApiKey(c: Context<AppEnv>, key: string): Promise<Principal> {
  const parsed = parseApiKey(key);
  if (!parsed || (parsed.mode === "test" && c.env.QJ_ENV === "production")) throw invalidApiKey();

  const db = c.var.db("nocache");
  const [row] = await db.select().from(apiKeys).where(eq(apiKeys.prefix, parsed.prefix));
  if (!row || !timingSafeEqual(await sha256Hex(key), row.keyHash)) throw invalidApiKey();
  if (row.revokedAt || isPast(row.expiresAt)) throw invalidApiKey();

  // At most one write per key and minute.
  const isStale = or(
    isNull(apiKeys.lastUsedAt),
    lt(apiKeys.lastUsedAt, sql`now() - interval '1 minute'`),
  );
  defer(
    c,
    db
      .update(apiKeys)
      .set({ lastUsedAt: sql`now()` })
      .where(and(eq(apiKeys.id, row.id), isStale)),
  );

  return {
    type: "api_key",
    userId: row.userId,
    workspaceId: row.workspaceId,
    scopes: API_SCOPES.filter((scope) => row.scopes.includes(scope)),
    anonymous: false,
    apiKeyId: row.id,
    apiKeyPrefix: row.prefix,
  };
}

/** The same answer for every reason, so it does not tell which keys exist. */
function invalidApiKey(): QjError {
  return new QjError("UNAUTHENTICATED", "Invalid API key");
}

/** Reads the session cookie or a bearer session token. */
async function authenticateSession(c: Context<AppEnv>): Promise<Principal | null> {
  const found = await c.var.auth.api.getSession({ headers: c.req.raw.headers });
  if (!found) return null;
  const { session, user } = found;
  const anonymous = user.isAnonymous === true;
  if (!user.emailVerified && !anonymous) {
    throw new QjError("EMAIL_NOT_VERIFIED", "Verify your email address first");
  }
  return {
    type: "user",
    userId: user.id,
    workspaceId: session.activeOrganizationId ?? null,
    scopes: [...API_SCOPES],
    anonymous,
    sessionId: session.id,
  };
}

async function resolveShareLink(c: Context<AppEnv>): Promise<SharedBoard | null> {
  const token = c.req.query("share") || c.req.header(SHARE_TOKEN_HEADER);
  if (!token) return null;

  const [found] = await c.var
    .db("nocache")
    .select({ link: shareLinks, workspaceId: boards.workspaceId })
    .from(shareLinks)
    .innerJoin(boards, and(eq(boards.id, shareLinks.boardId), isNull(boards.deletedAt)))
    .where(eq(shareLinks.tokenHash, await sha256Hex(token)));
  if (!found || !isUsable(found.link)) {
    throw new QjError("SHARE_LINK_INVALID", "This share link is not valid");
  }

  const { link, workspaceId } = found;
  if (link.passwordHash !== null) {
    const password = c.req.header(SHARE_PASSWORD_HEADER);
    if (password) await limitSharePassword(c, link.id);
    if (!password || !(await verifySharePassword(password, link.passwordHash))) {
      throw new QjError("SHARE_LINK_PASSWORD_REQUIRED", "This share link needs its password");
    }
  }
  return { workspaceId, shareLink: { id: link.id, boardId: link.boardId, role: link.role } };
}

function isUsable(link: typeof shareLinks.$inferSelect): boolean {
  const usedUp = link.maxUses !== null && link.useCount >= link.maxUses;
  return !link.revokedAt && !isPast(link.expiresAt) && !usedUp;
}

function withShareLink(caller: Principal | null, shared: SharedBoard): Principal {
  const { shareLink, workspaceId } = shared;
  if (caller) return { ...caller, shareLink };
  return { type: "share_link", userId: null, workspaceId, scopes: [], anonymous: true, shareLink };
}

function isPast(date: Date | null): boolean {
  return date !== null && date.getTime() <= Date.now();
}
