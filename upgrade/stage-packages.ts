/**
 * Stage RouterOS packages on the devices in an upgrade plan (see the runbook
 * in upgrade/README.md). Never reboots anything.
 *
 * Modes (exactly one; --check is the default):
 *   --check    connect and check every selected device; change nothing.
 *   --upload   check, then upload the package to devices that pass, and verify
 *              it (size, then a SHA-256 read-back).
 *   --unstage  delete our package from the selected devices (that exact file
 *              name only), e.g. to postpone a night.
 *
 * A staged package installs on the device's next reboot, whatever causes it
 * (a power cut, the watchdog). That's accepted: see the plan.
 *
 * The per-device checks:
 * - the device is still who the plan says it is (identity), and still needs
 *   the upgrade;
 * - there's a package for its architecture;
 * - enabled extra packages that the combined package doesn't replace: if
 *   routeros-binaries/ has the matching <name>-<version>-<arch>.npk (e.g. gps),
 *   it's staged too, so the device keeps the package. Any other extra package
 *   would be left on the old version (and most likely disabled) and blocks the
 *   device, unless --allow-extra-packages. That exception is v6 only: on v7 an
 *   extra package can be the radio stack, so a missing one always blocks;
 * - no other .npk waiting in the root directory: it would install on the same
 *   reboot;
 * - room for the package: free-hdd-space, or free memory on devices with a
 *   flash/ directory, whose root is a RAM disk.
 *
 * The local packages must match routeros-binaries/SHA256SUMS. A person writes
 * that file after checking the hashes against mikrotik.com
 * (--print-checksums shows the local ones).
 *
 * Usage (from the repo root, with .env present):
 *   pnpm stage:fleet-upgrade --phase canary                 # check only
 *   pnpm stage:fleet-upgrade --phase canary --upload
 *   pnpm stage:fleet-upgrade --night 2 --wave 3,4 --upload
 *   pnpm stage:fleet-upgrade --nn 227 --unstage
 *   pnpm stage:fleet-upgrade --print-checksums
 */

import { createHash } from "node:crypto";
import {
  appendFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { FLEET_DATA_DIR } from "../lib/data-dir.ts";
import { formatStamp, writeFileAtomic } from "../lib/files.ts";
import { warnIfStale } from "../lib/freshness.ts";
import { type InventoryDevice, loadInventory } from "../lib/inventory.ts";
import { onCtrlC } from "../lib/routeros/cli.ts";
import { parseKeyValuePrint, parseSize, parseTerse } from "../lib/routeros/parse.ts";
import type { SshLogin } from "../lib/routeros/readonly-ssh.ts";
import {
  type UpdateState,
  judgeUpdate,
  parseUpdateState,
  updateStateProblem,
} from "./pending-update.ts";
import { type Selection, newestPlan, selectDevices } from "./plan.ts";
import {
  type RemoteFile,
  type StagingSession,
  V6_BUNDLED,
  openStagingSession,
  parseExtraPackageName,
  parseMainPackageName,
} from "./staging-ssh.ts";
import {
  type RosVersion,
  type VersionPolicy,
  loadVersionPolicy,
  parseRosVersion,
  planVersionPolicy,
  upgradeNeed,
  upgradeTarget,
  versionsFile,
} from "./versions.ts";
import type { PlannedDevice, UpgradePlan } from "./wave-planner.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_FLEET_DATA = FLEET_DATA_DIR;
const DEFAULT_PACKAGES_DIR = path.join(HERE, "routeros-binaries");

const CONNECT_TIMEOUT_SEC = 20;
const PRINT_TIMEOUT_SEC = 25;
const SFTP_TIMEOUT_SEC = 30;

/** What the combined RouterOS 6 package contains: these upgrade with it. */
export { V6_BUNDLED };

/**
 * Default free RAM to keep after the upload, on devices whose root is a RAM
 * disk. 32 MiB is the threshold of the fleet's low-memory.reboot script, which
 * reboots a device between 02:00 and 03:00 when free memory is below it, and a
 * reboot installs a staged package.
 */
export const DEFAULT_RAM_HEADROOM = 32 * 1024 * 1024;

// ── Local packages ────────────────────────────────────────────────────────

export interface LocalPackage {
  name: string;
  arch: string;
  version: string;
  path: string;
  size: number;
  sha256: string;
  /** Set for a separate package (e.g. "gps" for gps-6.49.23-arm.npk); unset for routeros-*. */
  extra?: string;
}

/** The combined routeros-<arch>-<version>.npk for a device. */
export function mainPackage(
  packages: LocalPackage[],
  arch: string,
  version: string,
): LocalPackage | undefined {
  return packages.find((p) => !p.extra && p.arch === arch && p.version === version);
}

/** Local separate packages matching a device's enabled extra packages. */
export function extraPackagesFor(
  packages: LocalPackage[],
  arch: string,
  version: string,
  enabled: string[],
): LocalPackage[] {
  return packages.filter(
    (p) => p.extra && p.arch === arch && p.version === version && enabled.includes(p.extra),
  );
}

/**
 * Enabled packages that the main package doesn't upgrade. RouterOS 6: anything outside the
 * combined bundle. RouterOS 7: everything except routeros itself (wireless, wifi-qcom… included).
 */
export function extraPackageNames(enabled: string[], major = 6): string[] {
  if (major >= 7) return enabled.filter((name) => !/^routeros/.test(name));
  return enabled.filter((name) => !V6_BUNDLED.has(name) && !/^routeros/.test(name));
}

export function parseChecksums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^\s*([0-9a-f]{64})\s+\*?(\S+)\s*$/i.exec(line);
    if (match) sums.set(match[2], match[1].toLowerCase());
  }
  return sums;
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(filePath), hash);
  return hash.digest("hex");
}

