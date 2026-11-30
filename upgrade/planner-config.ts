/**
 * The planner's two pieces of local knowledge that aren't in any data source:
 *
 * - planner.json (shared, in git): NNs chosen by people, each with a reason.
 *   Canaries (leaf devices a volunteer can reach), devices that are always
 *   attended (hubs the outage model underrates), and NNs left out. Editing the
 *   file is how the list changes; --canary-nn / --attended-nn / --exclude-nn
 *   add to it for one plan.
 * - FLEET_MGMT_NN (per person, in .env): where the machine running the upgrade
 *   joins the mesh. The planner makes devices on its path attended, so a plan
 *   is only right for the NN it was made for. The runner checks that it's
 *   running from that NN before rebooting anything.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** planner.json next to this module. */
export const DEFAULT_PLANNER_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "planner.json",
);

export type NnListName = "canaries" | "attended" | "exclude";
const LISTS: NnListName[] = ["canaries", "attended", "exclude"];

export interface PlannerConfig {
  /** Where it was read from; "none" when --no-planner-config. */
  file: string;
  /** NN → why, per list. An NN is in at most one list. */
  canaries: Map<number, string>;
  attended: Map<number, string>;
  exclude: Map<number, string>;
  /** Automatic canaries per board on top of the named ones; unset: the planner's default. */
  canariesPerBoard?: number;
}

export function plannerConfigFile(
  explicit?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return path.resolve(explicit || env.FLEET_UPGRADE_PLANNER || DEFAULT_PLANNER_FILE);
}

export function emptyPlannerConfig(file = "none"): PlannerConfig {
  return { file, canaries: new Map(), attended: new Map(), exclude: new Map() };
}

export function loadPlannerConfig(file: string = plannerConfigFile()): PlannerConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Can't read ${file}: ${error instanceof Error ? error.message : error}`);
  }
  return validatePlannerConfig(raw, file);
}

/** Strict: an unknown key or a missing reason is an error, so a typo can't quietly drop a hub. */
export function validatePlannerConfig(raw: unknown, file: string): PlannerConfig {
  const fail = (what: string): never => {
    throw new Error(`${file}: ${what}`);
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("expected a JSON object");
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== "_help" && key !== "canariesPerBoard" && !LISTS.includes(key as NnListName))
      fail(`unknown key "${key}" (expected ${LISTS.join(", ")}, canariesPerBoard)`);
  }

  const config = emptyPlannerConfig(file);
  const seen = new Map<number, NnListName>();
  for (const list of LISTS) {
    const value = obj[list] ?? {};
    if (!value || typeof value !== "object" || Array.isArray(value))
      fail(`"${list}" must be an object of "NN": "why"`);
    for (const [key, why] of Object.entries(value as Record<string, unknown>)) {
      if (!/^[1-9]\d*$/.test(key)) fail(`"${list}": "${key}" isn't an NN`);
      if (typeof why !== "string" || why.trim() === "")
        fail(`"${list}": NN ${key} needs a reason (a non-empty string)`);
      const nn = Number(key);
      const other = seen.get(nn);
      if (other) fail(`NN ${nn} is in both "${other}" and "${list}"`);
      seen.set(nn, list);
      config[list].set(nn, (why as string).trim());
    }
  }

  if (obj.canariesPerBoard !== undefined) {
    const n = obj.canariesPerBoard;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0)
      fail('"canariesPerBoard" must be a whole number, 0 or more');
    config.canariesPerBoard = n as number;
  }
  return config;
}

/**
 * The config plus NNs given on the command line for this plan only. A
 * command-line NN that's in another of the file's lists is an error: say
 * which one you mean by editing the file.
 */
export function withCommandLineNns(
  config: PlannerConfig,
  extra: Record<NnListName, number[]>,
): PlannerConfig {
  const flag: Record<NnListName, string> = {
    canaries: "--canary-nn",
    attended: "--attended-nn",
    exclude: "--exclude-nn",
  };
  const merged: PlannerConfig = {
    ...config,
    canaries: new Map(config.canaries),
    attended: new Map(config.attended),
    exclude: new Map(config.exclude),
  };
  for (const list of LISTS) {
    for (const nn of extra[list]) {
      for (const other of LISTS) {
        if (other !== list && merged[other].has(nn))
          throw new Error(
            `${flag[list]} ${nn}: NN ${nn} is in "${other}" (${merged[other].get(nn)}) in ${config.file}`,
          );
      }
      if (!merged[list].has(nn)) merged[list].set(nn, `${flag[list]} on the command line`);
    }
  }
  return merged;
}

// ── Where the runner is ──────────────────────────────────────────────────

const parseNns = (value: string, what: string): number[] => {
  const nns = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      if (!/^[1-9]\d*$/.test(s)) throw new Error(`${what}: "${s}" isn't an NN`);
      return Number(s);
    });
  if (nns.length === 0) throw new Error(`${what} is empty`);
  return nns;
};

/**
 * The NN(s) the upgrade will be run from: --mgmt-nn, else FLEET_MGMT_NN.
 * Required: a plan made for the wrong NN can put a device on the runner's
 * path into an automatic wave. "--mgmt-nn none" plans without (for a plan
 * you only want to read), and says so in the plan.
 */
export function resolveMgmtNns(
  arg: string | undefined,
  env: Record<string, string | undefined> = process.env,
): number[] {
  if (arg !== undefined) {
    if (arg.trim().toLowerCase() === "none") return [];
    return parseNns(arg, "--mgmt-nn");
  }
  const fromEnv = env.FLEET_MGMT_NN?.trim();
  if (fromEnv) return parseNns(fromEnv, "FLEET_MGMT_NN");
  throw new Error(
    "Set FLEET_MGMT_NN in .env to the NN where the machine running the upgrade joins the mesh " +
      "(or pass --mgmt-nn N). The plan makes devices on that path attended. " +
      "--mgmt-nn none plans without it, for a plan you only want to read.",
  );
}

/**
 * Before rebooting: is this machine where the plan says the runner is?
 * Returns a problem (refuse to reboot) or a warning, else null.
 */
export function checkRunnerLocation(
  planMgmtNns: number[] | undefined,
  env: Record<string, string | undefined> = process.env,
): { problem?: string; warning?: string } | null {
  const planned = [...(planMgmtNns ?? [])].sort((a, b) => a - b);
  const fromEnv = env.FLEET_MGMT_NN?.trim();
  if (planned.length === 0) {
    return {
      warning:
        "This plan was made without a runner NN (--mgmt-nn none): devices on this machine's path to the fleet may be in automatic waves.",
    };
  }
  if (!fromEnv) {
    return {
      problem: `This plan was made for a runner at NN ${planned.join(",")}. Set FLEET_MGMT_NN in .env to where this machine joins the mesh; if it's elsewhere, re-plan.`,
    };
  }
  let here: number[];
  try {
    here = parseNns(fromEnv, "FLEET_MGMT_NN").sort((a, b) => a - b);
  } catch (error) {
    return { problem: (error as Error).message };
  }
  if (here.join(",") !== planned.join(",")) {
    return {
      problem: `This plan was made for a runner at NN ${planned.join(",")}, but FLEET_MGMT_NN is ${here.join(",")}. Re-plan from here: pnpm plan:fleet-upgrade`,
    };
  }
  return null;
}
