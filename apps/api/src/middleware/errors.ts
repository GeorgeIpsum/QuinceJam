import type { Logger } from "@quincejam/log";
import { type ErrorCode, isQjError, QjError, toErrorBody } from "@quincejam/protocol/errors";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { validator } from "hono-openapi";
import type { z } from "zod";

const HTTP_EXCEPTION_CODES: Partial<Record<number, ErrorCode>> = {
  400: "BAD_REQUEST",
  401: "UNAUTHENTICATED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  413: "PAYLOAD_TOO_LARGE",
};

const RETRY_AFTER_SECONDS = 60; // the period of every rate limit binding

/** Answers every error with the standard body. Unknown errors are logged and stay generic. */
export function onError(err: Error, c: Context): Response {
  if (err instanceof HTTPException) {
    return respond(c, new QjError(HTTP_EXCEPTION_CODES[err.status] ?? "INTERNAL", err.message));
  }
  if (!isQjError(err)) {
    const log: Logger | undefined = c.get("log");
    log?.error("unhandled error", { err });
  } else if (err.code === "RATE_LIMITED") {
    c.header("Retry-After", String(RETRY_AFTER_SECONDS));
  }
  return respond(c, err);
}

export function notFound(c: Context): Response {
  return respond(c, new QjError("NOT_FOUND", "Not found"));
}

function respond(c: Context, err: Error): Response {
  const { status, body } = toErrorBody(err);
  return c.json(body, status as ContentfulStatusCode);
}

/** Validates and documents one part of the request; read the result with `c.req.valid(target)`. */
export function validate<Target extends "json" | "query" | "param", Schema extends z.ZodType>(
  target: Target,
  schema: Schema,
) {
  return validator(target, schema, (result) => {
    if (result.success) return;
    const error: unknown = result.error;
    const issues = Array.isArray(error) ? error : (error as { issues: unknown }).issues;
    throw new QjError("VALIDATION_FAILED", "Request validation failed", { details: { issues } });
  });
}
