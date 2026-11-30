import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { TEST_VERSIONS } from "./test-versions.ts";
import {
  DEFAULT_VERSIONS_FILE,
  type VersionPolicy,
  describeV7Fixed,
  loadVersionPolicy,
  planVersionPolicy,
  upgradeNeed,
  validateVersionPolicy,
  versionsFile,
} from "./versions.ts";

const withPolicy = (overrides: Partial<VersionPolicy>): VersionPolicy => ({
  ...TEST_VERSIONS,
  ...overrides,
});

describe("versions.json", () => {
  it("the shipped file is valid", () => {
    const policy = loadVersionPolicy(DEFAULT_VERSIONS_FILE);
    expect(policy.v6.target).toMatch(/^6\./);
    expect(policy.advisories.length).toBeGreaterThan(0);
  });

  it("--versions beats FLEET_UPGRADE_VERSIONS beats the default", () => {
    expect(versionsFile("/a.json", { FLEET_UPGRADE_VERSIONS: "/b.json" })).toBe("/a.json");
    expect(versionsFile(undefined, { FLEET_UPGRADE_VERSIONS: "/b.json" })).toBe("/b.json");
    expect(versionsFile(undefined, {})).toBe(DEFAULT_VERSIONS_FILE);
  });

  it("loads a file from elsewhere", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "versions-")), "v.json");
    writeFileSync(file, JSON.stringify({ ...TEST_VERSIONS, _help: ["ignored"] }));
    expect(loadVersionPolicy(file)).toEqual(TEST_VERSIONS);
  });
});

describe("validateVersionPolicy", () => {
  it("lists every problem", () => {
    const bad = {
      advisories: "nope",
      v6: { fixed: "7.1", target: "6.49.20" },
      v7: { fixed: { "7.23": "7.24.1", "7.24": "7.24rc1" }, allFixedFrom: "x" },
    };
    expect(() => validateVersionPolicy(bad, "bad.json")).toThrow(
      /advisories[\s\S]*v6\.fixed[\s\S]*7\.23[\s\S]*7\.24[\s\S]*allFixedFrom/,
    );
  });

  it("refuses a target below the fixed version", () => {
    expect(() =>
      validateVersionPolicy(withPolicy({ v6: { fixed: "6.49.23", target: "6.49.21" } })),
    ).toThrow(/wouldn't fix anything/);
  });

  it("accepts allFixedFrom null", () => {
    expect(
      validateVersionPolicy(withPolicy({ v7: { fixed: { "7.24": "7.24.3" }, allFixedFrom: null } }))
        .v7.allFixedFrom,
    ).toBeNull();
  });
});

describe("upgradeNeed", () => {
  it("follows the policy, not hard-coded numbers", () => {
    const next = withPolicy({
      v6: { fixed: "6.49.25", target: "6.49.25" },
      v7: { fixed: { "7.24": "7.24.9", "7.26": "7.26.2" }, allFixedFrom: null },
    });
    expect(upgradeNeed("6.49.23", next)).toBe("upgrade-v6");
    expect(upgradeNeed("6.49.25", next)).toBe("fixed");
    expect(upgradeNeed("7.24.8", next)).toBe("vulnerable-v7");
    expect(upgradeNeed("7.24.9", next)).toBe("fixed");
    // A line between listed ones, with no allFixedFrom: vulnerable.
    expect(upgradeNeed("7.25.4", next)).toBe("vulnerable-v7");
    expect(upgradeNeed("7.26.2", next)).toBe("fixed");
    expect(upgradeNeed("7.27", next)).toBe("vulnerable-v7");
  });

  it("never counts a pre-release as fixed", () => {
    expect(upgradeNeed("7.26beta5", TEST_VERSIONS)).toBe("vulnerable-v7");
    expect(upgradeNeed("7.25rc1 (testing)", TEST_VERSIONS)).toBe("vulnerable-v7");
  });
});

describe("describeV7Fixed", () => {
  it("sorts the lines", () => {
    expect(describeV7Fixed(TEST_VERSIONS)).toBe("7.23.8+ / 7.24.3+ / 7.25+");
  });
});

describe("planVersionPolicy", () => {
  it("refuses plans from before versions.json", () => {
    expect(() =>
      planVersionPolicy({ fixedV6: "6.49.21", targetV6: "6.49.23" } as never, "plan.json"),
    ).toThrow(/predates versions\.json/);
    expect(planVersionPolicy({ versions: TEST_VERSIONS }, "plan.json")).toEqual(TEST_VERSIONS);
  });
});
