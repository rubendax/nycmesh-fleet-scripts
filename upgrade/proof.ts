/**
 * Proof that a release is safe on a kind of hardware, from every earlier --reboot run (any
 * plan), replacing the old per-plan canary gate. See the runbook in upgrade/README.md.
 *
 * A release R is proven on a board class (board and architecture, as the planner groups
 * canaries) when:
 * 1. some device of that class came back healthy on R ("upgraded") at least the soak time ago
 *    (--soak-hours, default 20: canaries at 03:10 count by the next night's window), and
 * 2. the runner re-checked those devices after the soak, and every one was still healthy: still
 *    on R, not rebooted since, OSPF up, internet from where it worked after the upgrade.
 *
 * The latest re-check round for a release and class decides: a failed one blocks it until a
 * later round passes. A board with no device on R at all (a hub's router, which is never a
 * leaf, so never a canary) falls back to its architecture: R proven on other boards of the same
 * architecture. Canaries aren't held to proof: they're what makes it.
 *
 * Everything here is read from the runs' results.json files, so a run that's interrupted (or
 * a machine that restarts) picks up where it was: re-running the same command waits for the
 * same soak, and re-checks the same canaries.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { bareVersion } from "./pending-update.ts";
import { compareVersions, parseRosVersion } from "./versions.ts";

export const DEFAULT_SOAK_HOURS = 20;
/** Devices re-checked per release and class: the oldest first (the canaries). */
export const MAX_RECHECKED = 5;

/** The planner's canary class: "OmniTIK 5 PoE ac (mipsbe)". */
export function deviceClass(board: string, architecture: string): string {
  return `${board || "unknown board"} (${architecture || "unknown arch"})`;
}

/** What a device is proven by: its class, else (with no record of its class) its architecture. */
export interface ProofKeys {
  board: string;
  arch: string;
}

export function proofKeys(board: string, architecture: string): ProofKeys {
  return {
    board: `board ${deviceClass(board, architecture)}`,
    arch: `arch ${architecture || "unknown arch"}`,
  };
}

/** A device that came back healthy on a release, from a --reboot run's results. */
export interface UpgradeRecord {
  host: string;
  /** Where it answered, when that isn't `host` (a DHCP device that moved). */
  address?: string;
  nn: number | null;
  identity: string;
  release: string;
  keys: ProofKeys;
  /** When the reboot was sent (ms). */
  rebootAt: number;
  /** When it answered again (ms): it booted between rebootAt and this. */
  backAt: number;
  /** It had OSPF neighbours in Full after the upgrade. */
  hadOspf: boolean;
  /** Internet paths that worked after the upgrade: from the device, or the node's router. */
  internet: { from: "device" | "node router"; host: string }[];
}

/** One device's re-check after the soak. Rounds share `round` (when the round started). */
export interface Recheck {
  round: string;
  /** What the round was for: a board class, or an architecture. */
  key: string;
  /** The device's architecture key: a board's re-checks count for its architecture too. */
  arch?: string;
  release: string;
  host: string;
  nn: number | null;
  at: string;
  ok: boolean;
  problems: string[];
}

export type PairState =
  /** The latest re-check round passed. */
  | { kind: "proven"; round: string }
  /** Soaked, and not (or not successfully) re-checked: re-check these. */
  | { kind: "recheck"; records: UpgradeRecord[]; failed: Recheck[] }
  /** Came back healthy, but not long enough ago: proven at the earliest at `until` (ms). */
  | { kind: "soaking"; until: number }
  | { kind: "none" };

/** What a device's wave has to do first, given what it'll be proven by. */
export type Readiness =
  | { kind: "go"; key: string; release: string }
  | { kind: "recheck"; key: string; release: string; records: UpgradeRecord[] }
  | { kind: "wait"; key: string; release: string; until: number }
  | { kind: "unproven"; key: string };

const newestFirst = (a: string, b: string) => {
  const va = parseRosVersion(a);
  const vb = parseRosVersion(b);
  return va && vb ? compareVersions(vb, va) : b.localeCompare(a);
};

export class ProofBook {
  readonly records: UpgradeRecord[] = [];
  readonly rechecks: Recheck[] = [];
  readonly soakSec: number;

  constructor(soakSec: number, records: UpgradeRecord[] = [], rechecks: Recheck[] = []) {
    this.soakSec = soakSec;
    for (const r of records) this.add(r);
    this.rechecks.push(...rechecks);
  }

