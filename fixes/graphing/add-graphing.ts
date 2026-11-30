/**
 * Adds the standard graphing to devices that don't have it:
 *
 *   /tool graphing interface add     traffic graphs for every interface
 *   /tool graphing resource add      CPU, memory and disk graphs
 *
 * the same bare adds every template in nycmesh-configs ends with. About a
 * quarter of the fleet had them (fleet exports, 2026-11-11). They only make
 * RouterOS keep graphs (in RAM, saved to disk every few minutes) and serve
 * them at /graphs on the web UI; routing and forwarding aren't touched.
 *
 * Default is a check that changes nothing. With --apply, each device that
 * needs it gets the missing add(s) (see graphing-ssh.ts), then, like the
 * bridge-filter tool:
 *   1. the graphing menus are read back: the entries must be there and enabled;
 *   2. a fresh SSH login must work (management still reachable);
 *   3. after --settle seconds (default 60), the device must still have every
 *      non-WDS OSPF neighbour it had in Full before (WDS adjacencies flap on
 *      their own, so they're ignored), and answer pings to 1.1.1.1 if it
 *      did before.
 * If a check fails, the entries this run added are removed again, and the
 * device is reported as "reverted". The run then starts no more devices
 * (--keep-going to carry on).
 *
 * Only empty menus get an add. Left alone, and reported:
 * - interface graphing for specific interfaces only (someone chose those):
 *   counted as having interface graphing;
 * - a disabled entry (someone turned it off): "needs-a-person";
 * - devices with less than --min-free-memory free (default 16 MiB).
 *
 * Only RouterOS 6 devices by default (checked live, from /system resource);
 * --ros 7 or --ros all to widen.
 *
 * Usage (from the repo root, with .env present):
 *   pnpm fix:graphing                                  # check every device in fleet-data
 *   pnpm fix:graphing --nn 1001,6248                   # check some
 *   pnpm fix:graphing --host 10.69.10.1 --apply        # add on one
 *   pnpm fix:graphing --apply --workers 8              # add everywhere it's missing
 */

import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { FLEET_DATA_DIR } from "../../lib/data-dir.ts";
import { formatStamp, writeFileAtomic } from "../../lib/files.ts";
import { loadFleetConfigs } from "../../lib/fleet-configs.ts";
import {
  failureOutcome,
  haltedLine,
  onCtrlC,
  runDevices,
  runExit,
} from "../../lib/routeros/cli.ts";
import {
  fileSafe,
  looksLikeCommandError,
  parseKeyValuePrint,
  parsePing,
  parseSize,
  parseTerse,
} from "../../lib/routeros/parse.ts";
import type { SshLogin } from "../../lib/routeros/readonly-ssh.ts";
import { type GraphingCommand, type GraphingSession, openGraphingSession } from "./graphing-ssh.ts";

const CONNECT_TIMEOUT_SEC = 20;
const PRINT_TIMEOUT_SEC = 30;
const PING_TIMEOUT_SEC = 20;
const DEFAULT_SETTLE_SEC = 60;
const DEFAULT_MIN_FREE_MIB = 16;

// ── Assessment (pure) ─────────────────────────────────────────────────────

export type Kind = "interface" | "resource";
export const KINDS: Kind[] = ["interface", "resource"];

const EXPORT: Record<Kind, GraphingCommand> = {
  interface: "interfaceExport",
  resource: "resourceExport",
};
const ADD: Record<Kind, GraphingCommand> = { interface: "addInterface", resource: "addResource" };
const REMOVE: Record<Kind, GraphingCommand> = {
  interface: "removeInterface",
  resource: "removeResource",
};

/**
 * - all: an enabled entry covering every interface (or, for resource, any enabled entry)
 * - specific: enabled interface entries, but only for named interfaces
 * - disabled: entries, none enabled
 * - absent: no entries
 * - unreadable: the export failed
 */
export type KindState = "all" | "specific" | "disabled" | "absent" | "unreadable";