export async function loadPackages(dir: string): Promise<LocalPackage[]> {
  const packages: LocalPackage[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".npk")) continue;
    const filePath = path.join(dir, name);
    const file = { name, path: filePath, size: statSync(filePath).size };
    const main = parseMainPackageName(name);
    // v6 bundled ones (system-…, wireless-…) come inside routeros-*.npk and are refused here.
    const extra = parseExtraPackageName(name);
    if (main) {
      packages.push({ ...file, ...main, sha256: await sha256File(filePath) });
    } else if (extra) {
      packages.push({ ...file, ...extra, sha256: await sha256File(filePath) });
    } else throw new Error(`Unexpected file in ${dir}: ${name}`);
  }
  return packages;
}

/** Throws unless every package is listed in SHA256SUMS with a matching hash. */
export function verifyPackages(packages: LocalPackage[], sums: Map<string, string>): void {
  for (const pkg of packages) {
    const expected = sums.get(pkg.name);
    if (!expected) throw new Error(`${pkg.name} isn't in SHA256SUMS`);
    if (expected !== pkg.sha256) {
      throw new Error(`${pkg.name}: SHA-256 ${pkg.sha256} doesn't match SHA256SUMS (${expected})`);
    }
  }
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
  /** RouterOS's own updater: a downloaded release would install on the next reboot too. */
  update: UpdateState;
}

export interface CheckOptions {
  /** Fixed versions and the v6/v7 targets (from the plan, or versions.json with --from-survey). */
  versions: VersionPolicy;
  spaceMargin: number;
  /** Free RAM to keep after the upload on RAM-disk devices (bytes). */
  ramHeadroom: number;
  allowExtraPackages: boolean;
}

export interface CheckResult {
  /** Upload would go ahead. */
  ok: boolean;
  /** Nothing to do: the device no longer needs the upgrade. */
  skip: boolean;
  /** RouterOS's own updater has a release waiting for the reboot: leave the device alone. */
  updatePending: boolean;
  /** RouterOS's own updater has a patched release downloaded: staged, nothing to upload. */
  stagedByUpdater: boolean;
  /** Everything we'd stage is already there at the right size. */
  alreadyStaged: boolean;
  package: LocalPackage | null;
  /** Separate packages staged alongside, so the device keeps them (e.g. gps). */
  extras: LocalPackage[];
  /** What still has to be uploaded (missing from the device). */
  toUpload: LocalPackage[];
  hasFlashDir: boolean;
  problems: string[];
  notes: string[];
}

