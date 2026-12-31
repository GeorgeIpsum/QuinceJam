import {
  type IceServer,
  type TurnCredentials,
  TurnCredentialsSchema,
} from "@quincejam/protocol/dto";
import { QjError } from "@quincejam/protocol/errors";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import { op } from "../lib/describe";
import { requireAuth } from "../middleware";

const TTL_SECONDS = 3600;

const UpstreamServerSchema = z.object({
  urls: z.union([z.string(), z.array(z.string())]),
  username: z.string().optional(),
  credential: z.string().optional(),
});
const UpstreamSchema = z.object({
  iceServers: z.union([UpstreamServerSchema, z.array(UpstreamServerSchema)]),
});

export function registerTurn(app: Hono<AppEnv>): void {
  app.post(
    "/v1/turn/credentials",
    op({
      operationId: "turnCredentialsCreate",
      tag: "turn",
      ok: { status: 201, schema: TurnCredentialsSchema },
      errors: [400, 401, 403, 404, 429, 501, 502],
    }),
    requireAuth({ scopes: ["boards:write"], allowAnonymous: true }),
    async (c) => {
      const { TURN_KEY_ID, TURN_API_TOKEN } = c.env;
      if (!TURN_KEY_ID || !TURN_API_TOKEN) {
        throw new QjError("CAPABILITY_DISABLED", "TURN is not configured on this server");
      }
      const ice_servers = await generateIceServers(c, TURN_KEY_ID, TURN_API_TOKEN);
      return c.json({ ice_servers, ttl: TTL_SECONDS } satisfies TurnCredentials, 201);
    },
  );
}

/** Asks Cloudflare for short-lived credentials. Every failure of theirs is `UPSTREAM_FAILED`. */
async function generateIceServers(
  c: Context<AppEnv>,
  keyId: string,
  apiToken: string,
): Promise<IceServer[]> {
  try {
    const res = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
        body: JSON.stringify({ ttl: TTL_SECONDS }),
      },
    );
    if (!res.ok) throw new Error(`Cloudflare answered ${res.status}`);
    const { iceServers } = UpstreamSchema.parse(await res.json());
    return [iceServers].flat().map(({ urls, ...rest }) => ({ urls: [urls].flat(), ...rest }));
  } catch (cause) {
    c.var.log.warn("TURN credentials request failed", { err: cause });
    throw new QjError("UPSTREAM_FAILED", "Could not get TURN credentials", { cause });
  }
}
