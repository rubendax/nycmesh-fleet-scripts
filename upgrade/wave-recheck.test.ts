import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { InventoryDevice } from "../lib/inventory.ts";
import { type LsdbSnapshot, type LsdbWatcher, loadSnapshots } from "../lib/lsdb-window.ts";
import { type Lsdb, buildTopology } from "../lib/ospf.ts";
import { TEST_VERSIONS } from "./test-versions.ts";
import {
  DEFAULT_OPTIONS,
  type PlanContext,
  type PlanOptions,
  type PlannedDevice,
  type UpgradePlan,
  assessDevices,
  planUpgrade,
} from "./wave-planner.ts";
import { contextProblem, createWaveRechecker, judgeWave } from "./wave-recheck.ts";

// exit 1 ── 5 ── 7, exit 1 ── 6 ── 7 (6–7 is the backup that comes and goes), exit 1 ── 8.
const lsdbOf = (links: [number, number][], exits: number[] = [1], updated?: number): Lsdb => {
  const nns = [...new Set(links.flat())];
  const routers: Lsdb["areas"]["0.0.0.0"]["routers"] = {};
  for (const nn of nns) {
    routers[`10.69.0.${nn}`] = {
      links: {
        ...(exits.includes(nn) ? { external: [{ id: "0.0.0.0/0", metric: 0 }] } : {}),
        router: links
          .filter(([a, b]) => a === nn || b === nn)
          .map(([a, b]) => ({ id: `10.69.0.${a === nn ? b : a}`, metric: 10 })),
      },
    };
  }
  return { ...(updated ? { updated } : {}), areas: { "0.0.0.0": { routers } } } as Lsdb;
};
const BASE: [number, number][] = [
  [1, 5],
  [1, 6],
  [5, 7],
  [1, 8],
];
const UP: [number, number][] = [...BASE, [6, 7]];
const installs = new Map([
  [1, 0],
  [5, 1],
  [6, 1],
  [7, 4],
  [8, 1],
]);
const router = (nn: number): InventoryDevice => ({
  host: `10.69.0.${nn}`,
  nn,
  kind: "router",
  ok: true,
  identity: `nycmesh-${nn}-omni`,
  boardName: "OmniTIK 5 PoE ac",
  architecture: "mipsbe",
  rosVersion: "6.49.18 (long-term)",
});
const inventory = [router(5), router(6), router(7), router(8)];
const options = (over: Partial<PlanOptions> = {}): PlanOptions => ({
  ...DEFAULT_OPTIONS,
  versions: TEST_VERSIONS,
  canaries: 0,
  attendedAbove: 3,
  ...over,
});

/** The plan's devices (made with 6–7 up throughout), by NN. */
const plannedOn = (o: PlanOptions) => {
  const plan = planUpgrade({
    devices: inventory,
    topology: buildTopology(lsdbOf(UP)),
    activeByNn: installs,
    options: o,
  });
  return (nn: number) => plan.devices.find((d) => d.nn === nn) as PlannedDevice;
};
/** judgeWave on a fresh window, one LSDB per moment (the first is the stable one). */
const judgeOn = (members: PlannedDevice[], o: PlanOptions, ...moments: Lsdb[]) => {
  const [first, ...rest] = moments.map(buildTopology);
  const { assessments, jointOutage } = assessDevices(
    {
      devices: inventory,
      topology: first as ReturnType<typeof buildTopology>,
      alsoTopologies: rest,
      activeByNn: installs,
      options: o,
    },
    members.map((d) => d.host),
  );
  return judgeWave(members, assessments, jointOutage, o);
};

