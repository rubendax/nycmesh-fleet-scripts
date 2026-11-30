/**
 * What every fleet fix tool (fixes/) shares, so they all behave the same way.
 * A fix supplies only what's particular to it: how to read and judge its bit
 * of config, the change, the undo, and how to tell either worked. Everything
 * around that is here, once:
 *
 * Device side
 * - HEALTH_COMMANDS: the read-only commands every fix's *-ssh.ts must hold,
 *   word for word (fix-contract.test.ts checks), so the checks below can run.
 * - readDeviceFacts: identity (from the export, which is exact), version,
 *   board, free memory.
 * - applyAndVerify: the safety sequence around a change. Baseline (OSPF
 *   neighbours in Full, internet), the change and its read-back, a fresh SSH
 *   login, then after settleSec the same OSPF neighbours and internet (1.1.1.1,
 *   else 8.8.8.8) if it had it. Any problem, or an error part way, undoes the
 *   change and reads the undo back.
 *
 * Command line
 * - The same flags everywhere: --nn, --host, --all, --apply, --keep-going,
 *   --settle, --workers, --inventory.
 * - Targets come from the newest full survey's inventory (lib/inventory.ts),
 *   with the identity the survey saw. With --apply, a device is only changed
 *   if it answers with that identity, so a host the inventory doesn't know is
 *   checked but never changed.
 * - --apply needs --nn / --host, or --all plus typing the number of devices
 *   at a prompt: a whole-fleet change is never one keystroke away.
 * - With --apply the run stops at the first reverted / error device
 *   (cli.ts runDevices; --keep-going to carry on).
 * - Results go to data/<tool>-<stamp>-<check|apply>/ (results.json,
 *   results.csv, and whatever exports the tool saves), with one closing
 *   summary and exit code (cli.ts runExit).
 *
 * Nothing here opens a connection or knows a command beyond HEALTH_COMMANDS:
 * each tool's *-ssh.ts opens the session and holds its fixed command list.
 */

import { mkdirSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";

import { FLEET_DATA_DIR } from "../data-dir.ts";
import { formatStamp, writeFileAtomic } from "../files.ts";
import { warnIfStale } from "../freshness.ts";
import { type InventoryDevice, loadInventory } from "../inventory.ts";
import { haltedLine, runExit } from "./cli.ts";
import { parseKeyValuePrint, parseOspfFull, parsePing, parseTerse } from "./parse.ts";
import type { SshLogin } from "./readonly-ssh.ts";

export const CONNECT_TIMEOUT_SEC = 20;
export const PRINT_TIMEOUT_SEC = 30;
export const PING_TIMEOUT_SEC = 20;
/** Longer than OSPF's 40 s dead interval, so a lost adjacency has shown by then. */
export const DEFAULT_SETTLE_SEC = 60;

// ── Device side ───────────────────────────────────────────────────────────

/** Read-only commands every fix's *-ssh.ts holds, exactly as written here. */
export const HEALTH_COMMANDS = {
  identity: "/system identity print",
  /** Exact identity: some RouterOS 7 releases (7.24.4) print it in a form parseKeyValuePrint misreads. */
  identityExport: "/system identity export terse",
  resource: "/system resource print",
  ospfNeighbors: "/routing ospf neighbor print terse",
  ping: "/ping 1.1.1.1 count=3",
  pingFallback: "/ping 8.8.8.8 count=3",
} as const;

export type HealthCommand = keyof typeof HEALTH_COMMANDS;

/** A fix's session, as far as this module uses it. */
export interface FixSession {
  run(command: HealthCommand, timeoutSec: number): Promise<string>;
  close(): void;
}

export interface DeviceFacts {
  identity: string;
  version: string;
  board: string;
  freeMemory: string;
}

/** The name in `/system identity export terse`; null if it isn't there. */
export function exportedIdentity(raw: string): string | null {
  const match = /^\/system identity set name=("(?:[^"\\]|\\.)*"|\S+)/m.exec(raw);
  return match ? match[1].replace(/^"|"$/g, "") : null;
}

