import { describe, expect, it } from "vitest";
import { exists, readJson, readJsonc, readText } from "./helpers";

// biome-ignore lint/suspicious/noExplicitAny: tests assert on untyped file content
type Block = Record<string, any>;
const APPS = ["web", "api", "rt", "jobs"] as const;
const ENVS = {
  development: {
    sfx: "",
    rl: "100",
    web: "http://localhost:5173",
    api: "http://localhost:5173/api",
    rt: "http://localhost:5173/rt",
  },
  staging: {
    sfx: "-staging",
    rl: "200",
    web: "https://staging.quincejam.com",
    api: "https://api.staging.quincejam.com",
    rt: "https://rt.staging.quincejam.com",
  },
  production: {
    sfx: "",
    rl: "100",
    web: "https://quincejam.com",
    api: "https://api.quincejam.com",
    rt: "https://rt.quincejam.com",
  },
} as const;
type EnvName = keyof typeof ENVS;

const cfg = (app: string): Block => readJsonc(`apps/${app}/wrangler.jsonc`);
const blocks = (app: string) =>
  (Object.keys(ENVS) as EnvName[]).map((e) => ({
    e,
    x: ENVS[e],
    b: e === "development" ? cfg(app) : cfg(app).env[e],
  }));

function expectHyperdrive(b: Block, binding: string, e: EnvName, nocache: boolean) {
  const h = b.hyperdrive.find((it: Block) => it.binding === binding);
  if (e === "development") {
    expect(h).toEqual({
      binding,
      id: "local-dev-only",
      localConnectionString: "postgres://qj:qj@127.0.0.1:54329/quincejam",
    });
  } else {
    expect(h.id).toMatch(new RegExp(`^(qj-pg-${e}${nocache ? "-nocache" : ""}|[0-9a-f]{32})$`));
    expect(h.localConnectionString).toBeUndefined();
  }
}
const blobs = (sfx: string) => [{ binding: "BLOBS", bucket_name: `qj-blobs${sfx}` }];
const metrics = (e: EnvName) => [
  { binding: "METRICS", dataset: e === "staging" ? "qj_metrics_staging" : "qj_metrics" },
];

describe.each(APPS)("apps/%s/wrangler.jsonc", (app) => {
  it("has the common shape of index 4.1", () => {
    const c = cfg(app);
    expect(c.name).toBe(`qj-${app}`);
    expect(c.env.production.name).toBe(`qj-${app}`);
    expect(c.env.staging.name).toBe(`qj-${app}-staging`);
    expect(c.compatibility_date).toBe("2026-07-30");
    expect(c.compatibility_flags).toEqual(["nodejs_compat"]);
    expect(c.upload_source_maps).toBe(true);
    expect(c.observability).toEqual({ enabled: true, head_sampling_rate: 1 });
    expect(c.env.staging.observability).toEqual({ enabled: true, head_sampling_rate: 1 });
    expect(c.env.production.observability).toEqual({ enabled: true, head_sampling_rate: 0.1 });
    expect(c.routes).toBeUndefined();
  });

  it("redefines the version binding and the public URLs in every block", () => {
    for (const { e, x, b } of blocks(app)) {
      expect(b.version_metadata).toEqual({ binding: "VERSION" });
      expect(b.vars).toMatchObject({
        QJ_RUNTIME: "cloudflare",
        QJ_ENV: e,
        PUBLIC_WEB_URL: x.web,
        PUBLIC_API_URL: x.api,
        PUBLIC_RT_URL: x.rt,
      });
    }
  });

  it("uses no forbidden service and no migrations array", () => {
    const text = readText(`apps/${app}/wrangler.jsonc`);
    for (const key of [
      "d1_databases",
      "kv_namespaces",
      "workflows",
      "vectorize",
      "browser",
      "send_email",
      "pages_build_output_dir",
      "migrations",
    ]) {
      expect(text).not.toContain(`"${key}"`);
    }
  });

  it("has no script that deploys without naming an environment", () => {
    if (!exists(`apps/${app}/package.json`)) return;
    for (const script of Object.values<string>(
      readJson(`apps/${app}/package.json`).scripts ?? {},
    )) {
      if (script.includes("wrangler deploy")) expect(script).toMatch(/--dry-run|--env /);
    }
  });
});

