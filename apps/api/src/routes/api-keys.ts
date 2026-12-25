import { generateApiKey } from "@quincejam/auth";
import { apiKeys, withWorkspace } from "@quincejam/db";
import {
  type ApiKeyCreated,
  ApiKeyCreatedSchema,
  type ApiKeyList,
  ApiKeyListSchema,
  CreateApiKeyRequestSchema,
  WorkspaceQuerySchema,
} from "@quincejam/protocol/dto";
import { QjError } from "@quincejam/protocol/errors";
import { desc, eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { uuidv7 } from "uuidv7";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import { callerId, requireOwnRow, requireWorkspace } from "../lib/access";
import { op } from "../lib/describe";
import { toApiKey } from "../lib/dto";
import { audit } from "../lib/events";
import { requireAuth, validate } from "../middleware";

const TAG = "api-keys";

const ApiKeyParamSchema = z.object({ apiKeyId: z.uuid() });

export function registerApiKeys(app: Hono<AppEnv>): void {
  app.get(
    "/v1/api-keys",
    op({ operationId: "apiKeysList", tag: TAG, ok: { status: 200, schema: ApiKeyListSchema } }),
    requireAuth({ scopes: ["workspace:admin"] }),
    validate("query", WorkspaceQuerySchema),
    async (c) => {
      const { workspaceId } = await requireWorkspace(c, c.req.valid("query").workspace_id, "admin");
      const rows = await c.var
        .db("nocache")
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.workspaceId, workspaceId))
        .orderBy(desc(apiKeys.createdAt), desc(apiKeys.id));
      return c.json({ items: rows.map(toApiKey) } satisfies ApiKeyList);
    },
  );

  app.post(
    "/v1/api-keys",
    op({
      operationId: "apiKeysCreate",
      tag: TAG,
      ok: { status: 201, schema: ApiKeyCreatedSchema },
    }),
    requireAuth(),
    validate("json", CreateApiKeyRequestSchema),
    async (c) => {
      // A key that could create keys could outlive its own revocation and widen its scopes.
      if (c.var.principal?.type !== "user") {
        throw new QjError("FORBIDDEN", "Only a signed-in user can create an API key");
      }
      const { workspace_id, name, scopes, expires_at, mode } = c.req.valid("json");
      if (mode === "test" && c.env.QJ_ENV === "production") {
        throw new QjError("BAD_REQUEST", "Test keys do not work in production");
      }
      const { workspaceId } = await requireWorkspace(c, workspace_id, "admin");

      const userId = callerId(c);
      const { key, prefix, keyHash } = await generateApiKey(mode);
      const [row] = await withWorkspace(c.var.db("nocache"), { workspaceId, userId }, (tx) =>
        tx
          .insert(apiKeys)
          .values({
            id: uuidv7(),
            workspaceId,
            userId,
            name,
            prefix,
            keyHash,
            scopes,
            expiresAt: expires_at === undefined ? null : new Date(expires_at),
          })
          .returning(),
      );
      if (!row) throw new Error("The API key insert returned no row");
      await audit(c, {
        workspaceId,
        action: "apikey.create",
        targetType: "api_key",
        targetId: row.id,
        meta: { scopes },
      });
      return c.json({ ...toApiKey(row), key } satisfies ApiKeyCreated, 201);
    },
  );

  app.delete(
    "/v1/api-keys/:apiKeyId",
    op({ operationId: "apiKeysRevoke", tag: TAG, ok: { status: 204 } }),
    requireAuth({ scopes: ["workspace:admin"] }),
    validate("param", ApiKeyParamSchema),
    async (c) => {
      const db = c.var.db("nocache");
      const { apiKeyId } = c.req.valid("param");
      const [found] = await db.select().from(apiKeys).where(eq(apiKeys.id, apiKeyId));
      const { id, workspaceId } = await requireOwnRow(c, found, "API key", "admin");
      await withWorkspace(db, { workspaceId, userId: callerId(c) }, (tx) =>
        tx
          .update(apiKeys)
          // A second revoke keeps the time of the first.
          .set({ revokedAt: sql`coalesce(${apiKeys.revokedAt}, now())` })
          .where(eq(apiKeys.id, id)),
      );
      await audit(c, {
        workspaceId,
        action: "apikey.revoke",
        targetType: "api_key",
        targetId: id,
      });
      return c.body(null, 204);
    },
  );
}
