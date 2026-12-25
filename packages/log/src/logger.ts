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

function serializeError(err: unknown) {
  if (err instanceof Error) return { name: err.name, message: err.message, stack: err.stack };
  return { message: String(err) };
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
