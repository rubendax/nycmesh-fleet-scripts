/**
 * Upgrade runner (see the runbook in upgrade/README.md): reboots
 * staged v6 and v7 devices wave by wave, in the plan's order, and stops at the
 * first device that doesn't come back healthy. Each device's target comes from
 * its version and the plan's policy (v6.target or v7.target).
 *
 * Per wave:
 * 1. Preflight, in parallel: the device is who the plan says, still needs the
 *    upgrade, and has no .npk file waiting to install. Its log is saved (a
 *    reboot clears it) and the compromise audit's critical checks run
 *    (lib/compromise.ts): a device showing signs of compromise isn't
 *    rebooted (compromise-signs), and the run carries on without it. RouterOS's own updater:
 *    a patched release already downloaded from our channel (--channel,
 *    default long-term) is used; with nothing downloaded (or another
 *    channel's download), the stager's own check (stage-packages.ts) must
 *    find room for one. Something else waiting (unpatched, testing, v6 → v7)
 *    leaves the device alone (update-pending). Save its config export
 *    locally (and a binary backup with --binary-backup). Record a baseline:
 *    OSPF neighbours in Full, running (non-dynamic, non-wireless)
 *    interfaces, wireless registrations.
 *    OSPF recheck (wave-recheck.ts): the run watches the OSPF LSDB from its start, and the
 *    wave's ready devices are judged again on the last --lsdb-window minutes (default 15; a
 *    --reboot run waits for a whole window before its first wave). A device the planner would
 *    now leave out, a canary/automatic one that would now be attended, or one that no longer
 *    fits the wave (overlapping outages, backups, installs) is held back: not rebooted, nothing
 *    left downloaded. Done again right before the reboot. No fresh, trustworthy LSDB stops the
 *    run. A plan without its context file needs --no-lsdb-recheck "why" to --reboot.
 *    Devices that fail preflight are left out of the wave, not rebooted. If
 *    more than --max-preflight-failed of the wave can't be reached (no SSH
 *    session, or a command timed out), the run stops: that's more likely the
 *    path to them than the devices. Devices that answer but aren't ready
 *    (wrong identity, no room, a package file waiting) don't count.
 * 2. Download, right before the reboot (after any prompt): the stager's own
 *    per-device code checks again, checks for updates on our channel, and
 *    downloads the patched release it offers. Outside the canary phase, that
 *    release must be proven on the device's board class (the version pin,
 *    below); an unproven one isn't downloaded. A
 *    device whose download doesn't happen is left out (not-downloaded); if
 *    more than --max-preflight-failed of the downloads fail outright, the
 *    run stops. Then reboot every device that has its download, at once (the
 *    planner made sure their outages don't overlap).
 *    Nothing is left downloaded on a device the run doesn't reboot: if the
 *    run stops, is stopped, or a device can't be reached to reboot it, its
 *    download is cancelled. One that can't be cancelled is listed at the end
 *    with the command to do it.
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
 *    Every package enabled before the reboot (wireless, gps, tr069-client…)
 *    must come back enabled on the new version; a lost package fails the
 *    device, and so stops the run.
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
 * --window (default 03:00-06:00, local time) unless --ignore-window. A run
 * started before the window waits for it to open (before the first wave,
 * for at most 12 hours; and after a soak, below).
 * Attended waves ask first (--confirm asks for every wave), showing why the
 * device needs a person, what goes down with it and what preflight saw: y
 * reboots, s skips it (it stays on its old version; the next run asks
 * again), anything else stops the run. Without a terminal, it stops.
 * --attended-continuous asks once, before the first wave, then lets attended
 * devices go one after another without asking, except core nodes (exits,
 * Supernodes, POPs) and devices on the runner's path, which still ask.
 * Attended waves also check downstream: just before the reboot, which of the
 * routers at the NNs it cuts off (worst case) accept a connection on port 22;
 * after it's healthy, each of those must answer again within
 * --downstream-timeout (default 600 s), or the device fails and the run stops.
 * Then --attended-gap (default 60 s) passes before the next wave.
 * --reboot refuses to run unless FLEET_MGMT_NN matches the NN the plan was
 * made for (the plan's attended devices depend on where the runner is).
 *
 * Proof per release and board class (proof.ts). Outside the canary phase, a
 * device only gets a release that's proven on its board ("OmniTIK 5 PoE ac
 * (mipsbe)"), or, where no device of its board has taken it, on its
 * architecture: devices came back healthy on it in an earlier (or this)
 * --reboot run, at least --soak-hours (default 20) ago, and were re-checked
 * since. The proof comes from every earlier run's results.json, whatever the
 * plan. So the canaries are wave 0 of one run: after them, a wave whose
 * devices need a release that's still soaking waits for the soak, then for
 * the next window (normally the following night), and re-checks the soaked
 * devices (the oldest few) before it starts: same version, not rebooted
 * since, OSPF and internet as after the upgrade. A failed re-check stops the
 * run; the next run re-checks again. A class nobody has proven a release on
 * is left out (--allow-unproven-release goes ahead anyway).
 *
 * Stopping: Ctrl-C, or `pnpm stop:fleet-upgrade` from anywhere with the data
 * directory (stop.ts), checked before each wave, while it waits, and between
 * attended devices. The wave being rebooted is finished and checked first;
 * stopped during a wave's preflight, that wave isn't rebooted. The stop file
 * keeps new --reboot runs from starting until it's cleared.
 * results.json is written after each wave, so a stopped or crashed run keeps
 * what it did (and its proof). A --reboot run keeps upgrade-status.txt in the
 * data directory up to date: what it's doing or waiting for.
 *
 * Usage (from the repo root, with .env present):
 *   pnpm upgrade:fleet --phase canary,automatic           # dry run
 *   pnpm upgrade:fleet --phase canary,automatic --reboot  # canaries, a day's soak, the rest
 *   pnpm upgrade:fleet --phase attended --reboot          # asks before each device
 *   pnpm upgrade:fleet --phase attended --reboot --attended-continuous   # asks once
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { criticalSigns, parseCompromiseInputs } from "../lib/compromise.ts";
import { FLEET_DATA_DIR } from "../lib/data-dir.ts";
import { formatStamp, writeFileAtomic } from "../lib/files.ts";
import { warnIfStale } from "../lib/freshness.ts";
import { loadInventory } from "../lib/inventory.ts";
import { watchLsdb } from "../lib/lsdb-window.ts";
import { fetchLiveLsdb } from "../lib/lsdb.ts";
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
import {
  CHANNELS,
  type Channel,
  bareVersion,
  judgeUpdate,
  parseUpdateState,
  updateStateProblem,
} from "./pending-update.ts";
import { type Selection, describePlan, resolvePlan, selectDevices } from "./plan.ts";
import { checkRunnerLocation } from "./planner-config.ts";
import {
  DEFAULT_SOAK_HOURS,
  type ProofBook,
  type Readiness,
  type Recheck,
  type UpgradeRecord,
  loadProofBook,
  proofKeys,
  recordFromRun,
} from "./proof.ts";
import {
  DEFAULT_DOWNLOAD_TIMEOUT_SEC,
  DEFAULT_RAM_HEADROOM,
  DEFAULT_SPACE_MARGIN,
  type RunOptions as StagingOptions,
  extraPackageNames,
  stageDevice,
} from "./stage-packages.ts";
import { readStop, statusFile, stopFile } from "./stop.ts";
import { type UpgradeSession, openUpgradeSession } from "./upgrade-ssh.ts";
import { type VersionPolicy, parseRosVersion, planVersionPolicy, upgradeNeed } from "./versions.ts";
import {
  type PlannedDevice,
  type UpgradePlan,
  asksEvenWhenContinuous,
  contextFileFor,
  installsLabel,
  loadContext,
} from "./wave-planner.ts";
import {
  DEFAULT_MAX_LSDB_AGE_SEC,
  DEFAULT_RECHECK_INTERVAL_SEC,
  DEFAULT_RECHECK_WINDOW_MIN,
  type RecheckVerdict,
  type WaveRecheckRecord,
  type WaveRechecker,
  contextProblem,
  createWaveRechecker,
} from "./wave-recheck.ts";

const DEFAULT_FLEET_DATA = FLEET_DATA_DIR;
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
    // At least the ratio, rounded up: with one stable peer, that peer must come back. The
    // epsilon keeps float error (10 × 0.3 = 3.0000000000000004) from asking for one more.
    const needed = Math.ceil(want.peers.length * wirelessRatio - 1e-9);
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

/** The longest a run waits for the window to open. */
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
   * Passed preflight, but the download right before the reboot didn't happen (no room after
   * all, the channel offered an unproven release, the download failed): left out of the wave,
   * not rebooted, nothing left downloaded. Not a failure; the next run tries again.
   */
  | "not-downloaded"
  /**
   * The compromise audit's critical signs (the attackers' account, exploit log lines, Flagged):
   * not rebooted. An upgrade doesn't remove an account, and a reboot would clear the log. Its log
   * is saved; a person looks (pnpm audit:fleet --host).
   */
  | "compromise-signs"
  /**
   * RouterOS's own updater has a release downloaded, which installs on the next
   * reboot: left alone, not rebooted. Not a failure (stage --cancel removes it).
   */
  | "update-pending"
  /**
   * Passed preflight, but rechecked on a fresh OSPF LSDB window the wave isn't safe for it any
   * more (wave-recheck.ts): would now be attended, manual, or overlap another device's outage.
   * Not rebooted, nothing left downloaded; not a failure. A new plan picks it up.
   */
  | "held"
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
  /** Its board and architecture (the plan's): what proof of a release is kept by (proof.ts). */
  board?: string;
  architecture?: string;
  /**
   * Nothing (of ours) downloaded yet: the run downloads it from --channel right before
   * rebooting its wave (another channel's download is replaced).
   */
  needsDownload?: boolean;
  /**
   * A patched release from our channel is downloaded and installs on its next reboot. If the
   * run doesn't reboot it after all, the download is cancelled.
   */
  staged?: boolean;
  state: DeviceState;
  /**
   * Preflight couldn't reach it: no SSH session, or a command timed out. Only
   * these count towards --max-preflight-failed.
   */
  unreachable?: boolean;
  problems: string[];
  notes: string[];
  baseline?: Snapshot;
  after?: Snapshot;
  /** Every package enabled before the reboot: each must come back enabled on the new version. */
  keeps?: string[];
  /** Preflight's compromise check: the log is saved to `logFile` (a reboot clears it). */
  audit?: { users: string[]; logLines: number; logFile: string; critical: string[] };
  /**
   * Healthy, but someone should look: a kept package that didn't come back
   * enabled, or a management address that moved.
   */
  warnings?: string[];
  rebootAt?: string;
  backAfterSec?: number;
  settledAfterSec?: number;
  /** Attended devices: the routers its reboot cuts off, before and after. */
  downstream?: DownstreamCheck;
  /** The recheck on a fresh OSPF LSDB window (wave-recheck.ts), the last one made. */
  recheck?: RecheckVerdict;
}

