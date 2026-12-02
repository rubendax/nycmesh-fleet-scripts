/**
 * Upgrade runner (see the runbook in upgrade/README.md): reboots
 * staged v6 and v7 devices wave by wave, in the plan's order, and stops at the
 * first device that doesn't come back healthy. Each device's target comes from
 * its version and the plan's policy (v6.target or v7.target).
 *
 * Per wave:
 * 1. Preflight, in parallel: the device is who the plan says, still needs the
 *    upgrade, and has exactly our package staged (right size) and no other,
 *    plus the matching separate packages (e.g. gps) for the extra packages
 *    it has enabled, when the stager staged them.
 *    Save its config export locally (and a binary backup with
 *    --binary-backup). Record a baseline: OSPF neighbours in Full, running
 *    (non-dynamic, non-wireless) interfaces, wireless registrations.
 *    Devices that fail preflight are left out of the wave, not rebooted. If
 *    more than --max-preflight-failed of the wave fails, the run stops: that
 *    looks like a network problem, not a device problem.
 * 2. Reboot every device that passed, at once (the planner made sure their
 *    outages don't overlap).
 * 3. Wait for each to come back (its uptime has restarted) on the target
 *    version, then for its *stable* baseline to return (--stable-min, default
 *    60: up at least that long before the reboot): those OSPF neighbours in
 *    Full, the same interfaces running, and at least --wireless-ratio of
 *    those wireless peers, by MAC address. Only other mesh radios count
 *    (radio name, or an AP/station-bridge link): members' phones and gadgets,
 *    WDS registrations (their OSPF adjacency is checked instead) and whether a
 *    wireless interface counts as running (an AP only does with a client
 *    connected) are left out: at night they'd fail healthy devices.
 *    A device whose management address comes from DHCP (dynamic in
 *    `/ip address`; never a static router address) can come back at
 *    another address (an SXT bridging a member's router and the hub gets a
 *    lease from whichever answers first). If it isn't answering a while after
 *    the reboot, the runner asks the MikroTiks it saw before (its AP, the
 *    node's router, the plan's `via`) for it in their neighbour tables,
 *    confirms it answers at the new address under its name, and checks it
 *    there. A move is a warning (records need updating), not a failure. Later
 *    runs, and pnpm check:fleet-upgrade, look for it at the new address.
 *    A device that couldn't be reached to send the reboot isn't a failure:
 *    it's left on its old version and the next run picks it up.
 *    Separate packages that were staged alongside (gps) must come back
 *    enabled on the target version; if not, that's a warning, not a failure:
 *    the device itself is fine, and the package can be put back later.
 *    Internet: in preflight, ping 1.1.1.1 (else 8.8.8.8) from the device and,
 *    for a bridged device (a member SXT), from the node's router it serves:
 *    the member's traffic goes through that router. After settling, every
 *    path that worked before must work again (--internet-timeout, default
 *    180 s), or the device fails. A path that didn't work before is noted,
 *    not required.
 * 4. If any device fails, stop: no further waves. A person looks first.
 *
 * Without --reboot it's a dry run: preflight and baselines only, nothing
 * changed (no binary backup either). --reboot only starts waves inside
 * --window (default 03:00-06:00, local time) unless --ignore-window. With
 * --wait-for-window, a run started before the window waits for it to open
 * (only before the first wave, and for at most 12 hours).
 * Attended waves ask first (--confirm asks for every wave), showing why the
 * device needs a person, what goes down with it and what preflight saw: y
 * reboots, s skips it (it stays on its old version; the next run asks
 * again), anything else stops the run. Without a terminal, it stops.
 * --reboot refuses to run unless FLEET_MGMT_NN matches the NN the plan was
 * made for (the plan's attended devices depend on where the runner is).
 * --reboot also refuses to reboot automatic or attended devices until every
 * canary in the plan has a completed "upgraded" result from an earlier
 * --reboot run; --canary-override WHY proceeds anyway.
 * Ctrl-C: the wave being rebooted is finished and checked, then the run stops;
 * pressed during a wave's preflight, that wave isn't rebooted.
 *
 * Usage (from the repo root, with .env present):
 *   pnpm upgrade:fleet --phase canary                     # dry run
 *   pnpm upgrade:fleet --phase canary --reboot
 *   pnpm upgrade:fleet --phase automatic --reboot
 *   pnpm upgrade:fleet --phase attended --reboot          # asks before each device
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { FLEET_DATA_DIR } from "../lib/data-dir.ts";
import { formatStamp, writeFileAtomic } from "../lib/files.ts";
import { warnIfStale } from "../lib/freshness.ts";
import { onCtrlC } from "../lib/routeros/cli.ts";
import { HostKeyError } from "../lib/routeros/known-hosts.ts";
import {
  type OspfNeighbor,
  looksLikeCommandError,
  parseKeyValuePrint,
  parseOspfFull,
  parsePing,
  parseTerse,
  parseUptime,
} from "../lib/routeros/parse.ts";
import type { SshLogin } from "../lib/routeros/readonly-ssh.ts";
import { judgeUpdate, parseUpdateState, updateStateProblem } from "./pending-update.ts";
import { type Selection, newestPlan, selectDevices } from "./plan.ts";
import { checkRunnerLocation } from "./planner-config.ts";
import {
  type LocalPackage,
  extraPackageNames,
  extraPackagesFor,
  loadPackages,
  mainPackage,
  parseChecksums,
  verifyPackages,
} from "./stage-packages.ts";
import { type UpgradeSession, openUpgradeSession } from "./upgrade-ssh.ts";
import {
  type VersionPolicy,
  parseRosVersion,
  planVersionPolicy,
  upgradeNeed,
  upgradeTarget,
} from "./versions.ts";
import type { PlannedDevice, UpgradePlan } from "./wave-planner.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_FLEET_DATA = FLEET_DATA_DIR;
const DEFAULT_PACKAGES_DIR = path.join(HERE, "routeros-binaries");
const PRINT_TIMEOUT_SEC = 25;
const EXPORT_TIMEOUT_SEC = 120;
const PING_TIMEOUT_SEC = 20;

// ── Parsing (pure) ────────────────────────────────────────────────────────

/**
 * Names of running interfaces, leaving out dynamic ones (WDS links come and
 * go) and wireless ones: an AP interface only counts as running while a
 * client is connected. Wireless links are checked by their peers instead.
 */
export function parseRunningStatic(raw: string): string[] {
  return parseTerse(raw)
    .filter((i) => i.flags.includes("R") && !i.flags.includes("D") && !i.flags.includes("X"))
    .filter((i) => i.fields.type !== "wlan")
    .map((i) => i.fields.name)
    .filter(Boolean)
    .sort();
}

export interface WirelessPeer {
  mac: string;
  interface: string;
  uptimeSec: number | null;
  wds: boolean;
  /**
   * Another mesh radio, not a member's phone or gadget: it sends a radio name
   * (MikroTik peers do), or the link is to an AP (we're the station) or
   * station-bridge (it's a station bridging to us). Only these are waited for.
   */
  meshRadio: boolean;
}

/**
 * `print stats terse` wraps each record over several lines, the rest indented
 * by three or more spaces: join them back into one line per record. Record
 * lines start with the index, right-aligned in at most three characters.
 */
export function joinWrapped(raw: string): string {
  const records: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (/^\s{0,2}\d+\s/.test(line)) records.push(line.trimEnd());
    else if (line.trim() && records.length) records[records.length - 1] += ` ${line.trim()}`;
  }
  return records.join("\n");
}

/** Wireless registrations; null when the device has no wireless menu (e.g. 60 GHz only). */
export function parseRegistrations(raw: string): WirelessPeer[] | null {
  if (looksLikeCommandError(raw)) return null;
  return parseTerse(joinWrapped(raw))
    .map((r) => ({
      mac: (r.fields["mac-address"] ?? "").toUpperCase(),
      interface: r.fields.interface ?? "",
      uptimeSec: parseUptime(r.fields.uptime),
      wds: r.fields.wds === "yes",
      meshRadio:
        Boolean(r.fields["radio-name"]) || r.fields.ap === "yes" || r.fields.bridge === "yes",
    }))
    .filter((r) => r.mac);
}