  add(record: UpgradeRecord): void {
    // The latest per host and release (a device listed by two runs counts once).
    const i = this.records.findIndex((r) => r.host === record.host && r.release === record.release);
    if (i >= 0) this.records.splice(i, 1);
    this.records.push(record);
  }

  addRechecks(rechecks: Recheck[]): void {
    this.rechecks.push(...rechecks);
  }

  private recordsFor(key: string, release?: string): UpgradeRecord[] {
    return this.records.filter(
      (r) =>
        (r.keys.board === key || r.keys.arch === key) &&
        (release === undefined || r.release === release),
    );
  }

  /** Releases devices have come back healthy on, under `key`, newest first. */
  releases(key: string): string[] {
    return [...new Set(this.recordsFor(key).map((r) => r.release))].sort(newestFirst);
  }

  state(key: string, release: string, now: number): PairState {
    const records = this.recordsFor(key, release);
    if (!records.length) return { kind: "none" };
    const rounds = this.rechecks.filter(
      (c) => (c.key === key || c.arch === key) && c.release === release,
    );
    const latest = rounds
      .map((c) => c.round)
      .sort()
      .at(-1);
    const inLatest = rounds.filter((c) => c.round === latest);
    if (latest && inLatest.every((c) => c.ok)) return { kind: "proven", round: latest };
    const soaked = records
      .filter((r) => r.backAt <= now - this.soakSec * 1000)
      .sort((a, b) => a.backAt - b.backAt);
    if (soaked.length) {
      return {
        kind: "recheck",
        records: soaked.slice(0, MAX_RECHECKED),
        failed: inLatest.filter((c) => !c.ok),
      };
    }
    const first = Math.min(...records.map((r) => r.backAt));
    return { kind: "soaking", until: first + this.soakSec * 1000 };
  }

  /** The key that decides for a device on `release`: its board, else its architecture. */
  keyFor(keys: ProofKeys, release?: string): { key: string; fallback: boolean } {
    return this.recordsFor(keys.board, release).length
      ? { key: keys.board, fallback: false }
      : { key: keys.arch, fallback: true };
  }

  /**
   * Before a device's wave: what has to happen first. Decided on the newest release devices
   * of its kind have come back on, which is what the channel offers now.
   */
  readiness(keys: ProofKeys, now: number): Readiness {
    const { key } = this.keyFor(keys);
    const release = this.releases(key)[0];
    if (!release) return { kind: "unproven", key };
    const state = this.state(key, release, now);
    if (state.kind === "proven") return { kind: "go", key, release };
    if (state.kind === "recheck") return { kind: "recheck", key, release, records: state.records };
    if (state.kind === "soaking") return { kind: "wait", key, release, until: state.until };
    return { kind: "unproven", key };
  }

  /** Whether a device may be rebooted into `release`: null if proven, else why not. */
  problem(keys: ProofKeys, release: string, now: number): { why: string | null; note?: string } {
    const { key, fallback } = this.keyFor(keys, release);
    const state = this.state(key, release, now);
    const what = fallback
      ? `${release} on ${keys.board.replace(/^board /, "")} (or any ${keys.arch.replace(/^arch /, "")} board)`
      : `${release} on ${key.replace(/^(board|arch) /, "")}`;
    const note = fallback
      ? `no device of its board has taken ${release}: proven on its architecture`
      : undefined;
    if (state.kind === "proven") return { why: null, note };
    if (state.kind === "none") {
      return {
        why: `${what} isn't proven: no device of its kind has come back healthy on it yet (a canary of its board class first, or --allow-unproven-release)`,
      };
    }
    if (state.kind === "soaking") {
      return {
        why: `${what} isn't proven yet: canaries are soaking until ${new Date(state.until).toISOString()}`,
      };
    }
    const failed = state.failed.length
      ? `; the last re-check failed: ${state.failed.map((c) => `NN ${c.nn ?? "?"} ${c.host}: ${c.problems.join(", ")}`).join("; ")}`
      : "";
    return { why: `${what} isn't proven: its canaries haven't been re-checked${failed}` };
  }

