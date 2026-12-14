import { describe, expect, it } from "vitest";

import type { InventoryDevice } from "../lib/inventory.ts";
import { type Lsdb, type OspfTopology, buildTopology } from "../lib/ospf.ts";
import { TEST_VERSIONS } from "./test-versions.ts";
import {
  DEFAULT_OPTIONS,
  type PlanOptions,
  type PlannedDevice,
  asksEvenWhenContinuous,
  parseRosVersion,
  planUpgrade,
  upgradeNeed,
} from "./wave-planner.ts";

// exit 1 ── hub 2 ── leaves 3, 4
//   ├── 5 ──┐
//   ├── 6 ──┴── 7   (7 is dual-homed: 5 and 6 back each other up)
//   └── 8
// NN 3 also has a bridged radio (10.70.3.10) seen from its router.
const links: [number, number][] = [
  [1, 2],
  [2, 3],
  [2, 4],
  [1, 5],
  [1, 6],
  [5, 7],
  [6, 7],
  [1, 8],
];
const routers: Lsdb["areas"]["0.0.0.0"]["routers"] = {};
for (let nn = 1; nn <= 8; nn++) {
  const id = `10.69.0.${nn}`;
  routers[id] = {
    links: {
      ...(nn === 1 ? { external: [{ id: "0.0.0.0/0", metric: 0 }] } : {}),
      router: links
        .filter(([a, b]) => a === nn || b === nn)
        .map(([a, b]) => ({ id: `10.69.0.${a === nn ? b : a}`, metric: 10 })),
    },
  };
}
const topology = buildTopology({ areas: { "0.0.0.0": { routers } } } as Lsdb);
const activeByNn = new Map([
  [1, 0],
  [2, 3],
  [3, 2],
  [4, 1],
  [5, 1],
  [6, 1],
  [7, 4],
  [8, 1],
]);

const router = (nn: number, rosVersion = "6.49.18 (long-term)"): InventoryDevice => ({
  host: `10.69.0.${nn}`,
  nn,
  kind: "router",
  ok: true,
  identity: `nycmesh-${nn}-omni`,
  boardName: "OmniTIK 5 PoE ac",
  architecture: "mipsbe",
  rosVersion,
});
const devices: InventoryDevice[] = [
  router(2),
  router(3),
  router(4, "6.49.23 (long-term)"),
  router(5),
  router(6),
  router(7),
  router(8, "7.24.2 (stable)"),
  {
    host: "10.70.3.10",
    nn: 3,
    kind: "neighbor",
    via: "10.69.0.3",
    ok: true,
    boardName: "LHG 60G",
    rosVersion: "6.49.13 (stable)",
  },
  { host: "10.69.0.9", nn: 9, kind: "router", ok: false, error: "timeout" },
];

const options = (overrides: Partial<PlanOptions> = {}): PlanOptions => ({
  ...DEFAULT_OPTIONS,
  versions: TEST_VERSIONS,
  canaries: 0,
  attendedAbove: 5,
  ...overrides,
});
const plan = (overrides: Partial<PlanOptions> = {}) =>
  planUpgrade({ devices, topology, activeByNn, options: options(overrides) });
const find = (devicesOut: PlannedDevice[], host: string) =>
  devicesOut.find((d) => d.host === host) as PlannedDevice;