/**
 * The routers at the NNs an attended device's reboot cuts off (its outage, worst case), checked
 * from the runner: each one that answered just before the reboot must answer again after it,
 * before the run moves on. Answering is accepting a TCP connection on port 22 (no login): the
 * runner reaches every router that way, and it means the router is up and routed again.
 */
export interface DownstreamCheck {
  /** NNs the device's reboot cuts off (worst case), its own included. */
  nns: number[];
  /** The plan's routers at those NNs, the device itself left out. */
  routers: string[];
  /**
   * NNs with no router in the plan to check (a routerless node, a router that isn't a
   * MikroTik): nothing to wait for there.
   */
  unchecked: number[];
  /** Answered just before the reboot: each must answer again. */
  answeredBefore: string[];
  /** Didn't answer before the reboot (two tries): noted, not required. */
  silentBefore: string[];
  /** After the reboot: those still not answering when the check gave up. */
  missingAfter?: string[];
  /** Seconds after the device itself was healthy that the last of them answered. */
  backAfterSec?: number;
}

/**
 * The routers to check for `device`'s downstream: every router in the plan (any phase, even
 * already fixed ones) at an NN its reboot cuts off, worst case, other than the device itself.
 */
export function downstreamRouters(
  device: PlannedDevice,
  planDevices: PlannedDevice[],
): Pick<DownstreamCheck, "nns" | "routers" | "unchecked"> {
  const nns = [
    ...new Set([...(device.outageNns ?? []), ...(device.outageNnsWorstCase ?? [])]),
  ].sort((a, b) => a - b);
  const wanted = new Set(nns);
  const routers = new Set<string>();
  const covered = new Set<number>();
  // The device's own NN, when it's that node's router: its own health check covers it.
  if (device.kind === "router" && device.nn !== null) covered.add(device.nn);
  for (const d of planDevices) {
    if (d.kind !== "router" || d.nn === null || !wanted.has(d.nn) || d.host === device.host)
      continue;
    routers.add(d.host);
    covered.add(d.nn);
  }
  return {
    nns,
    routers: [...routers].sort(compareHosts),
    unchecked: nns.filter((nn) => !covered.has(nn)),
  };
}

/** 10.69.1.9 before 10.69.1.10. */
function compareHosts(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff) return diff;
  }
  return a.localeCompare(b);
}

export interface RunnerOptions {
  reboot: boolean;
  /** The update channel the stager downloads from: only its downloads are rebooted into. */
  channel: Channel;
  /** Which versions count as fixed, and the v6/v7 targets: the ones the plan was made with. */
  versions: VersionPolicy;
  /**
   * The version pin, per board class (proof.ts): outside the canary phase, a device is only
   * rebooted into a release proven on its kind of hardware. Unset: no pin
   * (--allow-unproven-release).
   */
  proof?: ProofBook;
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
  /** Free RAM to keep after a download where the root is a RAM disk (bytes; default 32 MiB). */
  ramHeadroom?: number;
  /** Free flash to leave after a download elsewhere (bytes; default 512 KiB). */
  spaceMargin?: number;
  /** Seconds one download may take (default 600). */
  downloadTimeoutSec?: number;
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
    board: device.boardName ?? "",
    architecture: device.architecture ?? "",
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
    if (!run.architecture) run.architecture = snap.arch;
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
    if (need === "unknown") {
      run.problems.push(`can't read its version (${snap.version || "none"})`);
      return run;
    }
    // RouterOS's own updater: what's downloaded already. Something else waiting (an unpatched or
    // testing release, v6 → v7): leave the device alone; not a failure.
    const update = parseUpdateState(await session.run("updateStatus", PRINT_TIMEOUT_SEC));
    const decision = judgeUpdate(update, snap.version, options.versions, options.channel);
    if (decision.kind === "skip") {
      run.state = "update-pending";
      run.notes.push(decision.note);
      return run;
    }
    const updateProblem = updateStateProblem(update);
    if (updateProblem) run.problems.push(updateProblem);
    else if (decision.kind === "none" || decision.kind === "other-channel") {
      // Downloaded right before its wave reboots (the stager's checks and download); another
      // channel's download is replaced then.
      run.needsDownload = true;
      run.notes.push(
        decision.kind === "none"
          ? `nothing downloaded yet: downloads from ${options.channel} right before the reboot`
          : `${decision.note.split(";")[0]}: replaced from ${options.channel} right before the reboot`,
      );
    } else {
      run.targetVersion = decision.version;
      run.staged = true;
      run.notes.push(decision.note);
      // The version pin: outside the canary phase, only a release that's been through the fleet.
      const unproven = pinVeto(device, run, options)?.(decision.version);
      if (unproven) run.problems.push(unproven);
    }
    // A package file would install on the same reboot, next to (or instead of) the download.
    for (const file of await session.listRoot(PRINT_TIMEOUT_SEC)) {
      if (file.isDirectory || !file.name.toLowerCase().endsWith(".npk")) continue;
      run.problems.push(
        `a package file is waiting to install: ${file.name} (pnpm stage:fleet-upgrade --remove-uploads)`,
      );
    }
    // Room for the download, by the stager's own check, so a device without it never gets as far
    // as the prompt. (The download right before the reboot checks again.)
    if (!run.problems.length && run.needsDownload) {
      run.problems.push(...(await downloadCheck(device, run, login, options)));
    }
    // Who to ask if it comes back somewhere else; not worth failing preflight over.
    if (run.dhcp) {
      const seen = await session.run("neighbors", PRINT_TIMEOUT_SEC).catch(() => "");
      run.finders = findersFor(device.via, parseNeighbors(seen), run.address ?? device.host);
    }
    // The download upgrades every installed package together; all must come back after.
    const enabled = [...(await enabledPackages(session)).keys()];
    run.keeps = enabled;
    const major = parseRosVersion(snap.version)?.major ?? 6;
    const extras = extraPackageNames(enabled, major);
    if (extras.length) run.notes.push(`extra packages: ${extras.join(", ")}`);
    if (run.problems.length) return run;

    const base = path.join(options.outDir, `${device.nn ?? "x"}-${fileSafe(device.host)}`);
    // The compromise audit's critical checks, right before the reboot that would clear the log.
    // The log is kept either way. A device with signs of compromise isn't rebooted.
    const audit = await auditBeforeReboot(session, `${base}.log`);
    run.audit = audit;
    if (audit.critical.length) {
      run.state = "compromise-signs";
      run.problems.push(
        `SIGNS OF COMPROMISE, not rebooted (an upgrade doesn't remove them, and a reboot clears the log): ${audit.critical.join("; ")}. Log saved: ${audit.logFile}. Look at it: pnpm audit:fleet --host ${device.host}`,
      );
      return run;
    }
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
    // No session at all (a refused host key aside), or the link died mid-way: the path, maybe.
    if ((!session && !(error instanceof HostKeyError)) || /timed out/i.test(errorMessage(error))) {
      run.unreachable = true;
    }
    return run;
  } finally {
    session?.close();
  }
}