describe("judgeWave", () => {
  it("lets a wave go that's still fine", () => {
    const o = options();
    const nn = plannedOn(o);
    expect(nn(5).phase).toBe("automatic");
    const verdicts = judgeOn([nn(5), nn(8)], o, lsdbOf(UP));
    expect(verdicts.map((v) => v.hold ?? "go")).toEqual(["go", "go"]);
    expect(verdicts[0]).toMatchObject({ installsNow: 1, installsPlanned: 1, newNns: [] });
  });

  it("holds back a device that would now be attended (its backup came and went)", () => {
    const o = options();
    const nn = plannedOn(o);
    const [five, eight] = judgeOn([nn(5), nn(8)], o, lsdbOf(BASE), lsdbOf(UP));
    expect(five?.hold).toMatch(/would be attended: 5 installs cut off/);
    expect(eight?.hold).toBeUndefined();
  });

  it("holds back a device the planner would now leave out (not in the LSDB throughout)", () => {
    const o = options();
    const nn = plannedOn(o);
    const without8 = lsdbOf(UP.filter(([, b]) => b !== 8));
    const [eight] = judgeOn([nn(8)], o, without8, lsdbOf(UP));
    expect(eight?.hold).toMatch(/would leave it out: router not in the OSPF LSDB throughout/);
  });

  it("packs the wave again: overlapping outages, backups, installs", () => {
    const o = options({ attendedAbove: 100 });
    const nn = plannedOn(o);
    // 6–7 down: 5's outage now takes in 7, so 7 can't go with it.
    const [five, seven] = judgeOn([nn(5), nn(7)], o, lsdbOf(BASE));
    expect(five?.hold).toBeUndefined();
    expect(seven?.hold).toMatch(/overlaps another device's/);
    expect(five?.notes.join()).toMatch(/cuts off 5 installs \(worst case; planned 1\), also NNs 7/);
    // 5 and 6 back each other up for 7.
    const [, six] = judgeOn([nn(5), nn(6)], o, lsdbOf(UP));
    expect(six?.hold).toMatch(/back each other up/);
    // Installs at risk, summed.
    const tight = options({ attendedAbove: 100, maxInstallsPerWave: 1 });
    const [, eight] = judgeOn([nn(5), nn(8)], tight, lsdbOf(UP));
    expect(eight?.hold).toMatch(/2 installs at risk .*most 1/);
  });

  it("an attended device that's now a core node asks first; the NNs it cuts off now are kept", () => {
    const o = options({ attendedNns: [6] });
    const nn = plannedOn(o);
    expect(nn(6)).toMatchObject({ phase: "attended", attendedBecause: ["named"] });
    const [six] = judgeOn([nn(6)], o, lsdbOf(UP, [1, 6]));
    expect(six?.hold).toBeUndefined();
    expect(six?.ask).toMatch(/a core node/);
    // Attended devices aren't held for their outage: a person is there.
    const [five] = judgeOn([{ ...nn(5), phase: "attended" }], o, lsdbOf(BASE));
    expect(five?.newNns).toEqual([7]);
    expect([five?.hold, five?.ask]).toEqual([undefined, undefined]);
  });
});

describe("createWaveRechecker", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const T0 = Date.UTC(2026, 11, 15, 3, 0, 0);
  /** A watcher that saw `lsdbs`, one a minute from T0, polled every 30 s. */
  const fakeWatcher = (lsdbs: Lsdb[], lastOk: number | null = T0 + lsdbs.length * 60_000) => {
    const snapshots: LsdbSnapshot[] = lsdbs.map((lsdb, i) => ({
      at: T0 + i * 60_000,
      source: "test",
      lsdb,
    }));
    const watcher: LsdbWatcher = {
      since: T0,
      lastOk: () => lastOk,
      window: () => ({
        snapshots,
        polls: lsdbs.length * 2,
        failures: [],
        updated: lsdbs.flatMap((l) => [l.updated ?? 0, l.updated ?? 0]),
        from: T0,
        to: T0 + lsdbs.length * 60_000,
      }),
      stop: async () => {},
    };
    return watcher;
  };
  const context: PlanContext = {
    format: 1,
    activeByNn: [...installs],
    stationParents: [],
    nodeRadios: [],
    linkModel: null,
  };
  const setupWith = (watcher: LsdbWatcher, now = T0 + 15 * 60_000) => {
    const dir = mkdtempSync(path.join(tmpdir(), "recheck-"));
    dirs.push(dir);
    const o = options();
    const plan = { options: o, devices: [] } as unknown as UpgradePlan;
    return {
      dir,
      nn: plannedOn(o),
      rechecker: createWaveRechecker({
        plan,
        context,
        inventory,
        watcher,
        minutes: 15,
        maxAgeSec: 180,
        saveDir: dir,
        waitForWindow: true,
        now: () => now,
      }),
    };
  };
  const minutes = (n: number, flapAt: number[]) =>
    Array.from({ length: n }, (_, i) =>
      lsdbOf(flapAt.includes(i) ? BASE : UP, [1], T0 / 1000 + i * 60),
    );

  it("judges on the window, and saves it so it can be planned on again", () => {
    const { rechecker, nn, dir } = setupWith(fakeWatcher(minutes(15, [9])));
    const outcome = rechecker.check(3, [nn(5), nn(8)], "after-preflight");
    if ("stop" in outcome) throw new Error(outcome.stop);
    expect(outcome.verdicts.get("10.69.0.5")?.hold).toMatch(/would be attended/);
    expect(outcome.verdicts.get("10.69.0.8")?.hold).toBeUndefined();
    expect(outcome.record).toMatchObject({ wave: 3, stage: "after-preflight" });
    expect(outcome.record.lsdb.saved).toBe(path.join(dir, "wave-3-after-preflight"));
    // Repeats of one LSDB are saved once; the window loads back in full.
    expect(loadSnapshots([outcome.record.lsdb.saved])).toHaveLength(15);
  });

  it("stops without a fresh LSDB, or on one that never updated", () => {
    const stale = setupWith(fakeWatcher(minutes(15, []), T0 + 10 * 60_000));
    expect(stale.rechecker.check(1, [stale.nn(8)], "before-reboot")).toEqual({
      stop: expect.stringMatching(/newest LSDB poll that worked was 300s ago/),
    });
    const none = setupWith(fakeWatcher(minutes(15, []), null));
    expect(none.rechecker.check(1, [none.nn(8)], "before-reboot")).toEqual({
      stop: expect.stringMatching(/no LSDB poll has worked yet/),
    });
    const stuck = setupWith(
      fakeWatcher(Array.from({ length: 15 }, () => lsdbOf(UP, [1], T0 / 1000))),
    );
    expect(stuck.rechecker.check(1, [stuck.nn(8)], "before-reboot")).toEqual({
      stop: expect.stringMatching(/is the source stuck/),
    });
  });

  it("waits for a whole window before the first wave, and stops on Ctrl-C", async () => {
    let now = T0 + 5 * 60_000;
    const watcher = fakeWatcher(minutes(5, []));
    const { rechecker } = setupWith(watcher, 0);
    const r = createWaveRechecker({
      ...{ plan: { options: options() } as unknown as UpgradePlan, context, inventory },
      watcher,
      minutes: 15,
      maxAgeSec: 180,
      saveDir: mkdtempSync(path.join(tmpdir(), "recheck-")),
      waitForWindow: true,
      now: () => now,
    });
    expect(rechecker.describe()).toMatch(/last 15 min/);
    const lines: string[] = [];
    const io = {
      wave: 1,
      log: (l: string) => lines.push(l),
      status: () => {},
      pause: async (ms: number) => {
        now += ms;
      },
    };
    expect(await r.ready(io)).toBeNull();
    expect(now).toBe(T0 + 15 * 60_000);
    expect(lines.join()).toMatch(/watching the OSPF LSDB for 10 more min/);
    now = T0;
    expect(await r.ready({ ...io, shouldStop: () => true })).toMatch(/stopped/);
  });
});