describe("versions", () => {
  it("parses RouterOS versions", () => {
    expect(parseRosVersion("6.49.18 (long-term)")).toEqual({
      major: 6,
      minor: 49,
      patch: 18,
      prerelease: false,
    });
    expect(parseRosVersion("7.24rc3 (testing)")?.prerelease).toBe(true);
    expect(parseRosVersion("7.25")).toEqual({ major: 7, minor: 25, patch: 0, prerelease: false });
    expect(parseRosVersion("")).toBeNull();
  });

  it("matches the advisory's fixed versions", () => {
    const need = (v: string) => upgradeNeed(v, TEST_VERSIONS);
    expect(need("6.49.20 (long-term)")).toBe("upgrade-v6");
    expect(need("6.48.6 (long-term)")).toBe("upgrade-v6");
    // Fixed for September, not for CVE-2026-84411.
    expect(need("6.49.21 (long-term)")).toBe("upgrade-v6");
    expect(need("6.49.22 (long-term)")).toBe("upgrade-v6");
    expect(need("6.49.23 (stable)")).toBe("fixed");
    expect(need("7.24.2 (stable)")).toBe("upgrade-v7");
    expect(need("7.24.3 (stable)")).toBe("fixed");
    expect(need("7.23.5 (long-term)")).toBe("upgrade-v7");
    expect(need("7.23.6 (long-term)")).toBe("upgrade-v7");
    expect(need("7.23.7 (long-term)")).toBe("upgrade-v7");
    expect(need("7.23.8 (long-term)")).toBe("fixed");
    expect(need("7.22.1 (stable)")).toBe("upgrade-v7");
    expect(need("7.25")).toBe("fixed");
    expect(need("7.23rc3 (testing)")).toBe("upgrade-v7");
    expect(need("")).toBe("unknown");
  });
});