/**
 * The entries in a graphing export. Not parseExportAdds: that one needs something after `add`,
 * and the standard entry is a bare `/tool graphing interface add`.
 */
export function graphingEntries(exportText: string): Record<string, string>[] {
  return exportText
    .replace(/\\\n {4}/g, "")
    .split("\n")
    .map((line) => /^(?:\/tool graphing \w+ )?add(?:\s+(.*))?$/.exec(line.trim()))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => {
      const fields: Record<string, string> = {};
      for (const [, key, value] of (m[1] ?? "").matchAll(/([\w.-]+)=("(?:[^"\\]|\\.)*"|\S*)/g)) {
        fields[key] = value.startsWith('"') ? value.slice(1, -1) : value;
      }
      return fields;
    });
}

export function kindState(kind: Kind, exportText: string): KindState {
  if (looksLikeCommandError(exportText)) return "unreadable";
  const entries = graphingEntries(exportText);
  if (entries.length === 0) return "absent";
  const enabled = entries.filter((e) => e.disabled !== "yes");
  if (enabled.length === 0) return "disabled";
  if (kind === "resource") return "all";
  return enabled.some((e) => !e.interface || e.interface === "all") ? "all" : "specific";
}

export interface Assessment {
  verdict: "ok" | "needs-add" | "needs-a-person";
  states: Record<Kind, KindState>;
  toAdd: Kind[];
  detail: string;
}

export function assess(exports: Record<Kind, string>): Assessment {
  const states = {
    interface: kindState("interface", exports.interface),
    resource: kindState("resource", exports.resource),
  };
  const describe = KINDS.map((k) => `${k} ${states[k]}`).join(", ");
  const odd = KINDS.filter((k) => states[k] === "disabled" || states[k] === "unreadable");
  if (odd.length > 0) {
    return {
      verdict: "needs-a-person",
      states,
      toAdd: [],
      detail: `${describe}: ${odd.map((k) => `${k} graphing is ${states[k]}`).join(", ")}`,
    };
  }
  const toAdd = KINDS.filter((k) => states[k] === "absent");
  return toAdd.length > 0
    ? { verdict: "needs-add", states, toAdd, detail: `${describe}: add ${toAdd.join(", ")}` }
    : { verdict: "ok", states, toAdd, detail: describe };
}

/**
 * Router IDs of the OSPF neighbours in Full, leaving out WDS adjacencies (on the wds bridge, or
 * at a 10.68 address): they come and go on their own, so losing one says nothing about this
 * change. A router that is also a neighbour over mesh still counts through that adjacency.
 */
export function stableNeighbours(raw: string): string[] {
  const ids = parseTerse(raw)
    .filter((n) => /^full$/i.test(n.fields.state ?? ""))
    .filter((n) => !/^wds/i.test(n.fields.interface ?? ""))
    .filter((n) => !(n.fields.address ?? "").startsWith("10.68."))
    .map((n) => n.fields["router-id"] ?? n.fields.address ?? "")
    .filter(Boolean);
  return [...new Set(ids)].sort();
}

/** The name in `/system identity export terse`; null if it isn't there (as the fleet survey does). */
export function exportedIdentity(raw: string): string | null {
  const match = /^\/system identity set name=("(?:[^"\\]|\\.)*"|\S+)/m.exec(raw);
  return match ? match[1].replace(/^"|"$/g, "") : null;
}

/** "6.49.19 (long-term)" → 6. */
export const rosMajor = (version: string) => Number.parseInt(version, 10) || null;

// ── Per device ────────────────────────────────────────────────────────────

export type Outcome =
  | "ok"
  | "needs-add"
  | "needs-a-person"
  | "added"
  | "reverted"
  | "skipped"
  | "unreachable"
  | "error";

export interface DeviceResult {
  host: string;
  nn: number | null;
  identity: string;
  version: string;
  board: string;
  freeMemory: string;
  outcome: Outcome;
  detail: string;
  states: Record<Kind, KindState> | null;
  added: Kind[];
  ospfBefore: string[];
  ospfAfter: string[];
}

