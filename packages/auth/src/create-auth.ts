import { passkey } from "@better-auth/passkey";
import type { AdaptersEnv } from "@quincejam/adapters";
import { authSchema, createDb, type Db } from "@quincejam/db";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { anonymous, bearer, emailOTP, magicLink, openAPI, organization } from "better-auth/plugins";
import { uuidv7 } from "uuidv7";
import type { AuthEnv } from "./index";
import { linkAnonymousUser } from "./link-anonymous";
import { sendAuthMessage, sendInvitation } from "./messages";
import { passkeyOptions } from "./passkey-user";
import { createPersonalWorkspace, firstWorkspaceId } from "./workspaces";

export type Auth = ReturnType<typeof createAuth>;

/**
 * Builds the Better Auth instance for one request. Pass `waitUntil` so that mail sends outlive the
 * response instead of delaying it.
 */
export function createAuth(
  env: AuthEnv & AdaptersEnv,
  opts: { db?: Db; waitUntil?: (p: Promise<unknown>) => void } = {},
) {
  const db = opts.db ?? createDb(env, "nocache").db;
  const crossDomain = Boolean(env.COOKIE_DOMAIN) && env.QJ_SINGLE_HOST !== "true";
  const send = (message: Parameters<typeof sendAuthMessage>[1]) =>
    sendAuthMessage(env, message, opts.waitUntil);

  return betterAuth({
    secret: env.BETTER_AUTH_SECRET,
    baseURL: `${env.PUBLIC_API_URL}/auth`,
    basePath: "/auth",
    trustedOrigins: [env.PUBLIC_WEB_URL, ...splitCsv(env.TRUSTED_ORIGINS)],
    database: drizzleAdapter(db, { provider: "pg", schema: authSchema, transaction: true }),
    advanced: {
      database: { generateId: () => uuidv7() },
      // Cloudflare sets this header and replaces a client's own; so does the self-host proxy. The
      // default, X-Forwarded-For, can be sent by any client and would let one fill a shared bucket.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
      crossSubDomainCookies: crossDomain
        ? { enabled: true, domain: env.COOKIE_DOMAIN }
        : { enabled: false },
    },
    session: { cookieCache: { enabled: true, maxAge: 300 } },
    rateLimit: { enabled: env.QJ_ENV !== "test" },
    user: {
      additionalFields: {
        handle: { type: "string", required: false, unique: true, input: false },
      },
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      sendResetPassword: ({ user, url, token }) =>
        send({ template: "reset-password", to: user.email, tags: { url }, secret: token }),
    },
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: true,
      sendVerificationEmail: ({ user, url, token }) =>
        send({ template: "verify-email", to: user.email, tags: { url }, secret: token }),
    },
    socialProviders: socialProviders(env),
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            if (!user.isAnonymous) await createPersonalWorkspace(db, user);
          },
        },
      },
      session: {
        create: {
          before: async (session) => ({
            data: {
              ...session,
              activeOrganizationId: await firstWorkspaceId(db, session.userId),
            },
          }),
        },
      },
    },
    plugins: [
      emailOTP({
        sendVerificationOTP: ({ email, otp, type }) =>
          send({
            template: "email-otp",
            to: email,
            tags: { code: otp, purpose: type },
            secret: `${email}:${otp}`,
          }),
      }),
      magicLink({
        sendMagicLink: ({ email, url, token }) =>
          send({ template: "magic-link", to: email, tags: { url }, secret: token }),
      }),
      // Declares `session.activeOrganizationId`, which the session hook above fills.
      organization({
        schema: {
          organization: { modelName: "workspace" },
          member: { fields: { organizationId: "workspaceId" } },
          invitation: { fields: { organizationId: "workspaceId" } },
        },
        creatorRole: "owner",
        allowUserToCreateOrganization: (user) => !user.isAnonymous,
        invitationExpiresIn: 172_800,
        sendInvitationEmail: (data) => sendInvitation(env, data, opts.waitUntil),
      }),
      anonymous({
        onLinkAccount: ({ anonymousUser, newUser }) =>
          linkAnonymousUser(db, anonymousUser.user.id, newUser.user.id),
      }),
      passkey(passkeyOptions(env, db)),
      bearer(),
      openAPI(),
    ],
  });
}

/** A provider is offered only when both its id and its secret are set. */
function socialProviders(env: AuthEnv) {
  const google = credentials(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET);
  const github = credentials(env.GITHUB_CLIENT_ID, env.GITHUB_CLIENT_SECRET);
  return { ...(google && { google }), ...(github && { github }) };
}

function credentials(clientId: string | undefined, clientSecret: string | undefined) {
  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

function splitCsv(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}
