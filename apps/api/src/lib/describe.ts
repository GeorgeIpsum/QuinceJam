import { ErrorBodySchema } from "@quincejam/protocol/errors";
import type { MiddlewareHandler } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import type { z } from "zod";

const ERROR_DESCRIPTIONS: Partial<Record<number, string>> = {
  400: "Bad request",
  401: "Unauthenticated",
  403: "Forbidden",
  404: "Not found",
  409: "Conflict",
  413: "Payload too large",
  429: "Rate limited or over quota",
  501: "Not available on this server",
  502: "Upstream failed",
};

/** Documents one operation of the OpenAPI document. */
export function op(meta: {
  operationId: string;
  tag: string;
  ok: { status: 200 | 201; schema: z.ZodType } | { status: 204 };
  errors?: number[];
  /** Emitted as `x-mcp`: the MCP tool that calls this operation. */
  mcp?: { tool: string; readOnly: boolean };
  /** True when the operation needs no credentials. */
  public?: boolean;
  hide?: boolean;
}): MiddlewareHandler {
  const { ok, errors = [400, 401, 403, 404, 429] } = meta;
  const success =
    ok.status === 204
      ? { description: "No Content" }
      : { description: "OK", content: jsonContent(ok.schema) };
  const failures = errors.map((status) => [
    status,
    { description: ERROR_DESCRIPTIONS[status] ?? "Error", content: jsonContent(ErrorBodySchema) },
  ]);
  return describeRoute({
    operationId: meta.operationId,
    tags: [meta.tag],
    ...(meta.mcp && { "x-mcp": meta.mcp }),
    ...(meta.public && { security: [] }),
    ...(meta.hide && { hide: true }),
    responses: { [ok.status]: success, ...Object.fromEntries(failures) },
  });
}

function jsonContent(schema: z.ZodType) {
  return { "application/json": { schema: resolver(schema) } };
}