describe("planUpgrade", () => {
  it("sorts devices into phases", () => {
    const { devices: out, counts } = plan();
    expect(find(out, "10.69.0.4").phase).toBe("skip");
    // v7 devices are upgraded like v6 now: this one has a newer target (7.24.7).
    expect(find(out, "10.69.0.8")).toMatchObject({ phase: "automatic", need: "upgrade-v7" });
    expect(find(out, "10.69.0.9")).toMatchObject({
      phase: "manual",
      reason: expect.stringMatching(/timeout/),
    });
    // The hub cuts off 2, 3 and 4: 6 installs > attendedAbove 5.
    expect(find(out, "10.69.0.2")).toMatchObject({
      phase: "attended",
      outageNns: [2, 3, 4],
      outageInstalls: 6,
    });
    expect(counts).toEqual({ canary: 0, automatic: 6, attended: 1, manual: 1, skip: 1 });
  });

  it("models a neighbour's outage as its router's", () => {
    const { devices: out } = plan();
    const radio = find(out, "10.70.3.10");
    expect(radio.anchorRouter).toBe("10.69.0.3");
    expect(radio.outageNns).toEqual([3]);
    expect(find(out, "10.69.0.3").after).toEqual(["10.70.3.10"]);
  });

  it("puts downstream devices before upstream ones", () => {
    const { devices: out } = plan();
    expect(find(out, "10.69.0.2").after).toEqual(["10.69.0.3", "10.70.3.10"]);
    const wave = (host: string) => find(out, host).wave as number;
    expect(wave("10.70.3.10")).toBeLessThan(wave("10.69.0.3"));
    expect(wave("10.69.0.3")).toBeLessThan(wave("10.69.0.2"));
    // A dual-homed node depends on neither of its uplinks alone.
    expect(find(out, "10.69.0.5").outageNns).toEqual([5]);
    expect(find(out, "10.69.0.5").after).toEqual([]);
  });

  it("never reboots two devices that back each other up in the same wave", () => {
    const { devices: out } = plan();
    expect(find(out, "10.69.0.5").wave).not.toBe(find(out, "10.69.0.6").wave);
  });

  it("never puts overlapping outages in the same wave", () => {
    const { waves, devices: out } = plan();
    for (const wave of waves) {
      const nns = wave.hosts.flatMap((host) => find(out, host).outageNns);
      expect(new Set(nns).size).toBe(nns.length);
    }
  });

  it("respects the wave caps", () => {
    const { waves } = plan({ maxWaveSize: 1 });
    expect(waves.every((wave) => wave.hosts.length === 1)).toBe(true);
    const capped = plan({ maxInstallsPerWave: 2 });
    // A device bigger than the cap still gets a wave of its own.
    expect(capped.waves.every((wave) => wave.installsAtRisk <= 2 || wave.hosts.length === 1)).toBe(
      true,
    );
  });

  it("runs attended devices alone, on their own night after the automatic ones", () => {
    const { waves } = plan({ wavesPerNight: 100 });
    const attended = waves.filter((w) => w.phase === "attended");
    expect(attended).toHaveLength(1);
    expect(attended[0].hosts).toEqual(["10.69.0.2"]);
    const lastAutomatic = Math.max(
      ...waves.filter((w) => w.phase === "automatic").map((w) => w.night),
    );
    expect(attended[0].night).toBeGreaterThan(lastAutomatic);
  });

  it("orders attended waves smallest outage first, within dependency order", () => {
    const { waves, devices: out } = plan({ attendedAbove: 0 });
    const attended = waves.filter((w) => w.phase === "attended").map((w) => find(out, w.hosts[0]));
    expect(attended.map((d) => d.host)).toEqual([
      "10.69.0.5", // 1 install
      "10.69.0.6", // 1
      "10.69.0.8", // 1, v7
      "10.70.3.10", // 2, and has to go before 10.69.0.3
      "10.69.0.3", // 2
      "10.69.0.7", // 4
      "10.69.0.2", // 6
    ]);
  });

  it("treats the management host's path as an outage", () => {
    // Runner at NN 4, behind the hub: rebooting the hub cuts it off from 1, 5, 6, 7 and 8.
    const { devices: out } = plan({ mgmtNns: [4], attendedAbove: 100 });
    const hub = find(out, "10.69.0.2");
    expect(hub).toMatchObject({ phase: "attended", cutsOffManagement: 5 });
    expect(hub.reason).toMatch(/management host/);
    expect(find(out, "10.69.0.3").cutsOffManagement).toBe(0);
    // Everything the hub would cut the runner off from goes first.
    expect(hub.after).toEqual([
      "10.69.0.3",
      "10.69.0.5",
      "10.69.0.6",
      "10.69.0.7",
      "10.69.0.8", // v7, automatic: listed, and the hub gets a warning
      "10.70.3.10",
    ]);
    expect(plan({ mgmtNns: [99] }).warnings[0]).toMatch(/runner NN 99 /);
  });

  it("makes named attended devices attended, with the reason given", () => {
    const { devices: out } = plan({ attendedNns: [5, 8], nnNotes: { "5": "hub with backups" } });
    expect(find(out, "10.69.0.5")).toMatchObject({
      phase: "attended",
      reason: "named attended: hub with backups",
    });
    // v7 is in this round too, so naming it makes it attended.
    expect(find(out, "10.69.0.8").phase).toBe("attended");
    // A device the survey couldn't reach stays manual.
    expect(find(out, "10.69.0.9").phase).toBe("manual");
  });

  it("records every reason a device is attended, and which still ask with --attended-continuous", () => {
    const { devices: out } = planUpgrade({
      devices: [...devices, router(1)],
      topology,
      activeByNn,
      options: options({ coreNns: [5], attendedNns: [2, 5], mgmtNns: [4] }),
    });
    const hub = find(out, "10.69.0.2");
    // The hub cuts off 6 installs (> 5), the runner at NN 4, and is named too.
    expect(hub.attendedBecause).toEqual(["management-path", "outage", "named"]);
    expect(asksEvenWhenContinuous(hub)).toBe(true);
    // The exit cuts off the whole mesh, so its outage counts too.
    expect(find(out, "10.69.0.1").attendedBecause).toEqual(["core", "outage"]);
    expect(find(out, "10.69.0.5").attendedBecause).toEqual(["core", "named"]);
    expect(asksEvenWhenContinuous(find(out, "10.69.0.5"))).toBe(true);
    // Not attended: nothing recorded.
    expect(find(out, "10.69.0.3").attendedBecause).toBeUndefined();

    // Only by outage size, or only named: these go on their own.
    const plain = plan({ attendedNns: [8] }).devices;
    expect(find(plain, "10.69.0.2").attendedBecause).toEqual(["outage"]);
    expect(asksEvenWhenContinuous(find(plain, "10.69.0.2"))).toBe(false);
    expect(find(plain, "10.69.0.8").attendedBecause).toEqual(["named"]);
    expect(asksEvenWhenContinuous(find(plain, "10.69.0.8"))).toBe(false);
    // A plan from before attendedBecause: every attended device asks. Others never do.
    expect(
      asksEvenWhenContinuous({ ...find(plain, "10.69.0.2"), attendedBecause: undefined }),
    ).toBe(true);
    expect(asksEvenWhenContinuous(find(plain, "10.69.0.3"))).toBe(false);
  });

  it("always attends exits, Supernodes and POPs, and never makes them canaries", () => {
    const { devices: out } = planUpgrade({
      devices: [...devices, router(1)],
      topology,
      activeByNn,
      options: options({ coreNns: [5], canaries: 20 }),
    });
    // NN 1 is the exit (default route in the LSDB).
    expect(find(out, "10.69.0.1").phase).toBe("attended");
    expect(find(out, "10.69.0.1").reason).toMatch(/^core node \(exit\): always attended/);
    // NN 5 has a backup path (via 6), so it would be an automatic leaf: as a Supernode, attended.
    expect(find(out, "10.69.0.5").phase).toBe("attended");
    expect(find(out, "10.69.0.5").reason).toMatch(/^core node \(Supernode\/POP\): always attended/);
    expect(out.filter((d) => d.phase === "canary").map((d) => d.nn)).not.toContain(5);
  });

  it("packs waves into nights", () => {
    const { waves } = plan({ wavesPerNight: 1, maxWaveSize: 1 });
    const automatic = waves.filter((w) => w.phase === "automatic");
    expect(new Set(automatic.map((w) => w.night)).size).toBe(automatic.length);
  });

  it("picks leaf canaries automatically, and honours --canary-nn", () => {
    const { devices: out, waves } = plan({ canaries: 1, canaryNns: [8, 7] });
    const canaries = out.filter((d) => d.phase === "canary");
    // NNs 7 and 8 are named (both leaves, one of them v7); the automatic
    // one is the next leaf (NN 5, 1 install).
    expect(canaries.map((d) => d.host)).toEqual(["10.69.0.5", "10.69.0.7", "10.69.0.8"]);
    expect(find(out, "10.69.0.7").reason).toBe("named canary: --canary-nn");
    expect(find(out, "10.69.0.8").reason).toBe("named canary: --canary-nn");
    expect(find(out, "10.69.0.5").reason).toBe(
      "auto canary: OmniTIK 5 PoE ac (mipsbe), 1 install at risk",
    );
    expect(waves[0].phase).toBe("canary");
    // A device the survey couldn't reach can't be a canary, and says so.
    expect(plan({ canaries: 0, canaryNns: [9] }).warnings).toEqual([
      "named canary NN 9: no canary there: 10.69.0.9 is manual (not reached by the survey: timeout)",
    ]);
    // Neighbours of a router that's being upgraded aren't leaves.
    expect(find(out, "10.70.3.10").phase).toBe("automatic");
  });

  it("takes automatic canaries from different board/architecture classes first", () => {
    const mixed = devices.map((device) =>
      device.host === "10.69.0.5"
        ? { ...device, boardName: "Cube 60G ac", architecture: "arm" }
        : device.host === "10.69.0.6"
          ? { ...device, boardName: "SXTsq 5 ac", architecture: "arm" }
          : device,
    );
    const result = planUpgrade({
      devices: mixed,
      topology,
      activeByNn,
      options: options({ canaries: 2 }),
    });
    const canaries = result.devices.filter((d) => d.phase === "canary");
    expect(new Set(canaries.map((d) => d.boardName)).size).toBe(2);
  });

  it("keeps a v7 release newer than the target manual", () => {
    const result = planUpgrade({
      devices: [router(2, "7.26beta5")],
      topology,
      activeByNn,
      options: options({ canaries: 0 }),
    });
    expect(find(result.devices, "10.69.0.2")).toMatchObject({
      phase: "manual",
      reason: expect.stringMatching(/no newer fixed v7 target/),
    });
  });

  it("warns when an automatic device sits behind a manual one", () => {
    const behindManual = planUpgrade({
      devices: [router(2, "7.26beta5"), router(3)],
      topology,
      activeByNn,
      options: options(),
    });
    expect(behindManual.warnings).toEqual([]);
    const reversed = planUpgrade({
      devices: [router(2), router(3, "7.26beta5")],
      topology,
      activeByNn,
      options: options({ attendedAbove: 100 }),
    });
    expect(reversed.warnings[0]).toMatch(/10\.69\.0\.2 .* should go after 10\.69\.0\.3/);
  });
});

