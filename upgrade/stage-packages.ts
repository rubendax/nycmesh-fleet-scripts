/**
 * Stage the upgrade on the devices in an upgrade plan (see the runbook in
 * upgrade/README.md): RouterOS's own updater downloads the release, and the
 * device installs it on its next reboot, which pnpm upgrade:fleet does and
 * checks. Never reboots anything. See pending-update.ts for what was tested.
 *
 * Modes (exactly one; --check is the default):
 *   --check           connect and check every selected device; change nothing.
 *   --download        check, then on devices that pass: set the update channel
 *                     (--channel, default long-term), check for updates, and if
 *                     the channel offers a patched release (newer, same major
 *                     version), download it. If the download leaves too little
 *                     free RAM (or flash), it's cancelled again.
 *   --cancel          undo staging: cancel the updater's download, and delete
 *                     RouterOS package files left in the root directory.
 *   --remove-uploads  only delete RouterOS package files left in the root
 *                     directory by the old upload-based staging; a download is
 *                     left alone.
 *
 * A download installs on the device's next reboot, whatever causes it (a
 * power cut, the watchdog). That's accepted: see the plan. Download on the
 * night of the reboot, or --cancel to postpone.
 *
 * The per-device checks:
 * - the device is still who the plan says it is (identity), and still needs
 *   the upgrade;
 * - nothing else waits to install: no .npk file in the root directory, and no
 *   download of a release we wouldn't upgrade to (an unpatched or testing one,
 *   or v6 → v7). That's left alone (update-pending), not a failure;
 * - room for the download: free memory on devices with a flash/ directory
 *   (their root is a RAM disk, and the download is held in RAM), else
 *   free-hdd-space. Estimated before (estimateDownloadBytes), measured after.
 *
 * Usage (from the repo root, with .env present):
 *   pnpm stage:fleet-upgrade --phase canary                 # check only
 *   pnpm stage:fleet-upgrade --phase canary --download
 *   pnpm stage:fleet-upgrade --night 2 --wave 3,4 --download
 *   pnpm stage:fleet-upgrade --nn 227 --cancel
 */

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { FLEET_DATA_DIR } from "../lib/data-dir.ts";
import { formatStamp, writeFileAtomic } from "../lib/files.ts";
import { warnIfStale } from "../lib/freshness.ts";
import { type InventoryDevice, loadInventory } from "../lib/inventory.ts";
import { onCtrlC } from "../lib/routeros/cli.ts";
import { parseKeyValuePrint, parseSize, parseTerse } from "../lib/routeros/parse.ts";
import type { SshLogin } from "../lib/routeros/readonly-ssh.ts";
import {
  CHANNELS,
  type Channel,
  type UpdateState,
  bareVersion,
  estimateDownloadBytes,
  judgeUpdate,
  parseUpdateState,
  releaseProblem,
  updateStateProblem,
} from "./pending-update.ts";
import { type Selection, describePlan, resolvePlan, selectDevices } from "./plan.ts";
import {
  type RemoteFile,
  type StagingSession,
  isPackageFile,
  openStagingSession,
} from "./staging-ssh.ts";
import {
  type RosVersion,
  type VersionPolicy,
  loadVersionPolicy,
  parseRosVersion,
  planVersionPolicy,
  upgradeNeed,
  versionsFile,
} from "./versions.ts";
import type { PlannedDevice, UpgradePlan } from "./wave-planner.ts";

const DEFAULT_FLEET_DATA = FLEET_DATA_DIR;

const CONNECT_TIMEOUT_SEC = 20;
const PRINT_TIMEOUT_SEC = 25;
const SFTP_TIMEOUT_SEC = 30;
const CHECK_TIMEOUT_SEC = 60;
/** After the download command returns (or times out): how long to wait for "Downloaded". */
const SETTLE_POLLS = 12;
const SETTLE_POLL_SEC = 5;

/**
 * Default free RAM to keep after the download, on devices whose root is a RAM
 * disk. 32 MiB is the threshold of the fleet's low-memory.reboot script, which
 * reboots a device between 02:00 and 03:00 when free memory is below it, and a
 * reboot installs the download.
 */
