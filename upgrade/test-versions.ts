import type { VersionPolicy } from "./versions.ts";

/**
 * A fixed policy for the tests (the Sept 2026 + CVE-2026-84411 thresholds), so
 * they don't change when versions.json is edited for a new advisory.
 */
export const TEST_VERSIONS: VersionPolicy = {
  advisories: ["test advisory"],
  v6: { fixed: "6.49.23", target: "6.49.23" },
  v7: {
    fixed: { "7.23": "7.23.8", "7.24": "7.24.3" },
    allFixedFrom: "7.25",
    target: "7.24.7",
  },
};
