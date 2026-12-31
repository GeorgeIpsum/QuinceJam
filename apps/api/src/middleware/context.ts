import { createAuth } from "@quincejam/auth";
import { createDb, type DbClient, type DbMode } from "@quincejam/db";
import { metric } from "@quincejam/log";
import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv } from "../app-env";

const deferred = new WeakMap<Request, Promise<unknown>[]>();

/**
 * Sets `c.var.db`, which opens at most one client per mode, and `c.var.auth`. The clients are closed
 * once the response is ready and all deferred work has settled.
 */
export function context(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const start = Date.now();
    const pending: Promise<unknown>[] = [];
    deferred.set(c.req.raw, pending);

    const clients = new Map<DbMode, DbClient>();
    c.set("db", (mode) => {
      const client = clients.get(mode) ?? createDb(c.env, mode);
      clients.set(mode, client);
      return client.db;
    });
    c.set(
      "auth",
      createAuth(c.env, { db: c.var.db("nocache"), waitUntil: (work) => defer(c, work) }),
    );

    try {
      await next();
    } finally {
      metric(c.env, "hyperdrive_ms", Date.now() - start);
      const finalize = settle(pending).then(() =>
        Promise.allSettled([...clients.values()].map((client) => client.close())),
      );
      const ctx = executionContext(c);
      if (ctx) ctx.waitUntil(finalize);
      else await finalize;
    }
  };
}

/**
 * Lets `work` run past the response, with the request's database clients still open. A failure is
 * logged. Without an ExecutionContext the response waits for the work instead.
 */
export function defer(c: Context<AppEnv>, work: Promise<unknown>): void {
  const pending = deferred.get(c.req.raw);
  if (!pending) throw new Error("defer() needs the context() middleware");
  pending.push(work.catch((err) => c.var.log.error("deferred work failed", { err })));
}

/** Also waits for work that is added while earlier work is still running. */
async function settle(pending: Promise<unknown>[]): Promise<void> {
  for (const work of pending) await work;
}

/** Hono throws when the request came without an ExecutionContext. */
function executionContext(c: Context<AppEnv>): Pick<ExecutionContext, "waitUntil"> | null {
  try {
    return c.executionCtx;
  } catch {
    return null;
  }
}
