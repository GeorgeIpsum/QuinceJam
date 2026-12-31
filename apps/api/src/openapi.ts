import type { Auth } from "@quincejam/auth";
import type { Hono } from "hono";
import { generateSpecs } from "hono-openapi";
import type { AppEnv } from "./app-env";

export const OPENAPI_INFO = { title: "QuinceJam API", version: "1.0.0" } as const;

const SCHEMA_REF = "#/components/schemas/";

type Operation = { operationId?: string };
type Paths = Record<string, Record<string, Operation>>;

/** The routes of `app` and, under `/auth`, those of Better Auth, in one OpenAPI 3.1 document. */
export async function buildOpenApiDocument(
  app: Hono<AppEnv>,
  auth: Auth,
  opts: { serverUrl: string },
): Promise<Record<string, unknown>> {
  const ours = await generateSpecs(app, {
    documentation: {
      openapi: "3.1.0",
      info: OPENAPI_INFO,
      servers: [{ url: opts.serverUrl }],
      security: [{ bearer: [] }],
      components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
    },
    // The default 400 body of hono-openapi is not the one `validate` sends.
    defaultValidationErrorResponse: false,
  });
  const ourPaths = Object.fromEntries(
    Object.entries(ours.paths).filter(([path]) => path === "/healthz" || path.startsWith("/v1/")),
  ) as Paths;
  const theirs = await authSpec(auth, operationIds(ourPaths));

  return sortKeys({
    ...ours,
    info: OPENAPI_INFO, // generateSpecs adds a description of its own
    paths: { ...ourPaths, ...theirs.paths },
    components: {
      ...ours.components,
      schemas: { ...ours.components?.schemas, ...theirs.schemas },
    },
  });
}

/**
 * Better Auth's paths under `/auth` and its schemas under the prefix `Auth`. Operations without an
 * id, or with one in `used`, get an id made from their method and path.
 */
async function authSpec(
  auth: Auth,
  used: Set<string>,
): Promise<{ paths: Paths; schemas: Record<string, unknown> }> {
  const spec = await auth.api.generateOpenAPISchema();

  const paths: Paths = {};
  for (const [path, item] of Object.entries(prefixSchemaRefs(spec.paths) as Paths)) {
    const operations: Paths[string] = {};
    for (const [method, { security: _, ...operation }] of Object.entries(
      item as Record<string, Operation & { security?: unknown }>,
    )) {
      const { operationId: id } = operation;
      const operationId = id && !used.has(id) ? id : `auth${pascalCase(`${method}${path}`)}`;
      used.add(operationId);
      operations[method] = { ...operation, operationId, tags: ["auth"] } as Operation;
    }
    paths[`/auth${path}`] = operations;
  }

  const schemas = Object.fromEntries(
    Object.entries(spec.components.schemas).map(([name, schema]) => [
      `Auth${name}`,
      prefixSchemaRefs(schema),
    ]),
  );
  return { paths, schemas };
}

function operationIds(paths: Paths): Set<string> {
  const operations = Object.values(paths).flatMap((item) => Object.values(item));
  return new Set(operations.flatMap(({ operationId }) => operationId ?? []));
}

function pascalCase(text: string): string {
  const words = text.split(/[^a-zA-Z0-9]+/).filter(Boolean);
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join("");
}

/** Points every reference to a component schema at its name with the prefix `Auth`. */
function prefixSchemaRefs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(prefixSchemaRefs);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      key === "$ref" && typeof entry === "string" && entry.startsWith(SCHEMA_REF)
        ? `${SCHEMA_REF}Auth${entry.slice(SCHEMA_REF.length)}`
        : prefixSchemaRefs(entry),
    ]),
  );
}

/** A copy with the keys of every object in code-point order. Arrays keep their order. */
export function sortKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map(sortKeys) as T;
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, entry]) => [key, sortKeys(entry)]),
  ) as T;
}
