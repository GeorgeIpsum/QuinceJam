import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { resetTestOutbox } from "@quincejam/adapters/testing";
import { signInTestUser } from "@quincejam/auth/testing";
import { createDb, type Db, member } from "@quincejam/db";
import { requestId } from "@quincejam/log";
import type { EventsMessage, WebhooksMessage } from "@quincejam/protocol/queue";
import { getFakeCalls, resetFakes } from "@quincejam/protocol/testing";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { vi } from "vitest";
import { createApp } from "../src/app";
import type { AppEnv } from "../src/app-env";
import type { ApiEnv } from "../src/env";
import { context, onError, principal } from "../src/middleware";

export const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Bodies of the queue messages sent since the last `reset()`. */
export const sent: { events: EventsMessage[]; webhooks: WebhooksMessage[] } = {
  events: [],
  webhooks: [],
};

type Limiter = "auth" | "free" | "pro";

/** Keys each rate limiter was asked about, and the limiters that refuse every request. */
export const rl: Record<Limiter, string[]> & { deny: Set<Limiter> } = {
  auth: [],
  free: [],
  pro: [],
  deny: new Set(),
};

export type Res = {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: tests read bodies of every shape
  json: any;
  text: string;
  headers: Headers;
};

/** The bindings of the test Worker, with recording queue producers and rate limiters. */
export function testEnv(overrides: Partial<ApiEnv> = {}): ApiEnv {
  return {
    ...env,
    EVENTS: recordingQueue(sent.events),
    WEBHOOKS: recordingQueue(sent.webhooks),
    RL_AUTH: recordingLimiter("auth"),
    RL_API_FREE: recordingLimiter("free"),
    RL_API_PRO: recordingLimiter("pro"),
    ...overrides,
  };
}

function recordingQueue<T>(messages: T[]): Queue<T> {
  const queue = {
    async send(message: T) {
      messages.push(message);
    },
    async sendBatch(batch: Iterable<MessageSendRequest<T>>) {
      for (const { body } of batch) messages.push(body);
    },
  };
  return queue as unknown as Queue<T>;
}

function recordingLimiter(name: Limiter): RateLimit {
  return {
    async limit({ key }) {
      rl[name].push(key);
      return { success: !rl.deny.has(name) };
    },
  };
}

type CallOptions = { body?: unknown; headers?: HeadersInit; env?: Partial<ApiEnv> };

/** One request through a fresh app; resolves after the work it deferred has finished. */
export function call(method: string, path: string, opts?: CallOptions): Promise<Res> {
  return send(createApp(), method, path, opts);
}

/** A caller for routes of its own, which run behind `context()` and `principal()`. */
export function probe(
  routes: (app: Hono<AppEnv>) => unknown,
): (path: string, opts?: CallOptions & { method?: string }) => Promise<Res> {
  const app = new Hono<AppEnv>();
  app.onError(onError).use(requestId("api"), context(), principal());
  routes(app);
  return (path, { method = "GET", ...opts } = {}) => send(app, method, path, opts);
}

