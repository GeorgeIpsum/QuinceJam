import { boards } from "@quincejam/db";
import {
  type BoardStats,
  BoardStatsSchema,
  type MeterStats,
  MeterStatsSchema,
} from "@quincejam/protocol/dto";
import { boardRoomStub, workspaceMeterStub } from "@quincejam/protocol/rpc";
import { and, eq, isNull } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import { requireOwnRow, requireWorkspace } from "../lib/access";
import { op } from "../lib/describe";
import { compact } from "../lib/dto";
import { audit } from "../lib/events";
import { forgetTier, requireAuth, validate } from "../middleware";

const TAG = "admin";

const BoardParamSchema = z.object({ boardId: z.uuid() });
const WorkspaceParamSchema = z.object({ workspaceId: z.uuid() });

/** What the Durable Objects of a workspace report, for the workspace's owner. */
export function registerAdmin(app: Hono<AppEnv>): void {
  app.get(
    "/v1/admin/boards/:boardId/stats",
    op({ operationId: "adminBoardStats", tag: TAG, ok: { status: 200, schema: BoardStatsSchema } }),
    requireAuth({ scopes: ["workspace:admin"] }),
    validate("param", BoardParamSchema),
    async (c) => {
      const { boardId } = c.req.valid("param");
      const [found] = await c.var
        .db("nocache")
        .select({ id: boards.id, workspaceId: boards.workspaceId })
        .from(boards)
        .where(and(eq(boards.id, boardId), isNull(boards.deletedAt)));
      const board = await requireOwnRow(c, found, "Board", "owner");

      const stats = await boardRoomStub(c.env.BOARD_ROOM, board.id).stats({ reqId: c.var.reqId });
      const body: BoardStats = compact({
        board_id: stats.boardId ?? undefined,
        workspace_id: stats.workspaceId ?? undefined,
        sockets: stats.sockets,
        editors: stats.editors,
        pending_bytes: stats.pendingBytes,
        size_bytes: stats.sizeBytes,
        snapshot_seq: stats.snapshotSeq,
        snapshot_key: stats.snapshotKey ?? undefined,
        update_rows: stats.updateRows,
        db_bytes: stats.dbBytes,
        engine_loaded: stats.engineLoaded,
      });
      return c.json(body);
    },
  );

  app.get(
    "/v1/admin/workspaces/:workspaceId/meter",
    op({
      operationId: "adminWorkspaceMeter",
      tag: TAG,
      ok: { status: 200, schema: MeterStatsSchema },
    }),
    requireAuth({ scopes: ["workspace:admin"] }),
    validate("param", WorkspaceParamSchema),
    async (c) => {
      const { workspaceId } = await requireWorkspace(c, c.req.valid("param").workspaceId, "owner");
      const stats = await workspaceMeterStub(c.env.WORKSPACE_METER, workspaceId).stats({
        reqId: c.var.reqId,
      });
      const body: MeterStats = compact({
        workspace_id: stats.workspaceId ?? undefined,
        plan_id: stats.planId ?? undefined,
        counters: stats.counters.map(({ featureKey, periodStart, qty, dirty }) => ({
          feature_key: featureKey,
          period_start: periodStart,
          qty,
          dirty,
        })),
        entitlements_fetched_at: stats.entitlementsFetchedAt ?? undefined,
        alarm_at: stats.alarmAt ?? undefined,
      });
      return c.json(body);
    },
  );

  app.post(
    "/v1/admin/workspaces/:workspaceId/meter/invalidate",
    op({ operationId: "adminWorkspaceMeterInvalidate", tag: TAG, ok: { status: 204 } }),
    requireAuth({ scopes: ["workspace:admin"] }),
    validate("param", WorkspaceParamSchema),
    async (c) => {
      const { workspaceId } = await requireWorkspace(c, c.req.valid("param").workspaceId, "owner");
      await workspaceMeterStub(c.env.WORKSPACE_METER, workspaceId).invalidate(
        { workspaceId },
        { reqId: c.var.reqId },
      );
      forgetTier(workspaceId);
      await audit(c, {
        workspaceId,
        action: "meter.invalidate",
        targetType: "workspace",
        targetId: workspaceId,
      });
      return c.body(null, 204);
    },
  );
}