describe("createWaveRechecker in a dry run", () => {
  it("judges on the first minute or two without calling the source stuck", () => {
    const T0 = Date.UTC(2026, 11, 15, 3, 0, 0);
    const lsdb = lsdbOf(UP, [1], T0 / 1000);
    const watcher: LsdbWatcher = {
      since: T0,
      lastOk: () => T0 + 60_000,
      window: () => ({
        snapshots: [{ at: T0, source: "test", lsdb }],
        polls: 3,
        failures: [],
        updated: [T0 / 1000, T0 / 1000, T0 / 1000],
        from: T0,
        to: T0 + 70_000,
      }),
      stop: async () => {},
    };
    const dir = mkdtempSync(path.join(tmpdir(), "recheck-"));
    try {
      const o = options();
      const outcome = createWaveRechecker({
        plan: { options: o } as unknown as UpgradePlan,
        context: {
          format: 1,
          activeByNn: [...installs],
          stationParents: [],
          nodeRadios: [],
          linkModel: null,
        },
        inventory,
        watcher,
        minutes: 15,
        maxAgeSec: 180,
        saveDir: dir,
        waitForWindow: false,
        now: () => T0 + 70_000,
      }).check(1, [plannedOn(o)(8)], "after-preflight");
      if ("stop" in outcome) throw new Error(outcome.stop);
      expect(outcome.record.lsdb.warnings.join()).toMatch(
        /only 1\.2 of 15 min of the LSDB watched/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("contextProblem", () => {
  it("refuses a plan from before the recheck, or without its context file", () => {
    expect(contextProblem({} as UpgradePlan, "/nowhere")).toMatch(/older than the runner/);
    expect(contextProblem({ context: "x" } as UpgradePlan, "/nowhere/x")).toMatch(/missing/);
  });
});