async function send(
  app: Hono<AppEnv>,
  method: string,
  path: string,
  opts: CallOptions = {},
): Promise<Res> {
  const headers = new Headers({ "CF-Connecting-IP": "203.0.113.9", "User-Agent": "vitest" });
  const init: RequestInit = { method, headers };
  if (opts.body !== undefined) {
    headers.set("Content-Type", "application/json");
    init.body = JSON.stringify(opts.body);
  }
  for (const [name, value] of new Headers(opts.headers)) headers.set(name, value);

  const ctx = createExecutionContext();
  const res = await app.request(`http://api.test${path}`, init, testEnv(opts.env), ctx);
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  return { status: res.status, json: parseJson(text), text, headers: res.headers };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const withoutBody =
  (method: string) =>
  (path: string, headers?: HeadersInit, env?: Partial<ApiEnv>): Promise<Res> =>
    call(method, path, { headers, env });

const withBody =
  (method: string) =>
  (path: string, body?: unknown, headers?: HeadersInit, env?: Partial<ApiEnv>): Promise<Res> =>
    call(method, path, { body, headers, env });

export const api = {
  get: withoutBody("GET"),
  del: withoutBody("DELETE"),
  post: withBody("POST"),
  put: withBody("PUT"),
  patch: withBody("PATCH"),
};

/** Signs a new or existing user in; `headers` authenticate the next requests. */
export async function signIn(email?: string): Promise<{
  userId: string;
  workspaceId: string;
  email: string;
  headers: Record<string, string>;
}> {
  const address = email ?? `user-${crypto.randomUUID()}@example.test`;
  const { userId, headers } = await signInTestUser(createApp(), testEnv(), { email: address });
  const [membership] = await testDb()
    .select({ workspaceId: member.workspaceId })
    .from(member)
    .where(eq(member.userId, userId))
    .orderBy(member.createdAt)
    .limit(1);
  if (!membership) throw new Error(`User ${userId} has no workspace`);
  return {
    userId,
    workspaceId: membership.workspaceId,
    email: address,
    headers: Object.fromEntries(headers),
  };
}

/** Bearer headers of a fresh anonymous session. */
export async function guest(): Promise<Record<string, string>> {
  const res = await api.post("/auth/sign-in/anonymous", {});
  const token = res.headers.get("set-auth-token");
  if (!token) throw new Error(`The anonymous sign-in answered ${res.status}: ${res.text}`);
  return bearer(token);
}

export function bearer(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

let db: Db | undefined;

/** The test database, over one client per test file. */
export function testDb(): Db {
  db ??= createDb(env, "nocache").db;
  return db;
}

type LogLine = { lvl: string; msg: string } & Record<string, unknown>;

/** Runs `run` with the log kept off the test output; `errors` are the error lines it wrote. */
export async function withLogs<T>(run: () => Promise<T>): Promise<{ res: T; errors: LogLine[] }> {
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const res = await run();
    const errors = spy.mock.calls.flatMap(([line]) => {
      const parsed = parseJson(String(line)) as LogLine | undefined;
      return parsed?.lvl === "error" ? [parsed] : [];
    });
    return { res, errors };
  } finally {
    spy.mockRestore();
  }
}

/**
 * The namespace of a fake Durable Object, except that a call of `method` gets what `answer` returns
 * for its arguments. Where `answer` returns nothing, the fake answers.
 */
export function intercept<Args extends unknown[]>(
  ns: DurableObjectNamespace,
  method: string,
  answer: (...args: Args) => Promise<unknown> | undefined,
): DurableObjectNamespace {
  type Stub = Record<string, (...args: unknown[]) => Promise<unknown>>;
  const stubOf = (id: DurableObjectId): Stub => {
    const fake = ns.get(id) as unknown as Stub;
    return new Proxy<Stub>(
      {},
      {
        get:
          (_target, name: string) =>
          (...args: unknown[]) =>
            (name === method ? answer(...(args as Args)) : undefined) ?? fake[name]?.(...args),
      },
    );
  };
  return { idFromName: (name: string) => ns.idFromName(name), get: stubOf } as never;
}

/** Deltas of the meter checks since the last `reset()`, oldest first. */
export function meterDeltas(): number[] {
  return getFakeCalls()
    .filter(({ kind, method }) => kind === "meter" && method === "check")
    .map(({ args }) => (args[0] as { delta: number }).delta);
}

/** Actions of the audit messages sent since the last `reset()`, oldest first. */
export function audits(): string[] {
  return sent.events.flatMap((message) =>
    message.type === "audit.record" ? [message.action] : [],
  );
}

export function reset(): void {
  sent.events.length = 0;
  sent.webhooks.length = 0;
  rl.auth.length = 0;
  rl.free.length = 0;
  rl.pro.length = 0;
  rl.deny.clear();
  resetFakes();
  resetTestOutbox();
}