export interface Neighbor {
  identity: string;
  /** IPv4 address it announces. */
  address: string;
  platform: string;
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * `/ip neighbor print terse`, entries with an IPv4 address. RouterOS 6 leaves
 * values with spaces unquoted (`version=6.49.23 (stable)`), so only
 * single-word fields are relied on.
 */
export function parseNeighbors(raw: string): Neighbor[] {
  if (looksLikeCommandError(raw)) return [];
  return parseTerse(raw)
    .map((n) => ({
      identity: n.fields.identity ?? "",
      address: n.fields.address4 ?? n.fields.address ?? "",
      platform: n.fields.platform ?? "",
    }))
    .filter((n) => n.identity && IPV4.test(n.address));
}

/** `/ip address print terse` → address (without prefix length) and whether it's dynamic (DHCP). */
export function parseAddresses(raw: string): { ip: string; dynamic: boolean }[] {
  if (looksLikeCommandError(raw)) return [];
  return parseTerse(raw)
    .filter((a) => !a.flags.includes("X") && a.fields.address)
    .map((a) => ({ ip: a.fields.address.split("/")[0], dynamic: a.flags.includes("D") }));
}

/** One internet test: from the device itself, or from the node's router for a bridged device. */
export interface InternetCheck {
  /** "device", or "node router" for the router a bridged device (member SXT) serves. */
  from: "device" | "node router";
  host: string;
  /** Before the reboot: only paths that worked then must work after. */
  before: boolean;
  beforeDetail: string;
  after?: boolean;
  afterDetail?: string;
}

/** The most devices asked where a device went. */
export const MAX_FINDERS = 6;

/**
 * Who to ask where a device went if it comes back at another address: the
 * plan's `via` (what it was found through), then the MikroTiks it sees itself
 * (its AP, the node's router). They see it again by MNDP once it's back.
 */
export function findersFor(
  via: string | null | undefined,
  neighbors: Neighbor[],
  self: string,
): string[] {
  const candidates = [
    via ?? "",
    ...neighbors.filter((n) => /mikrotik/i.test(n.platform)).map((n) => n.address),
  ];
  return [...new Set(candidates.filter((a) => IPV4.test(a) && a !== self))].slice(0, MAX_FINDERS);
}

export interface Snapshot {
  identity: string;
  version: string;
  arch: string;
  uptimeSec: number | null;
  ospf: OspfNeighbor[];
  running: string[];
  registrations: WirelessPeer[] | null;
}

/** The parts of a baseline that must come back: up at least `stableSec` before the reboot. */
export function stableBaseline(baseline: Snapshot, stableSec: number) {
  const stable = (sec: number | null) => sec !== null && sec >= stableSec;
  return {
    ospf: baseline.ospf.filter((n) => stable(n.adjacencySec)).map((n) => n.id),
    peers: (baseline.registrations ?? [])
      .filter((r) => !r.wds && r.meshRadio && stable(r.uptimeSec))
      .map((r) => r.mac),
  };
}

/** What's missing compared with the stable baseline; empty when healthy. */
export function missingFromBaseline(
  baseline: Snapshot,
  now: Snapshot,
  wirelessRatio: number,
  stableSec: number,
): string[] {
  const missing: string[] = [];
  const want = stableBaseline(baseline, stableSec);
  const ospf = want.ospf.filter((id) => !now.ospf.some((n) => n.id === id));
  if (ospf.length) missing.push(`OSPF neighbours not Full: ${ospf.join(", ")}`);
  const running = baseline.running.filter((name) => !now.running.includes(name));
  if (running.length) missing.push(`interfaces not running: ${running.join(", ")}`);
  if (want.peers.length) {
    const needed = Math.floor(want.peers.length * wirelessRatio);
    const back = want.peers.filter((mac) => now.registrations?.some((r) => r.mac === mac));
    if (back.length < needed) {
      const gone = want.peers.filter((mac) => !back.includes(mac));
      missing.push(
        `stable wireless peers back ${back.length}, want ${needed} of ${want.peers.length} (missing ${gone.join(", ")})`,
      );
    }
  }
  return missing;
}

/** One line for the log: what the health check will wait for. */
export function describeBaseline(baseline: Snapshot, stableSec: number): string {
  const want = stableBaseline(baseline, stableSec);
  const regs = baseline.registrations;
  const clients = (regs ?? []).filter((r) => !r.wds && !r.meshRadio).length;
  return `baseline: OSPF ${want.ospf.length}/${baseline.ospf.length} stable, wireless peers ${want.peers.length}/${regs?.length ?? 0} stable${clients ? ` (${clients} client${clients === 1 ? "" : "s"} ignored)` : ""}`;
}

/** "03:00-06:00" → whether `date` (local time) is inside; windows can cross midnight. */
export function inWindow(window: string, date: Date): boolean {
  const match = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(window.trim());
  if (!match) throw new Error(`Bad --window ${window}; use HH:MM-HH:MM`);
  const start = Number(match[1]) * 60 + Number(match[2]);
  const end = Number(match[3]) * 60 + Number(match[4]);
  const now = date.getHours() * 60 + date.getMinutes();
  return start <= end ? now >= start && now < end : now >= start || now < end;
}

/** Minutes from `date` until the window next opens; 0 when inside it. */
export function minutesUntilWindow(window: string, date: Date): number {
  if (inWindow(window, date)) return 0;
  const [, h, m] = /^(\d{1,2}):(\d{2})/.exec(window.trim()) as RegExpExecArray;
  const start = Number(h) * 60 + Number(m);
  const now = date.getHours() * 60 + date.getMinutes();
  return (start - now + 24 * 60) % (24 * 60);
}

/** The longest --wait-for-window will wait. */
export const MAX_WAIT_MINUTES = 12 * 60;

// ── Per device ────────────────────────────────────────────────────────────

export type DeviceState =
  | "preflight-failed"
  | "already-upgraded"
  | "ready"
  | "dry-run-ok"
  | "upgraded"
  /** Couldn't be reached to send the reboot: still on its old version. Not a failure. */
  | "not-rebooted"
  /** A person answered "skip" at the prompt: still on its old version; the next run asks again. */
  | "skipped"
  /**
   * RouterOS's own updater has a release downloaded, which installs on the next
   * reboot and can't be unstaged: left alone, not rebooted. Not a failure.
   */
  | "update-pending"
  | "failed";

export interface DeviceRun {
  /** The plan's address. */
  host: string;
  /**
   * Where the device answers now, when that's not `host`: its management
   * address comes from DHCP and a different server answered after a reboot
   * (an SXT bridging a member's router and the hub sees both).
   */
  address?: string;
  /** Devices to ask where it went (findersFor). */
  finders?: string[];
  /**
   * Its management address is a DHCP lease (dynamic). Only then is it looked
   * for elsewhere: a static router that's slow to be reachable at its 10.69
   * address is waited for, not "found" at its 10.68 WDS address (wave 4–6,
   * 2026-11-08).
   */
  dhcp?: boolean;
  /** Internet before and after the reboot: the device, and for a bridged device its node's router. */
  internet?: InternetCheck[];
  nn: number | null;
  identity: string;
  wave: number | null;
  /** What preflight decided to install on it (the v6 or v7 target for its version). */
  targetVersion?: string;
  state: DeviceState;
  problems: string[];
  notes: string[];
  baseline?: Snapshot;
  after?: Snapshot;
  /** Separate packages staged alongside, to check after the reboot (e.g. "gps"). */
  keeps?: string[];
  /**
   * The release was downloaded by RouterOS's own updater, not uploaded by stage:fleet-upgrade;
   * `targetVersion` is then that release.
   */
  stagedByUpdater?: boolean;
  /** Also fine after the reboot: our own target, staged next to the updater's download. */
  alsoAccept?: string;
  /**
   * Healthy, but someone should look: a kept package that didn't come back
   * enabled, or a management address that moved.
   */
  warnings?: string[];
  rebootAt?: string;
  backAfterSec?: number;
  settledAfterSec?: number;
}

export interface RunnerOptions {
  reboot: boolean;
  /** Which versions count as fixed, and the v6/v7 targets: the ones the plan was made with. */
  versions: VersionPolicy;
  packages: LocalPackage[];
  binaryBackup: boolean;
  outDir: string;
  rebootTimeoutSec: number;
  settleTimeoutSec: number;
  pollSec: number;
  connectTimeoutSec: number;
  wirelessRatio: number;
  /** Only peers and adjacencies up this long before the reboot must come back. */
  stableSec: number;
  /** After settling, how long internet that worked before may take to come back (default 180). */
  internetTimeoutSec?: number;
  /** Unreachable this long after the reboot: start asking its finders where it went (default 120). */
  movedLookupAfterSec?: number;
  /** Then ask again this often (default 60). */
  movedLookupEverySec?: number;
  /** Plan address → where earlier runs found the device (loadKnownMoves). */
  knownMoves?: Map<string, string>;
  /** Tests only: where a planned host really listens. */
  connectTo?: (host: string) => { host: string; port: number };
}

/**
 * A session to `host`. `keyOf`: the plan address whose recorded host key the
 * device must present, when `host` is where a (DHCP) device moved to; so a
 * device that only claims to be it, in a neighbour table, never gets the login.
 */
function openFor(
  host: string,
  login: SshLogin,
  options: RunnerOptions,
  keyOf: string = host,
): Promise<UpgradeSession> {
  const target = options.connectTo?.(host) ?? { host, port: 22 };
  const keyHost = options.connectTo?.(keyOf).host ?? keyOf;
  return openUpgradeSession(target.host, login, options.connectTimeoutSec, target.port, keyHost);
}

const sleep = (sec: number) => new Promise((resolve) => setTimeout(resolve, sec * 1000));

async function takeSnapshot(session: UpgradeSession): Promise<Snapshot> {
  const identity = parseKeyValuePrint(await session.run("identity", PRINT_TIMEOUT_SEC)).name ?? "";
  const resource = parseKeyValuePrint(await session.run("resource", PRINT_TIMEOUT_SEC));
  return {
    identity,
    version: resource.version ?? "",
    arch: resource["architecture-name"] ?? "",
    uptimeSec: parseUptime(resource.uptime),
    ospf: parseOspfFull(await session.run("ospfNeighbors", PRINT_TIMEOUT_SEC)),
    running: parseRunningStatic(await session.run("interfaces", PRINT_TIMEOUT_SEC)),
    registrations: parseRegistrations(
      await session.run("wirelessRegistrations", PRINT_TIMEOUT_SEC),
    ),
  };
}

/** Enabled packages by name → version. */
async function enabledPackages(session: UpgradeSession): Promise<Map<string, string>> {
  const packages = new Map<string, string>();
  for (const p of parseTerse(await session.run("packages", PRINT_TIMEOUT_SEC))) {
    if (p.flags.includes("X") || !p.fields.name) continue;
    packages.set(p.fields.name, p.fields.version ?? "");
  }
  return packages;
}

/** Kept packages that aren't enabled on `version`; empty when all are. */
export function lostPackages(
  keeps: string[],
  enabled: Map<string, string>,
  version: string,
): string[] {
  return keeps
    .filter((name) => enabled.get(name) !== version)
    .map((name) =>
      enabled.has(name)
        ? `${name} is on ${enabled.get(name)}, not ${version}`
        : `${name} isn't enabled any more`,
    );
}

/** Ping 1.1.1.1, then 8.8.8.8 if that got nothing, from `host`. Never throws. */
async function pingInternet(
  host: string,
  login: SshLogin,
  options: RunnerOptions,
  keyOf: string = host,
): Promise<{ ok: boolean; detail: string }> {
  let detail = "";
  try {
    const session = await openFor(host, login, options, keyOf);
    try {
      for (const key of ["pingCloudflare", "pingGoogle"] as const) {
        const target = key === "pingCloudflare" ? "1.1.1.1" : "8.8.8.8";
        const ping = parsePing(await session.run(key, PING_TIMEOUT_SEC));
        if (ping && ping.received > 0) {
          return {
            ok: true,
            detail: `${target} ${ping.received}/${ping.sent} ${ping.avgRtt}`.trim(),
          };
        }
        detail += `${detail ? ", " : ""}${target} ${ping ? `${ping.received}/${ping.sent}` : "no reply"}`;
      }
    } finally {
      session.close();
    }
  } catch (error) {
    detail = `couldn't connect: ${errorMessage(error)}`;
  }
  return { ok: false, detail };
}

/**
 * Where to test internet from: the device, and for a bridged device (a member
 * SXT: kind "neighbor") also the node's router it was found through, since the
 * member's traffic goes through that router, not the SXT's own address.
 */
export function internetPaths(
  device: Pick<PlannedDevice, "kind" | "via">,
  address: string,
): { from: InternetCheck["from"]; host: string }[] {
  const paths: { from: InternetCheck["from"]; host: string }[] = [
    { from: "device", host: address },
  ];
  if (device.kind === "neighbor" && device.via && device.via !== address) {
    paths.push({ from: "node router", host: device.via });
  }
  return paths;
}

const describeInternet = (checks: InternetCheck[], when: "before" | "after") =>
  `internet ${when}: ${checks
    .map((c) => {
      const ok = when === "before" ? c.before : c.after;
      const detail = when === "before" ? c.beforeDetail : c.afterDetail;
      return `${c.from === "device" ? "device" : `node router ${c.host}`} ${ok ? "ok" : "NO"} (${detail})`;
    })
    .join(", ")}`;

/**
 * Ask each finder's neighbour table for `identity`; addresses other than
 * `current` it was seen at. Finders that can't be reached are skipped.
 */
async function lookUpMoved(
  identity: string,
  current: string,
  finders: string[],
  login: SshLogin,
  options: RunnerOptions,
): Promise<string[]> {
  const found = new Set<string>();
  await Promise.all(
    finders.map(async (finder) => {
      try {
        const session = await openFor(finder, login, options);
        try {
          for (const n of parseNeighbors(await session.run("neighbors", PRINT_TIMEOUT_SEC))) {
            if (n.identity === identity && n.address !== current) found.add(n.address);
          }
        } finally {
          session.close();
        }
      } catch {
        // Not reachable, or not our login: ask the others.
      }
    }),
  );
  return [...found];
}

/** Whether `address` answers as `identity`, with the host key recorded for `planHost`. */
async function answersAs(
  address: string,
  identity: string,
  planHost: string,
  login: SshLogin,
  options: RunnerOptions,
): Promise<boolean> {
  try {
    const session = await openFor(address, login, options, planHost);
    try {
      return parseKeyValuePrint(await session.run("identity", PRINT_TIMEOUT_SEC)).name === identity;
    } finally {
      session.close();
    }
  } catch {
    return false;
  }
}

/**
 * A device that doesn't answer at its plan address: where an earlier run
 * found it, else wherever the plan's `via` sees it now. Null if neither.
 */
async function findElsewhere(
  device: PlannedDevice,
  login: SshLogin,
  options: RunnerOptions,
): Promise<string | null> {
  if (!device.identity) return null;
  const known = options.knownMoves?.get(device.host);
  if (known && (await answersAs(known, device.identity, device.host, login, options))) return known;
  if (!device.via) return null;
  const seen = await lookUpMoved(device.identity, device.host, [device.via], login, options);
  return firstAnswering(seen, device.identity, device.host, login, options);
}

/** The first of `candidates` that answers as `identity`, or null. */
async function firstAnswering(
  candidates: string[],
  identity: string,
  planHost: string,
  login: SshLogin,
  options: RunnerOptions,
): Promise<string | null> {
  for (const address of candidates) {
    if (await answersAs(address, identity, planHost, login, options)) return address;
  }
  return null;
}

/** Adds warnings to `run` (none: no change). */
function warn(run: DeviceRun, ...warnings: string[]): void {
  if (warnings.length) run.warnings = [...(run.warnings ?? []), ...warnings];
}

const movedWarning = (from: string, to: string) =>
  `management address moved from ${from} to ${to} (DHCP); update records/monitoring`;

/**
 * Plan address → where the device answered instead, from earlier runs'
 * results under `fleetData` (upgrade-*), the latest run winning.
 */
export function loadKnownMoves(fleetData: string): Map<string, string> {
  const moves = new Map<string, string>();
  if (!existsSync(fleetData)) return moves;
  const runs = readdirSync(fleetData)
    .filter((name) => /^upgrade-\d{8}-\d{6}-(reboot|dry-run)$/.test(name))
    .sort();
  for (const name of runs) {
    const file = path.join(fleetData, name, "results.json");
    if (!existsSync(file)) continue;
    try {
      const { result } = JSON.parse(readFileSync(file, "utf8")) as { result?: RunResult };
      for (const d of result?.devices ?? []) {
        // Only DHCP moves; older results without the flag are checked again on connecting.
        if (d.address && d.address !== d.host && d.dhcp !== false) moves.set(d.host, d.address);
      }
    } catch {
      // Unreadable results: nothing learned from that run.
    }
  }
  return moves;
}

const fileSafe = (text: string) => text.replace(/[^\w.-]+/g, "_");

/** A canary's latest recorded reboot result, from any earlier run under fleetData. */
export interface CanaryGate {
  canaries: number;
  /** Why the gate is closed; empty when every canary is recorded healthy. */
  problems: string[];
  /** Healthy canary results that still have warnings (moved address, a lost package). */
  warnings: string[];
}

/**
 * Whether the plan's canaries have all come back healthy in an earlier
 * --reboot run. A canary is healthy only after the runner finished checking it
 * (state "upgraded"), not from a dry run, a failed preflight, or a skip.
 */
export function checkCanaryGate(plan: UpgradePlan, fleetData: string): CanaryGate {
  const canaries = plan.devices.filter((d) => d.phase === "canary");
  const latest = new Map<string, DeviceRun>();
  if (existsSync(fleetData)) {
    const runs = readdirSync(fleetData)
      .filter((name) => /^upgrade-\d{8}-\d{6}-reboot$/.test(name))
      .sort();
    for (const name of runs) {
      const file = path.join(fleetData, name, "results.json");
      if (!existsSync(file)) continue;
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as {
          mode?: string;
          result?: RunResult;
        };
        if (parsed.mode && parsed.mode !== "reboot") continue;
        for (const run of parsed.result?.devices ?? []) latest.set(run.host, run);
      } catch {
        // Unreadable results: nothing learned from that run.
      }
    }
  }