it.each([
  ["web", "quincejam.com", "staging.quincejam.com"],
  ["api", "api.quincejam.com", "api.staging.quincejam.com"],
  ["rt", "rt.quincejam.com", "rt.staging.quincejam.com"],
])("%s is routed on custom domains", (app, production, staging) => {
  expect(cfg(app).env.production.routes).toEqual([{ pattern: production, custom_domain: true }]);
  expect(cfg(app).env.staging.routes).toEqual([{ pattern: staging, custom_domain: true }]);
});

it("web serves the SPA everywhere and is the front door only in development", () => {
  const c = cfg("web");
  expect(c.main).toBe("src/worker.ts");
  expect(c.assets).toEqual({
    directory: "./dist/client",
    binding: "ASSETS",
    not_found_handling: "single-page-application",
    run_worker_first: ["/healthz", "/.well-known/*", "/api/*", "/rt/*", "/jobs/*"],
  });
  expect(c.services).toEqual([
    { binding: "API", service: "qj-api" },
    { binding: "RT", service: "qj-rt" },
    { binding: "JOBS", service: "qj-jobs" },
  ]);
  for (const e of ["staging", "production"]) {
    expect(c.env[e].services).toBeUndefined();
    expect(c.env[e].hyperdrive).toBeUndefined();
    expect(c.env[e].r2_buckets).toBeUndefined();
  }
});

it("web builds its Worker bundle to dist/worker/index.js, the path of index section 7", () => {
  // wrangler names the bundle after `main` (src/worker.ts), so the dry-run writes worker.js.
  // Plans 07 and 08 read apps/web/dist/worker/index.js: the rename is part of the contract.
  expect(readJson("apps/web/package.json").scripts.build).toBe(
    [
      "vite build",
      "wrangler deploy --dry-run --outdir dist/worker",
      "mv dist/worker/worker.js dist/worker/index.js",
    ].join(" && "),
  );
});

it("api declares every binding of index 4.4 in every block", () => {
  for (const { e, x, b } of blocks("api")) {
    expect(b.hyperdrive).toHaveLength(2);
    expectHyperdrive(b, "HYPERDRIVE", e, false);
    expectHyperdrive(b, "HYPERDRIVE_NOCACHE", e, true);
    expect(b.r2_buckets).toEqual(blobs(x.sfx));
    expect(b.queues).toEqual({
      producers: [
        { binding: "EVENTS", queue: `qj-events${x.sfx}` },
        { binding: "WEBHOOKS", queue: `qj-webhooks${x.sfx}` },
      ],
    });
    expect(b.durable_objects.bindings).toEqual([
      { name: "BOARD_ROOM", class_name: "BoardRoom", script_name: `qj-rt${x.sfx}` },
      { name: "WORKSPACE_METER", class_name: "WorkspaceMeter", script_name: `qj-rt${x.sfx}` },
      { name: "SIGNALING", class_name: "Signaling", script_name: `qj-rt${x.sfx}` },
    ]);
    expect(b.ai).toEqual(e === "development" ? undefined : { binding: "AI" });
    expect(b.ratelimits).toEqual([
      { name: "RL_AUTH", namespace_id: `${x.rl}1`, simple: { limit: 20, period: 60 } },
      { name: "RL_API_FREE", namespace_id: `${x.rl}2`, simple: { limit: 300, period: 60 } },
      { name: "RL_API_PRO", namespace_id: `${x.rl}3`, simple: { limit: 3000, period: 60 } },
    ]);
    expect(b.analytics_engine_datasets).toEqual(metrics(e));
  }
  const c = cfg("api");
  expect(c.vars).toMatchObject({
    MESSENGER_DRIVER: "console",
    QJ_AI_DRIVER: "none",
    QJ_OUTBOX: "1",
  });
  expect(c.vars.COOKIE_DOMAIN).toBeUndefined();
  expect(c.env.staging.vars).toMatchObject({
    COOKIE_DOMAIN: ".staging.quincejam.com",
    QJ_OUTBOX: "1",
  });
  expect(c.env.production.vars.COOKIE_DOMAIN).toBe(".quincejam.com");
  expect(c.env.production.vars.QJ_OUTBOX).toBeUndefined();
});