// Layer 2. exit 1 ── hub 2 ── 3, 4;  4 ── 5 ── 1 (4's backup);  3 ── 4 (mesh).
// The 3–4 adjacency physically runs through hub 2's mesh bridge, so 3's apparent backup
// (through 4) fails with the hub.
describe("planUpgrade with the layer-2 model", () => {
  const l2Links: [number, number][] = [
    [1, 2],
    [2, 3],
    [2, 4],
    [4, 5],
    [5, 1],
    [3, 4],
  ];
  const build = () => {
    const l2Routers: Lsdb["areas"]["0.0.0.0"]["routers"] = {};
    for (let nn = 1; nn <= 5; nn++) {
      l2Routers[`10.69.0.${nn}`] = {
        links: {
          ...(nn === 1 ? { external: [{ id: "0.0.0.0/0", metric: 0 }] } : {}),
          router: l2Links
            .filter(([a, b]) => a === nn || b === nn)
            .map(([a, b]) => ({ id: `10.69.0.${a === nn ? b : a}`, metric: 10 })),
        },
      };
    }
    return buildTopology({ areas: { "0.0.0.0": { routers: l2Routers } } } as Lsdb);
  };
  /** Mark the 3–4 adjacency (both directions) as riding on `keys`. */
  const ride = (t: ReturnType<typeof build>, keys: string[], maybe = false) => {
    for (const [from, to] of [
      ["10.69.0.3", "10.69.0.4"],
      ["10.69.0.4", "10.69.0.3"],
    ]) {
      for (const edge of t.edges.get(from) ?? []) {
        if (edge.target !== to) continue;
        if (maybe) edge.maybeCarriers = keys;
        else edge.carriers = keys;
      }
    }
  };
  const installs = new Map([
    [1, 0],
    [2, 1],
    [3, 6],
    [4, 1],
    [5, 1],
  ]);
  const run = (t: ReturnType<typeof build>, devs = [router(2)], overrides = {}) =>
    planUpgrade({
      devices: devs,
      topology: t,
      activeByNn: installs,
      options: options({ attendedAbove: 5, ...overrides }),
    });

  it("trusts an adjacency as a backup when nothing says it rides on the device", () => {
    const hub = find(run(build()).devices, "10.69.0.2");
    expect(hub).toMatchObject({ outageNns: [2], outageInstalls: 1, phase: "automatic" });
    expect(hub.outageInstallsWorstCase).toBe(1);
  });

  it("takes down an adjacency that runs through the device's equipment", () => {
    const t = build();
    ride(t, ["router:10.69.0.2"]);
    const hub = find(run(t).devices, "10.69.0.2");
    expect(hub).toMatchObject({ outageNns: [2, 3], outageInstalls: 7, phase: "attended" });
    expect(hub.reason).toBe("7 installs cut off while it reboots");
  });

  it("decides attended on the worst case, and says so", () => {
    const t = build();
    ride(t, ["router:10.69.0.2"], true);
    const out = run(t);
    const hub = find(out.devices, "10.69.0.2");
    expect(hub).toMatchObject({
      outageNns: [2],
      outageInstalls: 1,
      outageNnsWorstCase: [2, 3],
      outageInstallsWorstCase: 7,
      phase: "attended",
    });
    expect(hub.reason).toMatch(/1 installs cut off .* up to 7 counting links that may run/);
    expect(out.waves.find((w) => w.hosts.includes("10.69.0.2"))?.installsAtRisk).toBe(7);
  });

  it("matches a neighbour's own export too", () => {
    const t = build();
    ride(t, ["host:10.70.2.10"]);
    const radio: InventoryDevice = {
      host: "10.70.2.10",
      nn: 2,
      kind: "neighbor",
      via: "10.69.0.2",
      ok: true,
      boardName: "wAP ac",
      rosVersion: "6.49.13 (stable)",
    };
    expect(find(run(t, [radio]).devices, "10.70.2.10").outageNns).toEqual([2, 3]);
    // A router the inventory doesn't see the radio behind doesn't take it down.
    expect(find(run(t).devices, "10.69.0.2").outageNns).toEqual([2]);
  });

  it("takes down links riding on the radios a router powers (PoE)", () => {
    const t = build();
    ride(t, ["host:10.70.2.10"]);
    // Already fixed, so it isn't rebooted itself, but it's behind router 2.
    const radio: InventoryDevice = {
      host: "10.70.2.10",
      nn: 2,
      kind: "neighbor",
      via: "10.69.0.2",
      ok: true,
      boardName: "wAP ac",
      rosVersion: "6.49.23 (long-term)",
    };
    const hub = find(run(t, [router(2), radio]).devices, "10.69.0.2");
    expect(hub).toMatchObject({ outageNns: [2, 3], phase: "attended" });
  });

  it("takes down links riding on UISP radios at the router's node (PoE)", () => {
    const t = build();
    ride(t, ["uisp:ap-2"]);
    const out = planUpgrade({
      devices: [router(2), router(4)],
      topology: t,
      activeByNn: installs,
      nodeRadios: new Map([[2, ["uisp:ap-2"]]]),
      options: options({ attendedAbove: 100 }),
    });
    expect(find(out.devices, "10.69.0.2").outageNns).toEqual([2, 3]);
    // Another node's router doesn't power it.
    expect(find(out.devices, "10.69.0.4").outageNns).toEqual([4]);
  });

  it("orders a node stranded by the device's layer 2 before it", () => {
    const devs = [router(2), router(3)];
    const plain = run(build(), devs, { attendedAbove: 100 });
    expect(find(plain.devices, "10.69.0.2").after).toEqual([]);
    const t = build();
    ride(t, ["router:10.69.0.2"]);
    const out = run(t, devs, { attendedAbove: 100 });
    expect(find(out.devices, "10.69.0.2").after).toEqual(["10.69.0.3"]);
    expect(find(out.devices, "10.69.0.3").wave).toBeLessThan(
      find(out.devices, "10.69.0.2").wave as number,
    );
  });
});