export async function readDeviceFacts(s: FixSession): Promise<DeviceFacts> {
  const identity =
    exportedIdentity(await s.run("identityExport", PRINT_TIMEOUT_SEC)) ??
    parseKeyValuePrint(await s.run("identity", PRINT_TIMEOUT_SEC)).name ??
    "";
  const resource = parseKeyValuePrint(await s.run("resource", PRINT_TIMEOUT_SEC));
  return {
    identity,
    version: resource.version ?? "",
    board: resource["board-name"] ?? "",
    freeMemory: resource["free-memory"] ?? "",
  };
}

/** Why not to touch this device: a different identity answers. Null when it's the one. */
export function wrongDevice(expected: string, identity: string): string | null {
  if (!expected || identity === expected) return null;
  return `${identity || "a device with no identity"} answers, not ${expected}`;
}

/** Said instead of changing a device the inventory has no identity for. */
export const NO_IDENTITY =
  "not changed: no identity in the inventory to confirm it's the right device (re-survey it)";

/** Router IDs of the OSPF neighbours that count for the health check. */
export type OspfIds = (raw: string) => string[];

/** Every neighbour in Full. */
export const fullNeighbours: OspfIds = (raw) => parseOspfFull(raw).map((n) => n.id);

/**
 * Neighbours in Full, leaving out WDS adjacencies (on a wds interface, or at a
 * 10.68 address): they come and go on their own, so losing one says nothing
 * about a change that doesn't touch WDS. A router that's also a neighbour
 * over mesh still counts through that adjacency.
 */
export const nonWdsNeighbours: OspfIds = (raw) => {
  const ids = parseTerse(raw)
    .filter((n) => /^full$/i.test(n.fields.state ?? ""))
    .filter((n) => !/^wds/i.test(n.fields.interface ?? ""))
    .filter((n) => !(n.fields.address ?? "").startsWith("10.68."))
    .map((n) => n.fields["router-id"] ?? n.fields.address ?? "")
    .filter(Boolean);
  return [...new Set(ids)].sort();
};

const pingOk = (raw: string) => (parsePing(raw)?.received ?? 0) > 0;

/** Pings 1.1.1.1, then 8.8.8.8 if nothing came back. */
export async function reachesInternet(s: FixSession): Promise<boolean> {
  return (
    pingOk(await s.run("ping", PING_TIMEOUT_SEC)) ||
    pingOk(await s.run("pingFallback", PING_TIMEOUT_SEC))
  );
}

/** A fix's change, for applyAndVerify. */
export interface ChangeSteps<S> {
  /**
   * Make the change and read it back. Returns what's wrong with the read-back
   * ([] when it's right). May throw. Keep track of what was sent, for undo.
   */
  apply(s: S): Promise<string[]>;
  /** Whether apply changed anything, i.e. there's something to undo. */
  changed(): boolean;
  /** Undo exactly what apply did and read it back: true when it's gone. */
  undo(s: S): Promise<boolean>;
}