  const problems: string[] = [];
  const warnings: string[] = [];
  for (const canary of canaries) {
    const who = `NN ${canary.nn ?? "?"} ${canary.host}`;
    const run = latest.get(canary.host);
    if (!run) {
      problems.push(`${who}: no --reboot result yet`);
      continue;
    }
    if (run.state === "upgraded" || run.state === "already-upgraded") {
      for (const warning of run.warnings ?? []) warnings.push(`${who}: ${warning}`);
      continue;
    }
    const detail = [...(run.problems ?? []), ...(run.notes ?? [])].filter(Boolean).join("; ");
    problems.push(`${who}: ${run.state}${detail ? ` (${detail})` : ""}`);
  }
  return { canaries: canaries.length, problems, warnings };
}

export async function preflight(
  device: PlannedDevice,
  login: SshLogin,
  options: RunnerOptions,
): Promise<DeviceRun> {
  const run: DeviceRun = {
    host: device.host,
    nn: device.nn,
    identity: device.identity,
    wave: device.wave,
    state: "preflight-failed",
    problems: [],
    notes: [],
  };
  let session: UpgradeSession | null = null;
  try {
    try {
      session = await openFor(device.host, login, options);
    } catch (error) {
      // A refused host key isn't a device that moved: don't go looking.
      if (error instanceof HostKeyError) throw error;
      // Perhaps it moved on an earlier reboot (DHCP): look where it was last seen.
      const moved = await findElsewhere(device, login, options);
      if (!moved) throw error;
      run.address = moved;
      run.warnings = [movedWarning(device.host, moved)];
      session = await openFor(moved, login, options, device.host);
    }
    const snap = await takeSnapshot(session);
    run.baseline = snap;
    const addresses = parseAddresses(
      await session.run("addresses", PRINT_TIMEOUT_SEC).catch(() => ""),
    );
    if (run.address && addresses.some((a) => a.ip === device.host && !a.dynamic)) {
      // Only a DHCP address moves. Its static plan address is still configured: something's wrong with reaching it.
      run.problems.push(
        `doesn't answer at ${device.host}, a static address it still has (it answers at ${run.address}); not a move`,
      );
      run.warnings = undefined;
      return run;
    }
    run.dhcp = addresses.some((a) => a.ip === (run.address ?? device.host) && a.dynamic);

    if (device.identity && snap.identity !== device.identity) {
      run.problems.push(`identity is "${snap.identity}", the plan says "${device.identity}"`);
    }
    const need = upgradeNeed(snap.version, options.versions);
    if (need === "fixed") {
      run.state = "already-upgraded";
      run.notes.push(`already on ${snap.version}`);
      return run;
    }
    const target = upgradeTarget(snap.version, options.versions);
    if (!target) {
      run.problems.push(
        `unexpected version ${snap.version} (${need}): no newer fixed release to install`,
      );
      return run;
    }
    run.targetVersion = target;
    // RouterOS's own updater: its downloads aren't in the file listing, but install on the next
    // reboot and can't be taken back (NN4462, Dec 2026). A patched release: it's staged, reboot
    // into it. Anything else: leave the device alone; not a failure.
    const update = parseUpdateState(await session.run("updateStatus", PRINT_TIMEOUT_SEC));
    const decision = judgeUpdate(update, snap.version, options.versions);
    if (decision.kind === "skip") {
      run.state = "update-pending";
      run.notes.push(decision.note);
      return run;
    }
    const updateProblem = updateStateProblem(update);
    if (updateProblem) run.problems.push(updateProblem);
    const byUpdater = decision.kind === "use";
    if (byUpdater) {
      run.stagedByUpdater = true;
      run.targetVersion = decision.version;
      run.notes.push(decision.note);
    }
    // Who to ask if it comes back somewhere else; not worth failing preflight over.
    if (run.dhcp) {
      const seen = await session.run("neighbors", PRINT_TIMEOUT_SEC).catch(() => "");
      run.finders = findersFor(device.via, parseNeighbors(seen), run.address ?? device.host);
    }

    const pkg = mainPackage(options.packages, snap.arch, target);
    const major = parseRosVersion(snap.version)?.major ?? 6;
    const extraNames = extraPackageNames([...(await enabledPackages(session)).keys()], major);
    const extras = extraPackagesFor(options.packages, snap.arch, target, extraNames);
    const wanted = pkg ? [pkg, ...extras] : [];
    const files = await session.listRoot(PRINT_TIMEOUT_SEC);
    // Only our own uploads are trusted: any other .npk blocks the device, whatever its version.
    for (const file of files) {
      if (file.isDirectory || !file.name.toLowerCase().endsWith(".npk")) continue;
      const ours = wanted.find((p) => p.name === file.name);
      if (ours) {
        if (file.size !== ours.size) {
          run.problems.push(`staged ${file.name} is ${file.size} bytes, expected ${ours.size}`);
        }
      } else run.problems.push(`unexpected package waiting to install: ${file.name}`);
    }
    const oursStaged = wanted.some((p) => files.some((f) => f.name === p.name));
    if (byUpdater && !oursStaged) {
      // Nothing of ours to upload. The updater upgrades every installed package (wireless,
      // gps…) together, so they're all kept, and checked after the reboot.
      if (extraNames.length) run.keeps = extraNames;
    } else {
      // Ours is staged (alone, or next to the updater's download): it must be complete, since
      // it may be the one that installs.
      if (!pkg) run.problems.push(`no ${target} package for architecture ${snap.arch}`);
      for (const p of wanted) {
        if (!files.some((f) => f.name === p.name)) {
          run.problems.push(
            `${p.name} isn't staged (pnpm stage:fleet-upgrade --upload)${p.extra ? `; without it the device would lose ${p.extra}` : ""}`,
          );
        }
      }
      if (extras.length) run.keeps = extras.map((p) => p.extra as string);
      if (byUpdater) {
        // Which of the two RouterOS installs isn't certain (NN4462: the updater's). Both are
        // patched: accept either after the reboot.
        run.alsoAccept = target;
        run.notes.push(`our ${target} is staged too; either may install`);
      }
    }
    const lost = extraNames.filter((name) => !run.keeps?.includes(name));
    if (lost.length) {
      const message = `will lose ${lost.join(", ")} (not staged alongside)`;
      // On v7 a lost package can be the radio stack: don't reboot into that.
      if (major >= 7) run.problems.push(message);
      else run.notes.push(message);
    }
    if (run.problems.length) return run;

    const base = path.join(options.outDir, `${device.nn ?? "x"}-${fileSafe(device.host)}`);
    writeFileSync(`${base}.rsc`, await session.run("exportV6", EXPORT_TIMEOUT_SEC));
    if (options.reboot && options.binaryBackup) {
      const saved = await session.run("backup", EXPORT_TIMEOUT_SEC);
      if (!/saved/i.test(saved)) {
        run.problems.push(`binary backup failed: ${saved.trim()}`);
        return run;
      }
      await session.downloadBackup(`${base}.backup`, EXPORT_TIMEOUT_SEC);
    }
    run.notes.push(describeBaseline(snap, options.stableSec));
    run.internet = await Promise.all(
      internetPaths(device, run.address ?? device.host).map(async (where) => {
        const result = await pingInternet(
          where.host,
          login,
          options,
          where.from === "device" ? device.host : where.host,
        );
        return { ...where, before: result.ok, beforeDetail: result.detail };
      }),
    );
    run.notes.push(describeInternet(run.internet, "before"));
    const unchecked = run.internet.filter((c) => !c.before);
    if (unchecked.length) {
      run.notes.push(
        `no internet before the reboot from ${unchecked.map((c) => c.from).join(" or ")}: not required after`,
      );
    }
    run.state = "ready";
    return run;
  } catch (error) {
    run.problems.push(errorMessage(error));
    return run;
  } finally {
    session?.close();
  }
}

