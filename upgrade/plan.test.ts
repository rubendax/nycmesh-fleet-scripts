import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import { describePlan, listPlans, newestPlan, resolvePlan } from "./plan.ts";

describe("resolvePlan", () => {
  let root: string;
  const plan = (dir: string, stamp: string) => path.join(root, dir, `upgrade-plan-${stamp}.json`);

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "plans-"));
    for (const [dir, stamps] of [
      ["20261130-145629", ["20261130-160932"]],
      ["20261202-001829", ["20261202-023912", "20261202-030000"]],
      ["20261202-044810", ["20261202-045946"]],
      ["staging-20261202-050000-check", []],
    ] as const) {
      mkdirSync(path.join(root, dir));
      for (const stamp of stamps) writeFileSync(plan(dir, stamp), "{}");
    }
    writeFileSync(path.join(root, "20261202-044810", "upgrade-plan-20261202-045946.md"), "");
    writeFileSync(path.join(root, "known-hosts.json"), "{}");
  });

  it("lists plans oldest first and finds the newest", () => {
    expect(listPlans(root).map((p) => path.basename(p))).toEqual([
      "upgrade-plan-20261130-160932.json",
      "upgrade-plan-20261202-023912.json",
      "upgrade-plan-20261202-030000.json",
      "upgrade-plan-20261202-045946.json",
    ]);
    expect(newestPlan(root)).toBe(plan("20261202-044810", "20261202-045946"));
  });

  it("defaults to the newest", () => {
    expect(resolvePlan(undefined, root)).toEqual({
      path: plan("20261202-044810", "20261202-045946"),
      newest: true,
    });
  });

  it("takes a file, a folder or a stamp", () => {
    const older = plan("20261130-145629", "20261130-160932");
    expect(resolvePlan(older, root)).toEqual({ path: older, newest: false });
    expect(resolvePlan(path.join(root, "20261130-145629"), root).path).toBe(older);
    expect(resolvePlan(path.join(root, "20261202-001829"), root).path).toBe(
      plan("20261202-001829", "20261202-030000"),
    );
    expect(resolvePlan("20261130-160932", root).path).toBe(older);
    expect(resolvePlan("upgrade-plan-20261130-160932.json", root).path).toBe(older);
    expect(resolvePlan("20261130", root).path).toBe(older);
    expect(resolvePlan("20261202-0459", root).newest).toBe(true);
  });

  it("refuses unknown or ambiguous stamps", () => {
    expect(() => resolvePlan("20250101", root)).toThrow(/no such file, folder or plan stamp/);
    expect(() => resolvePlan("20261202", root)).toThrow(/matches 3 plans/);
    expect(() => resolvePlan(path.join(root, "staging-20261202-050000-check"), root)).toThrow(
      /No upgrade-plan/,
    );
  });

  it("says when it isn't the newest", () => {
    expect(describePlan({ path: "/p.json", newest: true })).toBe("Plan: /p.json (newest)");
    expect(describePlan({ path: "/p.json", newest: false })).toMatch(/NOT the newest/);
  });

  it("explains when there are no plans", () => {
    expect(() => resolvePlan(undefined, path.join(root, "missing"))).toThrow(
      /pnpm plan:fleet-upgrade/,
    );
  });
});