export interface FixOptions {
  apply: boolean;
  /** Seconds to wait after adding before the OSPF and ping checks. */
  settleSec: number;
  /** RouterOS major versions to touch; others are skipped. Empty: any. */
  rosVersions: number[];
  minFreeMemoryBytes: number;
  /** The identity the device should answer with (from the fleet exports); skipped if it differs. */
  expectedIdentity?: string;
  saveExport?: (when: "before" | "after" | "reverted", text: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

const pingOk = (raw: string) => (parsePing(raw)?.received ?? 0) > 0;

async function readExports(s: GraphingSession): Promise<Record<Kind, string>> {
  return {
    interface: await s.run(EXPORT.interface, PRINT_TIMEOUT_SEC),
    resource: await s.run(EXPORT.resource, PRINT_TIMEOUT_SEC),
  };
}
const joinExports = (e: Record<Kind, string>) =>
  `# interface\n${e.interface.trim()}\n# resource\n${e.resource.trim()}\n`;

export async function fixDevice(
  host: string,
  nn: number | null,
  login: SshLogin,
  options: FixOptions,
  /** Tests only. */
  port = 22,
): Promise<DeviceResult> {
  const result: DeviceResult = {
    host,
    nn,
    identity: "",
    version: "",
    board: "",
    freeMemory: "",
    outcome: "error",
    detail: "",
    states: null,
    added: [],
    ospfBefore: [],
    ospfAfter: [],
  };
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let session: GraphingSession | null = null;
  let check: GraphingSession | null = null;
  let connected = false;
  try {
    session = await openGraphingSession(host, login, CONNECT_TIMEOUT_SEC, port);
    connected = true;
    const s = session;
    result.identity =
      exportedIdentity(await s.run("identityExport", PRINT_TIMEOUT_SEC)) ??
      parseKeyValuePrint(await s.run("identity", PRINT_TIMEOUT_SEC)).name ??
      "";
    const resource = parseKeyValuePrint(await s.run("resource", PRINT_TIMEOUT_SEC));
    result.version = resource.version ?? "";
    result.board = resource["board-name"] ?? "";
    result.freeMemory = resource["free-memory"] ?? "";
    if (!resource.version || !resource["board-name"]) {
      result.outcome = "skipped";
      result.detail = "not RouterOS (no version / board-name in /system resource print)";
      return result;
    }
    if (options.expectedIdentity && result.identity !== options.expectedIdentity) {
      result.outcome = "skipped";
      result.detail = `${result.identity || "a device with no identity"} answers, not ${options.expectedIdentity}`;
      return result;
    }

    const before = await readExports(s);
    options.saveExport?.("before", joinExports(before));
    const assessment = assess(before);
    result.states = assessment.states;
    result.outcome = assessment.verdict;
    result.detail = assessment.detail;
    if (assessment.verdict !== "needs-add") return result;

    const major = rosMajor(result.version);
    if (options.rosVersions.length > 0 && !options.rosVersions.includes(major ?? -1)) {
      result.outcome = "skipped";
      result.detail = `${assessment.detail}; RouterOS ${result.version}, not in --ros`;
      return result;
    }
    const free = parseSize(resource["free-memory"]);
    if (free === null || free < options.minFreeMemoryBytes) {
      result.outcome = "skipped";
      result.detail = `${assessment.detail}; only ${result.freeMemory || "unknown"} free memory`;
      return result;
    }
    if (!options.apply) return result;

    result.ospfBefore = stableNeighbours(await s.run("ospfNeighbors", PRINT_TIMEOUT_SEC));
    const pingedBefore = pingOk(await s.run("ping", PING_TIMEOUT_SEC));

    // Add, then read back. RouterOS prints nothing but the new item's id (or nothing) when an
    // add works; anything else is kept for the report.
    const replies: string[] = [];
    for (const kind of assessment.toAdd) {
      const reply = (await s.run(ADD[kind], PRINT_TIMEOUT_SEC)).trim();
      if (reply && !/^\*?[0-9A-F]+$/i.test(reply)) {
        replies.push(`${kind}: ${reply.replace(/\s+/g, " ")}`);
      }
      result.added.push(kind);
    }
    const after = await readExports(s);
    options.saveExport?.("after", joinExports(after));
    const readBack = assess(after);
    const problems: string[] = [];
    const missing = assessment.toAdd.filter((k) => readBack.states[k] !== "all");
    if (missing.length > 0) {
      problems.push(
        `${missing.join(", ")} graphing not there after the add${replies.length > 0 ? ` (RouterOS said: ${replies.join(" | ")})` : " (RouterOS said nothing)"}`,
      );
    }

    // Management: a fresh login.
    if (problems.length === 0) {
      try {
        check = await openGraphingSession(host, login, CONNECT_TIMEOUT_SEC, port);
        await check.run("identity", PRINT_TIMEOUT_SEC);
      } catch (error) {
        problems.push(
          `a fresh SSH login failed (${error instanceof Error ? error.message : error})`,
        );
      }
    }

    // Routing and internet, after a while.
    if (problems.length === 0) {
      await sleep(options.settleSec * 1000);
      const live = check ?? s;
      result.ospfAfter = stableNeighbours(await live.run("ospfNeighbors", PRINT_TIMEOUT_SEC));
      const lost = result.ospfBefore.filter((id) => !result.ospfAfter.includes(id));
      if (lost.length > 0) problems.push(`lost OSPF neighbours ${lost.join(", ")}`);
      if (pingedBefore && !pingOk(await live.run("ping", PING_TIMEOUT_SEC))) {
        problems.push("pings to 1.1.1.1 stopped answering");
      }
    }

    if (problems.length === 0) {
      result.outcome = "added";
      result.detail = `added ${result.added.join(", ")}; still has its ${result.ospfBefore.length} non-WDS OSPF neighbours`;
      return result;
    }

    // Undo exactly what this run added (those menus were empty before; see graphing-ssh.ts).
    const undo = check ?? s;
    for (const kind of result.added) await undo.run(REMOVE[kind], PRINT_TIMEOUT_SEC);
    const reverted = await readExports(undo);
    options.saveExport?.("reverted", joinExports(reverted));
    const revertedStates = assess(reverted).states;
    const stillThere = result.added.filter((k) => revertedStates[k] !== "absent");
    result.outcome = stillThere.length === 0 ? "reverted" : "error";
    const undone =
      stillThere.length === 0
        ? `removed ${result.added.join(", ")} graphing again`
        : `tried to remove ${result.added.join(", ")} graphing again, but ${stillThere.join(", ")} is still there; look at it by hand`;
    result.detail = `${problems.join("; ")}: ${undone}`;
    return result;
  } catch (error) {
    result.outcome = failureOutcome(connected);
    result.detail = `${error instanceof Error ? error.message : String(error)}${
      result.added.length > 0
        ? ` (after adding ${result.added.join(", ")}; look at it by hand)`
        : ""
    }`;
    return result;
  } finally {
    session?.close();
    check?.close();
  }
}

// ── CLI ───────────────────────────────────────────────────────────────────

const HELP = `Check (default) or, with --apply, add the standard /tool graphing interface and
resource entries where a device has none.

Options:
  --nn 1001,6248  --host 10.69.10.1   only these (default: every device in the saved exports in data/)
  --apply                     add them (default: check only, changes nothing)
  --ros 6 | 7 | all           RouterOS versions to add on (default 6; checked live)
  --workers <n>               devices at a time (default 4)
  --settle <seconds>          wait before checking OSPF and ping after adding (default ${DEFAULT_SETTLE_SEC})
  --keep-going                with --apply, carry on after a device is reverted or errors (default: stop)
  --min-free-memory <MiB>     skip devices with less free memory (default ${DEFAULT_MIN_FREE_MIB})`;

interface Target {
  nn: number | null;
  host: string;
  identity: string;
  /** RouterOS major version in the newest export; null if unknown. */
  exportedRos: number | null;
}

/** Every device with an export in fleet-data (newest per host), with its identity and version. */
function knownDevices(): Target[] {
  const devices: Target[] = [];
  for (const device of loadFleetConfigs(FLEET_DATA_DIR)?.devices ?? []) {
    const text = readFileSync(device.file, "utf8");
    const version = /^# .* by RouterOS (\S+)/m.exec(text);
    devices.push({
      nn: device.nn,
      host: device.host,
      identity: exportedIdentity(text) ?? "",
      exportedRos: version ? rosMajor(version[1]) : null,
    });
  }
  return devices;
}

const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

async function main(): Promise<void> {
  const { values: args } = parseArgs({
    options: {
      nn: { type: "string" },
      host: { type: "string" },
      apply: { type: "boolean", default: false },
      ros: { type: "string", default: "6" },
      workers: { type: "string", default: "4" },
      settle: { type: "string" },
      "keep-going": { type: "boolean", default: false },
      "min-free-memory": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    } as const,
  });
  if (args.help) {
    console.log(HELP);
    return;
  }
  const rosVersions = args.ros === "all" ? [] : list(args.ros).map((v) => Number.parseInt(v, 10));
  if (rosVersions.some((v) => !Number.isFinite(v))) throw new Error("--ros takes 6, 7, 6,7 or all");
  const settleSec = Number.parseInt(args.settle ?? "", 10);
  const minFreeMiB = Number.parseFloat(args["min-free-memory"] ?? "");

  const nns = list(args.nn).map((n) => Number.parseInt(n, 10));
  const hosts = list(args.host);
  const known = knownDevices();
  const byHost = new Map(known.map((d) => [d.host, d]));
  const selected = known.filter(
    (d) =>
      (nns.length === 0 && hosts.length === 0) ||
      nns.includes(d.nn as number) ||
      hosts.includes(d.host),
  );
  // Leave out devices whose newest export is on another RouterOS version, so a --ros 7 run
  // doesn't log in to every v6 device just to skip it. Unknown versions are kept; the live
  // version check in fixDevice still applies to everything that's contacted.
  const otherVersion = (d: Target) =>
    rosVersions.length > 0 && d.exportedRos !== null && !rosVersions.includes(d.exportedRos);
  const leftOut = selected.filter(otherVersion).length;
  const targets: Target[] = [
    ...selected.filter((d) => !otherVersion(d)),
    // Hosts asked for by address that have no export: no identity or version to go on.
    ...hosts
      .filter((h) => !byHost.has(h))
      .map((host) => ({ nn: null, host, identity: "", exportedRos: null })),
  ].sort((a, b) => (a.nn ?? 0) - (b.nn ?? 0) || a.host.localeCompare(b.host));
  if (leftOut > 0) {
    console.log(`Left out ${leftOut} devices whose newest export isn't RouterOS ${args.ros}`);
  }
  if (targets.length === 0) throw new Error("No devices match --nn/--host/--ros in fleet-data");

  try {
    process.loadEnvFile(".env");
  } catch {
    // No .env; rely on the shell environment.
  }
  const username = process.env.MIKROTIK_SSH_USER;
  const password = process.env.MIKROTIK_SSH_PASSWORD;
  if (!username || !password)
    throw new Error("MIKROTIK_SSH_USER and MIKROTIK_SSH_PASSWORD are required");

  const outDir = path.join(
    FLEET_DATA_DIR,
    `graphing-${formatStamp(new Date())}${args.apply ? "-apply" : "-check"}`,
  );
  mkdirSync(outDir, { recursive: true });
  console.log(
    `${args.apply ? "Adding graphing where it's missing on" : "Checking (no changes)"} ${targets.length} devices (RouterOS ${args.ros}), ${args.workers} at a time\n`,
  );
  const stopping = onCtrlC({
    stop: "Finishing the devices in progress, then stopping. (Press Ctrl-C again to quit now.)",
    quit: "Quitting now. Check the devices in progress by hand.",
  });

  const options: FixOptions = {
    apply: args.apply,
    settleSec: Number.isFinite(settleSec) && settleSec >= 0 ? settleSec : DEFAULT_SETTLE_SEC,
    rosVersions,
    minFreeMemoryBytes:
      (Number.isFinite(minFreeMiB) && minFreeMiB >= 0 ? minFreeMiB : DEFAULT_MIN_FREE_MIB) *
      1024 ** 2,
  };
  const halt = args.apply && !args["keep-going"];
  const { results, notStarted, firstFailure } = await runDevices(
    targets,
    { workers: Number.parseInt(args.workers, 10) || 4, haltOnFailure: halt, stopping },
    (target) => {
      const base = `${target.nn ?? "x"}-${fileSafe(target.host)}`;
      return fixDevice(
        target.host,
        target.nn,
        { username, password },
        {
          ...options,
          expectedIdentity: target.identity || undefined,
          saveExport: (when, text) =>
            writeFileAtomic(path.join(outDir, `${base}-graphing-${when}.rsc`), text),
        },
      );
    },
    (result) =>
      console.log(
        `  ${result.outcome.padEnd(14)} NN ${String(result.nn ?? "?").padEnd(5)} ${result.host.padEnd(15)} ${result.identity.padEnd(28)} ${result.version.padEnd(20)} ${result.detail}`,
      ),
  );

  results.sort((a, b) => (a.nn ?? 0) - (b.nn ?? 0) || a.host.localeCompare(b.host));
  writeFileAtomic(
    path.join(outDir, "results.json"),
    `${JSON.stringify({ apply: args.apply, ros: args.ros, notStarted, results }, null, 2)}\n`,
  );
  const quote = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  writeFileAtomic(
    path.join(outDir, "results.csv"),
    `${[
      "outcome,nn,host,identity,version,board,free_memory,interface,resource,added,ospf_before,ospf_after,detail",
      ...results.map((r) =>
        [
          r.outcome,
          r.nn ?? "",
          r.host,
          r.identity,
          r.version,
          r.board,
          r.freeMemory,
          r.states?.interface ?? "",
          r.states?.resource ?? "",
          r.added.join(" "),
          r.ospfBefore.length,
          r.ospfAfter.length,
          r.detail,
        ]
          .map((v) => quote(String(v)))
          .join(","),
      ),
    ].join("\n")}\n`,
  );

  const count = (o: Outcome) => results.filter((r) => r.outcome === o).length;
  console.log(
    `\n  ok ${count("ok")}   ${args.apply ? `added ${count("added")}   reverted ${count("reverted")}` : `needs adding ${count("needs-add")}`}   needs a person ${count("needs-a-person")}   skipped ${count("skipped")}   unreachable ${count("unreachable")}   error ${count("error")}`,
  );
  if (!args.apply && count("needs-add")) {
    const need = results.filter((r) => r.outcome === "needs-add").map((r) => r.host);
    console.log(
      `To add it on these: pnpm fix:graphing --apply --ros ${args.ros} --host ${need.join(",")}`,
    );
  }
  if (halt && firstFailure) console.log(`\n${haltedLine(firstFailure, notStarted)}\n`);
  else if (stopping()) console.log("Stopped (Ctrl-C) before every device was done.");
  console.log(`Wrote ${outDir} (graphing exports before/after each device are kept there)`);
  const exit = runExit(
    {
      reverted: count("reverted"),
      error: count("error"),
      unreachable: count("unreachable"),
      needsAPerson: count("needs-a-person"),
    },
    path.join(outDir, "results.csv"),
  );
  console.log(exit.line);
  process.exitCode = exit.code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    () => process.exit(process.exitCode ?? 0),
    (error) => {
      console.error(error instanceof Error ? (error.stack ?? error.message) : error);
      process.exit(1);
    },
  );
}
