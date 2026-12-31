import { z } from "zod";

export const ERROR_STATUS = {
  BAD_REQUEST: 400,
  VALIDATION_FAILED: 400,
  BAD_FRAME: 400,
  BAD_UPDATE: 400,
  ROOM_MODE_UNSUPPORTED: 400,
  UNAUTHENTICATED: 401,
  TICKET_INVALID: 401,
  TICKET_EXPIRED: 401,
  SHARE_LINK_INVALID: 401,
  SHARE_LINK_PASSWORD_REQUIRED: 401,
  REVOKED: 401,
  FORBIDDEN: 403,
  READ_ONLY: 403,
  EMAIL_NOT_VERIFIED: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  ROOM_NOT_OPEN: 409,
  ROOM_HOST_TAKEN: 409,
  PAYLOAD_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  ENTITLEMENT_EXCEEDED: 429,
  INTERNAL: 500,
  NOT_IMPLEMENTED: 501,
  CAPABILITY_DISABLED: 501,
  UPSTREAM_FAILED: 502,
} as const;
export type ErrorCode = keyof typeof ERROR_STATUS;

export const ErrorBodySchema = z
  .object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
    feature_key: z.string().optional(), // ENTITLEMENT_EXCEEDED only
    current: z.number().optional(), // ENTITLEMENT_EXCEEDED only
    limit: z.number().optional(), // ENTITLEMENT_EXCEEDED only
  })
  .meta({ id: "Error" });
export type ErrorBody = z.infer<typeof ErrorBodySchema>;

export class QjError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message?: string,
    opts?: { status?: number; details?: Record<string, unknown>; cause?: unknown },
  ) {
    super(message ?? code, opts?.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "QjError";
    this.code = code;
    this.status = opts?.status ?? ERROR_STATUS[code];
    this.details = opts?.details;
  }

  toBody(): ErrorBody {
    const body: ErrorBody = { code: this.code, message: this.message };
    if (this.details !== undefined) body.details = this.details;
    return body;
  }
}

/** True for QjError and for any error with a string `code`, a numeric `status` and a `toBody()` method (EntitlementExceededError). */
export function isQjError(
  e: unknown,
): e is { code: string; status: number; message: string; toBody(): ErrorBody } {
  if (!(e instanceof Error)) return false;
  const candidate = e as Error & { code?: unknown; status?: unknown; toBody?: unknown };
  return (
    typeof candidate.code === "string" &&
    typeof candidate.status === "number" &&
    typeof candidate.toBody === "function"
  );
}

/** Unknown errors become INTERNAL with a generic message, so nothing internal leaks. */
export function toErrorBody(e: unknown): { status: number; body: ErrorBody } {
  if (isQjError(e)) return { status: e.status, body: e.toBody() };
  return {
    status: ERROR_STATUS.INTERNAL,
    body: { code: "INTERNAL", message: "Internal error" },
  };
}

export const WS_CLOSE = {
  UNAUTHORIZED: 4401,
  ROOM_CLOSED: 4410,
  RATE: 1008,
  TOO_LARGE: 1009,
  INTERNAL: 1011,
} as const;