/** Reboot a device that passed preflight, wait for it, and check it. Updates `run`. */
/** "7.24.6 (long-term)" is 7.24.6, but "7.24.60" isn't. */
function isVersion(reported: string, version: string): boolean {
  return reported.trim().split(/\s+/)[0] === version;
}

export async function rebootAndVerify(
  run: DeviceRun,
  login: SshLogin,
  options: RunnerOptions,
): Promise<void> {
  const baseline = run.baseline as Snapshot;
  const open = () => openFor(run.address ?? run.host, login, options, run.host);
  let session: UpgradeSession | null = null;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3 && !session; attempt++) {
    if (attempt > 0) await sleep(options.pollSec);
    try {
      session = await open();
    } catch (error) {
      lastError = error;
    }
  }
  if (!session) {
    run.state = "not-rebooted";
    run.notes.push(
      `couldn't connect to send the reboot (3 tries): ${errorMessage(lastError)}; still on ${baseline.version}, the next run picks it up`,
    );
    return;
  }
  try {
    await session.reboot(30);
  } catch (error) {
    // Once the command is sent, the device may go away without closing the
    // connection cleanly. Whether it rebooted is decided by its uptime below.
    run.notes.push(`reboot command: ${errorMessage(error)}`);
  } finally {
    session.close();
  }
  const rebootAt = Date.now();
  run.rebootAt = new Date(rebootAt).toISOString();
  const elapsed = () => (Date.now() - rebootAt) / 1000;

  // ── Back? ──────────────────────────────────────────────────────────────
  let snap: Snapshot | null = null;
  let stillUpOldUptime = false;
  // Not answering a while after the reboot: it may be back at another address
  // (DHCP), so ask the devices that see it.
  let nextLookup = rebootAt + (options.movedLookupAfterSec ?? 120) * 1000;
  let keyRefused: HostKeyError | null = null;
  while (elapsed() < options.rebootTimeoutSec) {
    await sleep(options.pollSec);
    try {
      const session = await open();
      try {
        const now = await takeSnapshot(session);
        // Another device given its old (DHCP) address: not back here; look for it.
        if (now.identity !== baseline.identity) throw new Error(`${now.identity} answers instead`);
        // Still the old boot if its uptime is longer than the time since the reboot command.
        if (now.uptimeSec !== null && now.uptimeSec > elapsed() + 5) {
          stillUpOldUptime = true;
          continue;
        }
        snap = now;
        break;
      } finally {
        session.close();
      }
    } catch (error) {
      // It answers with a different host key than before the reboot: stop, a person looks.
      if (error instanceof HostKeyError && error.kind === "changed") {
        keyRefused = error;
        break;
      }
      stillUpOldUptime = false; // Unreachable: rebooting, not back yet, or moved.
      if (run.dhcp && run.finders?.length && Date.now() >= nextLookup) {
        nextLookup = Date.now() + (options.movedLookupEverySec ?? 60) * 1000;
        const current = run.address ?? run.host;
        const seen = await lookUpMoved(baseline.identity, current, run.finders, login, options);
        const moved = await firstAnswering(seen, baseline.identity, run.host, login, options);
        if (moved) {
          run.address = moved;
          run.notes.push(`came back at ${moved}, not ${current}`);
          warn(run, movedWarning(run.host, moved));
        }
      }
    }
  }
  if (!snap) {
    run.state = "failed";
    run.problems.push(
      keyRefused
        ? `after the reboot, ${keyRefused.message}`
        : stillUpOldUptime
          ? `didn't reboot: still up on the old boot after ${options.rebootTimeoutSec}s`
          : `didn't come back within ${options.rebootTimeoutSec}s`,
    );
    return;
  }
  run.backAfterSec = Math.round(elapsed());
  run.after = snap;
  const target = run.targetVersion;
  if (!target) {
    run.state = "failed";
    run.problems.push("no target version was recorded at preflight");
    return;
  }
  const accepted = [target, ...(run.alsoAccept ? [run.alsoAccept] : [])];
  const cameBackOn = snap.version;
  if (!accepted.some((version) => isVersion(cameBackOn, version))) {
    run.state = "failed";
    run.problems.push(`came back on ${cameBackOn}, not ${accepted.join(" or ")}`);
    return;
  }

  // ── Healthy? ───────────────────────────────────────────────────────────
  const settleStart = Date.now();
  let missing = missingFromBaseline(baseline, snap, options.wirelessRatio, options.stableSec);
  while (missing.length > 0 && (Date.now() - settleStart) / 1000 < options.settleTimeoutSec) {
    await sleep(options.pollSec);
    try {
      const session = await open();
      try {
        snap = await takeSnapshot(session);
        run.after = snap;
        missing = missingFromBaseline(baseline, snap, options.wirelessRatio, options.stableSec);
      } finally {
        session.close();
      }
    } catch (error) {
      missing = [`unreachable again: ${errorMessage(error)}`];
    }
  }
  if (missing.length > 0) {
    run.state = "failed";
    run.problems.push(`upgraded, but not back to its baseline: ${missing.join("; ")}`);
    return;
  }

  // ── Internet: what worked before must work again ───────────────────────
  const required = (run.internet ?? []).filter((c) => c.before);
  if (required.length) {
    const start = Date.now();
    let failing = required;
    for (;;) {
      await Promise.all(
        failing.map(async (check) => {
          if (check.from === "device") check.host = run.address ?? run.host; // it may have moved
          const result = await pingInternet(
            check.host,
            login,
            options,
            check.from === "device" ? run.host : check.host,
          );
          check.after = result.ok;
          check.afterDetail = result.detail;
        }),
      );
      failing = required.filter((c) => !c.after);
      if (!failing.length || (Date.now() - start) / 1000 >= (options.internetTimeoutSec ?? 180)) {
        break;
      }
      await sleep(options.pollSec);
    }
    if (failing.length) {
      run.state = "failed";
      run.problems.push(`upgraded, but ${describeInternet(failing, "after")}`);
      return;
    }
  }
  run.settledAfterSec = Math.round(elapsed());
  run.state = "upgraded";

  // ── Kept packages (gps…): a warning, not a failure ─────────────────────
  if (run.keeps?.length) {
    try {
      const session = await open();
      try {
        // Against what it came back on: our target, or the updater's release.
        const lost = lostPackages(
          run.keeps,
          await enabledPackages(session),
          cameBackOn.split(/\s+/)[0],
        );
        warn(run, ...lost);
      } finally {
        session.close();
      }
    } catch (error) {
      warn(run, `couldn't check ${run.keeps.join(", ")}: ${errorMessage(error)}`);
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function pool<T, R>(
  items: T[],
  workers: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(workers, items.length) }, worker));
  return results;
}

