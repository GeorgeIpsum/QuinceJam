import { type Blobs, getBlobs } from "@quincejam/adapters";
import { createDb, type Db } from "@quincejam/db";
import { createLogger, type Logger } from "@quincejam/log";
import type { WebhooksMessage } from "@quincejam/protocol/queue";
import { type WorkspaceMeterRpc, workspaceMeterStub } from "@quincejam/protocol/rpc";
import { uuidv7 } from "uuidv7";
import type { JobsEnv } from "./env";

/** The part of the `qj-webhooks` producer that jobs uses. */
export interface WebhooksProducer {
  send(message: WebhooksMessage): Promise<unknown>;
  sendBatch(messages: Iterable<{ body: WebhooksMessage }>): Promise<unknown>;
}

/** Everything a consumer or a cron step reaches outside its arguments. */
export interface JobsDeps {
  env: JobsEnv;
  db: Db;
  blobs: Blobs;
  webhooks: WebhooksProducer;
  meter(workspaceId: string): Pick<WorkspaceMeterRpc, "flush">;
  fetch(input: string, init: RequestInit): Promise<Response>;
  now(): Date;
  log: Logger;
  /** One id per queue batch or cron run. */
  reqId: string;
}

export type DepsOverrides = Partial<Omit<JobsDeps, "env" | "db">>;

/**
 * One database client (the nocache Hyperdrive config) per queue batch or cron run. The caller
 * closes it, through `ctx.waitUntil` in the Worker.
 */
export function createDeps(
  env: JobsEnv,
  overrides: DepsOverrides = {},
): { deps: JobsDeps; close(): Promise<void> } {
  const { db, close } = createDb(env, "nocache");
  const reqId = overrides.reqId ?? uuidv7();
  const deps: JobsDeps = {
    env,
    db,
    blobs: getBlobs(env),
    webhooks: env.WEBHOOKS,
    meter: (workspaceId) => workspaceMeterStub(env.WORKSPACE_METER, workspaceId),
    // Looked up at call time, so a test that replaces the global is seen.
    fetch: (input, init) => fetch(input, init),
    now: () => new Date(),
    log: createLogger({ svc: "jobs", reqId }),
    ...overrides,
    reqId,
  };
  return { deps, close };
}
