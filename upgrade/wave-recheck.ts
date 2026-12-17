/**
 * The runner's recheck of each wave on a fresh OSPF LSDB window (see upgrade/README.md).
 *
 * A plan is made on a window of the LSDB (wave-planner.ts), but it can run hours or a day later,
 * and links in the mesh come and go by the minute. So the runner keeps watching the LSDB while
 * it runs (lib/lsdb-window.ts watchLsdb), and judges each wave again, on the last
 * --lsdb-window minutes, the way the planner would:
 *
 * - A device the planner would now leave to a person (manual: not placeable, no route to an
 *   exit or to the runner that held up throughout) is held back.
 * - In a canary or automatic wave, a device that would now be attended (it cuts off more
 *   installs, or is on the runner's path, or at an exit) is held back.
 * - The rest of the wave is packed again in the plan's order, as the planner packs a wave:
 *   outages that don't overlap (routers or NNs), at most --max-installs-per-wave installs at
 *   risk, and no two devices that back each other up. A device that no longer fits is held.
 * - An attended device that would now be a core node or on the runner's path asks first, even
 *   with --attended-continuous. Its downstream check counts the NNs it cuts off now too.
 *
 * A held device isn't rebooted (its download, if any, is cancelled): the next run, on a new
 * plan, picks it up. It runs twice per wave: after preflight (before any prompt or download),
 * and right before the reboot. Without a trustworthy, fresh window the run stops.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

import { type FleetConfigs, loadFleetConfigs } from "../lib/fleet-configs.ts";
import type { InventoryDevice } from "../lib/inventory.ts";
import { type LsdbSnapshot, type LsdbWatcher, checkWindow } from "../lib/lsdb-window.ts";
import {
  type DeviceAssessment,
  type PlanContext,
  type PlanOptions,
  type PlannedDevice,
  type UpgradePlan,
  asksEvenWhenContinuous,
  assessDevices,
  markLinkModel,
  windowTopologies,
} from "./wave-planner.ts";

export const DEFAULT_RECHECK_WINDOW_MIN = 15;
export const DEFAULT_RECHECK_INTERVAL_SEC = 30;
/** The newest LSDB poll that worked must be at most this old (s) when a wave is judged. */
export const DEFAULT_MAX_LSDB_AGE_SEC = 180;

// ── Judging a wave ──────────────────────────────────────────────────────────

export interface RecheckVerdict {
  host: string;
  /** Why it's held back (not rebooted this run). */
  hold?: string;
  /** Why a person has to say go first, even with --attended-continuous. */
  ask?: string;
  /** NNs it cuts off now (worst case) that the plan didn't count: downstream checks them too. */
  newNns: number[];
  /** Installs it cuts off now (worst case), and in the plan. */
  installsNow: number | null;
  installsPlanned: number;
  notes: string[];
}

const plannedInstalls = (d: PlannedDevice) => d.outageInstallsWorstCase ?? d.outageInstalls ?? 0;

/**
 * The planner's verdict, on a fresh window, on the devices of one wave that are ready to go
 * (`members`, in the plan's order). Pure: `assessments` and `jointOutage` come from
 * assessDevices on that window.
 */
