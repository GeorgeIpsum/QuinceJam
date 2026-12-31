import { type Db, passkey, user } from "@quincejam/db";
import { APIError, getAuthoritativeSessionFromCtx } from "better-auth/api";
import { eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { AuthEnv } from "./index";
import { createPersonalWorkspace } from "./workspaces";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * The user a passkey is registered for when there is no session yet. `context` is a random UUID
 * chosen by the browser. Repeating it returns the same user until that user has a passkey; after
 * that it is refused, so a leaked handle cannot start adding a credential.
 */
export async function resolvePasskeyUser(
  db: Db,
  context: string | null | undefined,
): Promise<{ id: string; name: string }> {
  if (!context || !UUID.test(context)) throw new APIError("BAD_REQUEST");
  const email = `pk-${context.toLowerCase()}@passkey.invalid`;

  return db.transaction(async (tx) => {
    // This bypasses Better Auth's user hook, so the workspace is created here.
    const [created] = await tx
      .insert(user)
      .values({
        id: uuidv7(),
        name: "Passkey user",
        email,
        emailVerified: true,
        isAnonymous: false,
      })
      .onConflictDoNothing()
      .returning({ id: user.id, name: user.name });
    if (created) {
      await createPersonalWorkspace(tx, created);
      return created;
    }

    const [existing] = await tx
      .select({ id: user.id, name: user.name, passkeyId: passkey.id })
      .from(user)
      .leftJoin(passkey, eq(passkey.userId, user.id))
      .where(eq(user.email, email))
      .limit(1);
    if (!existing || existing.passkeyId) throw new APIError("BAD_REQUEST");
    return { id: existing.id, name: existing.name };
  });
}

type EndpointContext = Parameters<typeof getAuthoritativeSessionFromCtx>[0];

/**
 * Repeats the used-handle check when the passkey is about to be saved: a challenge issued before
 * the user's first passkey stays valid after it. Only a signed-in user may add another passkey, and
 * the plugin has already checked that the session belongs to `userId`. Two verifications at the
 * same instant can still both pass.
 */
async function refuseSecondPasskeyWithoutSession(
  db: Db,
  ctx: EndpointContext,
  userId: string,
): Promise<void> {
  // The cookie cache is not enough here: it can outlive a revoked session.
  if (await getAuthoritativeSessionFromCtx(ctx)) return;
  const [existing] = await db
    .select({ id: passkey.id })
    .from(passkey)
    .where(eq(passkey.userId, userId))
    .limit(1);
  if (existing) throw new APIError("BAD_REQUEST");
}

export function passkeyOptions(env: AuthEnv, db: Db) {
  return {
    rpID: new URL(env.PUBLIC_WEB_URL).hostname,
    rpName: "QuinceJam" as const,
    origin: env.PUBLIC_WEB_URL,
    registration: {
      requireSession: false as const,
      resolveUser: ({ context }: { context?: string | null }) => resolvePasskeyUser(db, context),
      afterVerification: ({ ctx, user }: { ctx: EndpointContext; user: { id: string } }) =>
        refuseSecondPasskeyWithoutSession(db, ctx, user.id),
    },
  };
}