export function checkDevice(
  planned: Pick<PlannedDevice, "identity" | "host">,
  facts: DeviceFacts,
  packages: LocalPackage[],
  options: CheckOptions,
): CheckResult {
  const problems: string[] = [];
  const notes: string[] = [];
  const result: CheckResult = {
    ok: false,
    skip: false,
    updatePending: false,
    stagedByUpdater: false,
    alreadyStaged: false,
    package: null,
    extras: [],
    toUpload: [],
    hasFlashDir: facts.rootFiles.some((f) => f.isDirectory && f.name === "flash"),
    problems,
    notes,
  };

  if (planned.identity && facts.identity !== planned.identity) {
    problems.push(`identity is "${facts.identity}", the plan says "${planned.identity}"`);
  }

  const need = upgradeNeed(facts.version, options.versions);
  const target = upgradeTarget(facts.version, options.versions);
  if (need !== "upgrade-v6" && need !== "upgrade-v7") {
    result.skip = true;
    notes.push(`now on ${facts.version || "an unknown version"} (${need}); nothing to do`);
    return result;
  }
  if (!target) {
    problems.push(
      `on ${facts.version}, which isn't below the v7 target ${options.versions.v7.target}: no newer fixed release to install`,
    );
    return result;
  }
  // Not in the root listing, but installs on the next reboot all the same, and can't be
  // taken back (NN4462, Dec 2026). A patched release: staged already, by RouterOS itself.
  // Anything else: skip the device rather than block on it.
  const decision = judgeUpdate(facts.update, facts.version, options.versions);
  if (decision.kind === "skip") {
    result.updatePending = true;
    notes.push(decision.note);
    return result;
  }
  if (decision.kind === "use") {
    result.stagedByUpdater = true;
    notes.push(decision.note);
    // Only our own uploads are trusted next to it (the runner then accepts either version);
    // any other .npk blocks the device, whatever its version. Nothing more is uploaded.
    const ourNames = new Map<string, number>();
    const ourMain = mainPackage(packages, facts.arch, target);
    if (ourMain) {
      ourNames.set(ourMain.name, ourMain.size);
      const extraNames = extraPackageNames(
        facts.packages,
        (parseRosVersion(facts.version) as RosVersion).major,
      );
      for (const p of extraPackagesFor(packages, facts.arch, target, extraNames)) {
        ourNames.set(p.name, p.size);
      }
    }
    for (const file of facts.rootFiles) {
      if (file.isDirectory || !file.name.toLowerCase().endsWith(".npk")) continue;
      const size = ourNames.get(file.name);
      if (size === undefined) {
        problems.push(`another package is waiting to install on the next reboot: ${file.name}`);
      } else if (file.size !== size) {
        problems.push(
          `a partial ${file.name} is there (${file.size} of ${size} bytes); run --unstage first`,
        );
      } else notes.push(`our ${file.name} is staged too; either may install`);
    }
    result.ok = problems.length === 0;
    return result;
  }
  const updateProblem = updateStateProblem(facts.update);
  if (updateProblem) problems.push(updateProblem);
  const major = (parseRosVersion(facts.version) as RosVersion).major;

  const pkg = mainPackage(packages, facts.arch, target);
  result.package = pkg ?? null;
  if (!pkg) problems.push(`no ${target} package for architecture "${facts.arch}"`);

  const extraNames = extraPackageNames(facts.packages, major);
  result.extras = extraPackagesFor(packages, facts.arch, target, extraNames);
  const kept = result.extras.map((p) => p.extra);
  const lost = extraNames.filter((name) => !kept.includes(name));
  if (kept.length > 0) notes.push(`keeps ${kept.join(", ")} (staged alongside)`);
  if (lost.length > 0) {
    const message = `enabled extra packages that won't be upgraded: ${lost.join(", ")}`;
    // On v7 that includes wireless / wifi-qcom: a device left without them loses its radios.
    if (options.allowExtraPackages && major === 6) notes.push(message);
    else if (major === 6) problems.push(`${message} (--allow-extra-packages to go ahead anyway)`);
    else problems.push(`${message}: add their ${target} .npk files to the packages folder`);
  }

  const wanted = pkg ? [pkg, ...result.extras] : [];
  const present = new Set<string>();
  for (const file of facts.rootFiles) {
    if (file.isDirectory || !file.name.toLowerCase().endsWith(".npk")) continue;
    const ours = wanted.find((p) => p.name === file.name);
    if (ours) {
      if (file.size === ours.size) present.add(file.name);
      else {
        problems.push(
          `a partial ${file.name} is there (${file.size} of ${ours.size} bytes); run --unstage first`,
        );
      }
    } else {
      problems.push(`another package is waiting to install on the next reboot: ${file.name}`);
    }
  }
  result.toUpload = wanted.filter((p) => !present.has(p.name));
  result.alreadyStaged = pkg !== undefined && result.toUpload.length === 0;
  if (result.alreadyStaged) notes.push("our package is already staged");
  else if (present.size > 0) notes.push(`already staged: ${[...present].join(", ")}`);

  const uploadBytes = result.toUpload.reduce((sum, p) => sum + p.size, 0);
  if (pkg && !result.alreadyStaged) {
    if (result.hasFlashDir) {
      // The root is a RAM disk here; the package sits in RAM until the reboot.
      const needed = uploadBytes + Math.max(options.spaceMargin, options.ramHeadroom);
      if (facts.freeMemory === null) problems.push("can't read free-memory");
      else if (facts.freeMemory < needed) {
        problems.push(
          `not enough free memory: ${mib(facts.freeMemory)} free, ${mib(needed)} needed to stay above ${mib(options.ramHeadroom)} after the upload (--ram-headroom-mib)`,
        );
      }
    } else {
      const needed = uploadBytes + options.spaceMargin;
      if (facts.freeHdd === null) problems.push("can't read free-hdd-space");
      else if (facts.freeHdd < needed) {
        problems.push(`not enough storage: ${mib(facts.freeHdd)} free, ${mib(needed)} needed`);
      }
    }
  }

  notes.push(`${facts.version} → ${target}`);
  result.ok = problems.length === 0;
  return result;
}