export const DEFAULT_RAM_HEADROOM = 32 * 1024 * 1024;
/** Default free flash to leave after the download, where the root isn't a RAM disk. */
export const DEFAULT_SPACE_MARGIN = 512 * 1024;
/** Default seconds one download may take. */
export const DEFAULT_DOWNLOAD_TIMEOUT_SEC = 600;

/** What the combined RouterOS 6 package contains: these aren't extra packages. */
export const V6_BUNDLED = new Set([
  "system",
  "wireless",
  "dhcp",
  "security",
  "advanced-tools",
  "hotspot",
  "mpls",
  "routing",
  "ppp",
  "ipv6",
]);

/**
 * Enabled packages outside the main one. RouterOS 6: anything outside the
 * combined bundle. RouterOS 7: everything except routeros itself (wireless,
 * wifi-qcom… included). The updater downloads them too.
 */
export function extraPackageNames(enabled: string[], major = 6): string[] {
  if (major >= 7) return enabled.filter((name) => !/^routeros/.test(name));
  return enabled.filter((name) => !V6_BUNDLED.has(name) && !/^routeros/.test(name));
}

// ── Checks (pure) ─────────────────────────────────────────────────────────

export interface DeviceFacts {
  identity: string;
  version: string;
  arch: string;
  board: string;
  freeHdd: number | null;
  freeMemory: number | null;
  /** Enabled packages, by name. */
  packages: string[];
  rootFiles: RemoteFile[];
  /** RouterOS's own updater: what's downloaded, the channel, the latest release it knows of. */
  update: UpdateState;
}

export interface CheckOptions {
  /** Fixed versions (from the plan, or versions.json with --from-survey). */
  versions: VersionPolicy;
  /** Free flash to leave on top of the download, where the root isn't a RAM disk (bytes). */
  spaceMargin: number;
  /** Free RAM to keep after the download on RAM-disk devices (bytes). */
  ramHeadroom: number;
  /** The update channel the fleet upgrade downloads from: only its downloads are kept. */
  channel: Channel;
}

export interface CheckResult {
  /** A download would go ahead. */
  ok: boolean;
  /** Nothing to do: the device no longer needs the upgrade. */
  skip: boolean;
  /** Something else is waiting to install: leave the device alone. */
  updatePending: boolean;
  /** A patched release is already downloaded from our channel: this version. */
  downloaded: string | null;
  /** A download from another channel (this one), which --download cancels and replaces. */
  replace: string | null;
  hasFlashDir: boolean;
  /** The estimated download, for the room check (bytes). */
  estimate: number;
  problems: string[];
  notes: string[];
}

