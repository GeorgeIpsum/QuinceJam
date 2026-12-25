import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createApp } from "../../apps/api/src/app";
import { buildOpenApiDocument } from "../../apps/api/src/openapi";
import { createAuth } from "../../packages/auth/src/index";

const OUTPUT_PATH = "spec/openapi.json";

const env = {
  // Never connected: postgres.js connects on the first query.
  HYPERDRIVE: { connectionString: "postgres://gen:gen@127.0.0.1:1/gen" },
  BETTER_AUTH_SECRET: "gen-openapi-secret-0123456789abcdef0123456789",
  PUBLIC_API_URL: "https://api.quincejam.com",
  PUBLIC_WEB_URL: "https://quincejam.com",
  GOOGLE_CLIENT_ID: "gen",
  GOOGLE_CLIENT_SECRET: "gen",
  GITHUB_CLIENT_ID: "gen",
  GITHUB_CLIENT_SECRET: "gen",
  MESSENGER_DRIVER: "console",
  QJ_ENV: "development",
} as const;

const document = await buildOpenApiDocument(createApp(), createAuth(env), {
  serverUrl: env.PUBLIC_API_URL,
});
const root = fileURLToPath(new URL("../../", import.meta.url));
writeFileSync(root + OUTPUT_PATH, `${JSON.stringify(document, null, 2)}\n`);
console.log(`gen-openapi: wrote ${OUTPUT_PATH}`);