export function judgeWave(
  members: PlannedDevice[],
  assessments: ReadonlyMap<string, DeviceAssessment>,
  jointOutage: (hosts: string[]) => ReadonlySet<string>,
  options: Pick<PlanOptions, "maxInstallsPerWave">,
): RecheckVerdict[] {
  const verdicts: RecheckVerdict[] = [];
  const fits: { device: PlannedDevice; fresh: DeviceAssessment; verdict: RecheckVerdict }[] = [];
  for (const device of members) {
    const fresh = assessments.get(device.host);
    const verdict: RecheckVerdict = {
      host: device.host,
      newNns: [],
      installsNow: null,
      installsPlanned: plannedInstalls(device),
      notes: [],
    };
    verdicts.push(verdict);
    if (!fresh) {
      verdict.hold = "not in the survey's inventory the plan was made from";
      continue;
    }
    const now = fresh.device;
    if (now.phase === "manual" || now.phase === "skip") {
      verdict.hold = `on the fresh LSDB the planner would leave it out: ${now.reason}`;
      continue;
    }
    verdict.installsNow = plannedInstalls(now);
    const planned = new Set(device.outageNnsWorstCase ?? device.outageNns ?? []);
    verdict.newNns = [...fresh.outageNns].filter((nn) => !planned.has(nn)).sort((a, b) => a - b);
    if (verdict.newNns.length || verdict.installsNow !== verdict.installsPlanned) {
      verdict.notes.push(
        `on the fresh LSDB it cuts off ${verdict.installsNow} installs (worst case; planned ${verdict.installsPlanned})${verdict.newNns.length ? `, also NNs ${verdict.newNns.slice(0, 12).join(", ")}${verdict.newNns.length > 12 ? ` (+${verdict.newNns.length - 12} more)` : ""}` : ""}`,
      );
    }
    if (device.phase === "attended") {
      if (asksEvenWhenContinuous(now) && !asksEvenWhenContinuous(device)) {
        verdict.ask = `on the fresh LSDB it's ${now.attendedBecause?.includes("core") ? "a core node" : "on the runner's path"}: ${now.reason}`;
      }
      continue;
    }
    if (now.phase === "attended") {
      verdict.hold = `on the fresh LSDB it would be attended: ${now.reason}`;
      continue;
    }
    fits.push({ device, fresh, verdict });
  }

  // Pack the wave again, as the planner does (wave-planner.ts, schedule): in the plan's order.
  const taken: string[] = [];
  const takenRouters = new Set<string>();
  const takenNns = new Set<number>();
  let installs = 0;
  for (const { device, fresh, verdict } of fits) {
    const atRisk = verdict.installsNow ?? 0;
    const clash = (() => {
      if (taken.length > 0 && installs + atRisk > options.maxInstallsPerWave)
        return `the wave would have ${installs + atRisk} installs at risk on the fresh LSDB (most ${options.maxInstallsPerWave})`;
      const routers = [...fresh.outageRouters].filter((r) => takenRouters.has(r));
      if (routers.length)
        return `its outage overlaps another device's in the wave on the fresh LSDB (routers ${routers.slice(0, 6).join(", ")})`;
      const nns = [...fresh.outageNns].filter((nn) => takenNns.has(nn));
      if (nns.length)
        return `its outage overlaps another device's in the wave on the fresh LSDB (NNs ${nns.slice(0, 12).join(", ")})`;
      if (taken.length > 0) {
        const expected = new Set([...takenRouters, ...fresh.outageRouters]);
        const more = [...jointOutage([...taken, device.host])].filter((r) => !expected.has(r));
        if (more.length)
          return `on the fresh LSDB it and another device in the wave back each other up: together they'd cut off ${more.length} more routers`;
      }
      return null;
    })();
    if (clash) {
      verdict.hold = clash;
      continue;
    }
    taken.push(device.host);
    installs += atRisk;
    for (const r of fresh.outageRouters) takenRouters.add(r);
    for (const nn of fresh.outageNns) takenNns.add(nn);
  }
  return verdicts;
}

// ── On a live window ────────────────────────────────────────────────────────

/** When in a wave the recheck runs. */
export type RecheckStage = "after-preflight" | "before-reboot";

/** One recheck, for results.json. */
export interface WaveRecheckRecord {
  wave: number;
  stage: RecheckStage;
  at: string;
  /** The window judged on. */
  lsdb: {
    from: string;
    to: string;
    snapshots: number;
    polls: number;
    failures: number;
    /** Its window.json: pnpm plan:fleet-upgrade --lsdb <this folder> plans on the same window. */
    saved: string;
    warnings: string[];
  };
  verdicts: RecheckVerdict[];
}

export type RecheckOutcome =
  | { stop: string }
  | { record: WaveRecheckRecord; verdicts: Map<string, RecheckVerdict> };

/** What the runner calls (run-upgrade.ts WaveOptions.recheck). */
export interface WaveRechecker {
  /**
   * Before a wave's preflight: waits (checking `shouldStop` every 15 s) until the LSDB has been
   * watched for the whole window. null when ready; otherwise why the run stops.
   */
  ready(o: {
    wave: number;
    shouldStop?: () => boolean;
    pause: (ms: number) => Promise<unknown>;
    log: (line: string) => void;
    status: (line: string) => void;
  }): Promise<string | null>;
  check(wave: number, members: PlannedDevice[], stage: RecheckStage): RecheckOutcome;
  /** One line, for the start of the run. */
  describe(): string;
}

export interface RecheckerSetup {
  plan: UpgradePlan;
  context: PlanContext;
  /** The survey inventory the plan was made from. */
  inventory: InventoryDevice[];
  watcher: LsdbWatcher;
  minutes: number;
  maxAgeSec: number;
  /**
   * Snapshots are saved under here, each once (snapshots/), and every recheck's window as a
   * folder with a window.json naming them (lib/lsdb-window.ts loadSnapshots reads it).
   */
  saveDir: string;
  /** A dry run doesn't wait for the whole window: it judges on what it has. */
  waitForWindow: boolean;
  now?: () => number;
  /** Injected for tests. */
  loadFleet?: (dir: string) => FleetConfigs | null;
}