// ── Re-checking soaked canaries (proof.ts) ───────────────────────────────

/** Slack for "not rebooted since": its uptime against the time since it came back. */
const RECHECK_UPTIME_SLACK_SEC = 300;

/**
 * After the soak, before a release counts as proven: is a device that came back healthy on it
 * still healthy? Still on the release, not rebooted since (no crash, no watchdog), OSPF up if it
 * had any, internet from every path that worked after the upgrade. Unreachable is a failure.
 */
export async function recheckDevice(
  record: UpgradeRecord,
  key: string,
  round: string,
  login: SshLogin,
  options: RunnerOptions,
  /** Now (ms): the run's clock. */
  now: number = Date.now(),
): Promise<Recheck> {
  const problems: string[] = [];
  const host = record.address ?? record.host;
  try {
    const session = await openFor(host, login, options, record.host);
    try {
      const snap = await takeSnapshot(session);
      if (!isVersion(snap.version, record.release)) {
        problems.push(`now on ${snap.version}, not ${record.release}`);
      }
      const sinceBackSec = (now - record.backAt) / 1000;
      if (snap.uptimeSec !== null && snap.uptimeSec < sinceBackSec - RECHECK_UPTIME_SLACK_SEC) {
        problems.push(
          `rebooted since: up ${Math.round(snap.uptimeSec / 60)} min, back from the upgrade ${Math.round(sinceBackSec / 3600)} h ago`,
        );
      }
      if (record.hadOspf && snap.ospf.length === 0) problems.push("no OSPF neighbour in Full");
    } finally {
      session.close();
    }
    for (const path_ of record.internet) {
      const result = await pingInternet(
        path_.from === "device" ? host : path_.host,
        login,
        options,
        path_.from === "device" ? record.host : path_.host,
      );
      if (!result.ok) problems.push(`no internet from the ${path_.from}: ${result.detail}`);
    }
  } catch (error) {
    problems.push(`unreachable: ${errorMessage(error)}`);
  }
  return {
    round,
    key,
    arch: record.keys.arch,
    release: record.release,
    host: record.host,
    nn: record.nn,
    at: new Date(now).toISOString(),
    ok: problems.length === 0,
    problems,
  };
}

// ── Compromise check, right before the reboot ────────────────────────────

const AUDIT_TIMEOUT_SEC = 60;

/**
 * The compromise audit's critical checks (lib/compromise.ts, shared with audit/), with the same
 * prints: users, the log, device-mode. Saves the whole log to `logFile` first. Throws if users or
 * the log can't be read: then nothing would be kept, and nothing checked.
 */
async function auditBeforeReboot(
  session: UpgradeSession,
  logFile: string,
): Promise<NonNullable<DeviceRun["audit"]>> {
  const users = await session.run("users", AUDIT_TIMEOUT_SEC);
  const log = await session.run("log", AUDIT_TIMEOUT_SEC);
  for (const [what, output] of [
    ["/user print", users],
    ["/log print", log],
  ]) {
    if (looksLikeCommandError(output)) {
      throw new Error(`couldn't read ${what} before the reboot: ${output.trim().slice(0, 120)}`);
    }
  }
  writeFileSync(logFile, log);
  // RouterOS 6 has no device-mode: its error just means "not flagged" (parseAudit: null).
  const deviceMode = await session.run("deviceMode", PRINT_TIMEOUT_SEC).catch(() => "");
  const parsed = parseCompromiseInputs({ users, log, deviceMode });
  return {
    users: parsed.users.map((u) => `${u.name} (${u.group})`),
    logLines: parsed.logLines,
    logFile,
    critical: criticalSigns(parsed),
  };
}

// ── Downloading, right before the reboot ─────────────────────────────────
// The stager's own per-device code (stage-packages.ts) does every check, the download and the
// cancel; the runner only decides when.

/** The stager's options, from the runner's. */
function stagingOptions(
  options: RunnerOptions,
  mode: "check" | "download" | "cancel",
): StagingOptions {
  return {
    mode,
    versions: options.versions,
    channel: options.channel,
    spaceMargin: options.spaceMargin ?? DEFAULT_SPACE_MARGIN,
    ramHeadroom: options.ramHeadroom ?? DEFAULT_RAM_HEADROOM,
    downloadTimeoutSec: options.downloadTimeoutSec ?? DEFAULT_DOWNLOAD_TIMEOUT_SEC,
    // The stager waits for "Downloaded" in up to 12 polls of 5 s; the runner's tests poll faster.
    pollSec: Math.min(options.pollSec, 5),
    connectTo: options.connectTo,
  };
}

/**
 * The version pin, for one device: why a release mustn't be installed on it, or null. Canaries
 * aren't pinned (they're what proves a release), nor is anything with --allow-unproven-release.
 * Otherwise the release must be proven on its board class, or (no device of its board on that
 * release) its architecture: proof.ts. A proof by architecture is noted on the run.
 */
function pinVeto(
  device: PlannedDevice,
  run: DeviceRun,
  options: RunnerOptions,
): ((release: string) => string | null) | undefined {
  const proof = options.proof;
  if (!proof || device.phase === "canary") return undefined;
  return (release) => {
    const { why, note } = proof.problem(
      proofKeys(run.board ?? "", run.architecture ?? ""),
      release,
      Date.now(),
    );
    if (!why && note && !run.notes.includes(note)) run.notes.push(note);
    return why;
  };
}

/** Preflight: whether the stager would download to it now (room, nothing else waiting). Problems, if not. */
async function downloadCheck(
  device: PlannedDevice,
  run: DeviceRun,
  login: SshLogin,
  options: RunnerOptions,
): Promise<string[]> {
  const result = await stageDevice(
    device,
    login,
    stagingOptions(options, "check"),
    run.address ?? device.host,
  );
  if (result.outcome === "ready") return [];
  return result.problems.length
    ? result.problems
    : [`the download check says ${result.outcome}: ${result.notes.join("; ") || "no detail"}`];
}

/**
 * Right before the wave reboots: download the patched release from our channel (pinned), by the
 * stager's checks. Returns the stager's outcome. On anything but a download, the device is
 * left out of the wave.
 */
async function downloadNow(
  device: PlannedDevice,
  run: DeviceRun,
  login: SshLogin,
  options: RunnerOptions,
): Promise<string> {
  const result = await stageDevice(
    device,
    login,
    { ...stagingOptions(options, "download"), releaseVeto: pinVeto(device, run, options) },
    run.address ?? device.host,
  );
  if (result.outcome === "downloaded" || result.outcome === "already-downloaded") {
    run.staged = true;
    run.needsDownload = false;
    const release = result.release as string;
    // Already there (it raced us): it never went through the pin, so check it now.
    const unproven = pinVeto(device, run, options)?.(release);
    if (unproven) {
      run.state = "not-downloaded";
      run.problems.push(unproven);
      return "blocked";
    }
    run.targetVersion = release;
    run.notes.push(
      result.outcome === "downloaded"
        ? `downloaded ${release} from ${options.channel} in ${result.downloadSec ?? 0}s`
        : `${release} was already downloaded`,
    );
    return result.outcome;
  }
  run.state =
    result.outcome === "update-pending"
      ? "update-pending"
      : result.outcome === "skip"
        ? "already-upgraded"
        : "not-downloaded";
  // A download that broke off mid-way may have left something: the cleanup checks.
  if (result.outcome === "error") run.staged = true;
  run.problems.push(...result.problems);
  run.notes.push(...result.notes);
  return result.outcome;
}

/**
 * Cancels the download on every device of the wave that has one (ours, or perhaps ours) and
 * wasn't rebooted into it, so nothing is left to install on some later reboot. On upgraded
 * devices the download is gone already. A device it can't cancel on keeps `staged` and gets a
 * warning with the command to finish the job.
 */
