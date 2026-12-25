import { getAI, getMessenger } from "@quincejam/adapters";
import { user } from "@quincejam/db";
import { DOC_CODEC, PROTOCOL_VERSION } from "@quincejam/protocol/constants";
import { type Capabilities, CapabilitiesSchema, type Me, MeSchema } from "@quincejam/protocol/dto";
import { QjError } from "@quincejam/protocol/errors";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import type { AppEnv } from "../app-env";
import type { ApiEnv } from "../env";
import { op } from "../lib/describe";
import { compact } from "../lib/dto";
import { versionOf } from "../lib/http";
import { rateLimit, requireAuth } from "../middleware";
import { listWorkspaces } from "./workspaces";

/** Needs no database, so it is registered before `context()`. */
export function registerCapabilities(app: Hono<AppEnv>): void {
  app.get(
    "/v1/capabilities",
    op({
      operationId: "capabilitiesGet",
      tag: "meta",
      public: true,
      mcp: { tool: "capabilities_get", readOnly: true },
      ok: { status: 200, schema: CapabilitiesSchema },
      errors: [429],
    }),
    rateLimit("api"),
    (c) => c.json(capabilitiesOf(c.env)),
  );
}

export function registerMe(app: Hono<AppEnv>): void {
  app.get(
    "/v1/me",
    op({
      operationId: "meGet",
      tag: "meta",
      mcp: { tool: "whoami", readOnly: true },
      ok: { status: 200, schema: MeSchema },
      errors: [401, 403, 429],
    }),
    requireAuth({ allowAnonymous: true }),
    async (c) => {
      const { principal } = c.var;
      const [row] = principal?.userId
        ? await c.var.db("nocache").select().from(user).where(eq(user.id, principal.userId))
        : [];
      if (!principal || !row) throw new QjError("UNAUTHENTICATED", "Sign in or send an API key");
      const me: Me = {
        user: compact({
          id: row.id,
          name: row.name,
          email: row.email,
          email_verified: row.emailVerified,
          image: row.image ?? undefined,
          is_anonymous: row.isAnonymous,
          handle: row.handle ?? undefined,
        }),
        principal: compact({
          type: principal.type,
          workspace_id: principal.workspaceId ?? undefined,
          scopes: principal.scopes,
        }),
        workspaces: await listWorkspaces(c),
      };
      return c.json(me);
    },
  );
}

function capabilitiesOf(env: ApiEnv): Capabilities {
  const ai = getAI(env);
  return {
    runtime: env.QJ_RUNTIME,
    version: versionOf(env),
    api_url: env.PUBLIC_API_URL,
    rt_url: env.PUBLIC_RT_URL,
    ai: { enabled: ai.enabled, driver: ai.driver },
    auth: {
      email_password: true,
      email_otp: true,
      magic_link: true,
      passkey: true,
      anonymous: true,
      google: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
      github: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
    },
    messenger: { driver: getMessenger(env).driver },
    realtime: {
      protocol_version: PROTOCOL_VERSION,
      codecs: [DOC_CODEC],
      modes: ["hosted", "peer"],
    },
  };
}
