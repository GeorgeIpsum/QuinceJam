import { env } from "cloudflare:workers";
import { createAuth } from "@quincejam/auth";
import { expect, it } from "vitest";
import { createApp } from "../src/app";
import { buildOpenApiDocument } from "../src/openapi";
import { api } from "./helpers";

type Op = {
  operationId?: string;
  tags?: string[];
  security?: unknown[];
  "x-mcp"?: { tool: string; readOnly: boolean };
};
type Doc = {
  openapi: string;
  info: unknown;
  servers: unknown;
  paths: Record<string, Record<string, Op>>;
  components: { schemas: Record<string, unknown>; securitySchemes: unknown };
};
const doc = (await buildOpenApiDocument(createApp(), createAuth(env), {
  serverUrl: "https://api.quincejam.com",
})) as Doc;
const W = "/v1/workspaces/{workspaceId}",
  B = "/v1/boards/{boardId}",
  H = "/v1/webhooks/{webhookId}";

// [method, path, operationId, x-mcp tool, readOnly]: index section 6.3
const ROUTES: [string, string, string, string?, boolean?][] = [
  ["get", "/healthz", "healthz"],
  ["get", "/v1/capabilities", "capabilitiesGet", "capabilities_get", true],
  ["get", "/v1/me", "meGet", "whoami", true],
  ["get", "/v1/workspaces", "workspacesList", "workspaces_list", true],
  ["post", "/v1/workspaces", "workspacesCreate"],
  ["get", W, "workspacesGet"],
  ["patch", W, "workspacesUpdate"],
  ["get", `${W}/members`, "workspaceMembersList"],
  ["get", `${W}/entitlements`, "workspaceEntitlementsGet"],
  ["get", "/v1/boards", "boardsList", "boards_list", true],
  ["post", "/v1/boards", "boardsCreate", "boards_create", false],
  ["get", B, "boardsGet", "boards_get", true],
  ["patch", B, "boardsUpdate", "boards_update", false],
  ["delete", B, "boardsDelete", "boards_delete", false],
  ["get", `${B}/acl`, "boardAclList"],
  ["put", `${B}/acl`, "boardAclPut"],
  ["delete", `${B}/acl/{principalType}/{principalId}`, "boardAclDelete"],
  ["get", `${B}/share-links`, "shareLinksList"],
  ["post", `${B}/share-links`, "shareLinksCreate"],
  ["delete", `${B}/share-links/{shareLinkId}`, "shareLinksRevoke"],
  ["get", "/v1/share/{token}", "shareLinksResolve"],
  ["post", `${B}/ticket`, "boardTicketCreate"],
  ["post", "/v1/rooms/{roomId}/ticket", "roomTicketCreate"],
  ["post", "/v1/turn/credentials", "turnCredentialsCreate"],
  ["get", "/v1/api-keys", "apiKeysList"],
  ["post", "/v1/api-keys", "apiKeysCreate"],
  ["delete", "/v1/api-keys/{apiKeyId}", "apiKeysRevoke"],
  ["get", "/v1/webhooks", "webhooksList"],
  ["post", "/v1/webhooks", "webhooksCreate"],
  ["get", H, "webhooksGet"],
  ["patch", H, "webhooksUpdate"],
  ["delete", H, "webhooksDelete"],
  ["get", `${H}/deliveries`, "webhookDeliveriesList"],
  ["post", `${H}/ping`, "webhooksPing"],
  ["get", "/v1/admin/boards/{boardId}/stats", "adminBoardStats"],
  ["get", "/v1/admin/workspaces/{workspaceId}/meter", "adminWorkspaceMeter"],
  ["post", "/v1/admin/workspaces/{workspaceId}/meter/invalidate", "adminWorkspaceMeterInvalidate"],
];
const ours = (path: string) => path === "/healthz" || path.startsWith("/v1/");

it("declares exactly the routes of the contract with their operationId and x-mcp tool", () => {
  for (const [method, path, operationId, tool, readOnly] of ROUTES) {
    const o = doc.paths[path]?.[method];
    expect([o?.operationId, o?.["x-mcp"]], `${method} ${path}`).toEqual([
      operationId,
      tool ? { tool, readOnly } : undefined,
    ]);
  }
  const declared = Object.entries(doc.paths)
    .filter(([p]) => ours(p))
    .flatMap(([p, item]) => Object.keys(item).map((m) => `${m} ${p}`));
  expect(declared.sort()).toEqual(ROUTES.map(([m, p]) => `${m} ${p}`).sort());
  expect([doc.paths["/internal/outbox"], doc.paths["/mcp"], doc.paths["/openapi.json"]]).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
});
it("is OpenAPI 3.1 with unique operation ids, named components and bearer security", () => {
  expect([doc.openapi, doc.info, doc.servers]).toEqual([
    "3.1.0",
    { title: "QuinceJam API", version: "1.0.0" },
    [{ url: "https://api.quincejam.com" }],
  ]);
  const ids = Object.values(doc.paths).flatMap((item) =>
    Object.values(item).map((o) => o.operationId),
  );
  expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
  expect(new Set(ids).size).toBe(ids.length);
  for (const name of [
    "Error",
    "Board",
    "BoardList",
    "Ticket",
    "Workspace",
    "Capabilities",
    "ApiKeyCreated",
    "WebhookCreated",
    "ShareLinkCreated",
    "MeterStats",
  ]) {
    expect(doc.components.schemas[name], name).toBeDefined();
  }
  expect(doc.components.securitySchemes).toEqual({ bearer: { type: "http", scheme: "bearer" } });
  expect([
    doc.paths["/v1/capabilities"]?.get?.security,
    doc.paths["/v1/boards"]?.get?.security,
  ]).toEqual([[], undefined]);
});
it("keeps /v1 inside the conservative subset and carries /auth with prefixed components", () => {
  const mine = JSON.stringify({
    paths: Object.fromEntries(Object.entries(doc.paths).filter(([p]) => ours(p))),
    schemas: Object.fromEntries(
      Object.entries(doc.components.schemas).filter(([n]) => !n.startsWith("Auth")),
    ),
  });
  expect([mine.includes('"oneOf"'), mine.includes('"null"')]).toEqual([false, false]);
  for (const path of [
    "/auth/sign-up/email",
    "/auth/sign-in/email",
    "/auth/get-session",
    "/auth/sign-in/magic-link",
    "/auth/sign-in/anonymous",
    "/auth/organization/create",
  ]) {
    expect(doc.paths[path], path).toBeDefined();
  }
  const authOps = Object.entries(doc.paths)
    .filter(([p]) => p.startsWith("/auth/"))
    .flatMap(([, item]) => Object.values(item));
  expect(authOps.every((o) => o.tags?.length === 1 && o.tags[0] === "auth")).toBe(true);
  expect(JSON.stringify(doc)).not.toMatch(
    /"#\/components\/schemas\/(User|Session|Account|Verification)"/,
  );
});
it("serves the same document at /openapi.json, publicly", async () => {
  const served = (await api.get("/openapi.json")).json as Doc;
  expect(served.servers).toEqual([{ url: "http://api.test" }]);
  expect(Object.keys(served.paths).sort()).toEqual(Object.keys(doc.paths).sort());
});