// ── Waves ─────────────────────────────────────────────────────────────────

export interface WaveOptions extends RunnerOptions {
  window: string;
  ignoreWindow: boolean;
  /** Before the first wave, wait for the window to open instead of stopping. */
  waitForWindow?: boolean;
  /** Ask before every wave; attended waves always ask. */
  confirmAll: boolean;
  maxPreflightFailed: number;
  workers: number;
  /** Checked before each wave: Ctrl-C. */
  shouldStop?: () => boolean;
  /** Tests only. */
  now?: () => Date;
  /** The answer typed at a wave's prompt. */
  ask?: (question: string) => Promise<string>;
  log?: (line: string) => void;
  sleepMs?: (ms: number) => Promise<void>;
}

export interface RunResult {
  devices: DeviceRun[];
  stoppedAt: number | null;
  stopReason: string;
}

export async function runWaves(
  devices: PlannedDevice[],
  login: SshLogin,
  options: WaveOptions,
): Promise<RunResult> {
  const log = options.log ?? console.log;
  const now = options.now ?? (() => new Date());
  const events = path.join(options.outDir, "events.jsonl");
  const record = (run: DeviceRun) => appendFileSync(events, `${JSON.stringify(run)}\n`);
  const all: DeviceRun[] = [];
  /** Hosts skipped in this run: at the prompt, or left alone with an update pending. */
  const skipped = new Set<string>();
  const waves = [...new Set(devices.map((d) => d.wave as number))].sort((a, b) => a - b);

  for (const wave of waves) {
    const members = devices.filter((d) => d.wave === wave);
    const attended = members.some((d) => d.phase === "attended");
    if (options.shouldStop?.()) {
      return { devices: all, stoppedAt: wave, stopReason: `stopped (Ctrl-C) before wave ${wave}` };
    }
    if (
      options.reboot &&
      !options.ignoreWindow &&
      options.waitForWindow &&
      all.length === 0 &&
      !inWindow(options.window, now())
    ) {
      const minutes = minutesUntilWindow(options.window, now());
      if (minutes > MAX_WAIT_MINUTES) {
        return {
          devices: all,
          stoppedAt: wave,
          stopReason: `the ${options.window} window opens in ${Math.round(minutes / 60)} hours; not waiting that long`,
        };
      }
      const opens = new Date(now().getTime() + minutes * 60_000);
      log(
        `Waiting for the ${options.window} window (about ${minutes} min, until ${opens.toTimeString().slice(0, 5)}). Ctrl-C to stop.`,
      );
      const pause = options.sleepMs ?? ((ms: number) => sleep(ms / 1000));
      while (!inWindow(options.window, now())) {
        if (options.shouldStop?.()) {
          return {
            devices: all,
            stoppedAt: wave,
            stopReason: "stopped (Ctrl-C) while waiting for the window",
          };
        }
        await pause(15_000);
      }
      log(`Window open: starting at ${now().toTimeString().slice(0, 5)}`);
    }
    if (options.reboot && !options.ignoreWindow && !inWindow(options.window, now())) {
      return {
        devices: all,
        stoppedAt: wave,
        stopReason: `outside the ${options.window} window; not starting wave ${wave}`,
      };
    }

    log(`\nWave ${wave}: ${members.length} devices — preflight`);
    const runs = await pool(members, options.workers, (d) => preflight(d, login, options));
    all.push(...runs);
    for (const run of runs) {
      log(
        `  ${run.state.padEnd(17)} NN ${String(run.nn).padEnd(5)} ${run.host.padEnd(15)} ${run.identity}${run.address ? ` (now at ${run.address})` : ""}${run.problems.length ? ` — ${run.problems.join("; ")}` : ""}${run.keeps?.length ? ` (keeps ${run.keeps.join(", ")})` : ""}${run.notes.length ? ` — ${run.notes.join("; ")}` : ""}`,
      );
    }
    // Not rebooted this run: anything planned to go after them gets the same warning as a skip.
    for (const run of runs) if (run.state === "update-pending") skipped.add(run.host);
    const failedPreflight = runs.filter((r) => r.state === "preflight-failed").length;
    const ready = runs.filter((r) => r.state === "ready");
    if (failedPreflight > Math.max(options.maxPreflightFailed * members.length, 0)) {
      runs.forEach(record);
      return {
        devices: all,
        stoppedAt: wave,
        stopReason: `${failedPreflight} of ${members.length} devices failed preflight in wave ${wave}; that looks like a network problem`,
      };
    }

    if (options.reboot && options.shouldStop?.()) {
      runs.forEach(record);
      return {
        devices: all,
        stoppedAt: wave,
        stopReason: `stopped (Ctrl-C) after preflight, before rebooting wave ${wave}`,
      };
    }
    if (!options.reboot) {
      for (const run of ready) run.state = "dry-run-ok";
      runs.forEach(record);
      continue;
    }
    if (ready.length === 0) {
      runs.forEach(record);
      continue;
    }

    if (attended || options.confirmAll) {
      const ask = options.ask ?? askAtTerminal;
      const byHost = new Map(members.map((d) => [d.host, d]));
      const answer = parseAnswer(
        await ask(
          waveQuestion(
            wave,
            ready.map((run) => ({ run, planned: byHost.get(run.host) as PlannedDevice })),
            skipped,
          ),
        ),
      );
      if (answer === "stop") {
        runs.forEach(record);
        return { devices: all, stoppedAt: wave, stopReason: `wave ${wave} not confirmed` };
      }
      if (answer === "skip") {
        for (const run of ready) {
          run.state = "skipped";
          run.notes.push("skipped at the prompt; still on its old version");
          skipped.add(run.host);
        }
        runs.forEach(record);
        log(`Wave ${wave}: skipped ${ready.map((r) => `NN ${r.nn} ${r.identity}`).join(", ")}`);
        continue;
      }
      // An answer can take a while: don't start rebooting after the window has closed.
      if (!options.ignoreWindow && !inWindow(options.window, now())) {
        runs.forEach(record);
        return {
          devices: all,
          stoppedAt: wave,
          stopReason: `the ${options.window} window closed while wave ${wave} waited for an answer`,
        };
      }
    }

    log(`Wave ${wave}: rebooting ${ready.length} devices`);
    await Promise.all(ready.map((run) => rebootAndVerify(run, login, options)));
    runs.forEach(record);
    for (const run of ready) {
      log(
        `  ${run.state.padEnd(17)} NN ${String(run.nn).padEnd(5)} ${run.host.padEnd(15)} ${run.identity}${
          run.state === "upgraded"
            ? ` — back after ${run.backAfterSec}s${run.address ? ` at ${run.address}` : ""}, healthy after ${run.settledAfterSec}s${
                run.internet?.some((c) => c.after)
                  ? `, ${describeInternet(
                      run.internet.filter((c) => c.after !== undefined),
                      "after",
                    )}`
                  : ""
              }`
            : run.state === "not-rebooted"
              ? ` — ${run.notes.at(-1)}`
              : ` — ${run.problems.join("; ")}`
        }`,
      );
      if (run.warnings?.length) log(`    WARNING: ${run.warnings.join("; ")}`);
    }
    const failed = ready.filter((r) => r.state === "failed");
    if (failed.length > 0) {
      return {
        devices: all,
        stoppedAt: wave,
        stopReason: `${failed.length} device(s) in wave ${wave} didn't come back healthy: ${failed.map((r) => r.host).join(", ")}`,
      };
    }
  }
  return { devices: all, stoppedAt: null, stopReason: "" };
}