export function checkDevice(
  planned: Pick<PlannedDevice, "identity" | "host">,
  facts: DeviceFacts,
  options: CheckOptions,
): CheckResult {
  const problems: string[] = [];
  const notes: string[] = [];
  const result: CheckResult = {
    ok: false,
    skip: false,
    updatePending: false,
    downloaded: null,
    replace: null,
    hasFlashDir: facts.rootFiles.some((f) => f.isDirectory && f.name === "flash"),
    estimate: 0,
    problems,
    notes,
  };

  if (planned.identity && facts.identity !== planned.identity) {
    problems.push(`identity is "${facts.identity}", the plan says "${planned.identity}"`);
  }

  const need = upgradeNeed(facts.version, options.versions);
  if (need !== "upgrade-v6" && need !== "upgrade-v7") {
    result.skip = true;
    notes.push(`now on ${facts.version || "an unknown version"} (${need}); nothing to do`);
    return result;
  }

  const decision = judgeUpdate(facts.update, facts.version, options.versions, options.channel);
  if (decision.kind === "skip") {
    result.updatePending = true;
    notes.push(decision.note);
    return result;
  }
  const updateProblem = updateStateProblem(facts.update);
  if (updateProblem) problems.push(updateProblem);
  if (decision.kind === "use") {
    result.downloaded = decision.version;
    notes.push(decision.note);
  }
  if (decision.kind === "other-channel") {
    result.replace = decision.from;
    notes.push(decision.note);
  }

  // A package file installs on the same reboot, next to (or instead of) the download.
  for (const file of facts.rootFiles) {
    if (file.isDirectory || !file.name.toLowerCase().endsWith(".npk")) continue;
    problems.push(
      `a package file is waiting to install on the next reboot: ${file.name}${isPackageFile(file.name) ? " (--remove-uploads deletes it)" : ""}`,
    );
  }

  const major = (parseRosVersion(facts.version) as RosVersion).major;
  const extras = extraPackageNames(facts.packages, major);
  if (extras.length) notes.push(`extra packages, downloaded with it: ${extras.join(", ")}`);
  result.estimate = estimateDownloadBytes(major, facts.arch, extras);
  // Replacing a download: cancelling it frees what it holds, and the new one is measured after.
  if (!result.downloaded && !result.replace) {
    if (result.hasFlashDir) {
      // The root is a RAM disk here; the download is held in RAM until the reboot.
      const needed = result.estimate + options.ramHeadroom;
      if (facts.freeMemory === null) problems.push("can't read free-memory");
      else if (facts.freeMemory < needed) {
        problems.push(
          `not enough free memory: ${mib(facts.freeMemory)} free, about ${mib(needed)} needed to stay above ${mib(options.ramHeadroom)} after the download (--ram-headroom-mib)`,
        );
      }
    } else {
      const needed = result.estimate + options.spaceMargin;
      if (facts.freeHdd === null) problems.push("can't read free-hdd-space");
      else if (facts.freeHdd < needed) {
        problems.push(
          `not enough storage: ${mib(facts.freeHdd)} free, about ${mib(needed)} needed`,
        );
      }
    }
  }

  result.ok = problems.length === 0;
  return result;
}

const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

// ── Per device ────────────────────────────────────────────────────────────

export type Mode = "check" | "download" | "cancel" | "remove-uploads";

export type Outcome =
  | "ready" // check: would download
  | "downloaded" // download: a patched release is downloaded now
  | "already-downloaded"
  | "cancelled"
  | "nothing-to-cancel"
  | "removed"
  | "nothing-to-remove"
  | "skip" // no longer needs the upgrade
  | "update-pending" // something else is waiting to install: left alone, not a failure
  | "blocked" // a check failed
  | "error"; // couldn't connect, or something failed mid-way

export interface DeviceResult {
  host: string;
  nn: number | null;
  identity: string;
  phase: string;
  night: number | null;
  wave: number | null;
  outcome: Outcome;
  problems: string[];
  notes: string[];
  version?: string;
  arch?: string;
  board?: string;
  freeHdd?: number | null;
  freeMemory?: number | null;
  hasFlashDir?: boolean;
  /** The update channel the device ends up on. */
  channel?: string;
  /** The release downloaded and waiting for the reboot. */
  release?: string;
  downloadSec?: number;
  durationMs: number;
}

export interface RunOptions extends CheckOptions {
  mode: Mode;
  downloadTimeoutSec: number;
  /**
   * The upgrade runner's version pin: why the release the channel offers mustn't be downloaded,
   * or null. Checked after checking for updates, before downloading.
   */
  releaseVeto?: (release: string) => string | null;
  /** Tests only. */
  sshPort?: number;
  /** Tests only (the runner's): where a planned host really listens. */
  connectTo?: (host: string) => { host: string; port: number };
  /** Tests only: seconds between status polls after a download. */
  pollSec?: number;
}

async function readUpdate(session: StagingSession): Promise<UpdateState> {
  return parseUpdateState(await session.run("updateStatus", PRINT_TIMEOUT_SEC));
}

async function readFacts(session: StagingSession): Promise<DeviceFacts> {
  const identity = parseKeyValuePrint(await session.run("identity", PRINT_TIMEOUT_SEC)).name ?? "";
  const resource = parseKeyValuePrint(await session.run("resource", PRINT_TIMEOUT_SEC));
  const packages = parseTerse(await session.run("packages", PRINT_TIMEOUT_SEC))
    .filter((p) => !p.flags.includes("X"))
    .map((p) => p.fields.name)
    .filter(Boolean);
  return {
    identity,
    version: resource.version ?? "",
    arch: resource["architecture-name"] ?? "",
    board: resource["board-name"] ?? "",
    freeHdd: parseSize(resource["free-hdd-space"]),
    freeMemory: parseSize(resource["free-memory"]),
    packages,
    rootFiles: await session.listRoot(SFTP_TIMEOUT_SEC),
    update: await readUpdate(session),
  };
}

