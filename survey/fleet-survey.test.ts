import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import type { Lsdb } from "../lib/ospf.ts";
import {
  isMeshOrWdsAddress,
  looksLikeCommandError,
  nnFromLanAddress,
  parseKeyValuePrint,
  parseTerse,
  radioStacks,
  rosMajorVersion,
} from "../lib/routeros/parse.ts";
import { READ_ONLY_COMMANDS, assertReadOnly } from "../lib/routeros/readonly-ssh.ts";
import {
  type DeviceRecord,
  type NeighborSeen,
  dedupeBySerial,
  loadRunRecords,
  needsRetry,
  neighborTargets,
  nnFromIdentity,
  ospfRouterAddresses,
} from "./fleet-survey.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));

describe("read-only gate", () => {
  it("allows exactly the listed commands", () => {
    for (const command of Object.values(READ_ONLY_COMMANDS)) {
      expect(() => assertReadOnly(command)).not.toThrow();
    }
  });

  it("rejects anything else, including near misses", () => {
    for (const command of [
      "/system reboot",
      "/export show-sensitive",
      "/export terse show-sensitive",
      "/export terse file=backup",
      "/export terse; /system reboot",
      "/export terse\n/system reboot",
      " /export terse",
      "/export terse ",
      "/interface print terse where name=ether1",
      "",
    ]) {
      expect(() => assertReadOnly(command)).toThrow(/read-only list/);
    }
  });

  it("lists only print and export commands, none showing secrets or writing files", () => {
    for (const command of Object.values(READ_ONLY_COMMANDS)) {
      expect(command).toMatch(
        /^\/(?:[\w-]+[ /])*(print|export)( terse| detail)?( hide-sensitive)?$/,
      );
      expect(command).not.toMatch(/show-sensitive|file=|[;\n]/);
    }
  });

  it("is the only module in the survey that opens connections", () => {
    const survey = readFileSync(path.join(HERE, "fleet-survey.ts"), "utf-8");
    expect(survey).not.toMatch(/from "ssh2"|node-routeros|mikrotik\.server/);
  });
});

describe("parsers", () => {
  it("reads key: value prints", () => {
    const parsed = parseKeyValuePrint(
      "                   uptime: 3w2d\n                  version: 7.14.3 (stable)\n        architecture-name: arm\n               board-name: LHG 60G\n",
    );
    expect(parsed).toMatchObject({
      uptime: "3w2d",
      version: "7.14.3 (stable)",
      "architecture-name": "arm",
      "board-name": "LHG 60G",
    });
  });

  it("reads terse prints with flags and quoted values", () => {
    const records = parseTerse(
      [
        ' 0  R name=ether1 default-name=ether1 type=ether mtu=1500 comment="NN:1234 uplink"',
        " 1 X  name=wlan1 type=wlan mtu=1500",
        " 2 name=wlan60-1 type=w60g",
        "",
      ].join("\n"),
    );
    expect(records).toEqual([
      {
        flags: "R",
        fields: {
          name: "ether1",
          "default-name": "ether1",
          type: "ether",
          mtu: "1500",
          comment: "NN:1234 uplink",
        },
      },
      { flags: "X", fields: { name: "wlan1", type: "wlan", mtu: "1500" } },
      { flags: "", fields: { name: "wlan60-1", type: "w60g" } },
    ]);
  });

  it("reads versions and export errors", () => {
    expect(rosMajorVersion("6.48.6 (long-term)")).toBe(6);
    expect(rosMajorVersion(undefined)).toBeNull();
    expect(looksLikeCommandError("expected end of command (line 1 column 9)")).toBe(true);
    expect(looksLikeCommandError("# 2026-11-05 by RouterOS 7.14\n/interface bridge\n")).toBe(false);
  });

  it("maps 10.96/11 LAN addresses back to the template NN", () => {
    // Templates: 10.(96 + NN>>10).((NN>>2)&255).((NN&3)<<6)/26
    for (const nn of [1, 227, 1932, 4095, 7999]) {
      const ip = `10.${96 + (nn >> 10)}.${(nn >> 2) & 255}.${((nn & 3) << 6) + 7}`;
      expect(nnFromLanAddress(ip)).toBe(nn);
    }
    expect(nnFromLanAddress("10.69.12.34")).toBeNull();
    expect(nnFromLanAddress("192.168.88.1")).toBeNull();
    expect(isMeshOrWdsAddress("10.68.1.2")).toBe(true);
    expect(isMeshOrWdsAddress("10.96.1.2")).toBe(false);
  });

  it("names radio stacks", () => {
    expect(radioStacks(["ether", "wlan", "w60g", "bridge"])).toEqual(["w60g", "wireless"]);
    expect(radioStacks(["wifi", "ether"])).toEqual(["wifi"]);
  });
});