describe("planUpgrade over an LSDB window (alsoTopologies)", () => {
  // exit 1 ── 5 ── 7, exit 1 ── 6 ── 7 (6–7 is the backup that comes and goes), 7 ── 9 sometimes.
  const lsdbOf = (links: [number, number][], exits: number[] = [1]): Lsdb => {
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
    return { areas: { "0.0.0.0": { routers } } } as Lsdb;
  };
  const base: [number, number][] = [
    [1, 5],
    [1, 6],
    [5, 7],
  ];
  const up = buildTopology(lsdbOf([...base, [6, 7]]));
  const down = buildTopology(lsdbOf(base));
  const installs = new Map([
    [1, 0],
    [5, 1],
    [6, 1],
    [7, 4],
    [9, 3],
  ]);
  const planOn = (topology: OspfTopology, alsoTopologies: OspfTopology[] = []) =>
    planUpgrade({
      devices: [router(5), router(6), router(7)],
      topology,
      alsoTopologies,
      activeByNn: installs,
      options: options({ attendedAbove: 3 }),
    });

  it("takes each device's worst outage over the window", () => {
    // With the backup up, 5 cuts off nobody else; at the moment it's down, 5 cuts off 7.
    expect(find(planOn(up).devices, "10.69.0.5")).toMatchObject({ phase: "automatic" });
    const windowed = find(planOn(up, [down]).devices, "10.69.0.5");
    expect(windowed.outageNnsWorstCase).toEqual([5, 7]);
    expect(windowed).toMatchObject({ phase: "attended", outageInstallsWorstCase: 5 });
  });

  it("counts routers that are only there some of the time", () => {
    const with9 = buildTopology(lsdbOf([...base, [7, 9]]));
    expect(find(planOn(down).devices, "10.69.0.7").outageNnsWorstCase).toEqual([7]);
    expect(find(planOn(down, [with9]).devices, "10.69.0.7").outageNnsWorstCase).toEqual([7, 9]);
  });

  it("says when a router was only there some of the time", () => {
    const without6 = buildTopology(
      lsdbOf([
        [1, 5],
        [5, 7],
      ]),
    );
    expect(find(planOn(without6, [up]).devices, "10.69.0.6")).toMatchObject({
      phase: "manual",
      reason: expect.stringMatching(/throughout the planning window \(it came and went\)/),
    });
  });

  it("keeps an exit core when its default route came and went", () => {
    const sixIsExit = buildTopology(lsdbOf([...base, [6, 7]], [1, 6]));
    expect(find(planOn(up).devices, "10.69.0.6").phase).toBe("automatic");
    expect(find(planOn(up, [sixIsExit]).devices, "10.69.0.6")).toMatchObject({
      phase: "attended",
      attendedBecause: ["core"],
    });
  });

  it("is unchanged by moments identical to the plan's topology", () => {
    const strip = (p: ReturnType<typeof planOn>) => JSON.stringify(p);
    expect(strip(planOn(up, [up, up]))).toBe(strip(planOn(up)));
  });
});

