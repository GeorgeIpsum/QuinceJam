import { expect, it } from "vitest";
import { z } from "zod";
import * as dto from "./dto";

const NAMES = [
  "Healthz",
  "Capabilities",
  "Me",
  "Workspace",
  "WorkspaceList",
  "CreateWorkspaceRequest",
  "UpdateWorkspaceRequest",
  "Member",
  "MemberList",
  "EntitlementDto",
  "EntitlementsResponse",
  "Board",
  "BoardList",
  "CreateBoardRequest",
  "UpdateBoardRequest",
  "AclEntry",
  "AclList",
  "PutAclRequest",
  "ShareLink",
  "ShareLinkList",
  "CreateShareLinkRequest",
  "ShareLinkCreated",
  "ShareLinkInfo",
  "TicketRequest",
  "RoomTicketRequest",
  "Ticket",
  "IceServer",
  "TurnCredentials",
  "ApiKey",
  "ApiKeyList",
  "CreateApiKeyRequest",
  "ApiKeyCreated",
  "Webhook",
  "WebhookList",
  "CreateWebhookRequest",
  "UpdateWebhookRequest",
  "WebhookCreated",
  "WebhookDelivery",
  "WebhookDeliveryList",
  "BoardStats",
  "MeterStats",
];

it("every DTO is a named component without null", () => {
  for (const name of NAMES) {
    const schema = (dto as unknown as Record<string, z.ZodType>)[`${name}Schema`];
    expect(schema?.meta()?.id, name).toBe(name);
    expect(
      JSON.stringify(z.toJSONSchema(schema as z.ZodType, { io: "input" })),
      name,
    ).not.toContain('"null"');
  }
});
it("pins defaults and bounds", () => {
  expect(dto.ListQuerySchema.parse({})).toEqual({ limit: 50 });
  expect(dto.ListQuerySchema.parse({ limit: "100" }).limit).toBe(100);
  for (const limit of ["0", "101"]) expect(() => dto.ListQuerySchema.parse({ limit })).toThrow();
  expect(dto.CreateBoardRequestSchema.parse({ title: "T" })).toEqual({
    title: "T",
    visibility: "private",
  });
  expect(() => dto.CreateBoardRequestSchema.parse({ title: "" })).toThrow();
  expect(dto.CreateShareLinkRequestSchema.parse({ role: "viewer" })).toEqual({
    role: "viewer",
    allow_anonymous: false,
  });
  expect(() => dto.CreateShareLinkRequestSchema.parse({ role: "owner" })).toThrow();
  expect(dto.CreateApiKeyRequestSchema.parse({ name: "ci", scopes: ["boards:read"] }).mode).toBe(
    "live",
  );
  expect(() => dto.CreateApiKeyRequestSchema.parse({ name: "ci", scopes: ["root"] })).toThrow();
  expect(() =>
    dto.CreateWebhookRequestSchema.parse({ url: "https://h.example/x", events: [] }),
  ).toThrow();
  expect(() => dto.RoomTicketRequestSchema.parse({ mode: "peer", host: true })).toThrow(); // a host needs workspace_id
  expect(dto.RoomTicketRequestSchema.parse({ mode: "peer", host: false })).toEqual({
    mode: "peer",
    host: false,
  });
  expect(() => dto.RoomTicketRequestSchema.parse({ mode: "hosted", host: false })).toThrow();
});