export type Answer = "reboot" | "skip" | "stop";

/** y / yes: reboot. s / skip: skip it, carry on. Anything else, including nothing: stop. */
export function parseAnswer(raw: string): Answer {
  const answer = raw.trim().toLowerCase();
  if (answer === "y" || answer === "yes") return "reboot";
  if (answer === "s" || answer === "skip") return "skip";
  return "stop";
}

/**
 * What a person needs to decide on a wave: for each device, why it needs a
 * person, what goes down with it, what its preflight saw, and whether it
 * should have come after something skipped earlier in this run.
 */
export function waveQuestion(
  wave: number,
  devices: { run: DeviceRun; planned: PlannedDevice }[],
  skippedEarlier: ReadonlySet<string> = new Set(),
): string {
  const lines = [
    `\nWave ${wave} (${devices[0]?.planned.phase ?? "?"}): ${devices.length} device${devices.length === 1 ? "" : "s"}`,
  ];
  for (const { run, planned } of devices) {
    lines.push(
      `  NN ${run.nn ?? "?"} ${run.identity} ${run.address ?? run.host} (${planned.boardName || "?"}, ${planned.rosVersion || "?"})`,
    );
    if (planned.reason) lines.push(`    why a person decides: ${planned.reason}`);
    const installs = planned.outageInstalls ?? 0;
    const others = (planned.outageNns ?? []).filter((nn) => nn !== planned.nn);
    const shown = others.slice(0, 12).join(", ");
    lines.push(
      `    while it reboots: ${installs} install${installs === 1 ? "" : "s"} lose internet${
        others.length
          ? `, at NNs ${planned.nn ?? "?"} and ${shown}${others.length > 12 ? ` (+${others.length - 12} more)` : ""}`
          : ""
      }`,
    );
    if ((planned.cutsOffManagement ?? 0) > 0) {
      lines.push(
        `    the runner also loses ${planned.cutsOffManagement} more router${planned.cutsOffManagement === 1 ? "" : "s"} until it's back`,
      );
    }
    for (const note of run.notes) lines.push(`    ${note}`);
    const strandedBehind = (planned.after ?? []).filter((host) => skippedEarlier.has(host));
    if (strandedBehind.length) {
      lines.push(
        `    WARNING: it should go after ${strandedBehind.join(", ")}, skipped earlier in this run. If it doesn't come back, ${strandedBehind.length === 1 ? "that device is" : "those devices are"} cut off behind it, not upgraded.`,
      );
    }
  }
  const what = devices.length === 1 ? "it" : "them";
  lines.push(`Reboot ${what}? [y]es / [s]kip ${what} and carry on / [N]o, stop here: `);
  return lines.join("\n");
}