describe("neighbour targets", () => {
  const n = (
    address: string,
    identity: string,
    extra: Partial<NeighborSeen> = {},
  ): NeighborSeen => ({
    address,
    identity,
    platform: "MikroTik",
    board: "RBOmniTikG-5HacD",
    version: "6.49.21 (long-term)",
    interface: "ether1",
    ...extra,
  });
  const router: DeviceRecord = {
    host: "10.69.5.52",
    nn: 552,
    kind: "router",
    ok: true,
    neighbors: [
      n("10.100.212.135", "lhg60", { board: "RBLHGG-60ad", version: "7.14" }),
      // 10.70 management subnets: switches, 60 GHz radios, netPowers (missed until Dec 2026).
      n("10.70.139.6", "nycmesh-552-omni-switch"),
      n("10.70.188.81", "nycmesh-1932-cubepro-1933"),
      n("10.70.139.99", "no-nn-in-name"),
      // An OSPF router's own addresses: surveyed as a router already.
      n("10.69.55.1", "nycmesh-5501-omni", { interface: "wds" }),
      n("10.70.252.72", "nycmesh-713-core"),
      // Not followed: SwOS, other vendors, no address, outside 10/8.
      n("10.100.212.136", "nycmesh-552-np7r", { board: "CSS610-1Gi-7R-2S+", version: "2.21" }),
      n("10.100.212.140", "lbe", { platform: "Ubiquiti", board: "LBE-5AC" }),
      n("", "nolan"),
      n("192.168.88.1", "member-hap"),
    ],
  };
  const routerAddresses = new Set(["10.69.55.1", "10.70.252.72"]);

  it("follows MikroTik neighbours on any 10.x address that isn't an OSPF router's", () => {
    expect(neighborTargets(router, routerAddresses)).toEqual([
      {
        host: "10.100.212.135",
        nn: nnFromLanAddress("10.100.212.135"),
        kind: "neighbor",
        via: "10.69.5.52",
        viaInterface: "ether1",
      },
      { host: "10.70.139.6", nn: 552, kind: "neighbor", via: "10.69.5.52", viaInterface: "ether1" },
      // The NN in its identity wins over the router that saw it.
      {
        host: "10.70.188.81",
        nn: 1932,
        kind: "neighbor",
        via: "10.69.5.52",
        viaInterface: "ether1",
      },
      // No NN in its name or address: the finder's.
      {
        host: "10.70.139.99",
        nn: 552,
        kind: "neighbor",
        via: "10.69.5.52",
        viaInterface: "ether1",
      },
    ]);
  });

  it("follows a neighbour's neighbours, keeping the OSPF router it hangs off as via", () => {
    const sw: DeviceRecord = {
      host: "10.70.139.6",
      nn: 552,
      kind: "neighbor",
      via: "10.69.5.52",
      ok: true,
      neighbors: [n("10.70.139.21", "nycmesh-552-cube60-217"), n("10.69.5.52", "nycmesh-552-core")],
    };
    expect(neighborTargets(sw, new Set(["10.69.5.52"]))).toEqual([
      {
        host: "10.70.139.21",
        nn: 552,
        kind: "neighbor",
        via: "10.69.5.52",
        viaInterface: "ether1",
        seenFrom: "10.70.139.6",
      },
    ]);
  });

  it("reads NNs from identities", () => {
    expect(nnFromIdentity("nycmesh-552-omni-switch")).toBe(552);
    expect(nnFromIdentity("nycmesh-11-chr")).toBe(11);
    expect(nnFromIdentity("nycmesh-730-roof")).toBe(730);
    expect(nnFromIdentity("MikroTik")).toBeNull();
    expect(nnFromIdentity("nycmesh-omni")).toBeNull();
  });

  it("collects OSPF routers' own addresses from the LSDB", () => {
    const lsdb = {
      areas: {
        "0.0.0.0": {
          routers: {
            "10.69.5.52": {
              links: {
                stubnet: [{ id: "10.69.5.52/32" }, { id: "10.68.5.52/32" }, { id: "10.70.1.0/30" }],
              },
            },
          },
        },
      },
    } as unknown as Lsdb;
    expect([...ospfRouterAddresses(lsdb)].sort()).toEqual(["10.68.5.52", "10.69.5.52"]);
  });
});

describe("retry", () => {
  const rec = (host: string, extra: Partial<DeviceRecord> = {}): DeviceRecord => ({
    host,
    nn: 1,
    kind: "router",
    ok: true,
    ...extra,
  });

  it("retries failures, and missing exports only when exports were wanted", () => {
    expect(needsRetry(rec("a", { ok: false, error: "timeout" }), false)).toBe(true);
    expect(needsRetry(rec("a", { exportError: "x" }), true)).toBe(true);
    expect(needsRetry(rec("a"), false)).toBe(false);
    expect(needsRetry(rec("a", { exportFile: "exports/x.rsc" }), true)).toBe(false);
  });

  it("reads an unfinished run from progress.jsonl, latest record per host", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "fleet-survey-"));
    writeFileSync(
      path.join(dir, "progress.jsonl"),
      [
        JSON.stringify(rec("10.69.0.1", { ok: false, error: "timeout" })),
        JSON.stringify(rec("10.69.0.2")),
        JSON.stringify(rec("10.69.0.1", { model: "RBLHGG-60ad" })),
        "",
      ].join("\n"),
    );
    const records = loadRunRecords(dir);
    expect(records).toHaveLength(2);
    expect(records.find((r) => r.host === "10.69.0.1")).toMatchObject({
      ok: true,
      model: "RBLHGG-60ad",
    });
  });

  it("keeps the router record when a device shows up twice", () => {
    const unique = dedupeBySerial([
      rec("10.96.0.5", { kind: "neighbor", serial: "S1" }),
      rec("10.69.0.1", { serial: "S1" }),
      rec("10.69.0.2"),
    ]);
    expect(unique.map((r) => r.host)).toEqual(["10.69.0.1", "10.69.0.2"]);
  });
});
