import { describe, expect, it } from "vitest";

import {
  DEFAULT_PLANNER_FILE,
  checkRunnerLocation,
  loadPlannerConfig,
  plannerConfigFile,
  resolveMgmtNns,
  validatePlannerConfig,
  withCanaryNns,
  withCommandLineNns,
} from "./planner-config.ts";

describe("planner.json", () => {
  it("the one in git is valid", () => {
    const config = loadPlannerConfig(DEFAULT_PLANNER_FILE);
    expect(config.file).toBe(DEFAULT_PLANNER_FILE);
  });

  it("reads lists of NN → reason", () => {
    const config = validatePlannerConfig(
      {
        _help: ["anything"],
        attended: { "2282": " hub " },
        exclude: { "116": "spare router" },
      },
      "p.json",
    );
    expect([...config.attended]).toEqual([[2282, "hub"]]);
    expect([...config.exclude]).toEqual([[116, "spare router"]]);
  });

  it("rejects typos, missing reasons, NNs in two lists, and old canary keys", () => {
    const bad = (raw: unknown) => () => validatePlannerConfig(raw, "p.json");
    expect(bad({ attend: {} })).toThrow(/unknown key "attend"/);
    expect(bad({ attended: [116] })).toThrow(/"attended" must be an object/);
    expect(bad({ attended: { "116": "" } })).toThrow(/NN 116 needs a reason/);
    expect(bad({ attended: { abc: "x" } })).toThrow(/"abc" isn't an NN/);
    expect(bad({ attended: { "116": "x" }, exclude: { "116": "y" } })).toThrow(
      /NN 116 is in both "attended" and "exclude"/,
    );
    expect(bad({ canaries: { "116": "Alice can reach the roof" } })).toThrow(/no longer read/);
    expect(bad({ canariesPerBoard: 0 })).toThrow(/no longer read/);
  });

  it("adds command-line NNs, refusing ones the file puts in another list", () => {
    const config = validatePlannerConfig({ attended: { "2282": "hub" } }, "p.json");
    const merged = withCommandLineNns(config, { attended: [2282], exclude: [227] });
    expect(merged.exclude.get(227)).toBe("--exclude-nn on the command line");
    expect(merged.attended.get(2282)).toBe("hub");
    expect(config.exclude.size).toBe(0); // the original isn't changed
    expect(() => withCommandLineNns(config, { attended: [], exclude: [2282] })).toThrow(
      /--exclude-nn 2282: NN 2282 is in "attended" \(hub\)/,
    );
  });

  it("adds --canary-nn for one plan, refusing attended or excluded NNs", () => {
    const config = validatePlannerConfig(
      { attended: { "2282": "hub" }, exclude: { "116": "spare" } },
      "p.json",
    );
    expect([...withCanaryNns(config, [227])]).toEqual([[227, "--canary-nn on the command line"]]);
    expect(() => withCanaryNns(config, [2282])).toThrow(/NN 2282 is in "attended"/);
    expect(() => withCanaryNns(config, [116])).toThrow(/NN 116 is in "exclude"/);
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
