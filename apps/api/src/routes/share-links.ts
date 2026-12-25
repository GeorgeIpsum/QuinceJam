import { generateShareToken, hashSharePassword } from "@quincejam/auth";
import { shareLinks, withWorkspace } from "@quincejam/db";
import { assertEntitlement } from "@quincejam/entitlements";
import {
  CreateShareLinkRequestSchema,
  type ShareLinkCreated,
  ShareLinkCreatedSchema,
  type ShareLinkInfo,
  ShareLinkInfoSchema,
  type ShareLinkList,
  ShareLinkListSchema,
} from "@quincejam/protocol/dto";
import { QjError } from "@quincejam/protocol/errors";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { uuidv7 } from "uuidv7";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import { callerId, findShareLink, requireBoard } from "../lib/access";
import { op } from "../lib/describe";
import { toShareLink } from "../lib/dto";
import { audit } from "../lib/events";
import { entitlementsOf, rateLimit, requireAuth, validate } from "../middleware";

const TAG = "share-links";
const MAX_USES_LIMIT = 2_147_483_647; // `max_uses` is a Postgres integer

const BoardParamSchema = z.object({ boardId: z.uuid() });
const ShareLinkParamSchema = BoardParamSchema.extend({ shareLinkId: z.uuid() });

export function registerShareLinks(app: Hono<AppEnv>): void {
  app.get(
    "/v1/boards/:boardId/share-links",
    op({
      operationId: "shareLinksList",
      tag: TAG,
      ok: { status: 200, schema: ShareLinkListSchema },
    }),
    requireAuth({ scopes: ["boards:read"] }),
    validate("param", BoardParamSchema),
    async (c) => {
      const { board } = await requireBoard(c, c.req.valid("param").boardId, "owner");
      const rows = await c.var
        .db("nocache")
        .select()
        .from(shareLinks)
        .where(eq(shareLinks.boardId, board.id))
        .orderBy(desc(shareLinks.createdAt), desc(shareLinks.id));
      return c.json({ items: rows.map(toShareLink) } satisfies ShareLinkList);
    },
  );

  app.post(
    "/v1/boards/:boardId/share-links",
    op({
      operationId: "shareLinksCreate",
      tag: TAG,
      ok: { status: 201, schema: ShareLinkCreatedSchema },
    }),
    requireAuth({ scopes: ["boards:write"] }),
    validate("param", BoardParamSchema),
    validate("json", CreateShareLinkRequestSchema),
    async (c) => {
      const { board } = await requireBoard(c, c.req.valid("param").boardId, "owner");
      const { role, password, allow_anonymous, expires_at, max_uses } = c.req.valid("json");
      const { workspaceId } = board;
      const ents = await entitlementsOf(c, workspaceId);
      assertEntitlement(ents, "sharelinks.enabled");
      if (password !== undefined) assertEntitlement(ents, "sharelinks.password");
      const expiresAt = expires_at === undefined ? null : new Date(expires_at);
      if (expiresAt && expiresAt.getTime() <= Date.now()) {
        throw new QjError("BAD_REQUEST", "expires_at must be in the future");
      }
      if (max_uses !== undefined && max_uses > MAX_USES_LIMIT) {
        throw new QjError("BAD_REQUEST", `max_uses must be at most ${MAX_USES_LIMIT}`);
      }

      const userId = callerId(c);
      const { token, tokenHash } = await generateShareToken();
      const passwordHash = password === undefined ? null : await hashSharePassword(password);
      const [row] = await withWorkspace(c.var.db("nocache"), { workspaceId, userId }, (tx) =>
        tx
          .insert(shareLinks)
          .values({
            id: uuidv7(),
            boardId: board.id,
            tokenHash,
            role,
            passwordHash,
            allowAnonymous: allow_anonymous,
            expiresAt,
            maxUses: max_uses,
            createdBy: userId,
          })
          .returning(),
      );
      if (!row) throw new Error("The share link insert returned no row");
      await audit(c, {
        workspaceId,
        action: "sharelink.create",
        targetType: "share_link",
        targetId: row.id,
        meta: { boardId: board.id, role },
      });
      const url = `${c.env.PUBLIC_WEB_URL}/s/${token}`;
      return c.json({ ...toShareLink(row), token, url } satisfies ShareLinkCreated, 201);
    },
  );

  app.delete(
    "/v1/boards/:boardId/share-links/:shareLinkId",
    op({ operationId: "shareLinksRevoke", tag: TAG, ok: { status: 204 } }),
    requireAuth({ scopes: ["boards:write"] }),
    validate("param", ShareLinkParamSchema),
    async (c) => {
      const { boardId, shareLinkId } = c.req.valid("param");
      const { board } = await requireBoard(c, boardId, "owner");
      const { workspaceId } = board;
      const [row] = await withWorkspace(
        c.var.db("nocache"),
        { workspaceId, userId: callerId(c) },
        (tx) =>
          tx
            .update(shareLinks)
            // A second revoke keeps the time of the first.
            .set({ revokedAt: sql`coalesce(${shareLinks.revokedAt}, now())` })
            .where(and(eq(shareLinks.id, shareLinkId), eq(shareLinks.boardId, board.id)))
            .returning({ id: shareLinks.id }),
      );
      if (!row) throw new QjError("NOT_FOUND", "Share link not found");
      await audit(c, {
        workspaceId,
        action: "sharelink.revoke",
        targetType: "share_link",
        targetId: row.id,
        meta: { boardId: board.id },
      });
      return c.body(null, 204);
    },
  );

  app.get(
    "/v1/share/:token",
    op({
      operationId: "shareLinksResolve",
      tag: TAG,
      public: true,
      ok: { status: 200, schema: ShareLinkInfoSchema },
      errors: [401, 429],
    }),
    rateLimit("auth"),
    async (c) => {
      const { link, board } = await findShareLink(c.var.db("nocache"), c.req.param("token"));
      return c.json({
        board_id: board.id,
        board_title: board.title,
        role: link.role,
        requires_password: link.passwordHash !== null,
        allow_anonymous: link.allowAnonymous,
      } satisfies ShareLinkInfo);
    },
  );
}