const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

// ── Per device ────────────────────────────────────────────────────────────

export type Mode = "check" | "upload" | "unstage";

export type Outcome =
  | "ready" // check: would upload
  | "staged" // upload: uploaded and verified
  | "already-staged"
  | "unstaged"
  | "nothing-to-unstage"
  | "skip" // no longer needs the upgrade
  | "update-pending" // RouterOS's own updater has something else pending: left alone, not a failure
  | "staged-by-updater" // RouterOS's own updater has a patched release downloaded: nothing to upload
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
  package?: string;
  /** Separate packages staged alongside (e.g. gps-6.49.23-arm.npk). */
  extras?: string[];
  remoteSha256?: string;
  uploadSec?: number;
  durationMs: number;
}

export interface RunOptions extends CheckOptions {
  mode: Mode;
  /** SHA-256 read-back of what this run uploads. */
  readback: boolean;
  /** Also read back files that were already staged (slow over the mesh: only with --readback). */
  readbackStaged: boolean;
  uploadTimeoutSec: number;
  /** With unstage: also delete other routeros-<arch>-<version>.npk files (older uploads). */
  removeStale: boolean;
  /** Tests only. */
  sshPort?: number;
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
    update: parseUpdateState(await session.run("updateStatus", PRINT_TIMEOUT_SEC)),
  };
}

