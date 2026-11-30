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
 * Looks at every device in the newest survey inventory (--nn / --host to
 * narrow). Default is a check that changes nothing. With --apply, each device
 * that needs it gets the missing add(s) (see graphing-ssh.ts), then
 * (lib/routeros/fix-runner.ts, as for every fix):
 *   1. the graphing menus are read back: the entries must be there and enabled;
 *   2. a fresh SSH login must work (management still reachable);
 *   3. after --settle seconds (default 60), the device must still have every
 *      non-WDS OSPF neighbour it had in Full before (WDS adjacencies flap on
 *      their own, so they're ignored), and reach the internet (1.1.1.1, else
 *      8.8.8.8) if it did before.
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
 *   pnpm fix:graphing                                  # check every device in the inventory
 *   pnpm fix:graphing --nn 1001,6248                   # check some
 *   pnpm fix:graphing --host 10.69.10.1 --apply        # add on one
 *   pnpm fix:graphing --all --apply --workers 8        # add everywhere it's missing (asks first)
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { writeFileAtomic } from "../../lib/files.ts";
import { failureOutcome, onCtrlC, runDevices } from "../../lib/routeros/cli.ts";
import {
  CONNECT_TIMEOUT_SEC,
  FIX_ARG_OPTIONS,
  type FixResult,
  type FixTarget,
  NO_IDENTITY,
  PRINT_TIMEOUT_SEC,
  applyAndVerify,
  confirmAll,
  finishFixRun,
  fixArgsHelp,
  fixOutDir,
  loadFixTargets,
  loginFromEnv,
  nonWdsNeighbours,
  readDeviceFacts,
  readFixArgs,
  wrongDevice,
} from "../../lib/routeros/fix-runner.ts";
import { fileSafe, looksLikeCommandError, parseSize } from "../../lib/routeros/parse.ts";
import type { SshLogin } from "../../lib/routeros/readonly-ssh.ts";
import {
  type GraphingCommand,
  type GraphingSession,
  UNDO,
  openGraphingSession,
} from "./graphing-ssh.ts";

const DEFAULT_MIN_FREE_MIB = 16;

// ── Assessment (pure) ─────────────────────────────────────────────────────

export type Kind = "interface" | "resource";
export const KINDS: Kind[] = ["interface", "resource"];

