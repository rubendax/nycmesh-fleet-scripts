/**
 * Calling off an upgrade run without its terminal (see the runbook in upgrade/README.md). A run
 * can wait a day for its canaries to soak, perhaps on a server; this is how anyone with access to
 * the data directory stops it.
 *
 * `pnpm stop:fleet-upgrade` writes a stop file in the data directory. Every runner checks for it
 * where it checks for Ctrl-C: before each wave, while it waits (for the soak, the window), and
 * between attended devices. A wave already rebooting is finished and checked first, as with
 * Ctrl-C. The file stays until it's cleared, so no new run starts either:
 * `pnpm stop:fleet-upgrade --clear`.
 *
 * Usage (from the repo root):
 *   pnpm stop:fleet-upgrade --reason "NN227 lost a radio after its canary night"
 *   pnpm stop:fleet-upgrade --clear
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { FLEET_DATA_DIR } from "../lib/data-dir.ts";
import { writeFileAtomic } from "../lib/files.ts";

/** The stop file, in the data directory. */
export function stopFile(fleetData: string = FLEET_DATA_DIR): string {
  return path.join(fleetData, "STOP-upgrade.txt");
}

/** What the stop file says, or null when there's none. */
export function readStop(fleetData: string = FLEET_DATA_DIR): string | null {
  const file = stopFile(fleetData);
  if (!existsSync(file)) return null;
  try {
    return readFileSync(file, "utf8").trim() || "(no reason given)";
  } catch {
    return "(unreadable)";
  }
}

/** The status file a runner keeps up to date, in the data directory. */
export function statusFile(fleetData: string = FLEET_DATA_DIR): string {
  return path.join(fleetData, "upgrade-status.txt");
}

function main(): void {
  const { values: args } = parseArgs({
    options: {
      reason: { type: "string" },
      clear: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    } as const,
  });
  if (args.help) {
    console.log(`Usage: pnpm stop:fleet-upgrade [--reason TEXT] | --clear

Stops every upgrade run using ${FLEET_DATA_DIR} at its next safe point (before a wave, or while
it waits), and keeps new ones from starting, until --clear.`);
    return;
  }
  const file = stopFile();
  if (args.clear) {
    if (!existsSync(file)) console.log("No stop in place.");
    else {
      rmSync(file);
      console.log(`Cleared the stop (${file}). Runs can start again.`);
    }
    return;
  }
  let who = "someone";
  try {
    who = `${userInfo().username}@${hostname()}`;
  } catch {
    // No user info: leave it as someone.
  }
  writeFileAtomic(
    file,
    `${new Date().toISOString()} by ${who}: ${args.reason ?? "(no reason given)"}\n`,
  );
  console.log(
    [
      `Stop in place: ${file}`,
      "Runs stop at their next safe point (a wave already rebooting is finished and checked first).",
      `Status: ${statusFile()}`,
      "To allow runs again: pnpm stop:fleet-upgrade --clear",
    ].join("\n"),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