export interface VerifiedChange {
  /** "changed": healthy afterwards. "reverted": undone. "error": not changed, or the undo didn't take. */
  outcome: "changed" | "reverted" | "error";
  /** What went wrong, for the report; [] when "changed". */
  problems: string[];
  /** What happened about it: "undone", "nothing changed", or "look at it by hand". */
  undo: string;
  ospfBefore: string[];
  ospfAfter: string[];
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Baseline, change, read-back, fresh login, settle, OSPF and internet; undo on
 * any problem. `session` stays the caller's to close; a session opened here is
 * closed here.
 */
export async function applyAndVerify<S extends FixSession>(params: {
  session: S;
  /** A fresh login to the same device. */
  reopen: () => Promise<S>;
  settleSec: number;
  steps: ChangeSteps<S>;
  ospfIds?: OspfIds;
  sleep?: (ms: number) => Promise<void>;
}): Promise<VerifiedChange> {
  const { session: s, steps } = params;
  const ospfIds = params.ospfIds ?? fullNeighbours;
  const sleep = params.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const ospfBefore = ospfIds(await s.run("ospfNeighbors", PRINT_TIMEOUT_SEC));
  const internetBefore = await reachesInternet(s);
  const result: VerifiedChange = {
    outcome: "changed",
    problems: [],
    undo: "",
    ospfBefore,
    ospfAfter: [],
  };
  const opened: S[] = [];
  try {
    try {
      result.problems.push(...(await steps.apply(s)));
      if (!steps.changed()) {
        result.outcome = "error";
        if (result.problems.length === 0) result.problems.push("the change didn't take");
        result.undo = "nothing changed; look at it by hand";
        return result;
      }

      // Management: a fresh login.
      let live: S = s;
      if (result.problems.length === 0) {
        try {
          const check = await params.reopen();
          opened.push(check);
          await check.run("identity", PRINT_TIMEOUT_SEC);
          live = check;
        } catch (error) {
          result.problems.push(`a fresh SSH login failed (${message(error)})`);
        }
      }

      // Routing and internet, once OSPF has had time to notice anything.
      if (result.problems.length === 0) {
        await sleep(params.settleSec * 1000);
        result.ospfAfter = ospfIds(await live.run("ospfNeighbors", PRINT_TIMEOUT_SEC));
        const lost = ospfBefore.filter((id) => !result.ospfAfter.includes(id));
        if (lost.length > 0) result.problems.push(`lost OSPF neighbours ${lost.join(", ")}`);
        if (internetBefore && !(await reachesInternet(live)))
          result.problems.push("pings to 1.1.1.1 and 8.8.8.8 stopped answering");
      }
    } catch (error) {
      result.problems.push(message(error));
      if (!steps.changed()) {
        result.outcome = "error";
        result.undo = "nothing changed; look at it by hand";
        return result;
      }
    }
    if (result.problems.length === 0) return result;

    // Undo, on the newest session; if that one has died, on a fresh one.
    let undone = false;
    let undoError = "";
    for (const pick of [() => opened.at(-1) ?? s, params.reopen]) {
      try {
        const via = await pick();
        if (!opened.includes(via) && via !== s) opened.push(via);
        undone = await steps.undo(via);
        undoError = "";
        break;
      } catch (error) {
        undoError = message(error);
      }
    }
    result.outcome = undone ? "reverted" : "error";
    result.undo = undone
      ? "undone"
      : `the undo didn't take${undoError ? ` (${undoError})` : ""}; look at it by hand`;
    return result;
  } finally {
    for (const extra of opened) extra.close();
  }
}

// ── Command line ──────────────────────────────────────────────────────────

/** parseArgs options every fix takes. Add the tool's own on top. */
export const FIX_ARG_OPTIONS = {
  nn: { type: "string" },
  host: { type: "string" },
  all: { type: "boolean", default: false },
  apply: { type: "boolean", default: false },
  "keep-going": { type: "boolean", default: false },
  settle: { type: "string" },
  workers: { type: "string" },
  inventory: { type: "string" },
  help: { type: "boolean", short: "h", default: false },
} as const;

export interface FixArgs {
  nns: number[];
  hosts: string[];
  all: boolean;
  apply: boolean;
  keepGoing: boolean;
  settleSec: number;
  workers: number;
  inventory?: string;
}

/** --help lines for FIX_ARG_OPTIONS. */
export function fixArgsHelp(defaultWorkers: number): string {
  return `  --nn 527,648  --host 10.69.5.27   only these devices
  --all                 with --apply: every device the tool looks at (asks you to type how many first)
  --apply               make the change where it's needed (default: check only, changes nothing)
  --keep-going          with --apply, carry on after a device is reverted or errors (default: stop)
  --settle <seconds>    after a change, wait this long before checking OSPF and internet (default ${DEFAULT_SETTLE_SEC})
  --workers <n>         devices at a time (default ${defaultWorkers})
  --inventory <file>    survey inventory.json or run directory (default: the newest full survey in data/)`;
}

const commaList = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

export function readFixArgs(
  values: {
    nn?: string;
    host?: string;
    all?: boolean;
    apply?: boolean;
    "keep-going"?: boolean;
    settle?: string;
    workers?: string;
    inventory?: string;
  },
  defaultWorkers: number,
): FixArgs {
  const whole = (raw: string | undefined, what: string, fallback: number, min: number) => {
    if (raw === undefined) return fallback;
    if (!/^\d+$/.test(raw.trim()) || Number(raw) < min)
      throw new Error(`${what} takes a whole number${min > 0 ? ` from ${min}` : ""}: ${raw}`);
    return Number(raw);
  };
  const nns = commaList(values.nn).map((v) => {
    if (!/^[1-9]\d*$/.test(v)) throw new Error(`--nn: "${v}" isn't an NN`);
    return Number(v);
  });
  const hosts = commaList(values.host);
  const all = Boolean(values.all);
  if (all && (nns.length > 0 || hosts.length > 0))
    throw new Error("--all means every device; leave out --nn and --host");
  return {
    nns,
    hosts,
    all,
    apply: Boolean(values.apply),
    keepGoing: Boolean(values["keep-going"]),
    settleSec: whole(values.settle, "--settle", DEFAULT_SETTLE_SEC, 0),
    workers: whole(values.workers, "--workers", defaultWorkers, 1),
    inventory: values.inventory,
  };
}

/** A device a fix looks at: where to reach it, and what the survey saw there. */
export interface FixTarget {
  nn: number | null;
  host: string;
  /** "" when the survey didn't read one: such a device is checked, never changed. */
  identity: string;
  /** RouterOS version the survey saw; "" if it didn't reach the device. */
  rosVersion: string;
}

/**
 * The devices to look at: the inventory's (once per address) that the tool
 * wants (`wanted`), narrowed by --nn / --host. A --host the inventory doesn't
 * have is looked at too, with no identity, so it's checked but never changed.
 * With --apply, refuses to go fleet-wide without --all.
 */
export function selectFixTargets(
  devices: InventoryDevice[],
  args: FixArgs,
  wanted: (d: InventoryDevice) => boolean = () => true,
): FixTarget[] {
  const narrowed = args.nns.length > 0 || args.hosts.length > 0;
  const seen = new Set<string>();
  const targets: FixTarget[] = devices
    .filter((d) => !seen.has(d.host) && Boolean(seen.add(d.host)))
    .filter(wanted)
    .filter((d) => !narrowed || args.nns.includes(d.nn as number) || args.hosts.includes(d.host))
    .map((d) => ({
      nn: d.nn,
      host: d.host,
      identity: d.identity ?? "",
      rosVersion: d.rosVersion ?? "",
    }));
  for (const host of args.hosts) {
    if (!seen.has(host)) targets.push({ nn: null, host, identity: "", rosVersion: "" });
  }
  if (args.apply && !narrowed && !args.all) {
    throw new Error(
      `--apply without --nn or --host would change every device this tool looks at (${targets.length}). Check them first (leave out --apply), then narrow it with --nn / --host, or pass --all to do every one.`,
    );
  }
  return targets.sort((a, b) => (a.nn ?? 0) - (b.nn ?? 0) || a.host.localeCompare(b.host));
}

/**
 * --all --apply: the person types the number of devices to go ahead. Without
 * a terminal there's nobody to ask, so no.
 */
export async function confirmAll(
  count: number,
  ask: ((question: string) => Promise<string>) | null = askAtTerminal,
): Promise<boolean> {
  const question = `--all --apply: about to check ${count} devices and change every one that needs it. Type ${count} to go ahead: `;
  if (!ask) return false;
  return (await ask(question)).trim() === String(count);
}

async function askAtTerminal(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    console.log(`${question}\n(no terminal to answer at: not going ahead)`);
    return "";
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/** The fleet login from .env (or the environment). */
export function loginFromEnv(): SshLogin {
  try {
    process.loadEnvFile(".env");
  } catch {
    // No .env; rely on the shell environment.
  }
  const username = process.env.MIKROTIK_SSH_USER;
  const password = process.env.MIKROTIK_SSH_PASSWORD;
  if (!username || !password)
    throw new Error("MIKROTIK_SSH_USER and MIKROTIK_SSH_PASSWORD are required");
  return { username, password };
}

/** The inventory and the targets in it, per the common flags. */
export function loadFixTargets(
  args: FixArgs,
  wanted?: (d: InventoryDevice) => boolean,
): { inventoryFile: string; targets: FixTarget[] } {
  const inventory = loadInventory(args.inventory, FLEET_DATA_DIR);
  warnIfStale("the survey", inventory.file, "re-run pnpm survey:fleet");
  return {
    inventoryFile: inventory.file,
    targets: selectFixTargets(inventory.devices, args, wanted),
  };
}

/** data/<tool>-<stamp>-<check|apply>/, created. */
export function fixOutDir(tool: string, apply: boolean): string {
  const dir = path.join(
    FLEET_DATA_DIR,
    `${tool}-${formatStamp(new Date())}-${apply ? "apply" : "check"}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** What every fix's per-device result has; tools add their own fields. */
export interface FixResult {
  nn: number | null;
  host: string;
  identity: string;
  version: string;
  outcome: string;
  detail: string;
  ospfBefore: string[];
  ospfAfter: string[];
}

export type Column<R> = [string, (r: R) => unknown];

const BASE_COLUMNS: Column<FixResult>[] = [
  ["outcome", (r) => r.outcome],
  ["nn", (r) => r.nn ?? ""],
  ["host", (r) => r.host],
  ["identity", (r) => r.identity],
  ["version", (r) => r.version],
  ["ospf_before", (r) => r.ospfBefore.length],
  ["ospf_after", (r) => r.ospfAfter.length],
];

export function resultsCsv<R extends FixResult>(results: R[], extra: Column<R>[]): string {
  const columns = [
    ...(BASE_COLUMNS as Column<R>[]),
    ...extra,
    ["detail", (r: R) => r.detail] as Column<R>,
  ];
  const quote = (v: unknown) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return `${[
    columns.map(([name]) => name).join(","),
    ...results.map((r) => columns.map(([, get]) => quote(get(r))).join(",")),
  ].join("\n")}\n`;
}

/**
 * Writes results.json and results.csv, prints the counts, why the run
 * stopped, and the exit line. Returns the exit code.
 */
export function finishFixRun<R extends FixResult>(params: {
  outDir: string;
  /** Extra fields for results.json (the inventory, the tool's options). */
  meta: Record<string, unknown>;
  args: FixArgs;
  results: R[];
  notStarted: number;
  firstFailure: R | null;
  stoppedByCtrlC: boolean;
  extraColumns: Column<R>[];
  /** Outcomes in the order to count them. */
  outcomes: string[];
  /** Check-mode outcome meaning "would change", and the command to apply it there. */
  needs?: { outcome: string; command: string };
  /** What's kept in outDir besides the results, e.g. "firewall exports before/after each device". */
  kept: string;
}): number {
  const { outDir, results, args } = params;
  results.sort((a, b) => (a.nn ?? 0) - (b.nn ?? 0) || a.host.localeCompare(b.host));
  writeFileAtomic(
    path.join(outDir, "results.json"),
    `${JSON.stringify({ ...params.meta, apply: args.apply, notStarted: params.notStarted, results }, null, 2)}\n`,
  );
  const csv = path.join(outDir, "results.csv");
  writeFileAtomic(csv, resultsCsv(results, params.extraColumns));

  const count = (o: string) => results.filter((r) => r.outcome === o).length;
  console.log(`\n  ${params.outcomes.map((o) => `${o} ${count(o)}`).join("   ")}`);
  if (!args.apply && params.needs && count(params.needs.outcome) > 0) {
    const hosts = results.filter((r) => r.outcome === params.needs?.outcome).map((r) => r.host);
    console.log(`To do it on these: ${params.needs.command} --apply --host ${hosts.join(",")}`);
  }
  if (params.firstFailure && args.apply && !args.keepGoing)
    console.log(`\n${haltedLine(params.firstFailure, params.notStarted)}\n`);
  else if (params.stoppedByCtrlC) console.log("Stopped (Ctrl-C) before every device was done.");
  console.log(`Wrote ${outDir} (${params.kept} are kept there)`);
  const exit = runExit(
    {
      reverted: count("reverted"),
      error: count("error"),
      unreachable: count("unreachable"),
      needsAPerson: count("needs-a-person"),
    },
    csv,
  );
  console.log(exit.line);
  return exit.code;
}
