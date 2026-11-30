/**
 * Which RouterOS versions count as fixed, and what v6 and v7 devices are
 * upgraded to.
 *
 * The numbers live in versions.json next to this file, so a new advisory is a
 * one-file edit. Every tool reads them through loadVersionPolicy(), and the
 * planner records the policy in plan.json, so staging and the upgrade runner use
 * exactly the thresholds and targets the plan was made with.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** versions.json next to this module. */
export const DEFAULT_VERSIONS_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "versions.json",
);

export interface RosVersion {
  major: number;
  minor: number;
  patch: number;
  /** beta / rc / testing builds. */
  prerelease: boolean;
}

/** "6.49.18 (long-term)" → {6, 49, 18}; "7.24rc3 (testing)" → {7, 24, 0, prerelease}. */
export function parseRosVersion(raw: string | undefined): RosVersion | null {
  const match = /^\s*(\d+)\.(\d+)(?:\.(\d+))?(beta|rc)?/i.exec(raw ?? "");
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3] ?? 0),
    prerelease: Boolean(match[4]) || /testing|development/i.test(raw ?? ""),
  };
}

export function compareVersions(a: RosVersion, b: RosVersion): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/** The contents of versions.json (minus its _help). */
export interface VersionPolicy {
  /** What the thresholds cover; shown in plans and reports. */
  advisories: string[];
  v6: {
    /** Lowest fixed v6 version; anything below it is upgraded. */
    fixed: string;
    /** What v6 devices are upgraded to. */
    target: string;
  };
  v7: {
    /** Release line ("7.23") → lowest fixed version on it ("7.23.8"). */
    fixed: Record<string, string>;
    /** Every line from this one on is fixed; null if only the listed lines are. */
    allFixedFrom: string | null;
    /** What vulnerable v7 devices are upgraded to ("7.24.7"). */
    target: string;
  };
}

/** Throws with every problem at once if the policy doesn't make sense. */
export function validateVersionPolicy(policy: unknown, source = "version policy"): VersionPolicy {
  const problems: string[] = [];
  const p = policy as Partial<VersionPolicy> | null;
  const release = (value: unknown, field: string, major: number): RosVersion | null => {
    const parsed = typeof value === "string" ? parseRosVersion(value) : null;
    if (!parsed || parsed.prerelease || parsed.major !== major) {
      problems.push(`${field}: ${JSON.stringify(value)} isn't a RouterOS ${major} release`);
      return null;
    }
    return parsed;
  };
  if (!p || typeof p !== "object") throw new Error(`${source}: not a JSON object`);
  if (!Array.isArray(p.advisories) || p.advisories.some((a) => typeof a !== "string")) {
    problems.push("advisories: should be a list of strings");
  }
  const fixedV6 = release(p.v6?.fixed, "v6.fixed", 6);
  const targetV6 = release(p.v6?.target, "v6.target", 6);
  if (fixedV6 && targetV6 && compareVersions(targetV6, fixedV6) < 0) {
    problems.push(
      `v6.target ${p.v6?.target} is below v6.fixed ${p.v6?.fixed}: it wouldn't fix anything`,
    );
  }
  const lines = p.v7?.fixed;
  if (!lines || typeof lines !== "object") {
    problems.push('v7.fixed: should be an object like {"7.23": "7.23.8"}');
  } else {
    for (const [line, version] of Object.entries(lines)) {
      const parsed = release(version, `v7.fixed["${line}"]`, 7);
      if (parsed && `${parsed.major}.${parsed.minor}` !== line) {
        problems.push(`v7.fixed["${line}"]: ${version} isn't on the ${line} line`);
      }
    }
  }
  if (p.v7?.allFixedFrom !== null) release(p.v7?.allFixedFrom, "v7.allFixedFrom", 7);
  const targetV7 = release(p.v7?.target, "v7.target", 7);
  if (targetV7 && lines && typeof lines === "object") {
    for (const [line, version] of Object.entries(lines)) {
      const fixed = parseRosVersion(version);
      if (fixed && compareVersions(targetV7, fixed) < 0) {
        problems.push(
          `v7.target ${p.v7?.target} is below the fixed ${line} release ${version}: it wouldn't fix that line`,
        );
      }
    }
  }
  if (problems.length > 0) throw new Error(`${source}:\n  ${problems.join("\n  ")}`);
  const valid: VersionPolicy = {
    advisories: p.advisories as string[],
    v6: { fixed: p.v6?.fixed as string, target: p.v6?.target as string },
    v7: {
      fixed: { ...lines },
      allFixedFrom: p.v7?.allFixedFrom ?? null,
      target: p.v7?.target as string,
    },
  };
  // A target that isn't itself fixed (e.g. a line not listed and below allFixedFrom)
  // would stage a package that still leaves the device vulnerable.
  if (upgradeNeed(valid.v7.target, valid) !== "fixed") {
    throw new Error(`${source}:\n  v7.target ${valid.v7.target} isn't a fixed v7 release`);
  }
  return valid;
}

