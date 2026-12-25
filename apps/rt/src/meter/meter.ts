import { DurableObject } from "cloudflare:workers";
import { migrateWorkspaceMeter } from "@quincejam/do-schema";
import {
  type Entitlements,
  FEATURE_KEYS,
  FEATURES,
  type FeatureKey,
  resolveEntitlements,
  type UsageInput,
} from "@quincejam/entitlements";
import { createLogger, metric } from "@quincejam/log";
import { QjError } from "@quincejam/protocol/errors";
import type {
  MeterCheckInput,
  MeterCheckResult,
  RpcMeta,
  WorkspaceMeterRpc,
  WorkspaceMeterStats,
} from "@quincejam/protocol/rpc";
import { ENT_CACHE_TTL_MS, METER_FLUSH_MS } from "../constants";
import type { RtEnv } from "../env";
import { abortObject } from "../internal";
import {
  type CounterRow,
  type EntitlementInputs,
  loadEntitlementInputs,
  writeUsageCounters,
} from "./load";
import { periodStart } from "./period";

const WORKSPACE_ID_KEY = "meta:workspace_id";
const WORKSPACE_INPUTS_KEY = "ws";
const CACHE_KEEP_MS = 3_600_000;
const DAY_MS = 86_400_000;
const DAY_FEATURES = FEATURE_KEYS.filter((key) => FEATURES[key].period === "day");

type CachedInputs = Omit<EntitlementInputs, "counters">;

/** One workspace: its strict usage counters and the inputs its entitlements are resolved from. */
export class WorkspaceMeter extends DurableObject<RtEnv> implements WorkspaceMeterRpc {
  // Public so that tests can replace them. RPC reaches prototype methods only.
  loader: typeof loadEntitlementInputs = loadEntitlementInputs;
  writer: typeof writeUsageCounters = writeUsageCounters;

  private readonly sql: SqlStorage;
  /** The loads under way by cache key, so that concurrent calls share one. */
  private readonly loads = new Map<string, Promise<CachedInputs>>();
  /** Settles with the last flush. */
  private flushing: Promise<unknown> = Promise.resolve();
  private readonly log = createLogger({ svc: "rt" });

