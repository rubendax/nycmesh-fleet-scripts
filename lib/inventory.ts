/**
 * The device inventory every tool starts from: which MikroTiks exist, where to
 * reach them, and what they run.
 *
 * Today it comes from a fleet survey run (survey/fleet-survey.ts writes
 * data/<stamp>/inventory.json). This module is the one place tools read it, so
 * another source (e.g. a local clone of the oxidized backups) can be added
 * behind loadInventory() without touching the tools.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { FLEET_DATA_DIR } from "./data-dir.ts";

/** The fields of an inventory record the tools use (the survey writes more). */
export interface InventoryDevice {
  host: string;
  nn: number | null;
  /** An OSPF router, or a bridged device one of them sees as a neighbour. */
  kind: "router" | "neighbor";
  /** For a neighbour: the router it was seen from. */
  via?: string;
  /** False when the survey couldn't reach or read the device (see `error`). */
  ok: boolean;
  identity?: string;
  model?: string;
  boardName?: string;
  architecture?: string;
  rosVersion?: string;
  error?: string;
}

export interface Inventory {
  file: string;
  devices: InventoryDevice[];
}

/** The survey options (its run.json) that decide whether a run covers the whole fleet. */
export interface SurveyScope {
  nn?: number[];
  max?: number | null;
  noNeighbors?: boolean;
  includeCore?: boolean;
}

/**
 * Why a survey run doesn't cover the whole fleet; empty for a full run.
 * --exclude-nn doesn't make a run partial: leaving out a few NNs on purpose
 * is still a fleet survey.
 */
export function partialReasons(scope: SurveyScope): string[] {
  const reasons: string[] = [];
  if (scope.nn?.length) reasons.push(`--nn ${scope.nn.join(",")}`);
  if (scope.max) reasons.push(`--max ${scope.max}`);
  if (scope.noNeighbors) reasons.push("--no-neighbors");
  return reasons;
}

/**
 * The folder prefix for a survey run: "core-" (--include-core), "partial-"
 * (see partialReasons) or "" for a full fleet survey, the only kind the
 * other tools pick up on their own.
 */
export function surveyRunPrefix(scope: SurveyScope): "" | "core-" | "partial-" {
  if (scope.includeCore) return "core-";
  return partialReasons(scope).length > 0 ? "partial-" : "";
}

/**
 * The newest full survey's inventory.json under root. Only YYYYMMDD-HHMMSS run
 * directories count, so core-<stamp> and partial-<stamp> runs never do. A
 * <stamp> directory whose run.json shows a partial or core run (made before
 * those got their own prefix) doesn't count either. A run without run.json
 * can't be told apart and counts.
 */
export function newestInventoryFile(root: string = FLEET_DATA_DIR): string {
  const dirs = existsSync(root)
    ? readdirSync(root)
        .filter(
          (name) =>
            /^\d{8}-\d{6}$/.test(name) &&
            existsSync(path.join(root, name, "inventory.json")) &&
            surveyRunPrefix(readScope(path.join(root, name))) === "",
        )
        .sort()
    : [];
  const newest = dirs.at(-1);
  if (!newest) {
    throw new Error(
      `No full fleet survey inventory under ${root} (partial and core runs don't count); run pnpm survey:fleet or pass --inventory`,
    );
  }
  return path.join(root, newest, "inventory.json");
}

/** A run directory's run.json; {} (counted as full) if it's missing or unreadable. */
function readScope(runDir: string): SurveyScope {
  try {
    const scope = JSON.parse(readFileSync(path.join(runDir, "run.json"), "utf8"));
    return scope && typeof scope === "object" ? (scope as SurveyScope) : {};
  } catch {
    return {};
  }
}

/** An inventory.json (default: the newest survey's), or a survey run directory holding one. */
export function loadInventory(file?: string, root: string = FLEET_DATA_DIR): Inventory {
  let resolved = path.resolve(file ?? newestInventoryFile(root));
  if (existsSync(path.join(resolved, "inventory.json")))
    resolved = path.join(resolved, "inventory.json");
  const devices = JSON.parse(readFileSync(resolved, "utf8")) as InventoryDevice[];
  if (!Array.isArray(devices))
    throw new Error(`${resolved} isn't an inventory (expected a JSON list)`);
  return { file: resolved, devices };
}