/** Deletes the RouterOS package files in the root directory; returns what was deleted. */
async function removePackageFiles(
  session: StagingSession,
  files: RemoteFile[],
  result: DeviceResult,
): Promise<string[]> {
  const toDelete: string[] = [];
  for (const f of files) {
    if (f.isDirectory || !f.name.toLowerCase().endsWith(".npk")) continue;
    if (isPackageFile(f.name)) toDelete.push(f.name);
    else result.notes.push(`left alone (not a plain RouterOS package name): ${f.name}`);
  }
  for (const name of toDelete) await session.remove(name, SFTP_TIMEOUT_SEC);
  if (toDelete.length) {
    const after = await session.listRoot(SFTP_TIMEOUT_SEC);
    const left = toDelete.filter((name) => after.some((f) => f.name === name));
    if (left.length) throw new Error(`still there after deleting: ${left.join(", ")}`);
    result.notes.push(`deleted ${toDelete.join(", ")}`);
  }
  return toDelete;
}

/** Cancels the updater's download; throws unless it's gone afterwards. */
async function cancelDownload(session: StagingSession): Promise<void> {
  await session.run("cancel", PRINT_TIMEOUT_SEC);
  const after = await readUpdate(session);
  if (after.kind !== "clear") {
    throw new Error(
      `the download is still there after /system package update cancel (${after.kind === "pending" ? after.status : "status unreadable"})`,
    );
  }
}

const sleep = (sec: number) => new Promise((resolve) => setTimeout(resolve, sec * 1000));