/** Asks at the terminal. Without one (cron, a pipe) there's no person to answer: stop. */
async function askAtTerminal(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    console.log(`${question}\n(no terminal to answer at: stopping)`);
    return "";
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

// ── CLI ───────────────────────────────────────────────────────────────────

const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
const numbers = (value: string | undefined) =>
  list(value)
    .map((part) => Number.parseInt(part, 10))
    .filter((n) => Number.isFinite(n));

const HELP = `Usage: pnpm upgrade:fleet [selection] [--reboot] [options]

Reboots staged devices wave by wave and stops at the first one that doesn't come back healthy.
Without --reboot: a dry run (preflight and baselines only).

Selection (at least one; all given filters must match):
  --phase canary,automatic,attended   --night 2   --wave 4,5   --nn 227   --host 10.69.2.27

Options:
  --reboot                  actually reboot
  --window HH:MM-HH:MM      only start waves inside this local-time window (default 03:00-06:00)
  --ignore-window           start waves at any time
  --wait-for-window         started before the window: wait for it to open (at most 12 h), then go
  --confirm                 ask before every wave (attended waves always ask: y reboots, s skips
                            the wave and carries on, anything else stops)
  --canary-override WHY     reboot automatic/attended devices even though the plan's canaries aren't
                            all recorded healthy; WHY is logged and saved in results.json
  --binary-backup           also save and download a binary backup before rebooting (uses flash)
  --reboot-timeout N        seconds to wait for a device to come back (default 900)
  --settle-timeout N        seconds to wait for OSPF/interfaces/wireless to return (default 600)
  --stable-min N            only OSPF neighbours and wireless peers up this many minutes before the
                            reboot must come back (default 60)
  --internet-timeout N      after settling, seconds for internet that worked before the reboot to
                            work again, from the device and (bridged devices) the node's router
                            (default 180)
  --poll N                  seconds between checks (default 15)
  --wireless-ratio R        share of the stable wireless peers (not WDS) that must return (default 0.8)
  --max-preflight-failed R  stop if more than this share of a wave fails preflight (default 0.2)
  --workers N               devices checked at once (default 16)
  --plan FILE               upgrade plan JSON (required with --reboot; the dry run defaults to the
                            newest under data, with a warning if it's over 7 days old)
  --packages-dir DIR        default routeros-binaries/ next to this script
  --output-dir DIR          default data/upgrade-<stamp>-<dry-run|reboot>`;

async function main(): Promise<void> {
  const { values: args } = parseArgs({
    options: {
      plan: { type: "string" },
      phase: { type: "string" },
      night: { type: "string" },
      wave: { type: "string" },
      nn: { type: "string" },
      host: { type: "string" },
      reboot: { type: "boolean", default: false },
      window: { type: "string", default: "03:00-06:00" },
      "ignore-window": { type: "boolean", default: false },
      "wait-for-window": { type: "boolean", default: false },
      confirm: { type: "boolean", default: false },
      "canary-override": { type: "string" },
      "binary-backup": { type: "boolean", default: false },
      "reboot-timeout": { type: "string", default: "900" },
      "settle-timeout": { type: "string", default: "600" },
      "stable-min": { type: "string", default: "60" },
      "internet-timeout": { type: "string", default: "180" },
      poll: { type: "string", default: "15" },
      "wireless-ratio": { type: "string", default: "0.8" },
      "max-preflight-failed": { type: "string", default: "0.2" },
      workers: { type: "string", default: "16" },
      "packages-dir": { type: "string", default: DEFAULT_PACKAGES_DIR },
      "output-dir": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    } as const,
  });
  if (args.help) {
    console.log(HELP);
    return;
  }

  const selection: Selection = {
    phases: list(args.phase),
    nights: numbers(args.night),
    waves: numbers(args.wave),
    nns: numbers(args.nn),
    hosts: list(args.host),
  };
  if (Object.values(selection).every((v) => v.length === 0)) {
    throw new Error("Select devices with --phase, --night, --wave, --nn or --host");
  }
  if (args.reboot && !args.plan) {
    throw new Error(
      "--reboot needs --plan FILE: it never guesses which plan to reboot from. Pass the plan you reviewed (or make one with pnpm plan:fleet-upgrade).",
    );
  }

  const packagesDir = path.resolve(args["packages-dir"]);
  const packages = await loadPackages(packagesDir);
  const sumsPath = path.join(packagesDir, "SHA256SUMS");
  if (!existsSync(sumsPath)) throw new Error(`${sumsPath} is missing`);
  verifyPackages(packages, parseChecksums(readFileSync(sumsPath, "utf8")));

  const planPath = path.resolve(args.plan ?? newestPlan(DEFAULT_FLEET_DATA));
  const plan = JSON.parse(readFileSync(planPath, "utf8")) as UpgradePlan;
  warnIfStale("the plan", planPath, "re-run pnpm plan:fleet-upgrade");
  const versions = planVersionPolicy(plan.options, planPath);
  const devices = selectDevices(plan, selection);

  // The canaries are the first devices through the upgrade. Don't reboot
  // anything else until an earlier run has finished checking all of them.
  const notCanaries = devices.some((d) => d.phase === "automatic" || d.phase === "attended");
  const gate = checkCanaryGate(plan, DEFAULT_FLEET_DATA);
  const gateDetail = gate.problems.map((problem) => `  ${problem}`).join("\n");
  const override = args["canary-override"];
  const overrodeCanaries =
    notCanaries && args.reboot && gate.problems.length > 0 && Boolean(override);
  if (notCanaries && gate.problems.length > 0) {
    if (args.reboot && !override) {
      throw new Error(
        [
          `The canary gate is closed: ${gate.problems.length} of ${gate.canaries} canary device(s) aren't recorded healthy.`,
          gateDetail,
          `Run the canary night first: pnpm upgrade:fleet --plan "${planPath}" --phase canary --reboot`,
          "Then check it: pnpm check:fleet-upgrade --phase canary",
          'To reboot anyway, say why: --canary-override "reason"',
        ].join("\n"),
      );
    }
    if (args.reboot) console.warn(`WARNING: canary gate overridden (${override}):\n${gateDetail}`);
    else
      console.warn(`WARNING (a --reboot run would refuse): canary gate is closed:\n${gateDetail}`);
  } else if (notCanaries && gate.canaries === 0) {
    console.warn("WARNING: this plan has no canaries; nothing was validated first.");
  }
  if (notCanaries && gate.warnings.length > 0) {
    console.warn("Canaries came back with warnings:");
    for (const warning of gate.warnings) console.warn(`  ${warning}`);
  }

  try {
    process.loadEnvFile(".env");
  } catch {
    // No .env; rely on the shell environment.
  }
  const username = process.env.MIKROTIK_SSH_USER;
  const password = process.env.MIKROTIK_SSH_PASSWORD;
  if (!username || !password)
    throw new Error("MIKROTIK_SSH_USER and MIKROTIK_SSH_PASSWORD are required");

  // The plan flags devices on the runner's path as attended; that's only right from the plan's NN.
  const location = checkRunnerLocation(plan.options.mgmtNns);
  if (location?.problem) {
    if (args.reboot) throw new Error(location.problem);
    console.warn(`WARNING (a --reboot run would refuse): ${location.problem}`);
  }
  if (location?.warning) console.warn(`WARNING: ${location.warning}`);

  const mode = args.reboot ? "reboot" : "dry-run";
  const outDir = path.resolve(
    args["output-dir"] ??
      path.join(DEFAULT_FLEET_DATA, `upgrade-${formatStamp(new Date())}-${mode}`),
  );
  mkdirSync(outDir, { recursive: true });

  const float = (value: string) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) throw new Error(`Not a number: ${value}`);
    return n;
  };
  const options: WaveOptions = {
    reboot: args.reboot,
    versions,
    packages,
    binaryBackup: args["binary-backup"],
    outDir,
    rebootTimeoutSec: float(args["reboot-timeout"]),
    settleTimeoutSec: float(args["settle-timeout"]),
    internetTimeoutSec: float(args["internet-timeout"]),
    pollSec: float(args.poll),
    connectTimeoutSec: 20,
    wirelessRatio: float(args["wireless-ratio"]),
    stableSec: float(args["stable-min"]) * 60,
    knownMoves: loadKnownMoves(DEFAULT_FLEET_DATA),
    window: args.window,
    ignoreWindow: args["ignore-window"],
    waitForWindow: args["wait-for-window"],
    confirmAll: args.confirm,
    maxPreflightFailed: float(args["max-preflight-failed"]),
    workers: Math.max(1, Number.parseInt(args.workers, 10) || 16),
  };
  inWindow(options.window, new Date()); // validate early

  const waves = new Set(devices.map((d) => d.wave)).size;
  console.log(`Plan: ${planPath}`);
  console.log(
    `${mode === "reboot" ? "REBOOTING" : "Dry run"}: ${devices.length} devices in ${waves} waves → v6 ${versions.v6.target}, v7 ${versions.v7.target}; output ${outDir}`,
  );

  // Ctrl-C: let the wave in progress finish (rebooted devices still need checking), start no more.
  const stopping = onCtrlC({
    stop: "Finishing this wave, then stopping. (Press Ctrl-C again to quit now; rebooted devices then go unchecked.)",
    quit: "Quitting now. Run pnpm check:fleet-upgrade on this wave.",
  });
  const result = await runWaves(
    devices,
    { username, password },
    { ...options, shouldStop: stopping },
  ).catch(
    (error) => ({ devices: [], stoppedAt: null, stopReason: errorMessage(error) }) as RunResult,
  );

  writeFileAtomic(
    path.join(outDir, "results.json"),
    `${JSON.stringify(
      {
        planPath,
        mode,
        ...(overrodeCanaries ? { canaryOverride: override } : {}),
        result,
      },
      null,
      2,
    )}\n`,
  );
  const counts = new Map<string, number>();
  for (const run of result.devices) counts.set(run.state, (counts.get(run.state) ?? 0) + 1);
  console.log("");
  for (const [state, count] of counts) console.log(`  ${state.padEnd(17)} ${count}`);
  const skippedHere = result.devices.filter((d) => d.state === "skipped");
  if (skippedHere.length) {
    console.log(
      `\nSkipped at the prompt (still on their old version; the next run asks again): ${skippedHere.map((d) => `NN ${d.nn} ${d.host}`).join(", ")}`,
    );
  }
  const pendingHere = result.devices.filter((d) => d.state === "update-pending");
  if (pendingHere.length) {
    console.log(
      `\nLeft alone, RouterOS's own updater has a release downloaded (it installs on their next reboot): ${pendingHere.map((d) => `NN ${d.nn} ${d.host}`).join(", ")}`,
    );
  }
  const warned = result.devices.filter((d) => d.warnings?.length);
  if (warned.length) {
    console.log("\nWarnings (healthy, but look at these):");
    for (const d of warned) console.log(`  NN ${d.nn} ${d.host}: ${d.warnings?.join("; ")}`);
  }
  if (result.stopReason) {
    console.log(`\nSTOPPED: ${result.stopReason}`);
    if (result.devices.length > 0) {
      console.log(
        `Details: ${outDir}/events.jsonl. Configs saved before each reboot: ${outDir}/*.rsc`,
      );
    }
    process.exitCode = 2;
  } else {
    console.log("\nAll selected waves done.");
  }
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