export async function stageDevice(
  device: PlannedDevice,
  login: SshLogin,
  packages: LocalPackage[],
  options: RunOptions,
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
    session = await openStagingSession(device.host, login, CONNECT_TIMEOUT_SEC, options.sshPort);
    const facts = await readFacts(session);
    Object.assign(result, {
      version: facts.version,
      arch: facts.arch,
      board: facts.board,
      freeHdd: facts.freeHdd,
      freeMemory: facts.freeMemory,
    });

    if (options.mode === "unstage") {
      const target = upgradeTarget(facts.version, options.versions);
      const pkg = target ? mainPackage(packages, facts.arch, target) : undefined;
      const toDelete: string[] = [];
      for (const f of facts.rootFiles) {
        if (f.isDirectory || !f.name.toLowerCase().endsWith(".npk")) continue;
        // Ours: any of our local packages by exact name (routeros-* and gps-… alike).
        if (packages.some((p) => p.name === f.name)) toDelete.push(f.name);
        // Older main packages, v6 and v7 naming alike (routeros-mipsbe-6.49.19.npk,
        // routeros-7.20-arm.npk). Separate packages are left for a person.
        else if (options.removeStale && parseMainPackageName(f.name)) {
          toDelete.push(f.name);
        } else result.notes.push(`left alone: ${f.name}`);
      }
      if (toDelete.length === 0) {
        result.outcome = "nothing-to-unstage";
        return result;
      }
      for (const name of toDelete) await session.remove(name, SFTP_TIMEOUT_SEC);
      const after = await session.listRoot(SFTP_TIMEOUT_SEC);
      const left = toDelete.filter((name) => after.some((f) => f.name === name));
      if (left.length) {
        result.problems.push(`still there after deleting: ${left.join(", ")}`);
        result.outcome = "error";
      } else {
        result.outcome = "unstaged";
        result.notes.push(`deleted ${toDelete.join(", ")}`);
      }
      result.package = pkg?.name;
      return result;
    }

    const check = checkDevice(device, facts, packages, options);
    result.problems.push(...check.problems);
    result.notes.push(...check.notes);
    result.hasFlashDir = check.hasFlashDir;
    result.package = check.package?.name;
    if (check.extras.length) result.extras = check.extras.map((p) => p.name);
    if (check.skip) {
      result.outcome = "skip";
      return result;
    }
    if (check.updatePending) {
      result.outcome = "update-pending";
      return result;
    }
    if (check.stagedByUpdater) {
      result.outcome = check.ok ? "staged-by-updater" : "blocked";
      return result;
    }
    if (!check.ok || !check.package) {
      result.outcome = "blocked";
      return result;
    }
    const pkg = check.package;

    const staged = [pkg, ...check.extras].filter((p) => !check.toUpload.includes(p));
    if (options.readbackStaged) {
      for (const p of staged) {
        const sha = await session.sha256(p.name, options.uploadTimeoutSec);
        if (p === pkg) result.remoteSha256 = sha;
        if (sha !== p.sha256) {
          result.problems.push(
            `the staged ${p.name}'s SHA-256 doesn't match; run --unstage, then upload again`,
          );
          result.outcome = "blocked";
          return result;
        }
      }
    }
    if (check.alreadyStaged) {
      result.outcome = "already-staged";
      return result;
    }

    if (options.mode === "check") {
      result.outcome = "ready";
      return result;
    }

    // ── Upload ───────────────────────────────────────────────────────────
    // The combined package goes last: if a separate one (gps) fails, the device
    // isn't left with an upgrade that would drop it.
    const order = [...check.toUpload].sort((a, b) => Number(a === pkg) - Number(b === pkg));
    const uploadedNow: string[] = [];
    const uploadStarted = Date.now();
    try {
      for (const p of order) {
        uploadedNow.push(p.name);
        await session.upload(p.path, p.name, options.uploadTimeoutSec);
        const uploaded = (await session.listRoot(SFTP_TIMEOUT_SEC)).find((f) => f.name === p.name);
        if (!uploaded || uploaded.size !== p.size) {
          throw new Error(
            `${p.name}: size after upload is ${uploaded?.size ?? "missing"}, expected ${p.size}`,
          );
        }
        if (options.readback) {
          const sha = await session.sha256(p.name, options.uploadTimeoutSec);
          if (p === pkg) result.remoteSha256 = sha;
          if (sha !== p.sha256) throw new Error(`${p.name}: SHA-256 read back doesn't match`);
        }
      }
    } catch (error) {
      // Never leave a partial or bad package behind: it would be tried on the next reboot.
      // Only what this run uploaded is removed; anything staged before stays.
      result.problems.push(`upload failed: ${errorMessage(error)}`);
      try {
        const files = await session.listRoot(SFTP_TIMEOUT_SEC);
        const left = uploadedNow.filter((name) => files.some((f) => f.name === name));
        for (const name of left) await session.remove(name, SFTP_TIMEOUT_SEC);
        result.notes.push(
          left.length
            ? `removed this run's upload: ${left.join(", ")}`
            : "no partial upload left behind",
        );
      } catch (removeError) {
        result.problems.push(
          `COULDN'T CHECK OR REMOVE a partial upload (${errorMessage(removeError)}); run --unstage on this device`,
        );
      }
      result.outcome = "error";
      return result;
    }
    result.uploadSec = Math.round((Date.now() - uploadStarted) / 1000);
    result.outcome = "staged";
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

Stages RouterOS packages for the next reboot. Never reboots anything.

Selection (at least one; all given filters must match):
  --phase canary,automatic,attended
  --night 2,3          --wave 4,5          --nn 227,1934          --host 10.69.2.27

Or straight from a fleet-survey run, without a plan (v6 and v7 alike):
  --from-survey DIR    devices in DIR/inventory.json still on a vulnerable version
  --all-vulnerable     all of them (otherwise narrow with --nn / --host)

Mode (default --check):
  --check              connect and check; change nothing
  --upload             check, upload where the checks pass, verify
  --unstage            delete our package (that exact file name) from the devices

Options:
  --stop-on-error          stop after the first device that errors (connection or upload); devices a
                           check blocks are left untouched and don't stop the run
  --plan FILE              upgrade plan JSON (required with --upload); its fixed versions are the
                           ones it was planned with. Other modes default to the newest under data
                           (with a warning if it's over 7 days old)
  --versions FILE          with --from-survey: fixed versions and v6/v7 targets (default
                           FLEET_UPGRADE_VERSIONS, else versions.json next to this script)
  --packages-dir DIR       default routeros-binaries/ next to this script
  --workers N              devices at a time (default 4; each upload is ~12 MB over the mesh)
  --readback / --no-readback  SHA-256 read-back of uploaded files (default: on for --upload).
                           --readback also re-reads files that were already staged (slow)
  --space-margin-kib N     free space to leave on top of the package (default 512)
  --ram-headroom-mib N     free RAM to keep after the upload where the root is a RAM disk (default 32,
                           the threshold of the fleet's low-memory.reboot script)
  --remove-stale           with --unstage: also delete older main routeros-*.npk uploads (v6 and v7)
  --allow-extra-packages   v6 only: upload even if enabled extra packages (e.g. tr069-client) would be
                           left behind; ones with a matching <name>-<version>-<arch>.npk in --packages-dir
                           are staged alongside instead (gps). On v7 a missing radio package always blocks
  --upload-timeout N       seconds per upload or read-back (default 300); slower ones are skipped and
                           their partial upload removed
  --output-dir DIR         default data/staging-<stamp>-<mode>
  --print-checksums        print the local packages' SHA-256 and exit`;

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
      upload: { type: "boolean", default: false },
      unstage: { type: "boolean", default: false },
      "packages-dir": { type: "string", default: DEFAULT_PACKAGES_DIR },
      workers: { type: "string", default: "4" },
      readback: { type: "boolean" },
      "no-readback": { type: "boolean", default: false },
      "space-margin-kib": { type: "string", default: "512" },
      "ram-headroom-mib": { type: "string", default: "32" },
      "remove-stale": { type: "boolean", default: false },
      "allow-extra-packages": { type: "boolean", default: false },
      "upload-timeout": { type: "string", default: "300" },
      "output-dir": { type: "string" },
      "print-checksums": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    } as const,
  });
  if (args.help) {
    console.log(HELP);
    return;
  }

  const modes = (["check", "upload", "unstage"] as const).filter((m) => args[m]);
  if (modes.length > 1) throw new Error("Pick one of --check, --upload, --unstage");
  if (args["remove-stale"] && !args.unstage) {
    throw new Error("--remove-stale only goes with --unstage");
  }
  const mode: Mode = modes[0] ?? "check";
  if (mode === "upload" && !args.plan && !args["from-survey"]) {
    throw new Error(
      "--upload needs --plan FILE (or --from-survey DIR): it never guesses which plan to upload for. Pass the plan you reviewed (or make one with pnpm plan:fleet-upgrade).",
    );
  }

  const packagesDir = path.resolve(args["packages-dir"]);
  const packages = await loadPackages(packagesDir);
  if (args["print-checksums"]) {
    for (const pkg of packages) console.log(`${pkg.sha256}  ${pkg.name}`);
    console.log(
      "\nCompare these with mikrotik.com/download, then save them as SHA256SUMS in the same folder.",
    );
    return;
  }
  const sumsPath = path.join(packagesDir, "SHA256SUMS");
  if (!existsSync(sumsPath)) {
    throw new Error(
      `${sumsPath} is missing. Check the hashes from --print-checksums against mikrotik.com, then save them there.`,
    );
  }
  verifyPackages(packages, parseChecksums(readFileSync(sumsPath, "utf8")));

  const selection: Selection = {
    phases: list(args.phase),
    nights: numbers(args.night),
    waves: numbers(args.wave),
    nns: numbers(args.nn),
    hosts: list(args.host),
  };
  const surveyDir = args["from-survey"];
  let planPath: string;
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
    const inventory = loaded.devices;
    versions = loadVersionPolicy(versionsFile(args.versions));
    devices = devicesFromSurvey(inventory, versions, selection);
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
    planPath = path.resolve(args.plan ?? newestPlan(DEFAULT_FLEET_DATA));
    const plan = JSON.parse(readFileSync(planPath, "utf8")) as UpgradePlan;
    devices = selectDevices(plan, selection);
    versions = planVersionPolicy(plan.options, planPath);
  }
  if (surveyDir) {
    warnIfStale("the survey", planPath, "re-run pnpm survey:fleet");
  } else {
    warnIfStale("the plan", planPath, "re-run pnpm plan:fleet-upgrade");
  }
  // A missing target package for a particular architecture is reported per
  // device by checkDevice(), so a v6-only round doesn't need v7 packages and
  // vice versa.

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
    versions,
    spaceMargin: Number.parseInt(args["space-margin-kib"], 10) * 1024,
    ramHeadroom: Number.parseFloat(args["ram-headroom-mib"]) * 1024 * 1024,
    removeStale: args["remove-stale"],
    allowExtraPackages: args["allow-extra-packages"],
    readback: args["no-readback"] ? false : (args.readback ?? mode === "upload"),
    readbackStaged: !args["no-readback"] && args.readback === true,
    uploadTimeoutSec: Number.parseInt(args["upload-timeout"], 10),
  };
  const workers = Math.max(1, Number.parseInt(args.workers, 10) || 4);
  const stopOnError = args["stop-on-error"];

  const stamp = formatStamp(new Date());
  const outDir = path.resolve(
    args["output-dir"] ?? path.join(DEFAULT_FLEET_DATA, `staging-${stamp}-${mode}`),
  );
  mkdirSync(outDir, { recursive: true });
  const progressPath = path.join(outDir, "results.jsonl");

  console.log(`${surveyDir ? "Survey" : "Plan"}: ${planPath}`);
  console.log(`Packages: ${packages.map((p) => p.name).join(", ")} (checksums verified)`);
  console.log(
    `Mode: ${mode}; ${devices.length} devices; ${workers} at a time${stopOnError ? "; stopping at the first error" : ""}; output ${outDir}`,
  );
  console.log(`Targets: v6 → ${versions.v6.target}; v7 → ${versions.v7.target}`);
  if (mode === "upload") {
    console.log("Staged packages install on the device's next reboot, whatever causes it.");
  }

  // First Ctrl-C: finish the devices in progress (no half-uploaded packages), start no more.
  const stopping = onCtrlC({
    stop: "Finishing the devices in progress, then stopping. (Press Ctrl-C again to quit now.)",
    quit: "Stopping now. Devices mid-upload may have a partial package: run --unstage on them.",
  });

  const results: DeviceResult[] = [];
  let next = 0;
  let failedOut: DeviceResult | null = null;
  const worker = async () => {
    while (!stopping() && !failedOut && next < devices.length) {
      const device = devices[next++];
      const result = await stageDevice(device, { username, password }, packages, options);
      results.push(result);
      appendFileSync(progressPath, `${JSON.stringify(result)}\n`);
      const detail = [...result.problems, ...result.notes].join("; ");
      console.log(
        `[${results.length}/${devices.length}] ${result.outcome.padEnd(17)} NN ${String(device.nn).padEnd(5)} ${device.host.padEnd(15)} ${device.identity}${detail ? ` — ${detail}` : ""}`,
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
  for (const [outcome, count] of counts) console.log(`  ${outcome.padEnd(18)} ${count}`);
  if (stopping() || failedOut) {
    console.log(`  not started        ${devices.length - results.length}`);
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
    ["free_hdd_bytes", (r) => r.freeHdd],
    ["free_memory_bytes", (r) => r.freeMemory],
    ["flash_dir", (r) => (r.hasFlashDir ? "yes" : "")],
    ["package", (r) => r.package],
    ["extras", (r) => r.extras?.join(" ")],
    ["upload_sec", (r) => r.uploadSec],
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