export async function stageDevice(
  device: PlannedDevice,
  login: SshLogin,
  options: RunOptions,
  /**
   * Where the device answers now, when its (DHCP) address moved (the upgrade runner's
   * preflight finds those). It must still present the host key recorded for device.host.
   */
  address: string = device.host,
): Promise<DeviceResult> {
  const started = Date.now();
  const result: DeviceResult = {
    host: device.host,
    nn: device.nn,
    identity: device.identity,
    phase: device.phase,
    night: device.night,
    wave: device.wave,
    outcome: "error",
    problems: [],
    notes: [],
    durationMs: 0,
  };
  let session: StagingSession | null = null;
  try {
    const target = options.connectTo?.(address) ?? { host: address, port: options.sshPort ?? 22 };
    const keyOf = options.connectTo?.(device.host).host ?? device.host;
    session = await openStagingSession(target.host, login, CONNECT_TIMEOUT_SEC, target.port, keyOf);
    const facts = await readFacts(session);
    Object.assign(result, {
      version: facts.version,
      arch: facts.arch,
      board: facts.board,
      freeHdd: facts.freeHdd,
      freeMemory: facts.freeMemory,
      channel: facts.update.kind === "unknown" ? undefined : facts.update.channel,
    });

    if (options.mode === "remove-uploads") {
      const removed = await removePackageFiles(session, facts.rootFiles, result);
      result.outcome = removed.length ? "removed" : "nothing-to-remove";
      return result;
    }

    if (options.mode === "cancel") {
      let changed = false;
      if (facts.update.kind === "pending") {
        await cancelDownload(session);
        result.notes.push(`cancelled the download of ${facts.update.latest ?? "a release"}`);
        changed = true;
      } else if (facts.update.kind === "unknown") {
        throw new Error(updateStateProblem(facts.update) as string);
      }
      if ((await removePackageFiles(session, facts.rootFiles, result)).length) changed = true;
      result.outcome = changed ? "cancelled" : "nothing-to-cancel";
      return result;
    }

    const check = checkDevice(device, facts, options);
    result.problems.push(...check.problems);
    result.notes.push(...check.notes);
    result.hasFlashDir = check.hasFlashDir;
    if (check.skip) {
      result.outcome = "skip";
      return result;
    }
    if (check.updatePending) {
      result.outcome = "update-pending";
      return result;
    }
    if (!check.ok) {
      result.outcome = "blocked";
      return result;
    }
    if (check.downloaded) {
      result.release = check.downloaded;
      result.outcome = "already-downloaded";
      return result;
    }
    if (options.mode === "check") {
      result.notes.push(`would download from the ${options.channel} channel`);
      result.outcome = "ready";
      return result;
    }

    // ── Download ─────────────────────────────────────────────────────────
    // Someone else's download, from another channel: never rebooted into. Replace it.
    if (check.replace && facts.update.kind === "pending") {
      await cancelDownload(session);
      result.notes.push(
        `cancelled the ${facts.update.latest ?? "?"} download from the ${check.replace} channel`,
      );
    }
    if (facts.update.kind !== "unknown" && facts.update.channel !== options.channel) {
      await session.run(
        options.channel === "stable" ? "channelStable" : "channelLongTerm",
        PRINT_TIMEOUT_SEC,
      );
      result.notes.push(`channel ${facts.update.channel} → ${options.channel}`);
    }
    result.channel = options.channel;
    await session.run("checkForUpdates", CHECK_TIMEOUT_SEC);
    const offered = await readUpdate(session);
    if (offered.kind !== "clear" || !offered.latest) {
      result.problems.push(
        `checking for updates on ${options.channel} found nothing: ${offered.kind === "unknown" ? offered.output : offered.status || "no latest-version"}`,
      );
      result.outcome = "blocked";
      return result;
    }
    const release = bareVersion(offered.latest);
    const why = releaseProblem(release, facts.version, options.versions);
    const veto = why ?? options.releaseVeto?.(release) ?? null;
    if (veto) {
      result.problems.push(`${options.channel} offers ${release}: ${veto}; nothing downloaded`);
      result.outcome = "blocked";
      return result;
    }

    const downloadStarted = Date.now();
    try {
      await session.run("download", options.downloadTimeoutSec);
    } catch (error) {
      // The download may carry on after the command's connection closes: look below.
      result.notes.push(`download command: ${errorMessage(error)}`);
    }
    let after = await readUpdate(session);
    for (
      let poll = 0;
      poll < SETTLE_POLLS && after.kind === "pending" && !/^downloaded\b/i.test(after.status);
      poll++
    ) {
      await sleep(options.pollSec ?? SETTLE_POLL_SEC);
      after = await readUpdate(session);
    }
    result.downloadSec = Math.round((Date.now() - downloadStarted) / 1000);
    const decision = judgeUpdate(after, facts.version, options.versions, options.channel);
    if (decision.kind !== "use" || decision.version !== release) {
      const seen =
        after.kind === "unknown" ? after.output : `${after.latest ?? "?"}: ${after.status}`;
      result.problems.push(`the download of ${release} didn't finish (${seen})`);
      if (after.kind === "pending") {
        await cancelDownload(session);
        result.notes.push("cancelled what was there");
      }
      result.outcome = "error";
      return result;
    }

    // The real cost, measured: too little left, and the download is taken back.
    const resource = parseKeyValuePrint(await session.run("resource", PRINT_TIMEOUT_SEC));
    const freeMemory = parseSize(resource["free-memory"]);
    const freeHdd = parseSize(resource["free-hdd-space"]);
    const short = check.hasFlashDir
      ? freeMemory === null || freeMemory < options.ramHeadroom
        ? `only ${freeMemory === null ? "?" : mib(freeMemory)} of RAM free after the download (--ram-headroom-mib ${mib(options.ramHeadroom)})`
        : null
      : freeHdd === null || freeHdd < options.spaceMargin
        ? `only ${freeHdd === null ? "?" : mib(freeHdd)} of storage free after the download`
        : null;
    if (short) {
      await cancelDownload(session);
      result.problems.push(`${short}; cancelled it`);
      result.outcome = "blocked";
      return result;
    }
    result.freeMemory = freeMemory;
    result.freeHdd = freeHdd;
    result.release = release;
    result.notes.push(`downloaded ${release}; it installs on the next reboot`);
    result.outcome = "downloaded";
    return result;
  } catch (error) {
    result.problems.push(errorMessage(error));
    result.outcome = "error";
    return result;
  } finally {
    session?.close();
    result.durationMs = Date.now() - started;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ── Selecting devices ─────────────────────────────────────────────────────

/**
 * Devices from a fleet-survey run instead of an upgrade plan: every device the
 * survey reached that is still on a vulnerable version (per upgradeNeed and
 * the version policy), narrowed by --nn / --host. Sorted by NN.
 */
export function devicesFromSurvey(
  inventory: InventoryDevice[],
  versions: VersionPolicy,
  selection: Pick<Selection, "nns" | "hosts">,
): PlannedDevice[] {
  const has = <T>(list: T[], value: T) => list.length === 0 || list.includes(value);
  return inventory
    .filter((d) => d.ok)
    .map((d) => ({ d, need: upgradeNeed(d.rosVersion, versions) }))
    .filter(({ need }) => need === "upgrade-v6" || need === "upgrade-v7")
    .filter(({ d }) => has(selection.nns, d.nn as number) && has(selection.hosts, d.host))
    .map(
      ({ d, need }): PlannedDevice => ({
        host: d.host,
        nn: d.nn,
        kind: d.kind,
        via: d.via ?? null,
        identity: d.identity ?? "",
        boardName: d.boardName ?? "",
        architecture: d.architecture ?? "",
        rosVersion: d.rosVersion ?? "",
        need,
        phase: "manual",
        reason: "from survey",
        anchorRouter: null,
        outageNns: [],
        outageInstalls: 0,
        cutsOffManagement: 0,
        after: [],
        night: null,
        wave: null,
      }),
    )
    .sort((a, b) => (a.nn ?? 1e9) - (b.nn ?? 1e9) || a.host.localeCompare(b.host));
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

const HELP = `Usage: pnpm stage:fleet-upgrade [selection] [mode] [options]

Stages the upgrade with RouterOS's own updater: the device installs the download on its next reboot.
Never reboots anything.

Selection (at least one; all given filters must match):
  --phase canary,automatic,attended
  --night 2,3          --wave 4,5          --nn 227,1934          --host 10.69.2.27

Or straight from a fleet-survey run, without a plan (v6 and v7 alike):
  --from-survey DIR    devices in DIR/inventory.json still on a vulnerable version
  --all-vulnerable     all of them (otherwise narrow with --nn / --host)

Mode (default --check):
  --check              connect and check; change nothing
  --download           set the channel, check for updates, download a patched release where the
                       checks pass (cancelled again if it leaves too little room)
  --cancel             undo staging: cancel the download, delete RouterOS package files in the root
  --remove-uploads     only delete RouterOS package files left by the old upload-based staging

Options:
  --channel CHANNEL        long-term (default) or stable
  --stop-on-error          stop after the first device that errors (connection or download); devices a
                           check blocks are left untouched and don't stop the run
  --plan PLAN              which upgrade plan: a file, its data/<stamp> folder, or its stamp
                           (e.g. 20261202-045946). Default: the newest under data (with a warning
                           if it's over 7 days old). Its fixed versions are the ones it was planned with
  --versions FILE          with --from-survey: fixed versions (default FLEET_UPGRADE_VERSIONS, else
                           versions.json next to this script)
  --workers N              devices at a time (default 8; each downloads ~12 MB from MikroTik)
  --space-margin-kib N     free flash to leave after the download (default 512)
  --ram-headroom-mib N     free RAM to keep after the download where the root is a RAM disk (default 32,
                           the threshold of the fleet's low-memory.reboot script)
  --download-timeout N     seconds for one download (default 600)
  --output-dir DIR         default data/staging-<stamp>-<mode>`;

async function main(): Promise<void> {
  const { values: args } = parseArgs({
    options: {
      plan: { type: "string" },
      phase: { type: "string" },
      night: { type: "string" },
      wave: { type: "string" },
      nn: { type: "string" },
      host: { type: "string" },
      "from-survey": { type: "string" },
      versions: { type: "string" },
      "all-vulnerable": { type: "boolean", default: false },
      "stop-on-error": { type: "boolean", default: false },
      check: { type: "boolean", default: false },
      download: { type: "boolean", default: false },
      cancel: { type: "boolean", default: false },
      "remove-uploads": { type: "boolean", default: false },
      channel: { type: "string", default: "long-term" },
      workers: { type: "string", default: "8" },
      "space-margin-kib": { type: "string", default: String(DEFAULT_SPACE_MARGIN / 1024) },
      "ram-headroom-mib": { type: "string", default: String(DEFAULT_RAM_HEADROOM / 1024 / 1024) },
      "download-timeout": { type: "string", default: String(DEFAULT_DOWNLOAD_TIMEOUT_SEC) },
      "output-dir": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    } as const,
  });
  if (args.help) {
    console.log(HELP);
    return;
  }

  const modes = (["check", "download", "cancel", "remove-uploads"] as const).filter((m) => args[m]);
  if (modes.length > 1) {
    throw new Error("Pick one of --check, --download, --cancel, --remove-uploads");
  }
  const mode: Mode = modes[0] ?? "check";
  const channel = args.channel as Channel;
  if (!CHANNELS.includes(channel)) {
    throw new Error(`--channel must be one of ${CHANNELS.join(", ")}, not ${args.channel}`);
  }

  const selection: Selection = {
    phases: list(args.phase),
    nights: numbers(args.night),
    waves: numbers(args.wave),
    nns: numbers(args.nn),
    hosts: list(args.host),
  };
  const surveyDir = args["from-survey"];
  let planPath: string;
  let planLine = "";
  let devices: PlannedDevice[];
  let versions: VersionPolicy;
  if (surveyDir) {
    if (args.plan || selection.phases.length || selection.nights.length || selection.waves.length) {
      throw new Error("--from-survey goes with --nn, --host or --all-vulnerable, not a plan");
    }
    if (!args["all-vulnerable"] && !selection.nns.length && !selection.hosts.length) {
      throw new Error("With --from-survey, pick --all-vulnerable or narrow with --nn / --host");
    }
    const loaded = loadInventory(surveyDir);
    planPath = loaded.file;
    versions = loadVersionPolicy(versionsFile(args.versions));
    devices = devicesFromSurvey(loaded.devices, versions, selection);
  } else {
    if (args["all-vulnerable"]) throw new Error("--all-vulnerable only goes with --from-survey");
    if (args.versions) {
      throw new Error(
        "--versions only goes with --from-survey: a plan keeps the versions it was made with",
      );
    }
    if (Object.values(selection).every((v) => v.length === 0)) {
      throw new Error(
        "Select devices with --phase, --night, --wave, --nn or --host (there's no 'everything')",
      );
    }
    const resolvedPlan = resolvePlan(args.plan, DEFAULT_FLEET_DATA);
    planLine = describePlan(resolvedPlan);
    planPath = resolvedPlan.path;
    const plan = JSON.parse(readFileSync(planPath, "utf8")) as UpgradePlan;
    devices = selectDevices(plan, selection);
    versions = planVersionPolicy(plan.options, planPath);
  }
  if (surveyDir) {
    warnIfStale("the survey", planPath, "re-run pnpm survey:fleet");
  } else {
    warnIfStale("the plan", planPath, "re-run pnpm plan:fleet-upgrade");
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

  const options: RunOptions = {
    mode,
    channel,
    versions,
    spaceMargin: Number.parseInt(args["space-margin-kib"], 10) * 1024,
    ramHeadroom: Number.parseFloat(args["ram-headroom-mib"]) * 1024 * 1024,
    downloadTimeoutSec: Number.parseInt(args["download-timeout"], 10),
  };
  const workers = Math.max(1, Number.parseInt(args.workers, 10) || 8);
  const stopOnError = args["stop-on-error"];

  const stamp = formatStamp(new Date());
  const outDir = path.resolve(
    args["output-dir"] ?? path.join(DEFAULT_FLEET_DATA, `staging-${stamp}-${mode}`),
  );
  mkdirSync(outDir, { recursive: true });
  const progressPath = path.join(outDir, "results.jsonl");

  console.log(surveyDir ? `Survey: ${planPath}` : planLine);
  console.log(
    `Mode: ${mode}; ${devices.length} devices; ${workers} at a time${stopOnError ? "; stopping at the first error" : ""}; output ${outDir}`,
  );
  if (mode === "check" || mode === "download") {
    console.log(
      `Channel: ${channel}; only a patched release newer than the device's (same major version) is downloaded`,
    );
  }
  if (mode === "download") {
    console.log("A download installs on the device's next reboot, whatever causes it.");
  }

  // First Ctrl-C: finish the devices in progress, start no more.
  const stopping = onCtrlC({
    stop: "Finishing the devices in progress, then stopping. (Press Ctrl-C again to quit now.)",
    quit: "Stopping now. Devices mid-download may be left with a download: check them with --check.",
  });

  const results: DeviceResult[] = [];
  let next = 0;
  let failedOut: DeviceResult | null = null;
  const worker = async () => {
    while (!stopping() && !failedOut && next < devices.length) {
      const device = devices[next++];
      const result = await stageDevice(device, { username, password }, options);
      results.push(result);
      appendFileSync(progressPath, `${JSON.stringify(result)}\n`);
      const detail = [...result.problems, ...result.notes].join("; ");
      console.log(
        `[${results.length}/${devices.length}] ${result.outcome.padEnd(18)} NN ${String(device.nn).padEnd(5)} ${device.host.padEnd(15)} ${device.identity}${detail ? ` — ${detail}` : ""}`,
      );
      if (stopOnError && result.outcome === "error") failedOut = result;
    }
  };
  await Promise.all(Array.from({ length: Math.min(workers, devices.length) }, worker));

  const counts = new Map<Outcome, number>();
  for (const r of results) counts.set(r.outcome, (counts.get(r.outcome) ?? 0) + 1);
  writeFileAtomic(
    path.join(outDir, "results.json"),
    `${JSON.stringify({ planPath, mode, options: { ...options }, results }, null, 2)}\n`,
  );
  writeFileAtomic(path.join(outDir, "results.csv"), toCsv(results));

  console.log("");
  for (const [outcome, count] of counts) console.log(`  ${outcome.padEnd(19)} ${count}`);
  const releases = new Map<string, number>();
  for (const r of results)
    if (r.release) releases.set(r.release, (releases.get(r.release) ?? 0) + 1);
  if (releases.size) {
    console.log(
      `\nWaiting to install: ${[...releases].map(([v, n]) => `${v} on ${n} device${n === 1 ? "" : "s"}`).join(", ")}`,
    );
  }
  if (stopping() || failedOut) {
    console.log(`  not started         ${devices.length - results.length}`);
  }
  if (failedOut) {
    const f = failedOut as DeviceResult;
    console.log(
      `\nStopped after an error on NN ${f.nn} ${f.host} ${f.identity}: ${f.problems.join("; ")}`,
    );
  }
  console.log(`\nWrote ${outDir}`);
}

export function toCsv(results: DeviceResult[]): string {
  const columns: [string, (r: DeviceResult) => unknown][] = [
    ["outcome", (r) => r.outcome],
    ["phase", (r) => r.phase],
    ["night", (r) => r.night],
    ["wave", (r) => r.wave],
    ["nn", (r) => r.nn],
    ["host", (r) => r.host],
    ["identity", (r) => r.identity],
    ["board", (r) => r.board],
    ["arch", (r) => r.arch],
    ["version", (r) => r.version],
    ["channel", (r) => r.channel],
    ["release", (r) => r.release],
    ["free_hdd_bytes", (r) => r.freeHdd],
    ["free_memory_bytes", (r) => r.freeMemory],
    ["flash_dir", (r) => (r.hasFlashDir ? "yes" : "")],
    ["download_sec", (r) => r.downloadSec],
    ["problems", (r) => r.problems.join("; ")],
    ["notes", (r) => r.notes.join("; ")],
  ];
  const cell = (value: unknown) => {
    if (value === null || value === undefined) return "";
    const text = String(value);
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const lines = [columns.map(([name]) => name).join(",")];
  for (const r of results) lines.push(columns.map(([, get]) => cell(get(r))).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    () => process.exit(0),
    (error) => {
      console.error(error instanceof Error ? (error.stack ?? error.message) : error);
      process.exit(1);
    },
  );
}
