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

/**
 * The newest full survey's inventory.json under root. Only YYYYMMDD-HHMMSS run
 * directories count: core-<stamp> (--include-core) and partial runs don't.
 */
export function newestInventoryFile(root: string = FLEET_DATA_DIR): string {
  const dirs = existsSync(root)
    ? readdirSync(root)
        .filter(
          (name) =>
            /^\d{8}-\d{6}$/.test(name) && existsSync(path.join(root, name, "inventory.json")),
        )
        .sort()
    : [];
  const newest = dirs.at(-1);
  if (!newest) {
    throw new Error(
      `No fleet survey inventory under ${root}; run pnpm survey:fleet or pass --inventory`,
    );
  }
  return path.join(root, newest, "inventory.json");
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
