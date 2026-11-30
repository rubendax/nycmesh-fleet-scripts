import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import { type RouterExportFacts, exportFacts, parseExport } from "./routeros-export.ts";

// The newest `/export` of every MikroTik device the fleet survey and fleet
// tools saved under data/ (see fleet-survey/). Files
// are named <nn>-<host>.rsc, in run directories stamped YYYYMMDD-HHMMSS.

export interface FleetDeviceConfig {
  nn: number;
  /** Address the device was reached at: the router ID for routers, else its 10.96 / 10.69 address. */
  host: string;
  file: string;
  /** Stamp of the run directory the export came from. */
  stamp: string;
  /** Board from the export's header comment ("# model = RBOmniTikPG-5HacD"); "" if absent. */
  model: string;
  facts: RouterExportFacts;
}

export interface FleetConfigs {
  dir: string;
  devices: FleetDeviceConfig[];
  oldestStamp: string | null;
  newestStamp: string | null;
}

const EXPORT_FILE_RE = /^(\d+)-(\d{1,3}(?:\.\d{1,3}){3})\.rsc$/;
const STAMP_RE = /(\d{8}-\d{6})/;

/** The newest export per device under dir; null when the directory doesn't exist or holds none. */
export function loadFleetConfigs(dir: string): FleetConfigs | null {
  try {
    if (!statSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }

  const newest = new Map<string, { nn: number; file: string; stamp: string }>();
  const walk = (current: string, stamp: string, depth: number) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (depth < 4) walk(full, stamp || (STAMP_RE.exec(entry.name)?.[1] ?? ""), depth + 1);
        continue;
      }
      const match = EXPORT_FILE_RE.exec(entry.name);
      if (!match || !stamp) continue;
      const host = match[2];
      const seen = newest.get(host);
      if (!seen || stamp > seen.stamp)
        newest.set(host, { nn: Number(match[1]), file: full, stamp });
    }
  };
  walk(dir, "", 0);
  if (newest.size === 0) return null;

  const devices: FleetDeviceConfig[] = [];
  for (const [host, { nn, file, stamp }] of newest) {
    try {
      const text = readFileSync(file, "utf8");
      devices.push({
        nn,
        host,
        file,
        stamp,
        model: text.match(/^#\s*model\s*=\s*(\S+)/m)?.[1] ?? "",
        facts: exportFacts(parseExport(text)),
      });
    } catch {
      // Unreadable export: leave the device out.
    }
  }
  const stamps = devices.map((device) => device.stamp).sort();
  return { dir, devices, oldestStamp: stamps[0] ?? null, newestStamp: stamps.at(-1) ?? null };
}
