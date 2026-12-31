import { describe, expect, test } from "vitest";
import {
  FEATURE_KEYS,
  type OverrideInput,
  type PlanInput,
  resolveEntitlements,
  selectPlanId,
} from "./index";

const now = new Date("2026-12-25T00:00:00.000Z");
const free: PlanInput = { id: "free", features: {} };
const BOARDS = "boards.max_per_workspace";
const limit = (value: number | null) => ({ kind: "limit", value }) as const;
const ov = (o: Partial<OverrideInput> & Pick<OverrideInput, "value">): OverrideInput => ({
  scopeType: "workspace",
  featureKey: BOARDS,
  expiresAt: null,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  ...o,
});
const boards = (overrides: OverrideInput[], usage = {}) =>
  resolveEntitlements({ plan: free, overrides, usage, now })[BOARDS];

describe("selectPlanId", () => {
  const sub = (status: string, planId = "pro") => ({ planId, status }) as never;
  test.each([
    [{ selfhost: true, defaultPlanId: "free" }, "selfhost"],
    [{ selfhost: true, selfhostPlan: "team", defaultPlanId: "free" }, "team"],
    [{ selfhost: true, selfhostPlan: "enterprise", defaultPlanId: "free" }, "selfhost"],
    [{ selfhost: true, subscription: sub("active"), defaultPlanId: "free" }, "selfhost"],
    [{ selfhost: false, subscription: sub("active"), defaultPlanId: "free" }, "pro"],
    [{ selfhost: false, subscription: sub("trialing"), defaultPlanId: "free" }, "pro"],
    [{ selfhost: false, subscription: sub("past_due"), defaultPlanId: "free" }, "pro"],
    [{ selfhost: false, subscription: sub("comped"), defaultPlanId: "free" }, "pro"],
    [{ selfhost: false, subscription: sub("canceled"), defaultPlanId: "free" }, "free"],
    [{ selfhost: false, subscription: sub("paused"), defaultPlanId: "free" }, "free"],
    [{ selfhost: false, subscription: sub("active", "gold"), defaultPlanId: "free" }, "free"],
    [{ selfhost: false, subscription: null, defaultPlanId: "free" }, "free"],
    [{ selfhost: false, selfhostPlan: "team", defaultPlanId: "free" }, "free"],
  ] as const)("%j selects %s", (input, expected) => {
    expect(selectPlanId(input)).toBe(expected);
  });
});

describe("resolveEntitlements", () => {
  test("plan defaults fill every key, one shape per kind", () => {
    const e = resolveEntitlements({ plan: free, now });
    expect(Object.keys(e)).toEqual([...FEATURE_KEYS]);
    expect(e[BOARDS]).toEqual({
      kind: "limit",
      limit: 3,
      used: 0,
      remaining: 3,
      enabled: true,
      value: null,
      source: "plan",
    });
    expect(e["sharelinks.password"]).toEqual({
      kind: "flag",
      limit: null,
      used: 0,
      remaining: null,
      enabled: false,
      value: null,
      source: "plan",
    });
    expect(e["export.formats"]).toEqual({
      kind: "enum",
      limit: null,
      used: 0,
      remaining: null,
      enabled: true,
      value: ["png", "pdf", "csv"],
      source: "plan",
    });
    expect(e["api.rpm_tier"].value).toBe("free");
  });

  test("plan.features beats PLAN_DEFAULTS per key, null is unlimited", () => {
    const e = resolveEntitlements({
      plan: { id: "free", features: { [BOARDS]: limit(9), "webhooks.max": limit(null) } },
      now,
    });
    expect(e[BOARDS]).toMatchObject({ limit: 9, source: "plan" });
    expect(e["webhooks.max"]).toMatchObject({ limit: null, remaining: null, enabled: true });
    expect(e["board.max_bytes"].limit).toBe(10485760);
  });

  test("usage fills used and remaining, remaining never negative", () => {
    expect(boards([], { [BOARDS]: 2 })).toMatchObject({ used: 2, remaining: 1 });
    expect(boards([], { [BOARDS]: 7 })).toMatchObject({ used: 7, remaining: 0 });
    expect(
      resolveEntitlements({ plan: { id: "selfhost", features: {} }, usage: { [BOARDS]: 7 }, now })[
        BOARDS
      ],
    ).toMatchObject({ limit: null, used: 7, remaining: null });
  });

  test("override precedence: workspace then user, later-created wins inside a scope", () => {
    const early = new Date("2026-02-01T00:00:00.000Z");
    const late = new Date("2026-03-01T00:00:00.000Z");
    expect(boards([ov({ value: limit(10) })])).toMatchObject({ limit: 10, source: "override" });
    expect(
      boards([
        ov({ value: limit(20), createdAt: late }),
        ov({ value: limit(10), createdAt: early }),
      ]).limit,
    ).toBe(20);
    expect(
      boards([
        ov({ value: limit(50), scopeType: "user", createdAt: early }),
        ov({ value: limit(20), createdAt: late }),
      ]).limit,
    ).toBe(50);
    expect(boards([ov({ value: limit(0) })])).toMatchObject({
      limit: 0,
      remaining: 0,
      enabled: false,
    });
    expect(boards([ov({ value: limit(null) })])).toMatchObject({
      limit: null,
      remaining: null,
      enabled: true,
    });
  });

  test("expired overrides are ignored; expiry equal to now is expired", () => {
    expect(
      boards([ov({ value: limit(10), expiresAt: new Date(now.getTime() - 1) })]),
    ).toMatchObject({ limit: 3, source: "plan" });
    expect(boards([ov({ value: limit(10), expiresAt: now })]).limit).toBe(3);
    expect(boards([ov({ value: limit(10), expiresAt: new Date(now.getTime() + 1) })]).limit).toBe(
      10,
    );
  });

  test("flag and enum overrides", () => {
    const e = resolveEntitlements({
      plan: free,
      now,
      overrides: [
        ov({ featureKey: "sharelinks.password", value: { kind: "flag", value: true } }),
        ov({ featureKey: "api.rpm_tier", value: { kind: "enum", value: "pro" } }),
      ],
    });
    expect(e["sharelinks.password"]).toMatchObject({ enabled: true, source: "override" });
    expect(e["api.rpm_tier"]).toMatchObject({ value: "pro", source: "override" });
  });

  test("malformed database values never crash or widen access", () => {
    const bad = (value: unknown, featureKey = BOARDS) => ov({ featureKey, value: value as never });
    expect(boards([bad(limit(10), "no.such_key")])).toMatchObject({ limit: 3, source: "plan" });
    expect(boards([bad({ kind: "flag", value: true })]).limit).toBe(3);
    expect(boards([bad({ kind: "limit", value: "10" })]).limit).toBe(3);
    expect(boards([bad(null)]).limit).toBe(3);
    expect(boards([bad(limit(-5))])).toMatchObject({ limit: 0, enabled: false });
    expect(boards([bad(limit(2.9))]).limit).toBe(2);
    expect(boards([], { [BOARDS]: -4 })).toMatchObject({ used: 0, remaining: 3 });
    expect(boards([], { [BOARDS]: Number.NaN }).used).toBe(0);
    const e = resolveEntitlements({
      plan: { id: "free", features: { [BOARDS]: { kind: "flag", value: true } as never } },
      now,
    });
    expect(e[BOARDS].limit).toBe(3);
  });
});