describe("planUpgrade over an LSDB window: the runner's path", () => {
  // Exits 1 and 2, the runner at NN 9, device 6. Up throughout: 9 ── 1 ── 6 ── 7, so rebooting
  // 6 cuts 7 off. At one moment 7 ── 2 is up too: rebooting 6 then leaves 7 on the internet
  // (through 2) but out of the runner's reach, and 2 with it.
  const lsdbOf = (links: [number, number][]): Lsdb => {
    const routers: Lsdb["areas"]["0.0.0.0"]["routers"] = {};
    for (const nn of [...new Set(links.flat())]) {
      routers[`10.69.0.${nn}`] = {
        links: {
          ...(nn === 1 || nn === 2 ? { external: [{ id: "0.0.0.0/0", metric: 0 }] } : {}),
          router: links
            .filter(([a, b]) => a === nn || b === nn)
            .map(([a, b]) => ({ id: `10.69.0.${a === nn ? b : a}`, metric: 10 })),
        },
      };
    }
    return { areas: { "0.0.0.0": { routers } } } as Lsdb;
  };
  const always: [number, number][] = [
    [9, 1],
    [1, 6],
    [6, 7],
  ];

  it("judges the runner's path at each moment, even for a router cut off at another", () => {
    const plan = planUpgrade({
      devices: [router(6)],
      topology: buildTopology(lsdbOf(always)),
      alsoTopologies: [buildTopology(lsdbOf([...always, [7, 2]]))],
      activeByNn: new Map([[7, 1]]),
      options: options({ mgmtNns: [9] }),
    });
    const six = find(plan.devices, "10.69.0.6");
    // 7 is cut off in the stable topology; at the other moment the runner loses 7 and 2 while
    // they're on the internet. Both count.
    expect(six.outageNnsWorstCase).toEqual([6, 7]);
    expect(six.cutsOffManagement).toBe(2);
    expect(six.attendedBecause).toEqual(expect.arrayContaining(["management-path"]));
  });
});