async function cancelLeftovers(
  runs: DeviceRun[],
  byHost: Map<string, PlannedDevice>,
  login: SshLogin,
  options: WaveOptions,
  log: (line: string) => void,
): Promise<void> {
  for (const run of runs) if (run.state === "upgraded") run.staged = false;
  const left = runs.filter((run) => run.staged);
  if (!left.length) return;
  log(`Cancelling the download on ${left.length} device(s) that weren't rebooted`);
  await pool(left, options.workers, async (run) => {
    const result = await stageDevice(
      byHost.get(run.host) as PlannedDevice,
      login,
      stagingOptions(options, "cancel"),
      run.address ?? run.host,
    );
    if (result.outcome === "cancelled" || result.outcome === "nothing-to-cancel") {
      run.staged = false;
      if (result.outcome === "cancelled")
        run.notes.push("not rebooted: its download was cancelled");
      return;
    }
    const warning = `not rebooted, and its download couldn't be cancelled (${result.problems.join("; ") || result.outcome}): it installs on its next reboot. Cancel it: pnpm stage:fleet-upgrade --host ${run.host} --cancel`;
    run.warnings = [...(run.warnings ?? []), warning];
    log(`  WARNING: NN ${run.nn ?? "?"} ${run.host}: ${warning}`);
  });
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
  const cameBackOn = snap.version;
  if (!isVersion(cameBackOn, target)) {
    run.state = "failed";
    run.problems.push(`came back on ${cameBackOn}, not ${target}`);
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
  // ── Packages: every one enabled before must be enabled on the new version ──
  // A lost package is lost functionality (a radio, gps, tr069-client…): a failure, which
  // stops the run before the next device.
  if (run.keeps?.length) {
    let lost: string[];
    try {
      const session = await open();
      try {
        lost = lostPackages(run.keeps, await enabledPackages(session), bareVersion(cameBackOn));
      } finally {
        session.close();
      }
    } catch (error) {
      lost = [`couldn't check its packages: ${errorMessage(error)}`];
    }
    if (lost.length) {
      run.state = "failed";
      run.problems.push(`upgraded, but lost packages: ${lost.join("; ")}`);
      return;
    }
  }
  run.settledAfterSec = Math.round(elapsed());
  run.state = "upgraded";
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

// ── Downstream: what an attended device's reboot cuts off ────────────────

/** How long one "does it answer" try waits for a connection. */
const PROBE_TIMEOUT_SEC = 5;

/**
 * Whether `host` accepts a TCP connection on its SSH port: no login, closed straight away. The
 * fleet has no rate limit on new SSH connections (checked against the 2026-12-03 survey's
 * exports), and the runner logs in to these routers anyway.
 */
export function answersOnSsh(host: string, options: RunnerOptions): Promise<boolean> {
  const target = options.connectTo?.(host) ?? { host, port: 22 };
  return new Promise((resolve) => {
    const socket = connect({ host: target.host, port: target.port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), PROBE_TIMEOUT_SEC * 1000);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/** Just before the reboot: which of the routers it cuts off answer now (two tries each). */
async function downstreamBaseline(
  device: PlannedDevice,
  options: WaveOptions,
): Promise<DownstreamCheck> {
  const { nns, routers, unchecked } = downstreamRouters(device, options.planDevices ?? [device]);
  const answered = new Set<string>();
  for (let attempt = 0; attempt < 2; attempt++) {
    const left = routers.filter((host) => !answered.has(host));
    if (!left.length) break;
    const ok = await pool(left, options.workers, (host) => answersOnSsh(host, options));
    for (const [i, host] of left.entries()) if (ok[i]) answered.add(host);
  }
  return {
    nns,
    routers,
    unchecked,
    answeredBefore: routers.filter((host) => answered.has(host)),
    silentBefore: routers.filter((host) => !answered.has(host)),
  };
}

/** "NN 123 10.69.1.23" when the plan knows the host's NN. */
function hostLabel(host: string, planDevices: PlannedDevice[] | undefined): string {
  const nn = planDevices?.find((d) => d.host === host)?.nn;
  return nn == null ? host : `NN ${nn} ${host}`;
}

/** One line: what the downstream check will wait for after the reboot. */
export function describeDownstream(check: DownstreamCheck, planDevices?: PlannedDevice[]): string {
  const parts = [
    `routers it cuts off: ${check.answeredBefore.length} of ${check.routers.length} answer now${check.answeredBefore.length ? " and must answer again after the reboot" : ""}`,
  ];
  if (check.silentBefore.length) {
    parts.push(
      `not answering now, so not required: ${check.silentBefore.map((h) => hostLabel(h, planDevices)).join(", ")}`,
    );
  }
  if (check.unchecked.length) {
    parts.push(`NNs with no router to check: ${check.unchecked.join(", ")}`);
  }
  return parts.join("; ");
}

/**
 * After the device itself is back healthy: wait for every router that answered before the
 * reboot to answer again (any one answer will do: a flaky link isn't a failure). One still
 * silent at --downstream-timeout fails the device, which stops the run.
 */
async function awaitDownstream(run: DeviceRun, options: WaveOptions): Promise<void> {
  const check = run.downstream;
  if (!check || run.state !== "upgraded" || check.answeredBefore.length === 0) return;
  const timeoutSec = options.downstreamTimeoutSec ?? DEFAULT_DOWNSTREAM_TIMEOUT_SEC;
  const start = Date.now();
  let missing = check.answeredBefore;
  for (;;) {
    const ok = await pool(missing, options.workers, (host) => answersOnSsh(host, options));
    missing = missing.filter((_, i) => !ok[i]);
    if (!missing.length || (Date.now() - start) / 1000 >= timeoutSec) break;
    await sleep(options.pollSec);
  }
  if (missing.length) {
    check.missingAfter = missing;
    run.state = "failed";
    run.problems.push(
      `upgraded and healthy itself, but ${missing.length} of the ${check.answeredBefore.length} routers it cut off didn't answer again within ${timeoutSec}s: ${missing.map((h) => hostLabel(h, options.planDevices)).join(", ")}`,
    );
    return;
  }
  check.backAfterSec = Math.round((Date.now() - start) / 1000);
}

export const DEFAULT_DOWNSTREAM_TIMEOUT_SEC = 600;
export const DEFAULT_ATTENDED_GAP_SEC = 60;

/**
 * With --attended-continuous, asked once before the first wave: the attended devices in this
 * run, in order, and which of them will still ask first.
 */
export function continuousQuestion(devices: PlannedDevice[], options: WaveOptions): string {
  const attended = devices.filter((d) => d.phase === "attended");
  const gap = options.attendedGapSec ?? DEFAULT_ATTENDED_GAP_SEC;
  const timeout = options.downstreamTimeoutSec ?? DEFAULT_DOWNSTREAM_TIMEOUT_SEC;
  const lines = [
    "\nAttended devices in this run, one at a time, in this order (--attended-continuous):",
  ];
  for (const d of attended) {
    lines.push(
      `  wave ${d.wave}  NN ${d.nn ?? "?"} ${d.identity} ${d.host}: ${installsLabel(d)} installs lose internet while it reboots; ${
        asksEvenWhenContinuous(d)
          ? `ASKS FIRST (${d.attendedBecause ? "core node or on the runner's path" : "the plan doesn't record why it's attended: re-plan"})`
          : "goes on its own"
      }`,
    );
  }
  lines.push(
    `Each goes only once the one before it is back healthy, every router it cut off that answered before answers again (up to ${timeout}s), and ${gap}s more have passed. The run stops at the first that doesn't come back.`,
    `Reboot the ones marked "goes on its own" without asking each time? [y]es / [N]o, stop here: `,
  );
  return lines.join("\n");
}

// ── Waves ─────────────────────────────────────────────────────────────────

export interface WaveOptions extends RunnerOptions {
  window: string;
  ignoreWindow: boolean;
  /** Before the first wave, wait for the window to open instead of stopping. */
  waitForWindow?: boolean;
  /** Ask before every wave; attended waves ask unless attendedContinuous lets them go. */
  confirmAll: boolean;
  /**
   * --attended-continuous: one go-ahead before the first wave, then attended devices go one
   * after another without asking, except those asksEvenWhenContinuous (core nodes, the runner's
   * path), which still ask.
   */
  attendedContinuous?: boolean;
  /** After an attended wave is back (downstream included), wait this long before the next wave (default 60). */
  attendedGapSec?: number;
  /** After an attended device is healthy, how long the routers it cut off may take to answer again (default 600). */
  downstreamTimeoutSec?: number;
  /** Every device in the plan, to find the routers at each NN. Default: the attended device alone. */
  planDevices?: PlannedDevice[];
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
  /** After each wave and re-check round: the results so far, to save (a run can wait a day). */
  onProgress?: (result: RunResult) => void;
  /** What the run is doing now, in a line, for the status file. */
  onStatus?: (status: string) => void;
  /**
   * Rechecks each wave on a fresh OSPF LSDB window (wave-recheck.ts): after preflight, and
   * right before the reboot. Absent: the plan is trusted as made (--no-lsdb-recheck).
   */
  recheck?: WaveRechecker;
}

export interface RunResult {
  devices: DeviceRun[];
  stoppedAt: number | null;
  stopReason: string;
  /** Re-checks of soaked canaries this run made (proof.ts). */
  rechecks?: Recheck[];
  /** Each wave rechecked on a fresh OSPF LSDB window (wave-recheck.ts). */
  lsdbRechecks?: WaveRecheckRecord[];
}

export async function runWaves(
  devices: PlannedDevice[],
  login: SshLogin,
  options: WaveOptions,
): Promise<RunResult> {
  const rechecks: Recheck[] = [];
  const lsdbRechecks: WaveRecheckRecord[] = [];
  const result = await runAllWaves(devices, login, options, rechecks, lsdbRechecks);
  return { ...result, rechecks, ...(options.recheck ? { lsdbRechecks } : {}) };
}

const keysOf = (d: PlannedDevice) => proofKeys(d.boardName ?? "", d.architecture ?? "");
const plainKey = (key: string) => key.replace(/^(board|arch) /, "");
const clock = (ms: number) => {
  const d = new Date(ms);
  return `${d.toDateString().slice(0, 10)} ${d.toTimeString().slice(0, 5)}`;
};

async function runAllWaves(
  devices: PlannedDevice[],
  login: SshLogin,
  options: WaveOptions,
  rechecks: Recheck[],
  lsdbRechecks: WaveRecheckRecord[],
): Promise<RunResult> {
  const log = options.log ?? console.log;
  const now = options.now ?? (() => new Date());
  const events = path.join(options.outDir, "events.jsonl");
  const record = (run: DeviceRun) => appendFileSync(events, `${JSON.stringify(run)}\n`);
  const all: DeviceRun[] = [];
  /** Hosts skipped in this run: at the prompt, or left alone with an update pending. */
  const skipped = new Set<string>();
  const waves = [...new Set(devices.map((d) => d.wave as number))].sort((a, b) => a - b);
  const pause = options.sleepMs ?? ((ms: number) => sleep(ms / 1000));
  const ask = options.ask ?? askAtTerminal;
  const status = (text: string) => options.onStatus?.(text);
  const progress = () =>
    options.onProgress?.({
      devices: all,
      stoppedAt: null,
      stopReason: "",
      rechecks,
      ...(options.recheck ? { lsdbRechecks } : {}),
    });
  /**
   * The wave's ready devices, rechecked on a fresh LSDB window: held devices leave the wave.
   * Returns why the run stops, or null. `asked`: a person already said go to these.
   */
  const recheckWave = (
    wave: number,
    ready: DeviceRun[],
    stage: "after-preflight" | "before-reboot",
    asked: boolean,
  ): string | null => {
    const rechecker = options.recheck;
    if (!rechecker || ready.length === 0) return null;
    const byHost = new Map(devices.map((d) => [d.host, d]));
    const outcome = rechecker.check(
      wave,
      ready.map((run) => byHost.get(run.host) as PlannedDevice),
      stage,
    );
    if ("stop" in outcome) return outcome.stop;
    lsdbRechecks.push(outcome.record);
    const held: string[] = [];
    for (const run of ready) {
      const verdict = outcome.verdicts.get(run.host);
      if (!verdict) continue;
      run.recheck = verdict;
      const hold =
        verdict.hold ??
        (stage === "before-reboot" && verdict.ask && !asked
          ? `${verdict.ask}; a person has to say go first`
          : undefined);
      if (hold) {
        run.state = "held";
        run.notes.push(`held back (${stage}): ${hold}`);
        skipped.add(run.host);
        held.push(`NN ${run.nn ?? "?"} ${run.host}: ${hold}`);
        continue;
      }
      for (const note of verdict.notes) if (!run.notes.includes(note)) run.notes.push(note);
      if (verdict.ask && stage === "after-preflight") run.notes.push(`asks first: ${verdict.ask}`);
    }
    const w = outcome.record.lsdb;
    log(
      `Wave ${wave}: rechecked on the OSPF LSDB (${w.snapshots} snapshots, ${w.from.slice(11, 16)}–${w.to.slice(11, 16)} UTC)${held.length ? `: holding back ${held.length}` : ": still fine"}${w.warnings.length ? ` (${w.warnings.join("; ")})` : ""}`,
    );
    for (const line of held) log(`  held             ${line}`);
    return null;
  };
  /** Waits until `ready()`, checking every 15 s; false if stopped (Ctrl-C, the stop file). */
  const waitFor = async (ready: () => boolean): Promise<boolean> => {
    while (!ready()) {
      if (options.shouldStop?.()) return false;
      await pause(15_000);
    }
    return true;
  };

  // --attended-continuous: one go-ahead for the whole run, from a person at the terminal.
  const continuous = Boolean(options.attendedContinuous) && !options.confirmAll;
  if (options.reboot && continuous) {
    const attendedHere = devices.filter((d) => d.phase === "attended");
    if (attendedHere.some((d) => !d.attendedBecause)) {
      log(
        "NOTE: this plan doesn't record why devices are attended (it's older than --attended-continuous), so every attended device still asks first. Re-plan to run them continuously.",
      );
    }
    if (attendedHere.some((d) => !asksEvenWhenContinuous(d))) {
      const answer = (await ask(continuousQuestion(devices, options))).trim().toLowerCase();
      if (answer !== "y" && answer !== "yes") {
        return {
          devices: all,
          stoppedAt: waves[0] ?? null,
          stopReason: "the continuous attended run wasn't confirmed",
        };
      }
      log("Confirmed: attended devices that don't need a person go without asking.");
    }
  }

  for (const [waveIndex, wave] of waves.entries()) {
    const members = devices.filter((d) => d.wave === wave);
    const attended = members.some((d) => d.phase === "attended");
    if (options.shouldStop?.()) {
      return { devices: all, stoppedAt: wave, stopReason: `stopped (Ctrl-C) before wave ${wave}` };
    }

    // ── Proof (proof.ts): canaries soaked and re-checked before anything else goes ──
    const book = options.reboot ? options.proof : undefined;
    const pinned = book ? members.filter((d) => d.phase !== "canary") : [];
    let soakWaited = false;
    if (book && pinned.length) {
      const waits = pinned
        .map((d) => book.readiness(keysOf(d), now().getTime()))
        .filter((r) => r.kind === "wait");
      if (waits.length) {
        const until = Math.max(...waits.map((w) => w.until));
        const what = [...new Set(waits.map((w) => `${w.release} on ${plainKey(w.key)}`))].join(
          ", ",
        );
        const line = `waiting until ${clock(until)} for the canaries (${what}) to soak, then for the ${options.window} window, before wave ${wave}`;
        log(`\nWave ${wave}: ${line}. To call off the rest: pnpm stop:fleet-upgrade (or Ctrl-C).`);
        status(line);
        progress();
        if (!(await waitFor(() => now().getTime() >= until))) {
          return {
            devices: all,
            stoppedAt: wave,
            stopReason: "stopped (Ctrl-C) while the canaries soaked",
          };
        }
        soakWaited = true;
      }
    }

    if (
      options.reboot &&
      !options.ignoreWindow &&
      (options.waitForWindow || soakWaited) &&
      (all.length === 0 || soakWaited) &&
      !inWindow(options.window, now())
    ) {
      const minutes = minutesUntilWindow(options.window, now());
      if (minutes > MAX_WAIT_MINUTES && !soakWaited) {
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
      status(`waiting for the ${options.window} window, before wave ${wave}`);
      if (!(await waitFor(() => inWindow(options.window, now())))) {
        return {
          devices: all,
          stoppedAt: wave,
          stopReason: "stopped (Ctrl-C) while waiting for the window",
        };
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

    // Soaked canaries are re-checked once, right before the first wave that needs them. A
    // failed re-check stops the run: that's what canaries are for.
    if (book && pinned.length) {
      const due = new Map<string, Extract<Readiness, { kind: "recheck" }>>();
      for (const d of pinned) {
        const r = book.readiness(keysOf(d), now().getTime());
        if (r.kind === "recheck") due.set(`${r.key}\u0000${r.release}`, r);
      }
      for (const r of due.values()) {
        const round = now().toISOString();
        log(
          `\nRe-checking ${r.records.length} device(s) that came back on ${r.release} (${plainKey(r.key)}) at least the soak ago`,
        );
        status(`re-checking the canaries of ${r.release} on ${plainKey(r.key)}`);
        const done = await pool(r.records, options.workers, (rec) =>
          recheckDevice(rec, r.key, round, login, options, now().getTime()),
        );
        book.addRechecks(done);
        rechecks.push(...done);
        for (const c of done) {
          log(
            `  ${c.ok ? "still healthy" : "FAILED       "} NN ${String(c.nn ?? "?").padEnd(5)} ${c.host}${c.ok ? "" : ` — ${c.problems.join("; ")}`}`,
          );
        }
        progress();
        const bad = done.filter((c) => !c.ok);
        if (bad.length) {
          return {
            devices: all,
            stoppedAt: wave,
            stopReason: `canary re-check failed: ${r.release} on ${plainKey(r.key)} isn't proven (${bad.map((c) => `NN ${c.nn ?? "?"} ${c.host}: ${c.problems.join(", ")}`).join("; ")}). Look at them; the next run re-checks again`,
          };
        }
      }
    }
    if (options.recheck) {
      const why = await options.recheck.ready({
        wave,
        shouldStop: options.shouldStop,
        pause,
        log,
        status,
      });
      if (why) return { devices: all, stoppedAt: wave, stopReason: why };
      if (options.reboot && !options.ignoreWindow && !inWindow(options.window, now())) {
        return {
          devices: all,
          stoppedAt: wave,
          stopReason: `the ${options.window} window closed while the OSPF LSDB was watched before wave ${wave}`,
        };
      }
    }
    status(`wave ${wave} of ${waves.at(-1)}: ${members.length} devices`);

    log(`\nWave ${wave}: ${members.length} devices — preflight`);
    const runs = await pool(members, options.workers, (d) => preflight(d, login, options));
    all.push(...runs);
    // Whatever happens from here on (a stop, Ctrl-C, an error), a download on a device this
    // wave didn't reboot is cancelled before the run moves on or ends.
    try {
      for (const run of runs) {
        log(
          `  ${run.state.padEnd(17)} NN ${String(run.nn).padEnd(5)} ${run.host.padEnd(15)} ${run.identity}${run.address ? ` (now at ${run.address})` : ""}${run.problems.length ? ` — ${run.problems.join("; ")}` : ""}${run.keeps?.length ? ` (keeps ${run.keeps.join(", ")})` : ""}${run.notes.length ? ` — ${run.notes.join("; ")}` : ""}`,
        );
      }
      // Not rebooted this run: anything planned to go after them gets the same warning as a skip.
      for (const run of runs) if (run.state === "update-pending") skipped.add(run.host);
      // Devices that answered but aren't ready are just left out; only unreachable ones say
      // something about the path to the rest of the wave.
      const unreachable = runs.filter((r) => r.state === "preflight-failed" && r.unreachable);
      let ready = runs.filter((r) => r.state === "ready");
      if (unreachable.length > Math.max(options.maxPreflightFailed * members.length, 0)) {
        runs.forEach(record);
        const which = unreachable
          .map((r) => `NN ${r.nn ?? "?"} ${r.host} (${r.problems[0] ?? "no answer"})`)
          .join(", ");
        return {
          devices: all,
          stoppedAt: wave,
          stopReason: `${unreachable.length} of ${members.length} devices in wave ${wave} couldn't be reached in preflight: ${which}. Check the path from this runner to them (--max-preflight-failed to allow more)`,
        };
      }

      // The wave on a fresh LSDB window: what's no longer safe is held back. In a dry run too.
      const stopRecheck = recheckWave(wave, ready, "after-preflight", false);
      if (stopRecheck) {
        runs.forEach(record);
        return { devices: all, stoppedAt: wave, stopReason: stopRecheck };
      }
      ready = ready.filter((r) => r.state === "ready");
      const mustAsk = ready.some((r) => r.recheck?.ask);

      // Attended: which routers it cuts off answer now. They must answer again before the run
      // moves on. Taken in a dry run too, so the person sees it before the night.
      if (attended) {
        const byHost = new Map(members.map((d) => [d.host, d]));
        for (const run of ready) {
          const plannedHere = byHost.get(run.host) as PlannedDevice;
          // The NNs it cuts off on the fresh LSDB count too.
          const newNns = run.recheck?.newNns ?? [];
          const planned = newNns.length
            ? {
                ...plannedHere,
                outageNnsWorstCase: [
                  ...(plannedHere.outageNnsWorstCase ?? plannedHere.outageNns ?? []),
                  ...newNns,
                ],
              }
            : plannedHere;
          run.downstream = await downstreamBaseline(planned, options);
          const line = describeDownstream(run.downstream, options.planDevices);
          run.notes.push(line);
          log(`  NN ${run.nn ?? "?"} ${run.identity}: ${line}`);
        }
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

      const asks =
        options.confirmAll ||
        mustAsk ||
        (attended && (!continuous || members.some(asksEvenWhenContinuous)));
      if (attended && !asks) {
        log(
          `Wave ${wave}: attended, going without asking (--attended-continuous, confirmed at the start)`,
        );
      }
      if (asks) {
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

      // ── Download, right before the reboot ──────────────────────────────
      const toDownload = ready.filter((run) => run.needsDownload);
      if (toDownload.length) {
        log(`Wave ${wave}: downloading on ${toDownload.length} devices from ${options.channel}`);
        const byHost = new Map(members.map((d) => [d.host, d]));
        const outcomes = await pool(toDownload, options.workers, (run) =>
          downloadNow(byHost.get(run.host) as PlannedDevice, run, login, options),
        );
        for (const run of toDownload) {
          if (run.state === "ready") continue;
          log(
            `  ${run.state.padEnd(17)} NN ${String(run.nn).padEnd(5)} ${run.host.padEnd(15)} ${run.identity} — ${[...run.problems, ...run.notes].join("; ")}`,
          );
        }
        // Many failed downloads (not "no room", but errors) say more about MikroTik's update
        // server or the path than the devices: stop, as for unreachable devices in preflight.
        const errors = outcomes.filter((outcome) => outcome === "error").length;
        if (errors > Math.max(options.maxPreflightFailed * toDownload.length, 0)) {
          runs.forEach(record);
          return {
            devices: all,
            stoppedAt: wave,
            stopReason: `${errors} of ${toDownload.length} downloads in wave ${wave} failed: check MikroTik's update server and the path to it (--max-preflight-failed to allow more)`,
          };
        }
      }
      if (options.shouldStop?.()) {
        runs.forEach(record);
        return {
          devices: all,
          stoppedAt: wave,
          stopReason: `stopped (Ctrl-C) before rebooting wave ${wave}`,
        };
      }
      // Downloads can take a couple of minutes: don't start rebooting after the window has closed.
      if (!options.ignoreWindow && !inWindow(options.window, now())) {
        runs.forEach(record);
        return {
          devices: all,
          stoppedAt: wave,
          stopReason: `the ${options.window} window closed before wave ${wave} was rebooted`,
        };
      }
      // Prompts and downloads take minutes: once more on the newest LSDB, right before the reboot.
      const stopLast = recheckWave(
        wave,
        ready.filter((run) => run.state === "ready"),
        "before-reboot",
        asks,
      );
      if (stopLast) {
        runs.forEach(record);
        return { devices: all, stoppedAt: wave, stopReason: stopLast };
      }
      const going = ready.filter((run) => run.state === "ready");
      if (going.length === 0) {
        runs.forEach(record);
        continue;
      }

      log(`Wave ${wave}: rebooting ${going.length} devices`);
      await Promise.all(going.map((run) => rebootAndVerify(run, login, options)));
      if (going.some((run) => run.state === "upgraded" && run.downstream?.answeredBefore.length)) {
        log(`Wave ${wave}: back; waiting for the routers it cut off to answer again`);
        await Promise.all(going.map((run) => awaitDownstream(run, options)));
      }
      // Each device back healthy is evidence for its release on its kind of hardware.
      for (const run of going) {
        const evidence = recordFromRun(run);
        if (evidence) options.proof?.add(evidence);
      }
      runs.forEach(record);
      for (const run of going) {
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
                }${
                  run.downstream?.backAfterSec !== undefined
                    ? `, the ${run.downstream.answeredBefore.length} routers it cut off answer again ${run.downstream.backAfterSec}s after that`
                    : ""
                }`
              : run.state === "not-rebooted"
                ? ` — ${run.notes.at(-1)}`
                : ` — ${run.problems.join("; ")}`
          }`,
        );
        if (run.warnings?.length) log(`    WARNING: ${run.warnings.join("; ")}`);
      }
      const failed = going.filter((r) => r.state === "failed");
      if (failed.length > 0) {
        return {
          devices: all,
          stoppedAt: wave,
          stopReason: `${failed.length} device(s) in wave ${wave} didn't come back healthy: ${failed.map((r) => r.host).join(", ")}`,
        };
      }
      // After an attended reboot, give what the checks can't see (routerless nodes, members'
      // routers) a moment before the next wave. Ctrl-C ends the wait and the run.
      const gapSec = options.attendedGapSec ?? DEFAULT_ATTENDED_GAP_SEC;
      const isLast = waveIndex === waves.length - 1;
      if (attended && !isLast && gapSec > 0 && going.some((r) => r.state === "upgraded")) {
        log(`Wave ${wave}: waiting ${gapSec}s before the next wave (--attended-gap)`);
        for (let left = gapSec * 1000; left > 0; left -= 5_000) {
          if (options.shouldStop?.()) {
            return {
              devices: all,
              stoppedAt: waves[waveIndex + 1],
              stopReason: `stopped (Ctrl-C) after wave ${wave}, before wave ${waves[waveIndex + 1]}`,
            };
          }
          await pause(Math.min(left, 5_000));
        }
      }
    } finally {
      if (options.reboot) {
        const byHost = new Map(members.map((d) => [d.host, d]));
        const before = new Map(runs.map((run) => [run.host, run.staged]));
        await cancelLeftovers(runs, byHost, login, options, log);
        // A second line for each device it touched: events.jsonl is a log, latest last.
        for (const run of runs) if (before.get(run.host) && run.state !== "upgraded") record(run);
      }
      progress();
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
    const worst = planned.outageNnsWorstCase ?? [];
    const extra = worst.filter((nn) => !(planned.outageNns ?? []).includes(nn));
    if (extra.length) {
      const worstInstalls = planned.outageInstallsWorstCase ?? installs;
      lines.push(
        `    worst case: ${worstInstalls} installs, also NNs ${extra.slice(0, 12).join(", ")}${extra.length > 12 ? ` (+${extra.length - 12} more)` : ""} (links that may run through its equipment)`,
      );
    }
    if ((planned.cutsOffManagement ?? 0) > 0) {
      lines.push(
        `    the runner also loses ${planned.cutsOffManagement} more router${planned.cutsOffManagement === 1 ? "" : "s"} until it's back`,
      );
    } else if ((planned.cutsOffManagementWorstCase ?? 0) > 0) {
      lines.push(
        `    the runner may also lose ${planned.cutsOffManagementWorstCase} more router${planned.cutsOffManagementWorstCase === 1 ? "" : "s"} until it's back (worst case)`,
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
  --channel CHANNEL         the update channel to download from, right before each wave reboots:
                            long-term (default) or stable. Another channel's download is replaced
  --window HH:MM-HH:MM      only start waves inside this local-time window (default 03:00-06:00).
                            Started before it, the run waits for it to open (at most 12 h)
  --ignore-window           start waves at any time
  --confirm                 ask before every wave (attended waves ask anyway, unless
                            --attended-continuous: y reboots, s skips the wave and carries on,
                            anything else stops)
  --attended-continuous     attended devices go one after another without asking, after one
                            go-ahead at the start. Core nodes (exits, Supernodes, POPs) and devices
                            on the runner's path still ask. Needs a plan made since this option
                            existed; with an older one, every attended device asks
  --attended-gap N          seconds to wait after an attended wave is back before the next wave
                            (default 60)
  --downstream-timeout N    after an attended device is healthy, seconds for the routers its reboot
                            cut off (those that answered before it) to answer again; one that
                            doesn't fails the device and stops the run (default 600)
  --soak-hours N             outside the canary phase, a release must be proven on the device's
                            board class (else its architecture): devices of that class came back
                            healthy on it at least N hours ago (default 20), and are still healthy
                            when re-checked. A run waits for its canaries to soak, then for the
                            window. pnpm stop:fleet-upgrade calls it off
  --allow-unproven-release WHY
                            reboot into releases that aren't proven on the device's board class;
                            WHY is logged and saved in results.json
  --download-timeout N      seconds one device's download may take (default 600)
  --ram-headroom-mib N      free RAM to keep after the download where the root is a RAM disk
                            (default 32: the fleet's low-memory.reboot threshold)
  --space-margin-kib N      free flash to leave after the download elsewhere (default 512)
  --binary-backup           also save and download a binary backup before rebooting (uses flash)
  --reboot-timeout N        seconds to wait for a device to come back (default 900)
  --settle-timeout N        seconds to wait for OSPF/interfaces/wireless to return (default 600)
  --stable-min N            only OSPF neighbours and wireless peers up this many minutes before the
                            reboot must come back (default 60)
  --internet-timeout N      after settling, seconds for internet that worked before the reboot to
                            work again, from the device and (bridged devices) the node's router
                            (default 180)
  --poll N                  seconds between checks (default 15)
  --wireless-ratio R        share of the stable wireless peers (not WDS) that must return, rounded
                            up: with fewer than 5, all of them (default 0.8)
  --max-preflight-failed R  stop if more than this share of a wave can't be reached in preflight
                            (default 0.2); devices that answer but aren't ready are left out
                            without counting
  --workers N               devices checked at once (default 16)
  --plan PLAN               which upgrade plan: a file, its data/<stamp> folder, or its stamp
                            (e.g. 20261202-045946). Default: the newest under data (with a warning
                            if it's over 7 days old)
  --output-dir DIR          default data/upgrade-<stamp>-<dry-run|reboot>

OSPF recheck (each wave is judged again on a fresh LSDB window, after preflight and right
before the reboot; devices it's no longer safe for are held back, not rebooted):
  --lsdb-window MIN         minutes of the OSPF LSDB to judge each wave on (default ${DEFAULT_RECHECK_WINDOW_MIN}). The
                            LSDB is watched from the start of the run; a --reboot run waits for a
                            whole window before its first wave
  --lsdb-interval SEC       seconds between LSDB polls (default ${DEFAULT_RECHECK_INTERVAL_SEC})
  --max-lsdb-age SEC        stop the run if the newest LSDB poll that worked is older than this
                            when a wave is judged (default ${DEFAULT_MAX_LSDB_AGE_SEC})
  --ospf-api-prefix URL     the OSPF API (default OSPF_API_PREFIX, else the public API)
  --no-lsdb-recheck WHY     trust the plan as made (needed for plans older than the recheck);
                            WHY is logged and saved in results.json`;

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
      channel: { type: "string", default: "long-term" },
      window: { type: "string", default: "03:00-06:00" },
      "ignore-window": { type: "boolean", default: false },
      // The default now; still accepted so old command lines work.
      "wait-for-window": { type: "boolean", default: false },
      "ram-headroom-mib": { type: "string", default: String(DEFAULT_RAM_HEADROOM / 1024 / 1024) },
      "space-margin-kib": { type: "string", default: String(DEFAULT_SPACE_MARGIN / 1024) },
      "download-timeout": { type: "string", default: String(DEFAULT_DOWNLOAD_TIMEOUT_SEC) },
      confirm: { type: "boolean", default: false },
      "attended-continuous": { type: "boolean", default: false },
      "attended-gap": { type: "string", default: String(DEFAULT_ATTENDED_GAP_SEC) },
      "downstream-timeout": { type: "string", default: String(DEFAULT_DOWNSTREAM_TIMEOUT_SEC) },
      "canary-override": { type: "string" },
      "soak-hours": { type: "string", default: String(DEFAULT_SOAK_HOURS) },
      "allow-unproven-release": { type: "string" },
      "binary-backup": { type: "boolean", default: false },
      "reboot-timeout": { type: "string", default: "900" },
      "settle-timeout": { type: "string", default: "600" },
      "stable-min": { type: "string", default: "60" },
      "internet-timeout": { type: "string", default: "180" },
      poll: { type: "string", default: "15" },
      "wireless-ratio": { type: "string", default: "0.8" },
      "max-preflight-failed": { type: "string", default: "0.2" },
      workers: { type: "string", default: "16" },
      "output-dir": { type: "string" },
      "lsdb-window": { type: "string", default: String(DEFAULT_RECHECK_WINDOW_MIN) },
      "lsdb-interval": { type: "string", default: String(DEFAULT_RECHECK_INTERVAL_SEC) },
      "max-lsdb-age": { type: "string", default: String(DEFAULT_MAX_LSDB_AGE_SEC) },
      "ospf-api-prefix": { type: "string" },
      "no-lsdb-recheck": { type: "string" },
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

  const resolvedPlan = resolvePlan(args.plan, DEFAULT_FLEET_DATA);
  const planPath = resolvedPlan.path;
  const plan = JSON.parse(readFileSync(planPath, "utf8")) as UpgradePlan;
  warnIfStale("the plan", planPath, "re-run pnpm plan:fleet-upgrade");
  const versions = planVersionPolicy(plan.options, planPath);
  const devices = selectDevices(plan, selection);

  if (args["canary-override"]) {
    throw new Error(
      '--canary-override is gone: releases are proven per board class now, from every earlier run, not by one plan\'s canaries (see upgrade/README.md). To reboot into an unproven release anyway: --allow-unproven-release "reason"',
    );
  }
  // pnpm stop:fleet-upgrade: no new reboot run until it's cleared.
  const stopped = readStop(DEFAULT_FLEET_DATA);
  if (stopped) {
    const why = `A stop is in place (${stopFile(DEFAULT_FLEET_DATA)}): ${stopped}`;
    if (args.reboot) throw new Error(`${why}\nTo run again: pnpm stop:fleet-upgrade --clear`);
    console.warn(`WARNING (a --reboot run would refuse): ${why}`);
  }
  const unproven = args["allow-unproven-release"];
  const soakHours = Number(args["soak-hours"]);
  if (!Number.isFinite(soakHours) || soakHours < 0) {
    throw new Error(`--soak-hours must be a number of hours, not ${args["soak-hours"]}`);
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

  // Proof per release and board class (proof.ts), from every earlier --reboot run.
  const book = loadProofBook(DEFAULT_FLEET_DATA, soakHours * 3600, outDir);
  const pinnedKeys = devices
    .filter((d) => d.phase !== "canary")
    .flatMap((d) => {
      const keys = proofKeys(d.boardName ?? "", d.architecture ?? "");
      return [book.keyFor(keys).key];
    });
  if (pinnedKeys.length) {
    if (unproven) console.warn(`WARNING: proof per board class is off (${unproven})`);
    else {
      console.log(
        `Proof (releases come back healthy, soaked ${soakHours} h and re-checked, per board class):`,
      );
      for (const line of book.summary(pinnedKeys, Date.now())) console.log(`  ${line}`);
    }
  }

  const float = (value: string) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) throw new Error(`Not a number: ${value}`);
    return n;
  };
  const wirelessRatio = float(args["wireless-ratio"]);
  if (wirelessRatio > 1) {
    throw new Error(`--wireless-ratio must be at most 1, not ${wirelessRatio}`);
  }
  const channel = args.channel as Channel;
  if (!CHANNELS.includes(channel)) {
    throw new Error(`--channel must be one of ${CHANNELS.join(", ")}, not ${args.channel}`);
  }
  const options: WaveOptions = {
    reboot: args.reboot,
    channel,
    versions,
    proof: unproven ? undefined : book,
    binaryBackup: args["binary-backup"],
    outDir,
    rebootTimeoutSec: float(args["reboot-timeout"]),
    settleTimeoutSec: float(args["settle-timeout"]),
    internetTimeoutSec: float(args["internet-timeout"]),
    pollSec: float(args.poll),
    connectTimeoutSec: 20,
    wirelessRatio,
    stableSec: float(args["stable-min"]) * 60,
    knownMoves: loadKnownMoves(DEFAULT_FLEET_DATA),
    ramHeadroom: float(args["ram-headroom-mib"]) * 1024 * 1024,
    spaceMargin: float(args["space-margin-kib"]) * 1024,
    downloadTimeoutSec: float(args["download-timeout"]),
    window: args.window,
    ignoreWindow: args["ignore-window"],
    // Started before the window: wait for it (the default; --ignore-window starts now).
    waitForWindow: true,
    confirmAll: args.confirm,
    attendedContinuous: args["attended-continuous"],
    attendedGapSec: float(args["attended-gap"]),
    downstreamTimeoutSec: float(args["downstream-timeout"]),
    planDevices: plan.devices,
    maxPreflightFailed: float(args["max-preflight-failed"]),
    workers: Math.max(1, Number.parseInt(args.workers, 10) || 16),
  };
  inWindow(options.window, new Date()); // validate early

  // ── The OSPF recheck (wave-recheck.ts) ──────────────────────────────────
  const noRecheck = args["no-lsdb-recheck"];
  if (noRecheck !== undefined && !noRecheck.trim()) {
    throw new Error('--no-lsdb-recheck needs a reason: --no-lsdb-recheck "why"');
  }
  const recheckMinutes = float(args["lsdb-window"]);
  const recheckInterval = Math.max(5, float(args["lsdb-interval"]));
  const maxLsdbAge = float(args["max-lsdb-age"]);
  if (recheckMinutes < 1) {
    throw new Error(
      '--lsdb-window must be at least 1 minute (to trust the plan as made: --no-lsdb-recheck "why")',
    );
  }
  let recheckProblem: string | null = null;
  let rechecker: WaveRechecker | undefined;
  let watcher: ReturnType<typeof watchLsdb> | undefined;
  if (noRecheck) {
    console.warn(`WARNING: waves aren't rechecked on a fresh OSPF LSDB (${noRecheck})`);
  } else {
    const contextPath = contextFileFor(planPath);
    recheckProblem = contextProblem(plan, contextPath);
    if (!recheckProblem && !existsSync(plan.inventory)) {
      recheckProblem = `the survey inventory the plan was made from is missing: ${plan.inventory}`;
    }
    if (recheckProblem) {
      const why = `Can't recheck waves on a fresh OSPF LSDB: ${recheckProblem}`;
      if (args.reboot) {
        throw new Error(
          `${why}\nRe-plan, or (knowing the plan may be stale) --no-lsdb-recheck "why"`,
        );
      }
      console.warn(`WARNING (a --reboot run would refuse): ${why}`);
    } else {
      const prefix = args["ospf-api-prefix"];
      watcher = watchLsdb({
        intervalSec: recheckInterval,
        keepMinutes: recheckMinutes + 5,
        fetch: async (signal) => {
          const live = await fetchLiveLsdb({ apiPrefix: prefix, signal });
          return { lsdb: live.lsdb, source: live.source };
        },
      });
      rechecker = createWaveRechecker({
        plan,
        context: loadContext(contextPath),
        inventory: loadInventory(plan.inventory).devices,
        watcher,
        minutes: recheckMinutes,
        maxAgeSec: maxLsdbAge,
        saveDir: path.join(outDir, "lsdb"),
        waitForWindow: args.reboot,
      });
    }
  }

  const waves = new Set(devices.map((d) => d.wave)).size;
  console.log(describePlan(resolvedPlan));
  console.log(
    `${mode === "reboot" ? "REBOOTING" : "Dry run"}: ${devices.length} devices in ${waves} waves → v6 ${versions.v6.target}, v7 ${versions.v7.target}; output ${outDir}`,
  );
  if (rechecker) console.log(rechecker.describe());

  // Ctrl-C: let the wave in progress finish (rebooted devices still need checking), start no more.
  const stopping = onCtrlC({
    stop: "Finishing this wave, then stopping. (Press Ctrl-C again to quit now; rebooted devices then go unchecked.)",
    quit: "Quitting now. Run pnpm check:fleet-upgrade on this wave, and cancel any download it left: pnpm stage:fleet-upgrade (this run's selection) --cancel",
  });
  // Results are saved as the run goes (after each wave, and before waiting): a run can wait a
  // day for its canaries, and what it learned mustn't be lost if it's interrupted.
  const saveResults = (result: RunResult) =>
    writeFileAtomic(
      path.join(outDir, "results.json"),
      `${JSON.stringify(
        {
          planPath,
          mode,
          ...(unproven ? { allowUnprovenRelease: unproven } : {}),
          lsdbRecheck: rechecker
            ? { minutes: recheckMinutes, intervalSec: recheckInterval, maxAgeSec: maxLsdbAge }
            : { off: noRecheck ?? recheckProblem },
          result,
        },
        null,
        2,
      )}\n`,
    );
  const started = new Date();
  const writeStatus = (now: string) => {
    if (!args.reboot) return;
    writeFileAtomic(
      statusFile(DEFAULT_FLEET_DATA),
      [
        `Updated ${new Date().toISOString()}`,
        `Now: ${now}`,
        "",
        `Run: pid ${process.pid}, started ${started.toISOString()}, output ${outDir}`,
        `Plan: ${planPath}`,
        `Selection: ${process.argv.slice(2).join(" ")}`,
        'To call off the rest: pnpm stop:fleet-upgrade --reason "why"',
        rechecker
          ? `OSPF: each wave rechecked on the last ${recheckMinutes} min of the LSDB`
          : `OSPF: waves NOT rechecked on a fresh LSDB (${noRecheck ?? recheckProblem})`,
        "",
        ...(unproven
          ? [`Proof per board class is off: ${unproven}`]
          : ["Proof:", ...book.summary(pinnedKeys, Date.now()).map((line) => `  ${line}`)]),
        "",
      ].join("\n"),
    );
  };
  writeStatus("starting");
  // What was saved last: an error mid-run keeps it (and its proof) rather than overwriting it.
  let lastProgress: RunResult | null = null;
  const result = await runWaves(
    devices,
    { username, password },
    {
      ...options,
      shouldStop: () => stopping() || readStop(DEFAULT_FLEET_DATA) !== null,
      onProgress: (progress) => {
        lastProgress = progress;
        saveResults(progress);
      },
      onStatus: writeStatus,
      recheck: rechecker,
    },
  )
    .catch(
      (error): RunResult => ({
        ...(lastProgress ?? { devices: [], stoppedAt: null }),
        stopReason: errorMessage(error),
      }),
    )
    .finally(() => watcher?.stop());
  saveResults(result);
  const stopNote = readStop(DEFAULT_FLEET_DATA);
  writeStatus(
    result.stopReason
      ? `stopped: ${result.stopReason}${stopNote ? ` (stop file: ${stopNote})` : ""}`
      : "done",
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
  const heldHere = result.devices.filter((d) => d.state === "held");
  if (heldHere.length) {
    console.log(
      `\nHeld back on the fresh OSPF LSDB (not rebooted; a new plan picks them up): ${heldHere.map((d) => `NN ${d.nn} ${d.host}`).join(", ")}`,
    );
  }
  const pendingHere = result.devices.filter((d) => d.state === "update-pending");
  if (pendingHere.length) {
    console.log(
      `\nLeft alone, RouterOS's own updater has a release downloaded (it installs on their next reboot): ${pendingHere.map((d) => `NN ${d.nn} ${d.host}`).join(", ")}`,
    );
  }
  const suspect = result.devices.filter((d) => d.state === "compromise-signs");
  if (suspect.length) {
    console.log("\nSIGNS OF COMPROMISE (not rebooted; their logs are saved; a person looks):");
    for (const d of suspect) {
      console.log(`  CRITICAL NN ${d.nn} ${d.host} ${d.identity}: ${d.audit?.critical.join("; ")}`);
      console.log(`    log: ${d.audit?.logFile}; then: pnpm audit:fleet --host ${d.host}`);
    }
    process.exitCode = 3;
  }
  const leftStaged = result.devices.filter((d) => d.staged && d.state !== "upgraded");
  if (leftStaged.length) {
    console.log(
      `\nSTILL DOWNLOADED, NOT REBOOTED (installs on the next reboot, whatever causes it): ${leftStaged.map((d) => `NN ${d.nn} ${d.host}`).join(", ")}\nCancel: pnpm stage:fleet-upgrade --host ${leftStaged.map((d) => d.host).join(",")} --cancel`,
    );
    process.exitCode = Math.max(Number(process.exitCode ?? 0), 2);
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
    process.exitCode = Math.max(Number(process.exitCode ?? 0), 2);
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
