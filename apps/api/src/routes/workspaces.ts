import { createWorkspace } from "@quincejam/auth";
import { member, user, workspace } from "@quincejam/db";
import type { PlanId } from "@quincejam/entitlements";
import {
  CreateWorkspaceRequestSchema,
  type EntitlementsResponse,
  EntitlementsResponseSchema,
  type MemberList,
  MemberListSchema,
  UpdateWorkspaceRequestSchema,
  type Workspace,
  type WorkspaceList,
  WorkspaceListSchema,
  WorkspaceSchema,
} from "@quincejam/protocol/dto";
import { QjError } from "@quincejam/protocol/errors";
import { and, asc, eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import { requireWorkspace, type WorkspaceRole } from "../lib/access";
import { op } from "../lib/describe";
import { toEntitlementDto, toWorkspace } from "../lib/dto";
import { audit } from "../lib/events";
import { planIds } from "../lib/plan";
import { isUniqueViolation, slugify } from "../lib/slug";
import { entitlementsOf, requireAuth, validate } from "../middleware";

const TAG = "workspaces";

const WorkspaceParamSchema = z.object({ workspaceId: z.uuid() });

export function registerWorkspaces(app: Hono<AppEnv>): void {
  app.get(
    "/v1/workspaces",
    op({
      operationId: "workspacesList",
      tag: TAG,
      mcp: { tool: "workspaces_list", readOnly: true },
      ok: { status: 200, schema: WorkspaceListSchema },
      errors: [401, 403, 429],
    }),
    requireAuth(),
    async (c) => c.json({ items: await listWorkspaces(c) } satisfies WorkspaceList),
  );

  app.post(
    "/v1/workspaces",
    op({
      operationId: "workspacesCreate",
      tag: TAG,
      ok: { status: 201, schema: WorkspaceSchema },
      errors: [400, 401, 403, 409, 429],
    }),
    requireAuth({ scopes: ["workspace:admin"] }),
    validate("json", CreateWorkspaceRequestSchema),
    async (c) => {
      const { name, slug = `${slugify(name, "workspace")}-${randomSuffix()}` } =
        c.req.valid("json");
      const ownerId = c.var.principal?.userId;
      if (!ownerId) throw new QjError("UNAUTHENTICATED", "Sign in or send an API key");
      const row = await refuseTakenSlug(
        createWorkspace(c.var.db("nocache"), { name, slug, ownerId }),
      );
      await audit(c, {
        workspaceId: row.id,
        action: "workspace.create",
        targetType: "workspace",
        targetId: row.id,
      });
      return c.json(toWorkspace(row, "owner", await planIdOf(c, row.id)), 201);
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId",
    op({
      operationId: "workspacesGet",
      tag: TAG,
      ok: { status: 200, schema: WorkspaceSchema },
    }),
    requireAuth(),
    validate("param", WorkspaceParamSchema),
    async (c) => {
      const { workspaceId, role } = await requireWorkspace(
        c,
        c.req.valid("param").workspaceId,
        "member",
      );
      return c.json(await loadWorkspace(c, workspaceId, role));
    },
  );

  app.patch(
    "/v1/workspaces/:workspaceId",
    op({
      operationId: "workspacesUpdate",
      tag: TAG,
      ok: { status: 200, schema: WorkspaceSchema },
      errors: [400, 401, 403, 404, 409, 429],
    }),
    requireAuth({ scopes: ["workspace:admin"] }),
    validate("param", WorkspaceParamSchema),
    validate("json", UpdateWorkspaceRequestSchema),
    async (c) => {
      const { workspaceId, role } = await requireWorkspace(
        c,
        c.req.valid("param").workspaceId,
        "admin",
      );
      const { name, slug, logo } = c.req.valid("json");
      // Drizzle refuses an update that sets nothing.
      if (name !== undefined || slug !== undefined || logo !== undefined) {
        await refuseTakenSlug(
          c.var
            .db("nocache")
            .update(workspace)
            .set({ name, slug, logo })
            .where(eq(workspace.id, workspaceId)),
        );
        await audit(c, {
          workspaceId,
          action: "workspace.update",
          targetType: "workspace",
          targetId: workspaceId,
        });
      }
      return c.json(await loadWorkspace(c, workspaceId, role));
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId/members",
    op({
      operationId: "workspaceMembersList",
      tag: TAG,
      ok: { status: 200, schema: MemberListSchema },
    }),
    requireAuth(),
    validate("param", WorkspaceParamSchema),
    async (c) => {
      const { workspaceId } = await requireWorkspace(c, c.req.valid("param").workspaceId, "member");
      const rows = await c.var
        .db("nocache")
        .select({ member, name: user.name, email: user.email })
        .from(member)
        .innerJoin(user, eq(user.id, member.userId))
        .where(eq(member.workspaceId, workspaceId))
        .orderBy(asc(member.createdAt), asc(member.id));
      const items = rows.map(({ member: row, name, email }) => ({
        id: row.id,
        user_id: row.userId,
        name,
        email,
        role: row.role as WorkspaceRole,
        created_at: row.createdAt.toISOString(),
      }));
      return c.json({ items } satisfies MemberList);
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId/entitlements",
    op({
      operationId: "workspaceEntitlementsGet",
      tag: TAG,
      ok: { status: 200, schema: EntitlementsResponseSchema },
    }),
    requireAuth(),
    validate("param", WorkspaceParamSchema),
    async (c) => {
      const { workspaceId } = await requireWorkspace(c, c.req.valid("param").workspaceId, "member");
      const [planId, entitlements] = await Promise.all([
        planIdOf(c, workspaceId),
        entitlementsOf(c, workspaceId),
      ]);
      return c.json({
        plan_id: planId,
        entitlements: Object.fromEntries(
          Object.entries(entitlements).map(([key, e]) => [key, toEntitlementDto(e)]),
        ),
      } satisfies EntitlementsResponse);
    },
  );
}

/** The caller's workspaces, oldest membership first. An API key sees only its own workspace. */
export async function listWorkspaces(c: Context<AppEnv>): Promise<Workspace[]> {
  const { principal } = c.var;
  if (!principal?.userId) return [];
  const { type, userId, workspaceId } = principal;
  const rows = await c.var
    .db("nocache")
    .select({ workspace, role: member.role })
    .from(member)
    .innerJoin(workspace, eq(workspace.id, member.workspaceId))
    .where(
      and(
        eq(member.userId, userId),
        type === "api_key" && workspaceId ? eq(workspace.id, workspaceId) : undefined,
      ),
    )
    .orderBy(asc(member.createdAt), asc(member.id));
  const plans = await planIds(
    c,
    rows.map((row) => row.workspace.id),
  );
  return rows.map((row) =>
    toWorkspace(row.workspace, row.role as WorkspaceRole, planIn(plans, row.workspace.id)),
  );
}

async function loadWorkspace(
  c: Context<AppEnv>,
  workspaceId: string,
  role: WorkspaceRole,
): Promise<Workspace> {
  const [row] = await c.var
    .db("nocache")
    .select()
    .from(workspace)
    .where(eq(workspace.id, workspaceId));
  if (!row) throw new QjError("NOT_FOUND", "Workspace not found");
  return toWorkspace(row, role, await planIdOf(c, workspaceId));
}

async function planIdOf(c: Context<AppEnv>, workspaceId: string): Promise<PlanId> {
  return planIn(await planIds(c, [workspaceId]), workspaceId);
}

function planIn(plans: Map<string, PlanId>, workspaceId: string): PlanId {
  const planId = plans.get(workspaceId);
  if (!planId) throw new Error(`No plan was looked up for workspace ${workspaceId}`);
  return planId;
}

/** The slug is the only unique column a caller can choose. */
async function refuseTakenSlug<T>(write: PromiseLike<T>): Promise<T> {
  try {
    return await write;
  } catch (err) {
    if (isUniqueViolation(err)) throw new QjError("CONFLICT", "slug is taken");
    throw err;
  }
}

/** Six hex characters. */
function randomSuffix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(3));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