const EXPORT: Record<Kind, GraphingCommand> = {
  interface: "interfaceExport",
  resource: "resourceExport",
};
const ADD: Record<Kind, keyof typeof UNDO> = {
  interface: "addInterface",
  resource: "addResource",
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

/** Neighbours that count for the health check: Full, not WDS (lib/routeros/fix-runner.ts). */
export const stableNeighbours = nonWdsNeighbours;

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

export interface DeviceResult extends FixResult {
  outcome: Outcome;
  board: string;
  freeMemory: string;
  states: Record<Kind, KindState> | null;
  added: Kind[];
}

export interface FixOptions {
  apply: boolean;
  /** Seconds to wait after adding before the OSPF and internet checks. */
  settleSec: number;
  /** RouterOS major versions to touch; others are skipped. Empty: any. */
  rosVersions: number[];
  minFreeMemoryBytes: number;
  saveExport?: (when: "before" | "after" | "reverted", text: string) => void;
  /** Tests only. */
  sleep?: (ms: number) => Promise<void>;
}

async function readExports(s: GraphingSession): Promise<Record<Kind, string>> {
  return {
    interface: await s.run(EXPORT.interface, PRINT_TIMEOUT_SEC),
    resource: await s.run(EXPORT.resource, PRINT_TIMEOUT_SEC),
  };
}

const joinExports = (e: Record<Kind, string>) =>
  `# interface
${e.interface.trim()}
# resource
${e.resource.trim()}
`;

/**
 * Check, or with --apply add the missing graphing. The checks after the add,
 * and the undo if one fails, are lib/routeros/fix-runner.ts applyAndVerify's,
 * leaving WDS adjacencies out of the OSPF check (they flap on their own).
 */
export async function fixDevice(
  target: FixTarget,
  login: SshLogin,
  options: FixOptions,
  /** Tests only. */
  port = 22,
): Promise<DeviceResult> {
  const result: DeviceResult = {
    host: target.host,
    nn: target.nn,
    identity: target.identity,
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
  const open = () => openGraphingSession(target.host, login, CONNECT_TIMEOUT_SEC, port);
  let session: GraphingSession | null = null;
  let connected = false;
  try {
    session = await open();
    connected = true;
    const s = session;
    const facts = await readDeviceFacts(s);
    result.version = facts.version;
    result.board = facts.board;
    result.freeMemory = facts.freeMemory;
    if (!facts.version || !facts.board) {
      result.outcome = "skipped";
      result.detail = "not RouterOS (no version / board-name in /system resource print)";
      return result;
    }
    const wrong = wrongDevice(target.identity, facts.identity);
    if (wrong) {
      result.outcome = "skipped";
      result.detail = wrong;
      return result;
    }
    result.identity = facts.identity;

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
    const free = parseSize(facts.freeMemory);
    if (free === null || free < options.minFreeMemoryBytes) {
      result.outcome = "skipped";
      result.detail = `${assessment.detail}; only ${facts.freeMemory || "unknown"} free memory`;
      return result;
    }
    if (!options.apply) return result;
    if (!target.identity) {
      result.outcome = "skipped";
      result.detail = `${assessment.detail}; ${NO_IDENTITY}`;
      return result;
    }

    const change = await applyAndVerify({
      session: s,
      reopen: open,
      settleSec: options.settleSec,
      sleep: options.sleep,
      ospfIds: nonWdsNeighbours,
      steps: {
        apply: async (x) => {
          // RouterOS prints nothing but the new item's id (or nothing) when an add works;
          // anything else is kept for the report.
          const replies: string[] = [];
          for (const kind of assessment.toAdd) {
            const reply = (await x.run(ADD[kind], PRINT_TIMEOUT_SEC)).trim();
            if (reply && !/^\*?[0-9A-F]+$/i.test(reply)) {
              replies.push(`${kind}: ${reply.replace(/\s+/g, " ")}`);
            }
            result.added.push(kind);
          }
          const after = await readExports(x);
          options.saveExport?.("after", joinExports(after));
          const states = assess(after).states;
          const missing = assessment.toAdd.filter((k) => states[k] !== "all");
          return missing.length === 0
            ? []
            : [
                `${missing.join(", ")} graphing not there after the add${replies.length > 0 ? ` (RouterOS said: ${replies.join(" | ")})` : " (RouterOS said nothing)"}`,
              ];
        },
        changed: () => result.added.length > 0,
        // Those menus were empty before, so `remove [find]` takes just what this run added.
        undo: async (x) => {
          for (const kind of result.added) await x.run(UNDO[ADD[kind]], PRINT_TIMEOUT_SEC);
          const reverted = await readExports(x);
          options.saveExport?.("reverted", joinExports(reverted));
          const states = assess(reverted).states;
          return result.added.every((k) => states[k] === "absent");
        },
      },
    });
    result.ospfBefore = change.ospfBefore;
    result.ospfAfter = change.ospfAfter;
    if (change.outcome === "changed") {
      result.outcome = "added";
      result.detail = `added ${result.added.join(", ")}; still has its ${change.ospfBefore.length} non-WDS OSPF neighbours`;
    } else {
      result.outcome = change.outcome;
      result.detail = `${change.problems.join("; ")}: ${change.undo === "undone" ? `removed ${result.added.join(", ")} graphing again` : change.undo}`;
    }
    return result;
  } catch (error) {
    result.outcome = failureOutcome(connected, error);
    result.detail = error instanceof Error ? error.message : String(error);
    return result;
  } finally {
    session?.close();
  }
}

// ── CLI ───────────────────────────────────────────────────────────────────

const DEFAULT_WORKERS = 4;

const HELP = `Check (default) or, with --apply, add the standard /tool graphing interface and
resource entries where those menus are empty. Looks at every device in the inventory.

Options:
${fixArgsHelp(DEFAULT_WORKERS)}
  --ros 6 | 7 | 6,7 | all     RouterOS versions to touch (default 6; checked live on each device)
  --min-free-memory <MiB>     skip devices with less free memory (default ${DEFAULT_MIN_FREE_MIB})`;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      ...FIX_ARG_OPTIONS,
      ros: { type: "string", default: "6" },
      "min-free-memory": { type: "string" },
    },
  });
  if (values.help) {
    console.log(HELP);
    return;
  }
  const args = readFixArgs(values, DEFAULT_WORKERS);
  const rosVersions =
    values.ros === "all" ? [] : values.ros.split(",").map((v) => Number.parseInt(v.trim(), 10));
  if (rosVersions.some((v) => !Number.isFinite(v))) throw new Error("--ros takes 6, 7, 6,7 or all");
  const minFreeMiB = Number.parseFloat(values["min-free-memory"] ?? "");

  // Leave out devices the survey saw on another RouterOS version, so a --ros 7 run doesn't log in
  // to every v6 device just to skip it. Unknown versions are kept; the live check still applies.
  const { inventoryFile, targets } = loadFixTargets(args, (d) => {
    const major = rosMajor(d.rosVersion ?? "");
    return rosVersions.length === 0 || major === null || rosVersions.includes(major);
  });
  if (targets.length === 0) throw new Error(`No devices match in ${inventoryFile}`);
  const login = loginFromEnv();
  if (args.all && args.apply && !(await confirmAll(targets.length)))
    throw new Error("Not confirmed; nothing changed");

  const outDir = fixOutDir("graphing", args.apply);
  console.log(`Inventory: ${inventoryFile}`);
  console.log(
    `${args.apply ? "Adding graphing where it's missing on" : "Checking (no changes)"} ${targets.length} devices (RouterOS ${values.ros}), ${args.workers} at a time\n`,
  );
  const stopping = onCtrlC({
    stop: "Finishing the devices in progress, then stopping. (Press Ctrl-C again to quit now.)",
    quit: "Quitting now. Check the devices in progress by hand.",
  });
  const options: FixOptions = {
    apply: args.apply,
    settleSec: args.settleSec,
    rosVersions,
    minFreeMemoryBytes:
      (Number.isFinite(minFreeMiB) && minFreeMiB >= 0 ? minFreeMiB : DEFAULT_MIN_FREE_MIB) *
      1024 ** 2,
  };
  const run = await runDevices(
    targets,
    { workers: args.workers, haltOnFailure: args.apply && !args.keepGoing, stopping },
    (target) => {
      const base = `${target.nn ?? "x"}-${fileSafe(target.host)}`;
      return fixDevice(target, login, {
        ...options,
        saveExport: (when, text) =>
          writeFileAtomic(path.join(outDir, `${base}-graphing-${when}.rsc`), text),
      });
    },
    (r) =>
      console.log(
        `  ${r.outcome.padEnd(14)} NN ${String(r.nn ?? "?").padEnd(5)} ${r.host.padEnd(15)} ${r.identity.padEnd(28)} ${r.version.padEnd(20)} ${r.detail}`,
      ),
  );
  process.exitCode = finishFixRun({
    outDir,
    meta: { inventory: inventoryFile, ros: values.ros },
    args,
    ...run,
    stoppedByCtrlC: stopping(),
    extraColumns: [
      ["board", (r) => r.board],
      ["free_memory", (r) => r.freeMemory],
      ["interface", (r) => r.states?.interface ?? ""],
      ["resource", (r) => r.states?.resource ?? ""],
      ["added", (r) => r.added.join(" ")],
    ],
    outcomes: [
      "ok",
      "needs-add",
      "added",
      "reverted",
      "needs-a-person",
      "skipped",
      "unreachable",
      "error",
    ],
    needs: { outcome: "needs-add", command: `pnpm fix:graphing --ros ${values.ros}` },
    kept: "graphing exports before/after each device",
  });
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
