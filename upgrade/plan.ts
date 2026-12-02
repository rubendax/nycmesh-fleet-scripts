// Which devices of an upgrade plan a run acts on, and where the newest plan is.
// Shared by the stager, the runner and the after-upgrade check.

import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import type { PlannedDevice, UpgradePlan } from "./wave-planner.ts";

export interface Selection {
  phases: string[];
  nights: number[];
  waves: number[];
  nns: number[];
  hosts: string[];
}

/** Devices in the plan's canary/automatic/attended phases that match every given filter. */
export function selectDevices(plan: UpgradePlan, selection: Selection): PlannedDevice[] {
  const has = <T>(list: T[], value: T) => list.length === 0 || list.includes(value);
  return plan.devices
    .filter((d) => ["canary", "automatic", "attended"].includes(d.phase))
    .filter(
      (d) =>
        has(selection.phases, d.phase) &&
        has(selection.nights, d.night as number) &&
        has(selection.waves, d.wave as number) &&
        has(selection.nns, d.nn as number) &&
        has(selection.hosts, d.host),
    )
    .sort((a, b) => (a.wave ?? 0) - (b.wave ?? 0) || a.host.localeCompare(b.host));
}

const PLAN_FILE = /^upgrade-plan-(\d{8}-\d{6})\.json$/;

/** Every upgrade-plan-*.json one level under `root`, oldest first. */
export function listPlans(root: string): string[] {
  const candidates: string[] = [];
  if (!existsSync(root)) return candidates;
  for (const dir of readdirSync(root)) {
    const full = path.join(root, dir);
    if (!statSync(full).isDirectory()) continue;
    for (const file of readdirSync(full)) {
      if (PLAN_FILE.test(file)) candidates.push(path.join(full, file));
    }
  }
  return candidates.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
}

export function newestPlan(root: string): string {
  const newest = listPlans(root).at(-1);
  if (!newest)
    throw new Error(
      `No upgrade-plan-*.json under ${root}; run pnpm plan:fleet-upgrade or pass --plan`,
    );
  return newest;
}

export interface ResolvedPlan {
  path: string;
  /** Whether it's the newest plan under the data folder. */
  newest: boolean;
}

/**
 * Which plan to use. No --plan: the newest under `root`. Otherwise --plan can be
 * a plan file, a folder holding one (the newest in it), or a plan's stamp
 * (20261202-045946, or the start of one) as in upgrade-plan-<stamp>.json.
 */
export function resolvePlan(arg: string | undefined, root: string): ResolvedPlan {
  const plans = listPlans(root);
  const newest = plans.at(-1);
  const result = (file: string): ResolvedPlan => {
    const resolved = path.resolve(file);
    return { path: resolved, newest: newest !== undefined && path.resolve(newest) === resolved };
  };
  if (arg === undefined) return result(newestPlan(root));

  if (existsSync(arg)) {
    if (!statSync(arg).isDirectory()) return result(arg);
    const inDir = readdirSync(arg)
      .filter((f) => PLAN_FILE.test(f))
      .sort()
      .at(-1);
    if (!inDir) throw new Error(`No upgrade-plan-*.json in ${arg}`);
    return result(path.join(arg, inDir));
  }

  const stamp = arg.replace(/^upgrade-plan-/, "").replace(/\.json$/, "");
  const matches = plans.filter((p) => path.basename(p).match(PLAN_FILE)?.[1]?.startsWith(stamp));
  if (matches.length === 1) return result(matches[0] as string);
  if (matches.length === 0) {
    const known = plans.map((p) => `  ${path.basename(p).match(PLAN_FILE)?.[1]}  ${p}`).join("\n");
    throw new Error(
      `--plan ${arg}: no such file, folder or plan stamp. Plans under ${root}:\n${known || "  (none)"}`,
    );
  }
  throw new Error(
    `--plan ${arg} matches ${matches.length} plans; give more of the stamp:\n${matches.map((p) => `  ${p}`).join("\n")}`,
  );
}

/** The line each command prints about which plan it's using. */
export function describePlan(plan: ResolvedPlan): string {
  return `Plan: ${plan.path}${plan.newest ? " (newest)" : " (NOT the newest plan)"}`;
}
