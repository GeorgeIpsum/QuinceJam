import type { DbEnv } from "@quincejam/db";

export { type Auth, createAuth } from "./create-auth";
export * from "./credentials";
export { createWorkspace } from "./workspaces";

export interface AuthEnv extends DbEnv {
  BETTER_AUTH_SECRET: string;
  PUBLIC_API_URL: string;
  PUBLIC_WEB_URL: string;
  TRUSTED_ORIGINS?: string; // comma-separated, in addition to PUBLIC_WEB_URL
  COOKIE_DOMAIN?: string;
  QJ_SINGLE_HOST?: "true" | "false";
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
}

export type PrincipalType = "user" | "api_key" | "share_link";

export const API_SCOPES = ["boards:read", "boards:write", "workspace:admin", "mcp"] as const;
export type ApiScope = (typeof API_SCOPES)[number];

export interface Principal {
  type: PrincipalType;
  userId: string | null; // null only for a share-link request that has no session
  workspaceId: string | null; // the key's, the session's active or the shared board's workspace
  scopes: ApiScope[]; // user: all scopes. api_key: the key's scopes. share_link: []
  anonymous: boolean;
  sessionId?: string;
  apiKeyId?: string;
  apiKeyPrefix?: string;
  shareLink?: { id: string; boardId: string; role: "editor" | "commenter" | "viewer" };
}
