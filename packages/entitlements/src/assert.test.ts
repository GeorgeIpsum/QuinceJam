import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import {
  assertEntitlement,
  EntitlementExceededError,
  hasFeature,
  resolveEntitlements,
  ticketLimits,
} from "./index";

const BOARDS = "boards.max_per_workspace";
const now = new Date("2026-12-25T00:00:00.000Z");
const free = (used = 0) =>
  resolveEntitlements({ plan: { id: "free", features: {} }, usage: { [BOARDS]: used }, now });
const selfhost = resolveEntitlements({
  plan: { id: "selfhost", features: {} },
  usage: { [BOARDS]: 5000 },
  now,
});
const caught = (fn: () => void) => {
  try {
    fn();
  } catch (e) {
    return e as EntitlementExceededError;
  }
  throw new Error("did not throw");
};

test("error shape: 429, stable code, snake_case body", () => {
  const err = new EntitlementExceededError(BOARDS, 3, 3);
  expect(err).toBeInstanceOf(Error);
  expect(err.name).toBe("EntitlementExceededError");
  expect([err.code, err.status, err.featureKey, err.current, err.limit]).toEqual([
    "ENTITLEMENT_EXCEEDED",
    429,
    BOARDS,
    3,
    3,
  ]);
  expect(err.toBody()).toEqual({
    code: "ENTITLEMENT_EXCEEDED",
    message: "Entitlement exceeded for boards.max_per_workspace: 3 of 3 used.",
    feature_key: BOARDS,
    current: 3,
    limit: 3,
  });
  expect(typeof err.toBody).toBe("function"); // isQjError (index 5.5) matches by shape: string code, numeric status, toBody()
});

test("assertEntitlement on limits: default delta is 1", () => {
  expect(() => assertEntitlement(free(2), BOARDS)).not.toThrow();
  expect(caught(() => assertEntitlement(free(3), BOARDS))).toMatchObject({
    featureKey: BOARDS,
    current: 3,
    limit: 3,
    status: 429,
  });
  expect(caught(() => assertEntitlement(free(2), BOARDS, 2))).toMatchObject({
    current: 2,
    limit: 3,
  });
  expect(() => assertEntitlement(free(3), BOARDS, 0)).not.toThrow();
  expect(() => assertEntitlement(free(3), BOARDS, -1)).not.toThrow();
  expect(() => assertEntitlement(selfhost, BOARDS, 1e12)).not.toThrow();
});

test("assertEntitlement on flags and enums", () => {
  expect(caught(() => assertEntitlement(free(), "sharelinks.password"))).toMatchObject({
    featureKey: "sharelinks.password",
    current: 0,
    limit: 0,
  });
  expect(() => assertEntitlement(free(), "sharelinks.enabled")).not.toThrow();
  expect(() => assertEntitlement(free(), "export.formats")).not.toThrow();
});

test("hasFeature and ticketLimits", () => {
  expect([
    hasFeature(free(), "sharelinks.password"),
    hasFeature(free(), "guests.allowed"),
    hasFeature(free(), "export.formats"),
    hasFeature(free(), BOARDS),
  ]).toEqual([false, true, true, true]);
  expect(ticketLimits(free())).toEqual({ editors: 5, bytes: 10485760 });
  expect(ticketLimits(selfhost)).toEqual({ editors: null, bytes: null });
});

test("the package has no runtime dependencies", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
});
