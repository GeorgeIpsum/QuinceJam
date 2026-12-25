import { expect, it } from "vitest";
import { readYaml } from "./helpers";

it("ci.yml installs the three toolchains and runs lint, check, test and build", () => {
  const wf = readYaml(".github/workflows/ci.yml");
  expect(Object.keys(wf.on).sort()).toEqual(["pull_request", "push"]);
  expect(wf.on.push.branches).toEqual(["main"]);
  const steps: { uses?: string; run?: string; if?: string; with?: Record<string, string> }[] =
    wf.jobs.verify.steps;
  const uses = steps.map((s) => s.uses ?? "");
  for (const action of [
    "actions/checkout@",
    "pnpm/action-setup@",
    "actions/setup-node@",
    "actions/setup-go@",
    "Swatinem/rust-cache@",
  ]) {
    expect(uses.some((u) => u.startsWith(action))).toBe(true);
  }
  expect(steps.find((s) => s.uses?.startsWith("actions/setup-node@"))?.with).toMatchObject({
    "node-version-file": ".node-version",
    cache: "pnpm",
  });
  expect(steps.find((s) => s.uses?.startsWith("actions/setup-go@"))?.with).toMatchObject({
    "go-version-file": "go.work",
  });
  const runs = steps.map((s) => s.run ?? "");
  expect(runs).toContain("rustup toolchain install");
  expect(runs).toContain("pnpm install --frozen-lockfile");
  expect(runs).toContain("pnpm turbo run lint check test build");
  expect(steps.find((s) => s.run === "pnpm db:up")?.if).toBe("hashFiles('dev/compose.yml') != ''");
  expect(runs.indexOf("pnpm db:up")).toBeLessThan(
    runs.indexOf("pnpm turbo run lint check test build"),
  );
});
