// Which devices of an upgrade plan a run acts on, and where the newest plan is.
// Shared by the stager, the runner and the after-upgrade check.

import { readdirSync, statSync } from "node:fs";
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

export function newestPlan(root: string): string {
  const candidates: string[] = [];
  for (const dir of readdirSync(root)) {
    const full = path.join(root, dir);
    if (!statSync(full).isDirectory()) continue;
    for (const file of readdirSync(full)) {
      if (/^upgrade-plan-\d{8}-\d{6}\.json$/.test(file)) candidates.push(path.join(full, file));
    }
  }
  const newest = candidates.sort((a, b) => path.basename(a).localeCompare(path.basename(b))).at(-1);
  if (!newest)
    throw new Error(
      `No upgrade-plan-*.json under ${root}; run pnpm plan:fleet-upgrade or pass --plan`,
    );
  return newest;
}