  constructor(ctx: DurableObjectState, env: RtEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => migrateWorkspaceMeter(ctx.storage.sql));
  }

  async check(input: MeterCheckInput, meta?: RpcMeta): Promise<MeterCheckResult> {
    const { workspaceId, feature, delta, userId } = input;
    const now = new Date();
    const { kind, enabled, limit } = (await this.resolve(workspaceId, userId, now, meta))[feature];
    const start = periodStart(FEATURES[feature].period, now);

    let result: MeterCheckResult;
    if (kind !== "limit") {
      result = { ok: enabled, used: 0, limit: null };
    } else if (start === null) {
      result = { ok: limit === null || delta <= limit, used: 0, limit };
    } else {
      result = this.count(feature, start, delta, limit);
      if (result.ok && delta !== 0) await this.armAlarm();
    }
    metric(this.env, "meter_check", 1, { wid: workspaceId, ok: result.ok });
    return result;
  }

  async getEntitlements(
    input: { workspaceId: string; userId?: string },
    meta?: RpcMeta,
  ): Promise<Entitlements> {
    return this.resolve(input.workspaceId, input.userId, new Date(), meta);
  }

  async invalidate(input: { workspaceId: string }): Promise<void> {
    this.claim(input.workspaceId);
    // A load under way may have read the old rows: it must not fill the cache or serve later calls.
    this.loads.clear();
    this.sql.exec("DELETE FROM ent_cache WHERE k != ?", WORKSPACE_ID_KEY);
  }

  /** One at a time: a slow flush must not overwrite the newer values of a later one. */
  async flush(): Promise<{ flushed: number }> {
    const run = this.flushing.then(() => this.writeDirtyCounters());
    this.flushing = run.catch(() => undefined);
    return run;
  }

  async stats(): Promise<WorkspaceMeterStats> {
    const cached = this.cachedInputs(WORKSPACE_INPUTS_KEY);
    const counters = this.sql
      .exec<{ feature_key: string; period_start: string; qty: number; dirty: number }>(
        "SELECT feature_key, period_start, qty, dirty FROM counters ORDER BY feature_key, period_start",
      )
      .toArray();
    return {
      workspaceId: this.workspaceId(),
      planId: cached?.inputs.planId ?? null,
      counters: counters.map((row) => ({
        featureKey: row.feature_key,
        periodStart: row.period_start,
        qty: row.qty,
        dirty: row.dirty === 1,
      })),
      entitlementsFetchedAt: cached?.fetchedAt ?? null,
      alarmAt: await this.ctx.storage.getAlarm(),
    };
  }

  /** Called by POST /internal/evict only. Aborts the object; storage survives. */
  evictForTest(): void {
    abortObject(this.ctx, this.env);
  }

  override async alarm(): Promise<void> {
    try {
      await this.flush();
    } catch (err) {
      this.log.error("meter flush failed", { err, wid: this.workspaceId() ?? undefined });
    }
    this.sql.exec(
      `DELETE FROM counters WHERE dirty = 0 AND period_start < ?
       AND feature_key IN (${DAY_FEATURES.map(() => "?").join(", ")})`,
      periodStart("day", new Date(Date.now() - DAY_MS)),
      ...DAY_FEATURES,
    );
    const dirty = this.sql.exec("SELECT 1 FROM counters WHERE dirty = 1 LIMIT 1").toArray();
    if (dirty.length > 0) await this.ctx.storage.setAlarm(Date.now() + METER_FLUSH_MS);
  }

  private async resolve(
    workspaceId: string,
    userId: string | undefined,
    now: Date,
    meta: RpcMeta | undefined,
  ): Promise<Entitlements> {
    this.claim(workspaceId);
    const { planId, features, overrides } = await this.inputs(workspaceId, userId, now, meta);
    const usage: UsageInput = {};
    for (const key of FEATURE_KEYS) {
      const start = periodStart(FEATURES[key].period, now);
      if (start !== null) usage[key] = this.qty(key, start);
    }
    return resolveEntitlements({ plan: { id: planId, features }, overrides, usage, now });
  }

  /** From the cache while it is fresh, else from Postgres, else from the stale cache. */
  private async inputs(
    workspaceId: string,
    userId: string | undefined,
    now: Date,
    meta: RpcMeta | undefined,
  ): Promise<CachedInputs> {
    const key = userId === undefined ? WORKSPACE_INPUTS_KEY : `u:${userId}`;
    const cached = this.cachedInputs(key);
    if (cached && now.getTime() - cached.fetchedAt < ENT_CACHE_TTL_MS) return cached.inputs;

    try {
      return await (this.loads.get(key) ?? this.load(key, { workspaceId, userId, now }));
    } catch (cause) {
      const stale = this.cachedInputs(key);
      const fields = { reqId: meta?.reqId, wid: workspaceId, uid: userId, err: cause };
      if (stale) {
        this.log.warn("entitlements served stale", fields);
        return stale.inputs;
      }
      this.log.error("entitlements unavailable", fields);
      throw new QjError("UPSTREAM_FAILED", "UPSTREAM_FAILED: entitlements unavailable", { cause });
    }
  }

  private load(
    key: string,
    input: { workspaceId: string; userId?: string; now: Date },
  ): Promise<CachedInputs> {
    const load = this.loader(this.env, input)
      .then(({ counters, ...inputs }) => {
        this.seed(counters);
        if (this.loads.get(key) === load) this.cacheInputs(key, inputs, input.now.getTime());
        return inputs;
      })
      .finally(() => {
        if (this.loads.get(key) === load) this.loads.delete(key);
      });
    this.loads.set(key, load);
    return load;
  }

  private cachedInputs(key: string): { inputs: CachedInputs; fetchedAt: number } | null {
    const [row] = this.sql
      .exec<{ json: string; fetched_at: number }>(
        "SELECT json, fetched_at FROM ent_cache WHERE k = ?",
        key,
      )
      .toArray();
    if (!row) return null;
    const inputs = JSON.parse(row.json) as CachedInputs;
    // JSON holds the dates as ISO strings.
    const overrides = inputs.overrides.map((override) => ({
      ...override,
      expiresAt: override.expiresAt === null ? null : new Date(override.expiresAt),
      createdAt: new Date(override.createdAt),
    }));
    return { inputs: { ...inputs, overrides }, fetchedAt: row.fetched_at };
  }

  private cacheInputs(key: string, inputs: CachedInputs, fetchedAt: number): void {
    this.putCache(key, JSON.stringify(inputs), fetchedAt);
    this.sql.exec(
      "DELETE FROM ent_cache WHERE k != ? AND fetched_at < ?",
      WORKSPACE_ID_KEY,
      fetchedAt - CACHE_KEEP_MS,
    );
  }

  private putCache(key: string, json: string, fetchedAt: number): void {
    this.sql.exec(
      `INSERT INTO ent_cache (k, json, fetched_at) VALUES (?, ?, ?)
       ON CONFLICT (k) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at`,
      key,
      json,
      fetchedAt,
    );
  }

  /** Takes over counters a new meter does not have; its own rows are always newer. */
  private seed(counters: EntitlementInputs["counters"]): void {
    for (const { featureKey, periodStart: start, qty } of counters) {
      this.sql.exec(
        `INSERT INTO counters (feature_key, period_start, qty, dirty) VALUES (?, ?, ?, 0)
         ON CONFLICT DO NOTHING`,
        featureKey,
        start,
        qty,
      );
    }
  }

  private qty(feature: FeatureKey, start: string): number {
    const [row] = this.sql
      .exec<{ qty: number }>(
        "SELECT qty FROM counters WHERE feature_key = ? AND period_start = ?",
        feature,
        start,
      )
      .toArray();
    return row?.qty ?? 0;
  }

  /** Only an increase can be refused: a release must pass while usage is above a lowered limit. */
  private count(
    feature: FeatureKey,
    start: string,
    delta: number,
    limit: number | null,
  ): MeterCheckResult {
    return this.ctx.storage.transactionSync(() => {
      const current = this.qty(feature, start);
      if (delta > 0 && limit !== null && current + delta > limit) {
        return { ok: false, used: current, limit };
      }
      if (delta === 0) return { ok: true, used: current, limit };
      const used = Math.max(0, current + delta);
      this.sql.exec(
        `INSERT INTO counters (feature_key, period_start, qty, dirty) VALUES (?, ?, ?, 1)
         ON CONFLICT (feature_key, period_start) DO UPDATE SET qty = excluded.qty, dirty = 1`,
        feature,
        start,
        used,
      );
      return { ok: true, used, limit };
    });
  }

  private async writeDirtyCounters(): Promise<{ flushed: number }> {
    const workspaceId = this.workspaceId();
    if (workspaceId === null) return { flushed: 0 };
    const rows = this.dirtyCounters();
    if (rows.length === 0) return { flushed: 0 };

    await this.writer(this.env, workspaceId, rows, new Date());
    for (const { featureKey, periodStart: start, qty } of rows) {
      // A row that changed during the write stays dirty.
      this.sql.exec(
        "UPDATE counters SET dirty = 0 WHERE feature_key = ? AND period_start = ? AND qty = ?",
        featureKey,
        start,
        qty,
      );
    }
    return { flushed: rows.length };
  }

  private dirtyCounters(): CounterRow[] {
    return this.sql
      .exec<{ feature_key: FeatureKey; period_start: string; qty: number }>(
        "SELECT feature_key, period_start, qty FROM counters WHERE dirty = 1",
      )
      .toArray()
      .flatMap(({ feature_key: featureKey, period_start, qty }) => {
        const { period } = FEATURES[featureKey];
        return period === "none" ? [] : [{ featureKey, period, periodStart: period_start, qty }];
      });
  }

  private workspaceId(): string | null {
    const [row] = this.sql
      .exec<{ json: string }>("SELECT json FROM ent_cache WHERE k = ?", WORKSPACE_ID_KEY)
      .toArray();
    return row ? (JSON.parse(row.json) as string) : null;
  }

  /** The first call names the workspace of this meter; a call for another one is refused. */
  private claim(workspaceId: string): void {
    const known = this.workspaceId();
    if (known === null) {
      this.putCache(WORKSPACE_ID_KEY, JSON.stringify(workspaceId), Date.now());
    } else if (known !== workspaceId) {
      throw new QjError("BAD_REQUEST", "BAD_REQUEST: wrong workspace for this meter");
    }
  }

  private async armAlarm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) !== null) return;
    await this.ctx.storage.setAlarm(Date.now() + METER_FLUSH_MS);
  }
}