it("rt owns the three SQLite Durable Object classes and never a second Hyperdrive", () => {
  const c = cfg("rt");
  const sqlite = { type: "durable-object", storage: "sqlite" };
  expect(c.exports).toEqual({ BoardRoom: sqlite, WorkspaceMeter: sqlite, Signaling: sqlite });
  for (const { e, x, b } of blocks("rt")) {
    if (e !== "development") expect(b.exports).toBeUndefined(); // inherited from the top level
    expect(b.durable_objects.bindings).toEqual([
      { name: "BOARD_ROOM", class_name: "BoardRoom" },
      { name: "WORKSPACE_METER", class_name: "WorkspaceMeter" },
      { name: "SIGNALING", class_name: "Signaling" },
    ]);
    expect(b.hyperdrive).toHaveLength(1);
    expectHyperdrive(b, "HYPERDRIVE", e, true);
    expect(b.r2_buckets).toEqual(blobs(x.sfx));
    expect(b.queues).toEqual({ producers: [{ binding: "EVENTS", queue: `qj-events${x.sfx}` }] });
    expect(b.analytics_engine_datasets).toEqual(metrics(e));
  }
});

it("jobs consumes the three queues with the spec's batch and retry values and runs two crons", () => {
  const c = cfg("jobs");
  expect(c.workers_dev).toBe(false);
  expect(c.triggers).toEqual({ crons: ["*/5 * * * *", "0 3 * * *"] });
  for (const { e, x, b } of blocks("jobs")) {
    expect(b.routes).toBeUndefined();
    expect(b.hyperdrive).toHaveLength(1);
    expectHyperdrive(b, "HYPERDRIVE", e, true);
    expect(b.r2_buckets).toEqual(blobs(x.sfx));
    expect(b.ai).toEqual(e === "development" ? undefined : { binding: "AI" });
    expect(b.durable_objects.bindings).toEqual([
      { name: "BOARD_ROOM", class_name: "BoardRoom", script_name: `qj-rt${x.sfx}` },
      { name: "WORKSPACE_METER", class_name: "WorkspaceMeter", script_name: `qj-rt${x.sfx}` },
    ]);
    expect(b.queues.producers).toEqual([{ binding: "WEBHOOKS", queue: `qj-webhooks${x.sfx}` }]);
    expect(b.queues.consumers).toEqual([
      {
        queue: `qj-events${x.sfx}`,
        max_batch_size: 100,
        max_batch_timeout: 5,
        max_retries: 5,
        dead_letter_queue: `qj-dlq${x.sfx}`,
      },
      {
        queue: `qj-webhooks${x.sfx}`,
        max_batch_size: 10,
        max_retries: 8,
        retry_delay: 30,
        dead_letter_queue: `qj-dlq${x.sfx}`,
      },
      { queue: `qj-dlq${x.sfx}`, max_batch_size: 100, max_batch_timeout: 30, max_retries: 3 },
    ]);
  }
  expect(c.vars.QJ_AI_DRIVER).toBe("none");
});

it("ships the fixed development secrets of index 4.8", () => {
  const ticket = "TICKET_SECRET=dev-ticket-secret-0123456789abcdef0123456789abcd\n";
  const internal = "INTERNAL_TOKEN=dev-internal-token\n";
  expect(readText("apps/api/.dev.vars.example")).toBe(
    `BETTER_AUTH_SECRET=dev-better-auth-secret-0123456789abcdef0123456789\n${ticket}${internal}`,
  );
  expect(readText("apps/rt/.dev.vars.example")).toBe(`${ticket}${internal}`);
});

it("cache is one deployment bound to the turbo bucket under the upstream names", () => {
  const c = readJsonc("apps/cache/wrangler.jsonc");
  expect(c.name).toBe("qj-cache");
  expect(c.env).toBeUndefined();
  expect(c.compatibility_date).toBe("2026-07-30");
  expect(c.compatibility_flags).toEqual(["nodejs_compat"]);
  expect(c.observability).toEqual({ enabled: true, head_sampling_rate: 1 });
  expect(c.routes).toEqual([{ pattern: "cache.quincejam.com", custom_domain: true }]);
  expect(c.r2_buckets).toEqual([{ binding: "R2_STORE", bucket_name: "qj-turbo-cache" }]);
  expect(c.vars).toEqual({ QJ_RUNTIME: "cloudflare", BUCKET_OBJECT_EXPIRATION_HOURS: 720 });
  expect(c.triggers).toEqual({ crons: ["0 3 * * *"] });
});
