import { requestId } from "@quincejam/log";
import {
  REQUEST_ID_HEADER,
  SHARE_PASSWORD_HEADER,
  SHARE_TOKEN_HEADER,
} from "@quincejam/protocol/constants";
import { QjError } from "@quincejam/protocol/errors";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import type { AppEnv } from "./app-env";
import { mcpApp } from "./mcp";
import { context, notFound, onError, principal, rateLimit, requireAuth } from "./middleware";
import { buildOpenApiDocument } from "./openapi";
import { registerAcl } from "./routes/acl";
import { registerAdmin } from "./routes/admin";
import { registerApiKeys } from "./routes/api-keys";
import { registerAuth } from "./routes/auth";
import { registerBoards } from "./routes/boards";
import { registerHealth } from "./routes/health";
import { registerInternal } from "./routes/internal";
import { registerCapabilities, registerMe } from "./routes/meta";
import { registerShareLinks } from "./routes/share-links";
import { registerTickets } from "./routes/tickets";
import { registerTurn } from "./routes/turn";
import { registerWebhooks } from "./routes/webhooks";
import { registerWorkspaces } from "./routes/workspaces";

const MAX_BODY_BYTES = 1_048_576; // 1 MiB

/** The document per server URL. Never a pending promise: Worker requests must not share one. */
const openApiDocuments = new Map<string, Record<string, unknown>>();

/** Every route of the api. Must stay importable under Node: no `cloudflare:` import at module scope. */
export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use(requestId("api"));
  app.onError(onError);
  app.notFound(notFound);
  app.use(
    cors({
      origin: (origin, c: Context<AppEnv>) => (isTrustedOrigin(origin, c.env) ? origin : null),
      credentials: true,
      allowHeaders: [
        "Content-Type",
        "Authorization",
        REQUEST_ID_HEADER,
        SHARE_TOKEN_HEADER,
        SHARE_PASSWORD_HEADER,
      ],
      exposeHeaders: ["set-auth-token", REQUEST_ID_HEADER],
      maxAge: 600,
    }),
  );
  app.use(
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: () => {
        throw new QjError("PAYLOAD_TOO_LARGE");
      },
    }),
  );
  registerHealth(app);
  registerCapabilities(app);
  registerInternal(app);
  app.use("/auth/*", rateLimit("auth"));

  // Routes above this line open no database client and have no `c.var.db` or `c.var.auth`.
  app.use(context());
  registerAuth(app);

  // Without `op()`, so the document does not list its own route.
  app.get("/openapi.json", async (c) => {
    const serverUrl = c.env.PUBLIC_API_URL;
    const document =
      openApiDocuments.get(serverUrl) ??
      (await buildOpenApiDocument(app, c.var.auth, { serverUrl }));
    openApiDocuments.set(serverUrl, document);
    return c.json(document);
  });

  for (const path of ["/v1/*", "/mcp/*"]) app.use(path, principal(), rateLimit("api"));
  app.use("/mcp/*", requireAuth({ scopes: ["mcp"] }));
  app.route("/mcp", mcpApp);

  registerMe(app);
  registerWorkspaces(app);
  registerBoards(app);
  registerAcl(app);
  registerShareLinks(app);
  registerTickets(app);
  registerTurn(app);
  registerApiKeys(app);
  registerWebhooks(app);
  registerAdmin(app);

  return app;
}

function isTrustedOrigin(origin: string, env: AppEnv["Bindings"]): boolean {
  const trusted = (env.TRUSTED_ORIGINS ?? "").split(",").map((entry) => entry.trim());
  return origin !== "" && [env.PUBLIC_WEB_URL, ...trusted].includes(origin);
}