/** --versions FILE, else FLEET_UPGRADE_VERSIONS, else versions.json next to this module. */
export function versionsFile(
  explicit?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return path.resolve(explicit || env.FLEET_UPGRADE_VERSIONS || DEFAULT_VERSIONS_FILE);
}

export function loadVersionPolicy(file: string = versionsFile()): VersionPolicy {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Can't read ${file}: ${error instanceof Error ? error.message : error}`);
  }
  return validateVersionPolicy(raw, file);
}

/**
 * The policy a plan was made with. Plans from before versions.json only had
 * fixedV6/targetV6 and a hard-coded v7 rule, so they're refused: re-plan.
 */
export function planVersionPolicy(
  options: { versions?: unknown },
  planFile: string,
): VersionPolicy {
  if (!options.versions) {
    throw new Error(
      `${planFile} predates versions.json (no options.versions): re-run pnpm plan:fleet-upgrade`,
    );
  }
  return validateVersionPolicy(options.versions, `${planFile} options.versions`);
}

export type UpgradeNeed = "upgrade-v6" | "upgrade-v7" | "fixed" | "unknown";

/**
 * v6 below policy.v6.fixed → "upgrade-v6". v7 below its line's fixed version,
 * or on any line before allFixedFrom → "upgrade-v7". Pre-releases count as
 * vulnerable: we can't tell which have the fixes from the version string alone.
 */
export function upgradeNeed(raw: string | undefined, policy: VersionPolicy): UpgradeNeed {
  const version = parseRosVersion(raw);
  if (!version) return "unknown";
  if (version.major === 6) {
    const fixed = parseRosVersion(policy.v6.fixed) as RosVersion;
    return compareVersions(version, fixed) < 0 ? "upgrade-v6" : "fixed";
  }
  if (version.major === 7) {
    if (version.prerelease) return "upgrade-v7";
    const allFrom = policy.v7.allFixedFrom ? parseRosVersion(policy.v7.allFixedFrom) : null;
    if (allFrom && compareVersions(version, allFrom) >= 0) return "fixed";
    const lineFix = policy.v7.fixed[`${version.major}.${version.minor}`];
    if (lineFix && compareVersions(version, parseRosVersion(lineFix) as RosVersion) >= 0) {
      return "fixed";
    }
    return "upgrade-v7";
  }
  return "unknown";
}

/**
 * The version to install on a device, or null when there is nothing to do or
 * no newer fixed release is available. RouterOS doesn't install an older
 * package on reboot, so a vulnerable pre-release newer than v7.target can't be
 * upgraded by these tools (it needs a newer release, by hand).
 */
export function upgradeTarget(raw: string | undefined, policy: VersionPolicy): string | null {
  const version = parseRosVersion(raw);
  if (!version) return null;
  const need = upgradeNeed(raw, policy);
  if (need === "upgrade-v6") return policy.v6.target;
  if (need === "upgrade-v7") {
    const target = parseRosVersion(policy.v7.target) as RosVersion;
    return compareVersions(version, target) < 0 ? policy.v7.target : null;
  }
  return null;
}

/** "7.23.8+ / 7.24.3+ / 7.25+" for messages. */
export function describeV7Fixed(policy: VersionPolicy): string {
  const parts = Object.values(policy.v7.fixed)
    .map((v) => ({ v, parsed: parseRosVersion(v) as RosVersion }))
    .sort((a, b) => compareVersions(a.parsed, b.parsed))
    .map(({ v }) => `${v}+`);
  if (policy.v7.allFixedFrom) parts.push(`${policy.v7.allFixedFrom}+`);
  return parts.join(" / ") || "(no fixed v7 version listed)";
}
