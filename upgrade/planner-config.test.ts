import { describe, expect, it } from "vitest";

import {
  DEFAULT_PLANNER_FILE,
  checkRunnerLocation,
  loadPlannerConfig,
  plannerConfigFile,
  resolveMgmtNns,
  validatePlannerConfig,
  withCommandLineNns,
} from "./planner-config.ts";

describe("planner.json", () => {
  it("the one in git is valid", () => {
    const config = loadPlannerConfig(DEFAULT_PLANNER_FILE);
    expect(config.canaries.size).toBeGreaterThan(0);
  });

  it("reads lists of NN → reason", () => {
    const config = validatePlannerConfig(
      {
        _help: ["anything"],
        canariesPerBoard: 0,
        canaries: { "116": "Alice can reach the roof" },
        attended: { "2282": " hub " },
      },
      "p.json",
    );
    expect([...config.canaries]).toEqual([[116, "Alice can reach the roof"]]);
    expect([...config.attended]).toEqual([[2282, "hub"]]);
    expect(config.exclude.size).toBe(0);
    expect(config.canariesPerBoard).toBe(0);
  });

  it("rejects typos, missing reasons and NNs in two lists", () => {
    const bad = (raw: unknown) => () => validatePlannerConfig(raw, "p.json");
    expect(bad({ canary: {} })).toThrow(/unknown key "canary"/);
    expect(bad({ canaries: [116] })).toThrow(/"canaries" must be an object/);
    expect(bad({ canaries: { "116": "" } })).toThrow(/NN 116 needs a reason/);
    expect(bad({ canaries: { abc: "x" } })).toThrow(/"abc" isn't an NN/);
    expect(bad({ canaries: { "116": "x" }, exclude: { "116": "y" } })).toThrow(
      /NN 116 is in both "canaries" and "exclude"/,
    );
    expect(bad({ canariesPerBoard: -1 })).toThrow(/canariesPerBoard/);
  });

  it("adds command-line NNs, refusing ones the file puts in another list", () => {
    const config = validatePlannerConfig({ attended: { "2282": "hub" } }, "p.json");
    const merged = withCommandLineNns(config, { canaries: [227], attended: [2282], exclude: [] });
    expect(merged.canaries.get(227)).toBe("--canary-nn on the command line");
    expect(merged.attended.get(2282)).toBe("hub");
    expect(config.canaries.size).toBe(0); // the original isn't changed
    expect(() =>
      withCommandLineNns(config, { canaries: [2282], attended: [], exclude: [] }),
    ).toThrow(/--canary-nn 2282: NN 2282 is in "attended" \(hub\)/);
  });

  it("uses --planner-config, then FLEET_UPGRADE_PLANNER, then the default", () => {
    expect(plannerConfigFile("/x/a.json", { FLEET_UPGRADE_PLANNER: "/x/b.json" })).toBe(
      "/x/a.json",
    );
    expect(plannerConfigFile(undefined, { FLEET_UPGRADE_PLANNER: "/x/b.json" })).toBe("/x/b.json");
    expect(plannerConfigFile(undefined, {})).toBe(DEFAULT_PLANNER_FILE);
  });
});

describe("resolveMgmtNns", () => {
  it("takes --mgmt-nn, then FLEET_MGMT_NN", () => {
    expect(resolveMgmtNns("2481", { FLEET_MGMT_NN: "227" })).toEqual([2481]);
    expect(resolveMgmtNns(undefined, { FLEET_MGMT_NN: " 227 " })).toEqual([227]);
    expect(resolveMgmtNns("none", {})).toEqual([]);
  });

  it("is required, and must be NNs", () => {
    expect(() => resolveMgmtNns(undefined, {})).toThrow(/Set FLEET_MGMT_NN/);
    expect(() => resolveMgmtNns("", {})).toThrow(/--mgmt-nn is empty/);
    expect(() => resolveMgmtNns(undefined, { FLEET_MGMT_NN: "nn2481" })).toThrow(/isn't an NN/);
  });
});

describe("checkRunnerLocation", () => {
  it("passes when FLEET_MGMT_NN matches the plan", () => {
    expect(checkRunnerLocation([2481], { FLEET_MGMT_NN: "2481" })).toBeNull();
    expect(checkRunnerLocation([2, 1], { FLEET_MGMT_NN: "1,2" })).toBeNull();
  });

  it("refuses when it's unset or different", () => {
    expect(checkRunnerLocation([2481], {})?.problem).toMatch(/Set FLEET_MGMT_NN/);
    expect(checkRunnerLocation([2481], { FLEET_MGMT_NN: "227" })?.problem).toMatch(
      /made for a runner at NN 2481, but FLEET_MGMT_NN is 227/,
    );
  });

  it("only warns for a plan made with --mgmt-nn none", () => {
    const result = checkRunnerLocation([], { FLEET_MGMT_NN: "227" });
    expect(result?.problem).toBeUndefined();
    expect(result?.warning).toMatch(/without a runner NN/);
  });
});