export function createWaveRechecker(setup: RecheckerSetup): WaveRechecker {
  const now = setup.now ?? Date.now;
  const { context, watcher, minutes } = setup;
  let fleet: FleetConfigs | null | undefined;
  const fleetFor = (dir: string) => {
    if (fleet === undefined) fleet = (setup.loadFleet ?? loadFleetConfigs)(dir);
    return fleet;
  };
  const watchedMs = () => now() - watcher.since;
  const save = (wave: number, stage: RecheckStage, snaps: LsdbSnapshot[]) => {
    const files = path.join(setup.saveDir, "snapshots");
    mkdirSync(files, { recursive: true });
    const index = snaps.map((s) => {
      const name = `${s.at}.json.gz`;
      const file = path.join(files, name);
      if (!existsSync(file)) writeFileSync(file, gzipSync(JSON.stringify(s.lsdb)));
      return { at: s.at, source: s.source, file: path.join("..", "snapshots", name) };
    });
    const dir = path.join(setup.saveDir, `wave-${wave}-${stage}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "window.json"), `${JSON.stringify(index, null, 2)}\n`);
    return dir;
  };

  return {
    describe: () =>
      `Rechecking each wave on the last ${minutes} min of the OSPF LSDB (newest poll at most ${setup.maxAgeSec}s old)${setup.waitForWindow ? "" : "; a dry run doesn't wait for the whole window"}`,

    async ready(o) {
      if (!setup.waitForWindow) {
        // A dry run judges on what it has, but needs one LSDB first.
        for (let waited = 0; watcher.lastOk() === null && waited < setup.maxAgeSec * 1000; ) {
          if (o.shouldStop?.()) return "stopped (Ctrl-C) while fetching the OSPF LSDB";
          await o.pause(1_000);
          waited += 1_000;
        }
        return null;
      }
      if (watchedMs() >= minutes * 60_000) return null;
      const left = Math.ceil((minutes * 60_000 - watchedMs()) / 60_000);
      o.log(
        `\nWave ${o.wave}: watching the OSPF LSDB for ${left} more min before it, to recheck it on a fresh window (--lsdb-window)`,
      );
      o.status(`watching the OSPF LSDB before wave ${o.wave} (${left} min left)`);
      while (watchedMs() < minutes * 60_000) {
        if (o.shouldStop?.()) return "stopped (Ctrl-C) while watching the OSPF LSDB";
        await o.pause(Math.min(15_000, minutes * 60_000 - watchedMs()));
      }
      return null;
    },

    check(wave, members, stage) {
      const at = now();
      const lastOk = watcher.lastOk();
      if (lastOk === null || at - lastOk > setup.maxAgeSec * 1000) {
        return {
          stop: `can't recheck wave ${wave} on a fresh OSPF LSDB: ${lastOk === null ? "no LSDB poll has worked yet" : `the newest LSDB poll that worked was ${Math.round((at - lastOk) / 1000)}s ago`} (--max-lsdb-age ${setup.maxAgeSec})`,
        };
      }
      const window = watcher.window(minutes);
      const watchedMin = (window.to - window.from) / 60_000;
      // Whether the source is stuck can't be told from a minute or two (it publishes about once a
      // minute): only a dry run judges on so little, and says so below.
      const check = checkWindow(window, watchedMin >= 5 ? watchedMin : 0);
      if (check.errors.length) {
        return {
          stop: `can't recheck wave ${wave} on the OSPF LSDB: ${check.errors.join("; ")}`,
        };
      }
      const dir = save(wave, stage, check.snapshots);
      const win = windowTopologies(check.snapshots);
      if (context.linkModel) {
        markLinkModel(win, {
          fleet: fleetFor(context.linkModel.fleetExports),
          uispDevices: context.linkModel.uispDevices,
          nnByUispId: new Map(context.linkModel.nnByUispId),
          uispLinks: context.linkModel.uispLinks,
          siteNn: new Map(context.linkModel.siteNn ?? []),
        });
      }
      const { assessments, jointOutage } = assessDevices(
        {
          devices: setup.inventory,
          topology: win.topology,
          alsoTopologies: win.moments.map((m) => m.topology),
          activeByNn: new Map(context.activeByNn),
          stationParents: new Map(context.stationParents),
          nodeRadios: new Map(context.nodeRadios),
          options: setup.plan.options,
        },
        members.map((d) => d.host),
      );
      const verdicts = judgeWave(members, assessments, jointOutage, setup.plan.options);
      const warnings = [...check.warnings, ...check.dropped.map((d) => `left out: ${d}`)];
      if (watchedMin < minutes - 0.5) {
        warnings.push(`only ${watchedMin.toFixed(1)} of ${minutes} min of the LSDB watched`);
      }
      return {
        record: {
          wave,
          stage,
          at: new Date(at).toISOString(),
          lsdb: {
            from: new Date(window.from).toISOString(),
            to: new Date(window.to).toISOString(),
            snapshots: check.snapshots.length,
            polls: window.polls,
            failures: window.failures.length,
            saved: dir,
            warnings,
          },
          verdicts,
        },
        verdicts: new Map(verdicts.map((v) => [v.host, v])),
      };
    },
  };
}

/** Whether a plan can be rechecked: it records its context file, and the file is there. */
export function contextProblem(plan: UpgradePlan, contextPath: string): string | null {
  if (!plan.context) {
    return "the plan is older than the runner's LSDB recheck (no context file): re-plan with pnpm plan:fleet-upgrade";
  }
  if (!existsSync(contextPath)) return `the plan's context file is missing: ${contextPath}`;
  return null;
}
