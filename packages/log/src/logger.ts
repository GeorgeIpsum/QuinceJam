export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogFields {
  reqId?: string;
  wid?: string;
  bid?: string;
  uid?: string;
  ms?: number;
  [key: string]: unknown;
}

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields & { err?: unknown }): void;
  child(fields: LogFields): Logger;
}

type BaseFields = LogFields & { svc: string };

const SEVERITY: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

const QUERY_ERROR_PREFIX = "Failed query: ";
const QUERY_ERROR_PARAMS = "\nparams: ";

/**
 * Message and stack of an error, without the bound values of a failed statement. Drizzle's query
 * error reads `Failed query: <sql>\nparams: <values>`, and the values are user data (addresses,
 * user agents, whole payloads) that must not reach the log. The statement itself stays.
 */
function textOf(err: Error): { message: string; stack?: string } {
  const { message, stack } = err;
  const cut = message.startsWith(QUERY_ERROR_PREFIX) ? message.indexOf(QUERY_ERROR_PARAMS) : -1;
  if (cut === -1) return { message, stack };
  const short = message.slice(0, cut);
  if (stack === undefined) return { message: short };
  // The stack repeats the message at its head. One that holds the values anywhere else is dropped.
  const shortStack = stack.replace(message, () => short);
  if (shortStack.includes(message.slice(cut))) return { message: short };
  return { message: short, stack: shortStack };
}

/**
 * Why a wrapped error failed: for a failed query this is the database's own message and its
 * error code (SQLSTATE). One level deep, and no stack.
 */
function serializeCause(cause: unknown) {
  if (!(cause instanceof Error)) return { message: String(cause) };
  const out: { name: string; message: string; code?: string } = {
    name: cause.name,
    message: textOf(cause).message,
  };
  const code = (cause as { code?: unknown }).code;
  if (typeof code === "string") out.code = code;
  return out;
}

function serializeError(err: unknown) {
  if (!(err instanceof Error)) return { message: String(err) };
  const out: Record<string, unknown> = { name: err.name, ...textOf(err) };
  if (err.cause !== undefined && err.cause !== null) out.cause = serializeCause(err.cause);
  return out;
}

function encodeLine(lvl: LogLevel, msg: string, base: BaseFields, fields?: LogFields): string {
  const head = { lvl, msg, ts: Date.now(), svc: base.svc };
  try {
    const line: Record<string, unknown> = { ...head, ...base, ...fields };
    if ("err" in line) line.err = serializeError(line.err);
    return JSON.stringify(line);
  } catch {
    return JSON.stringify({ ...head, logErr: "unserializable" });
  }
}

/** One JSON line per call: { lvl, msg, ts, svc, reqId, wid, bid, uid, ms, ...rest }. Never throws. */
export function createLogger(
  base: LogFields & { svc: string },
  opts: { level?: LogLevel; sink?: (line: string) => void } = {},
): Logger {
  const { level = "info", sink = (line) => console.log(line) } = opts;

  const write = (lvl: LogLevel, msg: string, fields?: LogFields) => {
    if (SEVERITY[lvl] < SEVERITY[level]) return;
    try {
      sink(encodeLine(lvl, msg, base, fields));
    } catch {
      // A failing sink must not fail the request that logged.
    }
  };

  return {
    debug: (msg, fields) => write("debug", msg, fields),
    info: (msg, fields) => write("info", msg, fields),
    warn: (msg, fields) => write("warn", msg, fields),
    error: (msg, fields) => write("error", msg, fields),
    child: (fields) => {
      try {
        return createLogger({ ...base, ...fields }, opts);
      } catch {
        // Unreadable fields: keep logging without them.
        return createLogger(base, opts);
      }
    },
  };
}