  /** One line per key and release, for the log and the status file. */
  summary(keys: string[], now: number): string[] {
    const lines: string[] = [];
    for (const key of [...new Set(keys)].sort()) {
      const releases = this.releases(key);
      if (!releases.length) {
        lines.push(`${key}: nothing yet`);
        continue;
      }
      for (const release of releases) {
        const s = this.state(key, release, now);
        lines.push(
          `${key} ${release}: ${
            s.kind === "proven"
              ? `proven (re-checked ${s.round})`
              : s.kind === "soaking"
                ? `soaking until ${new Date(s.until).toISOString()}`
                : s.kind === "recheck"
                  ? `soaked; re-checks ${s.records.length} device(s) before its next wave${s.failed.length ? " (the last re-check FAILED)" : ""}`
                  : "nothing"
          }`,
        );
      }
    }
    return lines;
  }
}

// ── From earlier runs ─────────────────────────────────────────────────────

/** The fields of a DeviceRun (run-upgrade.ts) a record is made from. */
export interface RunLike {
  host: string;
  address?: string;
  nn: number | null;
  identity: string;
  state: string;
  rebootAt?: string;
  backAfterSec?: number;
  board?: string;
  architecture?: string;
  after?: { version: string; arch?: string; ospf?: unknown[] };
  internet?: { from: "device" | "node router"; host: string; after?: boolean }[];
}

/** A record from a device that came back healthy ("upgraded"); null for anything else. */
export function recordFromRun(
  run: RunLike,
  fallback?: { board: string; architecture: string },
): UpgradeRecord | null {
  if (run.state !== "upgraded" || !run.after?.version || !run.rebootAt) return null;
  const rebootAt = Date.parse(run.rebootAt);
  if (!Number.isFinite(rebootAt)) return null;
  const board = run.board ?? fallback?.board ?? "";
  const architecture = run.architecture || fallback?.architecture || run.after.arch || "";
  return {
    host: run.host,
    ...(run.address ? { address: run.address } : {}),
    nn: run.nn,
    identity: run.identity,
    release: bareVersion(run.after.version),
    keys: proofKeys(board, architecture),
    rebootAt,
    backAt: rebootAt + (run.backAfterSec ?? 0) * 1000,
    hadOspf: (run.after.ospf ?? []).length > 0,
    internet: (run.internet ?? [])
      .filter((c) => c.after)
      .map((c) => ({ from: c.from, host: c.host })),
  };
}

/**
 * Every record and re-check under `fleetData`, from the --reboot runs' results.json (any plan).
 * `skip`: the current run's folder (it adds its own as it goes). Results from before boards
 * were recorded take the board from the plan they ran.
 */
export function loadProofBook(fleetData: string, soakSec: number, skip?: string): ProofBook {
  const book = new ProofBook(soakSec);
  if (!existsSync(fleetData)) return book;
  const plans = new Map<string, Map<string, { board: string; architecture: string }>>();
  const planBoards = (planPath: string | undefined) => {
    if (!planPath) return undefined;
    if (!plans.has(planPath)) {
      const boards = new Map<string, { board: string; architecture: string }>();
      try {
        const plan = JSON.parse(readFileSync(planPath, "utf8")) as {
          devices?: { host: string; boardName?: string; architecture?: string }[];
        };
        for (const d of plan.devices ?? []) {
          boards.set(d.host, { board: d.boardName ?? "", architecture: d.architecture ?? "" });
        }
      } catch {
        // Plan gone or unreadable: records fall back to the architecture they reported.
      }
      plans.set(planPath, boards);
    }
    return plans.get(planPath);
  };
  const runs = readdirSync(fleetData)
    .filter((name) => /^upgrade-\d{8}-\d{6}-reboot$/.test(name))
    .sort();
  for (const name of runs) {
    const dir = path.join(fleetData, name);
    if (skip && path.resolve(dir) === path.resolve(skip)) continue;
    const file = path.join(dir, "results.json");
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as {
        mode?: string;
        planPath?: string;
        result?: { devices?: RunLike[]; rechecks?: Recheck[] };
      };
      if (parsed.mode && parsed.mode !== "reboot") continue;
      const boards = planBoards(parsed.planPath);
      for (const run of parsed.result?.devices ?? []) {
        const record = recordFromRun(run, boards?.get(run.host));
        if (record) book.add(record);
      }
      book.addRechecks(parsed.result?.rechecks ?? []);
    } catch {
      // Unreadable results: nothing learned from that run.
    }
  }
  return book;
}
