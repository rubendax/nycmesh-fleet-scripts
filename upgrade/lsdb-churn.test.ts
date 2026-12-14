import { describe, expect, it } from "vitest";

import type { InventoryDevice } from "../lib/inventory.ts";
import { type Lsdb, buildTopology } from "../lib/ospf.ts";
import {
  type RouterRead,
  WHOLE_FLEET_POLICY,
  checkWavesUnder,
  isIpv4,
  seqChurn,
} from "./lsdb-churn.ts";
import { TEST_VERSIONS } from "./test-versions.ts";
import { upgradeNeed, upgradeTarget, validateVersionPolicy } from "./versions.ts";
import { DEFAULT_OPTIONS, type UpgradePlan, planUpgrade } from "./wave-planner.ts";

// exit 1 ── 5 ── 7 ── 6 ── 1, and 1 ── 8. 7 is dual-homed through 5 and 6.
const LINKS: [number, number][] = [
  [1, 5],
  [1, 6],
  [5, 7],
  [6, 7],
  [1, 8],
];

/** An LSDB with these links; `oneWay` lists links only their first end announces. */
function lsdb(links: [number, number][], oneWay: [number, number][] = []): Lsdb {
  const routers: Lsdb["areas"]["0.0.0.0"]["routers"] = {};
  for (const nn of [1, 5, 6, 7, 8]) {
    const id = `10.69.0.${nn}`;
    const peers = [
      ...links.filter(([a, b]) => a === nn || b === nn).map(([a, b]) => (a === nn ? b : a)),
      ...oneWay.filter(([a]) => a === nn).map(([, b]) => b),
    ];
    routers[id] = {
      links: {
        ...(nn === 1 ? { external: [{ id: "0.0.0.0/0", metric: 0 }] } : {}),
        router: peers.map((p) => ({ id: `10.69.0.${p}`, metric: 10 })),
      },
    };
  }
  return { updated: 1, areas: { "0.0.0.0": { routers } } };
}

const withBackup = lsdb(LINKS);
const withoutBackup = lsdb(LINKS.filter(([a, b]) => !(a === 6 && b === 7)));

describe("seqChurn", () => {
  const lsa = (originator: string, seq: string) => ({
    type: "router",
    originator,
    id: originator,
    sequence: seq,
  });
  it("counts re-originations beyond the refresh", () => {
    const reads: RouterRead[] = [
      { t: 0, records: [lsa("10.69.0.5", "0x80000010"), lsa("10.69.0.6", "0x80000010")] },
      { t: 600_000, records: [lsa("10.69.0.5", "0x80000011"), lsa("10.69.0.6", "0x8000001a")] },
    ];
    const c = seqChurn(reads);
    expect(c?.noSeqField).toBe(false);
    expect(c?.byType.router).toEqual({ lsas: 2, raw: 11, excess: 9 });
    expect(c?.top).toEqual([{ originator: "10.69.0.6", raw: 10, excess: 9 }]);
  });
});

describe("checkWavesUnder", () => {
  const device = (nn: number): InventoryDevice => ({
    host: `10.69.0.${nn}`,
    nn,
    kind: "router",
    ok: true,
    boardName: "OmniTIK 5 PoE ac",
    architecture: "mipsbe",
    rosVersion: "6.49.18 (long-term)",
  });
  const activeByNn = new Map([
    [1, 0],
    [5, 1],
    [6, 1],
    [7, 4],
    [8, 1],
  ]);
  const planFor = (l: Lsdb) =>
    planUpgrade({
      devices: [5, 6, 7, 8].map(device),
      topology: buildTopology(l),
      activeByNn,
      options: { ...DEFAULT_OPTIONS, versions: TEST_VERSIONS, canaries: 0, attendedAbove: 3 },
    }) as UpgradePlan;

  it("finds a wave that's unsafe when the backup link is down", () => {
    const up = planFor(withBackup);
    const down = planFor(withoutBackup);
    // With the backup, 5 is small and goes automatic; without it, 5 cuts off 7 (5 installs).
    expect(up.devices.find((d) => d.host === "10.69.0.5")?.phase).toBe("automatic");
    expect(down.devices.find((d) => d.host === "10.69.0.5")?.phase).toBe("attended");
    expect(checkWavesUnder(up, up)).toEqual([]);
    const issues = checkWavesUnder(up, down);
    expect(issues.flatMap((i) => i.problems).join("\n")).toMatch(
      /NN5 10\.69\.0\.5 would be attended/,
    );
  });
});

describe("isIpv4", () => {
  it("takes only dotted quads", () => {
    expect(isIpv4("10.69.24.81")).toBe(true);
    expect(isIpv4("2481")).toBe(false);
    expect(isIpv4("10.69.24")).toBe(false);
    expect(isIpv4("10.69.24.256")).toBe(false);
  });
});

describe("WHOLE_FLEET_POLICY", () => {
  it("is a valid policy that counts every release as vulnerable", () => {
    expect(() => validateVersionPolicy(WHOLE_FLEET_POLICY)).not.toThrow();
    for (const v of ["6.48.6 (long-term)", "6.49.23 (stable)", "7.24.7 (long-term)", "7.25"]) {
      expect(upgradeNeed(v, WHOLE_FLEET_POLICY)).not.toBe("fixed");
      expect(upgradeTarget(v, WHOLE_FLEET_POLICY)).not.toBeNull();
    }
  });
});
