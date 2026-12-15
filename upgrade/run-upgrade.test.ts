import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { FakeRouterOs, newTestHostKey } from "../lib/routeros/fake-routeros.ts";
import { parseOspfFull, parseUptime } from "../lib/routeros/parse.ts";
import { ProofBook, type UpgradeRecord, proofKeys } from "./proof.ts";
import {
  type Snapshot,
  type WaveOptions,
  type WirelessPeer,
  describeBaseline,
  downstreamRouters,
  findersFor,
  inWindow,
  internetPaths,
  loadKnownMoves,
  lostPackages,
  minutesUntilWindow,
  missingFromBaseline,
  parseAnswer,
  parseNeighbors,
  parseRegistrations,
  parseRunningStatic,
  recheckDevice,
  runWaves,
} from "./run-upgrade.ts";
import { TEST_VERSIONS } from "./test-versions.ts";
import { UPGRADE_COMMANDS } from "./upgrade-ssh.ts";
import type { PlannedDevice } from "./wave-planner.ts";
import type {
  RecheckOutcome,
  RecheckStage,
  RecheckVerdict,
  WaveRechecker,
} from "./wave-recheck.ts";

describe("parsing", () => {
  it("reads uptimes", () => {
    expect(parseUptime("7w19h54m51s")).toBe(7 * 604800 + 19 * 3600 + 54 * 60 + 51);
    expect(parseUptime("3s")).toBe(3);
    expect(parseUptime("2d03:04:05")).toBe(2 * 86400 + 3 * 3600 + 4 * 60 + 5);
    expect(parseUptime("00:01:02")).toBe(62);
    expect(parseUptime("")).toBeNull();
    expect(parseUptime("soon")).toBeNull();
  });

  it("reads OSPF neighbours, interfaces and wireless peers", () => {
    expect(
      parseOspfFull(
        ' 0 instance=default router-id=10.69.1.63 address=10.68.1.63 interface=wds state=Full adjacency=1m58s \n 1 instance=default router-id=10.69.0.9 state="Init"\n',
      ),
    ).toEqual([{ id: "10.69.1.63", adjacencySec: 118 }]);
    // Wireless interfaces are left out: an AP is only "running" with a client connected.
    expect(
      parseRunningStatic(
        " 0  R name=ether1 type=ether\n 1 DR name=wds1 type=wds\n 2     name=ether2 type=ether\n 3  R name=wlan2 type=wlan\n 4  R name=wlan60-1 type=w60g\n",
      ),
    ).toEqual(["ether1", "wlan60-1"]);
    expect(
      parseRegistrations(
        ' 0 interface=wlan3 radio-name="nycmesh-163-omni" mac-address=4a:8f:5a:c3:34:64 ap=yes wds=yes uptime=1d2h\n 1 interface=wlan2 mac-address=62:94:3D:2C:E0:85 ap=no wds=no uptime=4m\n',
      ),
    ).toEqual([
      {
        mac: "4A:8F:5A:C3:34:64",
        interface: "wlan3",
        uptimeSec: 93600,
        wds: true,
        meshRadio: true,
      },
      {
        mac: "62:94:3D:2C:E0:85",
        interface: "wlan2",
        uptimeSec: 240,
        wds: false,
        meshRadio: false,
      },
    ]);
    expect(parseRegistrations("bad command name\n")).toBeNull();
    // Real output from NN308 (RouterOS 6.49.18), `print stats terse`, two records, as wrapped.
    const nn308 = [
      ' 0 interface=wlan3 radio-name="nycmesh-5155-omn" mac-address=C6:AD:34:1E:61:4D ',
      '   ap=yes wds=yes bridge=no rx-rate="43.3Mbps-20MHz/1S/SGI" ',
      "   hw-frame-bytes=88241031,18702771 tx-frames-timed-out=0 uptime=10h31m41s ",
      "   last-activity=980ms signal-strength=-56dBm@6Mbps signal-to-noise=37dB ",
      "   strength-at-rates=-56dBm@6Mbps 430ms,-58dBm@9Mbps 3m21s920ms,-57dBm@12Mbps ",
      "                  2m30s400ms,-58dBm@18Mbps 1m59s540ms,-55dBm@24Mbps 52s980ms,- ",
      "                  3h46m17s870ms ",
      '   tx-rate-set="OFDM:6-54 BW:1x-4x SGI:1x-4x HT:0-15 VHTMCS:SS1=0-9,SS2=0-9" ',
      "",
      ' 2 interface=wlan4 radio-name="nycmesh-369-omni" mac-address=08:55:31:65:05:8F ',
      '   ap=yes wds=no bridge=yes rx-rate="260Mbps-80MHz/1S/SGI" ',
      "   hw-frame-bytes=42931385,657105416 tx-frames-timed-out=0 uptime=15m16s ",
      '   last-ip=10.69.3.69 802.1x-port-enabled=yes routeros-version="6.49.23" ',
      "",
    ].join("\n");
    expect(parseRegistrations(nn308)).toEqual([
      {
        mac: "C6:AD:34:1E:61:4D",
        interface: "wlan3",
        uptimeSec: 37901,
        wds: true,
        meshRadio: true,
      },
      { mac: "08:55:31:65:05:8F", interface: "wlan4", uptimeSec: 916, wds: false, meshRadio: true },
    ]);
    expect(parseRegistrations("")).toEqual([]);
  });

  it("compares with the stable part of the baseline only", () => {
    const hour = 3600;
    const peer = (mac: string, uptimeSec: number, wds = false, meshRadio = true) => ({
      mac,
      interface: "wlan1",
      uptimeSec,
      wds,
      meshRadio,
    });
    const base: Snapshot = {
      identity: "x",
      version: "6.49.18",
      arch: "mipsbe",
      uptimeSec: 1,
      ospf: [
        { id: "10.69.0.1", adjacencySec: 9 * hour },
        { id: "10.69.0.2", adjacencySec: 30 * 24 * hour },
        { id: "10.69.0.3", adjacencySec: 600 }, // flapping: not waited for
      ],
      running: ["ether1"],
      registrations: [
        ...["A1", "A2", "A3", "A4", "A5"].map((mac) => peer(mac, 5 * hour)),
        peer("PHONE", 300, false, false), // came and went: not waited for
        peer("WDS", 9 * hour, true), // WDS: its OSPF adjacency is what counts
        peer("NEST", 21 * hour, false, false), // a member's gadget, connected for hours: not waited for
      ],
    };
    const S = hour;
    expect(missingFromBaseline(base, base, 0.8, S)).toEqual([]);
    // Back after a reboot: everything young, the phone and WDS peer missing, one of five peers late.
    const after: Snapshot = {
      ...base,
      ospf: [
        { id: "10.69.0.1", adjacencySec: 30 },
        { id: "10.69.0.2", adjacencySec: 30 },
      ],
      registrations: ["A1", "A2", "A3", "A4"].map((mac) => peer(mac, 20)),
    };
    expect(missingFromBaseline(base, after, 0.8, S)).toEqual([]);
    expect(
      missingFromBaseline(
        base,
        { ...after, ospf: [after.ospf[0]], running: [], registrations: [peer("A1", 20)] },
        0.8,
        S,
      ),
    ).toEqual([
      "OSPF neighbours not Full: 10.69.0.2",
      "interfaces not running: ether1",
      "stable wireless peers back 1, want 4 of 5 (missing A2, A3, A4, A5)",
    ]);
    // No wireless menu (e.g. a 60 GHz radio): nothing to compare.
    expect(
      missingFromBaseline(
        { ...base, registrations: null },
        { ...after, registrations: null },
        0.8,
        S,
      ),
    ).toEqual([]);
    expect(describeBaseline(base, S)).toBe(
      "baseline: OSPF 2/3 stable, wireless peers 5/8 stable (2 clients ignored)",
    );
  });

  it("tells mesh radios from members' phones and gadgets (NN443, 2026-11-08)", () => {
    // Real records: an SXT station-bridging to nycmesh-5712-omni (as the AP sees it),
    // a WDS omni, and NN443's two wlan2 clients (Apple, Nest) that failed wave 3.
    const regs = parseRegistrations(
      [
        ' 3 interface=wlan1 radio-name="nycmesh-536-sxt" mac-address=18:FD:74:1C:73:0D ap=no wds=no bridge=yes uptime=30m51s',
        ' 0 interface=wlan3 radio-name="nycmesh-536-omni" mac-address=DE:2C:6E:FD:4E:09 ap=yes wds=yes bridge=no uptime=59w4d',
        " 2 interface=wlan2 mac-address=64:16:66:DD:86:5C ap=no wds=no bridge=no uptime=21h20m27s",
        " 4 interface=wlan2 mac-address=60:30:D4:69:E5:12 ap=no wds=no bridge=no uptime=3h23m8s",
      ].join("\n"),
    );
    expect(regs?.map((r) => [r.mac, r.meshRadio])).toEqual([
      ["18:FD:74:1C:73:0D", true],
      ["DE:2C:6E:FD:4E:09", true],
      ["64:16:66:DD:86:5C", false],
      ["60:30:D4:69:E5:12", false],
    ]);
    // NN443 after its reboot: OSPF all back, its mesh peer back, the two gadgets not yet.
    const base: Snapshot = {
      identity: "nycmesh-443-omni",
      version: "6.49.18 (long-term)",
      arch: "mipsbe",
      uptimeSec: 19403654,
      ospf: [{ id: "10.69.1.15", adjacencySec: 238026 }],
      running: ["ether1"],
      registrations: [
        {
          mac: "B8:69:F4:FB:79:8D",
          interface: "wlan4",
          uptimeSec: 238034,
          wds: false,
          meshRadio: true,
        },
        ...(regs ?? []).slice(2),
      ],
    };
    const after: Snapshot = {
      ...base,
      uptimeSec: 644,
      ospf: [{ id: "10.69.1.15", adjacencySec: 616 }],
      registrations: [base.registrations?.[0] as WirelessPeer],
    };
    expect(missingFromBaseline(base, after, 0.8, 3600)).toEqual([]);
    // Its one mesh peer never comes back: 80% of one, rounded up, is that one.
    expect(missingFromBaseline(base, { ...after, registrations: [] }, 0.8, 3600)).toEqual([
      "stable wireless peers back 0, want 1 of 1 (missing B8:69:F4:FB:79:8D)",
    ]);
  });

  it("rounds the wireless ratio up, so a small baseline needs every peer", () => {
    const peer = (mac: string) => ({
      mac,
      interface: "wlan1",
      uptimeSec: 9 * 3600,
      wds: false,
      meshRadio: true,
    });
    const snap = (macs: string[]): Snapshot => ({
      identity: "x",
      version: "7.16.2 (stable)",
      arch: "mipsbe",
      uptimeSec: 1,
      ospf: [],
      running: [],
      registrations: macs.map(peer),
    });
    const two = snap(["P1", "P2"]);
    expect(missingFromBaseline(two, snap(["P1"]), 0.8, 3600)).toEqual([
      "stable wireless peers back 1, want 2 of 2 (missing P2)",
    ]);
    // A ratio of 0.5 still lets one of two go.
    expect(missingFromBaseline(two, snap(["P1"]), 0.5, 3600)).toEqual([]);
    // Float error doesn't ask for one more: 10 × 0.3 is 3.0000000000000004.
    const ten = snap(["P0", "P1", "P2", "P3", "P4", "P5", "P6", "P7", "P8", "P9"]);
    expect(missingFromBaseline(ten, snap(["P0", "P1", "P2"]), 0.3, 3600)).toEqual([]);
  });

  it("tests internet from the node's router for bridged devices only", () => {
    expect(internetPaths({ kind: "router", via: null }, "10.69.5.36")).toEqual([
      { from: "device", host: "10.69.5.36" },
    ]);
    expect(internetPaths({ kind: "neighbor", via: "10.69.5.36" }, "10.101.148.57")).toEqual([
      { from: "device", host: "10.101.148.57" },
      { from: "node router", host: "10.69.5.36" },
    ]);
  });

  it("reads neighbour tables, RouterOS 6 and 7, and picks who to ask", () => {
    // Real lines: v6 (nycmesh-5134-omni) leaves values with spaces unquoted; v7 has no index padding.
    const v6 =
      " 5 interface=wlan1,wlan address=10.101.3.183 address4=10.101.3.183 mac-address=D4:01:C3:60:02:A1 identity=nycmesh-769-sxt platform=MikroTik version=6.49.23 (stable) unpack=none age=38s uptime=30m32s software-id=GB4G-GXTY board=RBSXTsqG-5acD interface-name=bridge/wlan1 system-description=MikroTik RouterOS 6.49.23 (stable) RBSXTsqG-5acD system-caps=bridge,wlan-ap,router system-caps-enabled=bridge,wlan-ap,router \n";
    const v7 =
      "0 interface=wlan1,mesh address=10.101.148.57 address4=10.101.148.57 mac-address=18:FD:74:1C:73:0D identity=nycmesh-536-sxt platform=MikroTik version=6.49.23 (stable) unpack=none age=59s uptime=30m32s board=RBSXTsqG-5acD discovered-by=cdp,mndp\n";
    const ubnt =
      ' 1 interface=ether1,mesh address=10.101.3.134 address4=10.101.3.134 mac-address=1C:6A:1B:70:76:C1 identity="5134Lobby" platform="" version="" age=3s\n';
    const ipv6Only =
      " 2 interface=ether1 address=fe80::1 mac-address=00:00:00:00:00:01 identity=x platform=MikroTik\n";
    expect(parseNeighbors(v6 + v7 + ubnt + ipv6Only)).toEqual([
      { identity: "nycmesh-769-sxt", address: "10.101.3.183", platform: "MikroTik" },
      { identity: "nycmesh-536-sxt", address: "10.101.148.57", platform: "MikroTik" },
      { identity: "5134Lobby", address: "10.101.3.134", platform: "" },
    ]);
    expect(parseNeighbors("bad command name\n")).toEqual([]);

    const seen = [
      { identity: "nycmesh-5134-omni", address: "10.101.3.141", platform: "MikroTik" },
      { identity: "nycmesh-769-omni", address: "10.69.7.69", platform: "MikroTik" },
      { identity: "5134Lobby", address: "10.101.3.134", platform: "" }, // not a MikroTik: no login there
      { identity: "itself", address: "10.96.192.117", platform: "MikroTik" },
    ];
    expect(findersFor("10.69.7.69", seen, "10.96.192.117")).toEqual(["10.69.7.69", "10.101.3.141"]);
    expect(findersFor(null, [], "10.96.192.117")).toEqual([]);
  });

  it("checks the time window, across midnight too", () => {
    const at = (h: number, m = 0) => new Date(2026, 10, 7, h, m);
    expect(inWindow("02:00-05:00", at(2))).toBe(true);
    expect(inWindow("02:00-05:00", at(4, 59))).toBe(true);
    expect(inWindow("02:00-05:00", at(5))).toBe(false);
    expect(inWindow("02:00-05:00", at(20))).toBe(false);
    expect(inWindow("23:00-04:00", at(23, 30))).toBe(true);
    expect(inWindow("23:00-04:00", at(3))).toBe(true);
    expect(inWindow("23:00-04:00", at(12))).toBe(false);
    expect(() => inWindow("2am", at(2))).toThrow(/--window/);
  });
});

// ── Against fake RouterOS devices ─────────────────────────────────────────

let fakes: FakeRouterOs[] = [];
afterEach(() => {
  for (const fake of fakes) fake.close();
  fakes = [];
});

async function device(
  nn: number,
  wave: number,
  setup: (fake: FakeRouterOs) => void = () => {},
  phase: PlannedDevice["phase"] = "automatic",
) {
  const fake = new FakeRouterOs({ identity: `nycmesh-${nn}-omni` });
  // Staged the way the stager does it: RouterOS's own updater has the release downloaded.
  fake.updateDownloaded = "6.49.23";
  fake.updateChannel = "long-term";
  fake.rebootDownMs = 300;
  setup(fake);
  await fake.listen();
  fakes.push(fake);
  const planned = {
    host: `10.69.0.${nn}`,
    nn,
    identity: `nycmesh-${nn}-omni`,
    boardName: "OmniTIK 5 PoE ac",
    architecture: "mipsbe",
    phase,
    wave,
    night: 1,
  } as PlannedDevice;
  return { fake, planned };
}

function options(overrides: Partial<WaveOptions> = {}): WaveOptions {
  const ports = new Map(fakes.map((f) => [`10.69.0.${/(\d+)/.exec(f.identity)?.[1]}`, f.port]));
  return {
    reboot: true,
    channel: "long-term",
    versions: TEST_VERSIONS,
    binaryBackup: false,
    outDir: mkdtempSync(path.join(tmpdir(), "upgrade-")),
    rebootTimeoutSec: 3,
    settleTimeoutSec: 2,
    internetTimeoutSec: 1,
    pollSec: 0.1,
    connectTimeoutSec: 2,
    wirelessRatio: 0.8,
    stableSec: 3600,
    window: "00:00-23:59",
    ignoreWindow: false,
    confirmAll: false,
    maxPreflightFailed: 0.2,
    workers: 4,
    log: () => {},
    connectTo: (host) => ({ host: "127.0.0.1", port: ports.get(host) as number }),
    ...overrides,
  };
}
const login = { username: "admin", password: "pw" };

/** A proof book where `release` is proven (soaked and re-checked) on a board class. */
function provenBook(
  releases: string[],
  board = "OmniTIK 5 PoE ac",
  arch = "mipsbe",
  soakSec = 20 * 3600,
): ProofBook {
  const book = new ProofBook(soakSec);
  const keys = proofKeys(board, arch);
  const backAt = Date.now() - 30 * 3600_000;
  for (const release of releases) {
    book.add(evidence({ release, keys, backAt }));
    book.addRechecks([
      {
        round: "2026-11-01T03:00:00.000Z",
        key: keys.board,
        arch: keys.arch,
        release,
        host: "10.69.9.9",
        nn: 9,
        at: "2026-11-01T03:00:00.000Z",
        ok: true,
        problems: [],
      },
    ]);
  }
  return book;
}

function evidence(overrides: Partial<UpgradeRecord>): UpgradeRecord {
  return {
    host: "10.69.9.9",
    nn: 9,
    identity: "nycmesh-9-omni",
    release: "6.49.23",
    keys: proofKeys("OmniTIK 5 PoE ac", "mipsbe"),
    rebootAt: Date.now() - 30 * 3600_000 - 120_000,
    backAt: Date.now() - 30 * 3600_000,
    hadOspf: false,
    internet: [],
    ...overrides,
  };
}

describe("runWaves", () => {
  it("dry run: checks and saves configs, reboots nothing", async () => {
    const a = await device(2, 1);
    const opts = options({ reboot: false });
    const result = await runWaves([a.planned], login, opts);
    expect(result.stopReason).toBe("");
    expect(result.devices[0]).toMatchObject({ state: "dry-run-ok" });
    expect(a.fake.reboots).toBe(0);
    expect(a.fake.commands).not.toContain(UPGRADE_COMMANDS.backup);
    expect(readFileSync(path.join(opts.outDir, "2-10.69.0.2.rsc"), "utf8")).toMatch(/fake export/);
  });

  it("upgrades a RouterOS 7 device, keeping its radio package", async () => {
    const v7 = await device(7, 1, (f) => {
      f.version = "7.24.2 (stable)";
      f.packages = " 0   name=routeros version=7.24.2\n 1   name=wireless version=7.24.2\n";
      f.updateDownloaded = "7.24.7";
    });
    const result = await runWaves([v7.planned], login, options());
    expect(result.stopReason).toBe("");
    expect(result.devices[0]).toMatchObject({
      state: "upgraded",
      targetVersion: "7.24.7",
      keeps: ["routeros", "wireless"],
    });
    expect(v7.fake.version).toBe("7.24.7 (long-term)");
    expect(v7.fake.packages).toMatch(/name=wireless version=7\.24\.7/);
  });

  it("reboots wave by wave and checks each device", async () => {
    const a = await device(2, 1);
    const b = await device(3, 1, (f) => {
      f.rebootPrompt = true; // RouterOS asking "Reboot, yes? [y/N]"
      f.settleMs = 500; // OSPF and clients take a moment to come back
    });
    const c = await device(4, 2);
    const opts = options({ binaryBackup: true });
    const result = await runWaves([a.planned, b.planned, c.planned], login, opts);
    expect(result.stopReason).toBe("");
    expect(result.devices.map((d) => d.state)).toEqual(["upgraded", "upgraded", "upgraded"]);
    for (const { fake } of [a, b, c]) {
      expect(fake.version).toBe("6.49.23 (long-term)");
      expect(fake.reboots).toBe(1);
      expect(fake.updateDownloaded).toBeNull();
    }
    expect(existsSync(path.join(opts.outDir, "3-10.69.0.3.backup"))).toBe(true);
  });

  it("stops after a wave with a failed device", async () => {
    const a = await device(2, 1, (f) => {
      f.failInstall = true;
    });
    const b = await device(3, 2);
    const result = await runWaves([a.planned, b.planned], login, options());
    expect(result.stoppedAt).toBe(1);
    expect(result.devices[0].problems[0]).toMatch(/came back on 6\.49\.18/);
    expect(b.fake.reboots).toBe(0);
    expect(b.fake.commands).toEqual([]);
  });

  it("notices a device that never rebooted, or never came back", async () => {
    const a = await device(2, 1, (f) => {
      f.ignoreReboot = true;
    });
    const b = await device(3, 1, (f) => {
      f.stayDown = true;
    });
    const result = await runWaves(
      [a.planned, b.planned],
      login,
      options({ rebootTimeoutSec: 1.5 }),
    );
    const byNn = new Map(result.devices.map((d) => [d.nn, d]));
    expect(byNn.get(2)?.problems[0]).toMatch(/didn't reboot/);
    expect(byNn.get(3)?.problems[0]).toMatch(/didn't come back/);
    expect(result.stoppedAt).toBe(1);
  });

  it("doesn't count a device it couldn't reach to reboot as a failure", async () => {
    const a = await device(2, 1);
    const b = await device(3, 2);
    const opts = options();
    const realConnect = opts.connectTo;
    let preflightDone = false;
    const result = await runWaves([a.planned, b.planned], login, {
      ...opts,
      // NN 2 answers preflight, then can't be reached for the reboot.
      connectTo: (host) =>
        host === "10.69.0.2" && preflightDone
          ? { host: "127.0.0.1", port: 1 }
          : (realConnect?.(host) as { host: string; port: number }),
      log: (line) => {
        if (/rebooting/.test(line)) preflightDone = true;
      },
    });
    expect(result.devices.find((d) => d.nn === 2)).toMatchObject({ state: "not-rebooted" });
    expect(result.devices.find((d) => d.nn === 2)?.notes.at(-1)).toMatch(
      /couldn't connect to send the reboot \(3 tries\)/,
    );
    expect(a.fake.reboots).toBe(0);
    // The run carried on to wave 2.
    expect(result.stopReason).toBe("");
    expect(b.fake.reboots).toBe(1);
  });

  it("fails a device that doesn't get back to its baseline", async () => {
    const a = await device(2, 1, (f) => {
      f.settleMs = 60_000;
    });
    const result = await runWaves([a.planned], login, options({ settleTimeoutSec: 0.5 }));
    expect(result.devices[0].state).toBe("failed");
    expect(result.devices[0].problems[0]).toMatch(
      /not back to its baseline: OSPF neighbours not Full/,
    );
  });

  it("leaves out devices that fail preflight, and stops when too many do", async () => {
    const ok = await device(2, 1);
    // Nothing downloaded yet: no longer a preflight failure, it downloads before the reboot.
    const unstaged = await device(3, 1, (f) => {
      f.updateDownloaded = null;
    });
    const extra = await device(4, 1, (f) => {
      f.files.set("/routeros-mipsbe-6.49.19.npk", Buffer.alloc(5));
    });
    const already = await device(5, 1, (f) => {
      f.version = "6.49.23 (stable)";
    });
    const tolerant = await runWaves(
      [ok.planned, unstaged.planned, extra.planned, already.planned],
      login,
      options({ maxPreflightFailed: 0.5 }),
    );
    const states = Object.fromEntries(tolerant.devices.map((d) => [d.nn, d.state]));
    expect(states).toEqual({
      2: "upgraded",
      3: "upgraded",
      4: "preflight-failed",
      5: "already-upgraded",
    });
    expect(tolerant.devices.find((d) => d.nn === 4)?.problems[0]).toMatch(
      /package file is waiting to install: routeros-mipsbe-6\.49\.19\.npk/,
    );
    expect(unstaged.fake.reboots).toBe(1);
    expect(extra.fake.reboots + already.fake.reboots).toBe(0);
  });

  it("leaves a device alone whose updater has an unpatched release downloaded, and carries on (NN4462, 2026-12-01)", async () => {
    const ok = await device(2, 1);
    const pending = await device(3, 1, (f) => {
      f.updateDownloaded = "6.49.22";
    });
    const later = await device(4, 2);
    // Even with no preflight failures allowed: a pending download isn't one.
    const result = await runWaves(
      [ok.planned, pending.planned, later.planned],
      login,
      options({ maxPreflightFailed: 0 }),
    );
    expect(result.stopReason).toBeFalsy();
    const states = Object.fromEntries(result.devices.map((d) => [d.nn, d.state]));
    expect(states).toEqual({ 2: "upgraded", 3: "update-pending", 4: "upgraded" });
    const run = result.devices.find((d) => d.nn === 3);
    expect(run?.problems).toEqual([]);
    expect(run?.notes.join()).toMatch(/6\.49\.22 pending .*not a patched release.*--cancel/);
    expect(pending.fake.reboots).toBe(0);
    expect(pending.fake.commands).not.toContain(UPGRADE_COMMANDS.exportV6);
  });

  it("never reboots into a download from another channel than ours: replaces it first", async () => {
    const fromStable = await device(2, 1, (f) => {
      f.updateChannel = "stable";
      f.updateDownloaded = "6.49.23"; // patched, but from stable: someone else's download
    });
    const result = await runWaves([fromStable.planned], login, options({ maxPreflightFailed: 0 }));
    expect(result.stopReason).toBeFalsy();
    expect(result.devices[0].notes.join()).toMatch(
      /from the stable channel, not long-term: replaced from long-term right before the reboot/,
    );
    expect(result.devices[0]).toMatchObject({ state: "upgraded", targetVersion: "6.49.23" });
    expect(fromStable.fake.version).toBe("6.49.23 (long-term)");
  });

  it("reboots into whichever patched release the updater downloaded (7.24.6 from long-term)", async () => {
    const v7 = await device(7, 1, (f) => {
      f.version = "7.20.7 (long-term)";
      f.packages = " 0   name=routeros version=7.20.7\n 1   name=wireless version=7.20.7\n";
      f.updateDownloaded = "7.24.6";
    });
    const result = await runWaves([v7.planned], login, options());
    expect(result.stopReason).toBe("");
    expect(result.devices[0]).toMatchObject({ state: "upgraded", targetVersion: "7.24.6" });
    expect(result.devices[0].notes.join()).toMatch(/staged: .* 7\.24\.6 downloaded/);
    expect(v7.fake.version).toBe("7.24.6 (long-term)");
  });

  it("fails a device that comes back on another version than was downloaded", async () => {
    const odd = await device(2, 1, (f) => {
      f.failInstall = true;
    });
    const result = await runWaves([odd.planned], login, options());
    expect(result.devices[0].state).toBe("failed");
    expect(result.devices[0].problems[0]).toMatch(/came back on 6\.49\.18 .*, not 6\.49\.23/);
  });

  it("won't reboot a device with a package file waiting next to the download", async () => {
    // Not even one for the same version: only the updater's download is trusted.
    const stray = await device(2, 1, (f) => {
      f.files.set("/routeros-mipsbe-6.49.23.npk", Buffer.alloc(5));
    });
    const result = await runWaves([stray.planned], login, options({ maxPreflightFailed: 1 }));
    expect(result.devices[0].state).toBe("preflight-failed");
    expect(result.devices[0].problems).toEqual([
      "a package file is waiting to install: routeros-mipsbe-6.49.23.npk (pnpm stage:fleet-upgrade --remove-uploads)",
    ]);
    expect(stray.fake.reboots).toBe(0);
  });

  it("the version pin: outside the canary phase, only releases proven on its board class", async () => {
    const fresh = await device(2, 1, (f) => {
      f.updateDownloaded = "6.49.24";
    });
    const canary = await device(
      3,
      1,
      (f) => {
        f.updateDownloaded = "6.49.24";
      },
      "canary",
    );
    const result = await runWaves(
      [fresh.planned, canary.planned],
      login,
      options({ proof: provenBook(["6.49.23"]), maxPreflightFailed: 1 }),
    );
    const states = Object.fromEntries(result.devices.map((d) => [d.nn, d.state]));
    expect(states).toEqual({ 2: "preflight-failed", 3: "upgraded" });
    expect(result.devices.find((d) => d.nn === 2)?.problems[0]).toMatch(
      /^6\.49\.24 on OmniTIK 5 PoE ac \(mipsbe\) \(or any mipsbe board\) isn't proven/,
    );
    expect(fresh.fake.reboots).toBe(0);
    // Once proven, it goes.
    const later = await device(4, 1, (f) => {
      f.updateDownloaded = "6.49.24";
    });
    const next = await runWaves(
      [later.planned],
      login,
      options({ proof: provenBook(["6.49.23", "6.49.24"]) }),
    );
    expect(next.devices[0].state).toBe("upgraded");
  });

  it("fails preflight when it can't read the updater's state", async () => {
    const odd = await device(2, 1, (f) => {
      f.replies["/system package update print"] = "bad command name update\n";
    });
    const result = await runWaves([odd.planned], login, options({ maxPreflightFailed: 1 }));
    expect(result.devices[0].state).toBe("preflight-failed");
    expect(result.devices[0].problems.join()).toMatch(/couldn't read \/system package update/);
    expect(odd.fake.reboots).toBe(0);
  });

  it("stops before rebooting when too much of a wave can't be reached, and names them", async () => {
    const gone = await device(2, 1);
    const b = await device(3, 1);
    const opts = options();
    gone.fake.close();
    const result = await runWaves([gone.planned, b.planned], login, opts);
    expect(result.devices.find((d) => d.nn === 2)?.unreachable).toBe(true);
    expect(result.stopReason).toMatch(
      /1 of 2 devices in wave 1 couldn't be reached in preflight: NN 2 10\.69\.0\.2 \(.+\)\. Check the path/,
    );
    expect(result.stopReason).not.toMatch(/network problem/);
    expect(b.fake.reboots).toBe(0);
  });

  it("doesn't stop for devices that answer but aren't ready (canaries, 2026-12-03)", async () => {
    // Nothing downloaded yet, and no room for a download on its RAM disk.
    const noRoom = await device(2, 1, (f) => {
      f.updateDownloaded = null;
      f.files.set("/flash", Buffer.alloc(0)); // a RAM-disk device: the download is held in RAM
      f.dirs.add("/flash");
      f.freeMemory = "30.0MiB";
    });
    const stray = await device(3, 1, (f) => {
      f.files.set("/routeros-mipsbe-6.49.19.npk", Buffer.alloc(5));
    });
    const ok = await device(4, 1);
    const result = await runWaves([noRoom.planned, stray.planned, ok.planned], login, options());
    expect(result.stopReason).toBe("");
    const states = Object.fromEntries(result.devices.map((d) => [d.nn, d.state]));
    expect(states).toEqual({ 2: "preflight-failed", 3: "preflight-failed", 4: "upgraded" });
    expect(result.devices.some((d) => d.unreachable)).toBe(false);
    expect(result.devices.find((d) => d.nn === 2)?.problems[0]).toMatch(/^not enough free memory/);
    expect(noRoom.fake.updateDownloaded).toBeNull(); // nothing downloaded to it
    expect(noRoom.fake.reboots + stray.fake.reboots).toBe(0);
  });

  // ── Proof per board class: canaries, the soak, the re-check ────────────

  /** A clock that the run's waits move forward, 15 s a time. */
  function fakeClock() {
    let t = Date.now();
    return {
      now: () => new Date(t),
      sleepMs: async (ms: number) => {
        t += ms;
      },
    };
  }

  it("canaries, then waits for them to soak, re-checks them, then the rest, in one run", async () => {
    const canary = await device(2, 1, nothingDownloaded, "canary");
    const rest = await device(3, 2, nothingDownloaded);
    const fake = fakeClock();
    const lines: string[] = [];
    const saved: number[] = [];
    const book = new ProofBook(3600); // an hour's soak
    const result = await runWaves(
      [canary.planned, rest.planned],
      login,
      options({
        proof: book,
        now: fake.now,
        sleepMs: async (ms) => {
          await fake.sleepMs(ms);
          canary.fake.bootedAt -= ms; // the soak passes for the canary too
        },
        log: (line) => lines.push(line),
        onProgress: (r) => saved.push(r.devices.length),
      }),
    );
    expect(result.stopReason).toBe("");
    expect(result.devices.map((d) => [d.nn, d.state])).toEqual([
      [2, "upgraded"],
      [3, "upgraded"],
    ]);
    const log = lines.join("\n");
    expect(log).toMatch(
      /Wave 2: waiting until .* for the canaries \(6\.49\.23 on OmniTIK 5 PoE ac \(mipsbe\)\) to soak.*pnpm stop:fleet-upgrade/,
    );
    expect(log).toMatch(/Re-checking 1 device\(s\) that came back on 6\.49\.23/);
    expect(log).toMatch(/still healthy NN 2 /);
    expect(result.rechecks).toMatchObject([{ host: "10.69.0.2", release: "6.49.23", ok: true }]);
    // The canary's result was saved before the wait: an interrupted run keeps it.
    expect(saved[0]).toBe(1);
    // The rest went only after the canary's re-check.
    expect(log.indexOf("still healthy")).toBeLessThan(log.indexOf("Wave 2: 1 devices — preflight"));
    expect(canary.fake.commands.lastIndexOf("/system resource print")).toBeGreaterThan(
      canary.fake.commands.indexOf("/system reboot"),
    );
  });

  it("a re-check fails on any of: another version, a reboot since, no OSPF, no internet", async () => {
    const backAt = Date.now() - 2 * 3600_000;
    const cases: [string, (fake: FakeRouterOs) => void, RegExp | null][] = [
      ["healthy", () => {}, null],
      [
        "downgraded",
        (f) => {
          f.version = "6.49.18 (long-term)";
        },
        /now on 6\.49\.18/,
      ],
      [
        "rebooted",
        (f) => {
          f.bootedAt = Date.now() - 600_000;
        },
        /rebooted since: up 10 min/,
      ],
      [
        "no OSPF",
        (f) => {
          f.ospfNeighbors = "";
        },
        /no OSPF neighbour in Full/,
      ],
      [
        "no internet",
        (f) => {
          f.internet = false;
        },
        /no internet from the device/,
      ],
    ];
    let nn = 40;
    for (const [what, setup, problem] of cases) {
      const { fake } = await device(++nn, 1, (f) => {
        f.version = "6.49.23 (long-term)";
        f.bootedAt = backAt - 60_000;
        setup(f);
      });
      const record = evidence({
        host: `10.69.0.${nn}`,
        nn,
        backAt,
        hadOspf: true,
        internet: [{ from: "device", host: `10.69.0.${nn}` }],
      });
      const c = await recheckDevice(record, record.keys.board, "r1", login, options());
      expect([what, c.ok]).toEqual([what, problem === null]);
      if (problem) expect(c.problems.join("; ")).toMatch(problem);
      expect(fake.reboots).toBe(0); // a re-check only looks
    }
  });

  it("stops the run when a canary fails its re-check after the soak", async () => {
    const canary = await device(2, 1, nothingDownloaded, "canary");
    const rest = await device(3, 2, nothingDownloaded);
    const fake = fakeClock();
    const result = await runWaves(
      [canary.planned, rest.planned],
      login,
      options({
        proof: new ProofBook(3600),
        now: fake.now,
        sleepMs: async (ms) => {
          await fake.sleepMs(ms);
          canary.fake.bootedAt = Date.now(); // it keeps rebooting by itself during the soak
        },
      }),
    );
    expect(result.stopReason).toMatch(
      /canary re-check failed: 6\.49\.23 on OmniTIK 5 PoE ac \(mipsbe\) isn't proven \(NN 2 10\.69\.0\.2: rebooted since/,
    );
    expect(result.rechecks).toMatchObject([{ host: "10.69.0.2", ok: false }]);
    expect(rest.fake.reboots).toBe(0);
    expect(rest.fake.updateDownloaded).toBeNull();
  });

  it("the stop file (or Ctrl-C) calls off the rest while the canaries soak", async () => {
    const canary = await device(2, 1, nothingDownloaded, "canary");
    const rest = await device(3, 2, nothingDownloaded);
    const fake = fakeClock();
    let stop = false;
    const result = await runWaves(
      [canary.planned, rest.planned],
      login,
      options({
        proof: new ProofBook(3600),
        now: fake.now,
        sleepMs: async (ms) => {
          await fake.sleepMs(ms);
          stop = true;
        },
        shouldStop: () => stop,
      }),
    );
    expect(result.stopReason).toMatch(/while the canaries soaked/);
    expect(canary.fake.reboots).toBe(1);
    expect(rest.fake.commands).toEqual([]);
  });

  it("goes straight away on a class proven in an earlier round; leaves out one never proven", async () => {
    const known = await device(2, 1, nothingDownloaded);
    const stranger = await device(3, 1, nothingDownloaded);
    Object.assign(stranger.planned, { boardName: "hAP ac^2", architecture: "arm" });
    const result = await runWaves(
      [known.planned, stranger.planned],
      login,
      options({ proof: provenBook(["6.49.23"]) }),
    );
    expect(result.stopReason).toBe("");
    expect(result.devices.map((d) => [d.nn, d.state])).toEqual([
      [2, "upgraded"],
      [3, "not-downloaded"],
    ]);
    expect(result.devices[1].problems.join()).toMatch(
      /6\.49\.23 on hAP ac\^2 \(arm\) \(or any arm board\) isn't proven/,
    );
    expect(stranger.fake.updateDownloaded).toBeNull();
  });

  it("a board nobody has upgraded yet goes on its architecture's proof, noted", async () => {
    const hub = await device(2, 1, nothingDownloaded);
    Object.assign(hub.planned, { boardName: "CCR2004-1G-12S+2XS" });
    const result = await runWaves(
      [hub.planned],
      login,
      options({ proof: provenBook(["6.49.23"]) }),
    );
    expect(result.devices[0].state).toBe("upgraded");
    expect(result.devices[0].notes).toContain(
      "no device of its board has taken 6.49.23: proven on its architecture",
    );
  });

  // ── The compromise check, right before the reboot ──────────────────────

  it("keeps each device's log before rebooting it", async () => {
    const a = await device(2, 1);
    const opts = options();
    const result = await runWaves([a.planned], login, opts);
    expect(result.devices[0]).toMatchObject({
      state: "upgraded",
      audit: { users: ["admin (full)"], logLines: 1, critical: [] },
    });
    const logFile = path.join(opts.outDir, "2-10.69.0.2.log");
    expect(result.devices[0].audit?.logFile).toBe(logFile);
    expect(readFileSync(logFile, "utf8")).toMatch(/user admin logged in/);
    // Read before the reboot: the reboot clears it.
    const commands = a.fake.commands;
    expect(commands.indexOf(UPGRADE_COMMANDS.log)).toBeLessThan(
      commands.indexOf(UPGRADE_COMMANDS.reboot),
    );
  });

  it("won't reboot a device with signs of compromise, keeps its log, and carries on", async () => {
    const rogue = await device(2, 1, (f) => {
      f.updateDownloaded = null;
      f.replies[UPGRADE_COMMANDS.users] =
        ' 0   name=admin group=full address=""\n 1   name=ops group=full address=""\n';
    });
    const exploited = await device(3, 1, (f) => {
      f.replies[UPGRADE_COMMANDS.log] =
        " 01:12:40 system,error,critical login failure for user -2 from 10.0.0.9 via ssh\n";
    });
    const flagged = await device(4, 1, (f) => {
      f.replies[UPGRADE_COMMANDS.deviceMode] = "    mode: enterprise\n flagged: yes\n";
    });
    const clean = await device(5, 1);
    const opts = options({ maxPreflightFailed: 0 });
    const result = await runWaves(
      [rogue.planned, exploited.planned, flagged.planned, clean.planned],
      login,
      opts,
    );
    expect(result.stopReason).toBe("");
    const states = Object.fromEntries(result.devices.map((d) => [d.nn, d.state]));
    expect(states).toEqual({
      2: "compromise-signs",
      3: "compromise-signs",
      4: "compromise-signs",
      5: "upgraded",
    });
    const byNn = new Map(result.devices.map((d) => [d.nn, d]));
    expect(byNn.get(2)?.problems[0]).toMatch(
      /^SIGNS OF COMPROMISE, not rebooted .*user "ops" \(group full\): the account the attackers create.*pnpm audit:fleet --host 10\.69\.0\.2/,
    );
    expect(byNn.get(3)?.audit?.critical[0]).toMatch(/^log: .*login failure for user -2/);
    expect(byNn.get(4)?.audit?.critical).toEqual([
      "RouterOS reports the device as Flagged (signs of tampering)",
    ]);
    expect(readFileSync(path.join(opts.outDir, "3-10.69.0.3.log"), "utf8")).toMatch(/user -2/);
    // Not rebooted, nothing downloaded to it, nothing changed on it.
    for (const d of [rogue, exploited, flagged]) expect(d.fake.reboots).toBe(0);
    expect(rogue.fake.updateDownloaded).toBeNull();
    expect(rogue.fake.commands).not.toContain(UPGRADE_COMMANDS.exportV6);
    // Not "unreachable": three of four doesn't stop the wave.
    expect(result.devices.some((d) => d.unreachable)).toBe(false);
  });

  it("the dry run finds signs of compromise too", async () => {
    const rogue = await device(2, 1, (f) => {
      f.replies[UPGRADE_COMMANDS.users] = ' 0   name=ops group=full address=""\n';
    });
    const result = await runWaves([rogue.planned], login, options({ reboot: false }));
    expect(result.devices[0].state).toBe("compromise-signs");
  });

  it("won't reboot a device whose users or log it can't read", async () => {
    const a = await device(2, 1, (f) => {
      f.replies[UPGRADE_COMMANDS.log] = "bad command name log (line 1 column 2)\n";
    });
    const result = await runWaves([a.planned], login, options());
    expect(result.devices[0].state).toBe("preflight-failed");
    expect(result.devices[0].problems[0]).toMatch(/couldn't read \/log print before the reboot/);
    expect(a.fake.reboots).toBe(0);
  });

  // ── Downloading right before the reboot ───────────────────────────────

  const nothingDownloaded = (f: FakeRouterOs) => {
    f.updateDownloaded = null;
  };

  it("downloads right before the reboot, from our channel, and installs it", async () => {
    const a = await device(2, 1, nothingDownloaded);
    const lines: string[] = [];
    let downloadedAtReboot: string | null = "not seen";
    const result = await runWaves(
      [a.planned],
      login,
      options({
        log: (line) => {
          lines.push(line);
          if (/rebooting/.test(line)) downloadedAtReboot = a.fake.updateDownloaded;
        },
      }),
    );
    expect(result.stopReason).toBe("");
    expect(result.devices[0]).toMatchObject({ state: "upgraded", targetVersion: "6.49.23" });
    expect(result.devices[0].notes.join("\n")).toMatch(
      /nothing downloaded yet: downloads from long-term right before the reboot[\s\S]*downloaded 6\.49\.23 from long-term/,
    );
    expect(downloadedAtReboot).toBe("6.49.23");
    expect(a.fake.version).toBe("6.49.23 (long-term)");
    expect(lines.findIndex((l) => /downloading on 1 devices/.test(l))).toBeLessThan(
      lines.findIndex((l) => /rebooting 1 devices/.test(l)),
    );
  });

  it("a dry run downloads nothing", async () => {
    const a = await device(2, 1, nothingDownloaded);
    const result = await runWaves([a.planned], login, options({ reboot: false }));
    expect(result.devices[0].state).toBe("dry-run-ok");
    expect(a.fake.updateDownloaded).toBeNull();
    expect(a.fake.commands.filter((c) => /package update (download|set|check)/.test(c))).toEqual(
      [],
    );
  });

  it("downloads only after the prompt, and nothing on no", async () => {
    const a = await device(2, 1, nothingDownloaded, "attended");
    const result = await runWaves([a.planned], login, options({ ask: async () => "n" }));
    expect(result.stopReason).toMatch(/not confirmed/);
    expect(a.fake.updateDownloaded).toBeNull();
    expect(a.fake.commands).not.toContain("/system package update download");
  });

  it("the version pin: an unproven release isn't downloaded, and the run carries on", async () => {
    const a = await device(2, 1, nothingDownloaded);
    const b = await device(3, 2, nothingDownloaded);
    const result = await runWaves(
      [a.planned, b.planned],
      login,
      options({ proof: provenBook(["6.49.22"]) }),
    );
    expect(result.stopReason).toBe("");
    expect(result.devices.map((d) => d.state)).toEqual(["not-downloaded", "not-downloaded"]);
    expect(result.devices[0].problems.join()).toMatch(
      /long-term offers 6\.49\.23: 6\.49\.23 on OmniTIK 5 PoE ac \(mipsbe\) \(or any mipsbe board\) isn't proven: no device of its kind .*--allow-unproven-release\); nothing downloaded/,
    );
    expect([a.fake.updateDownloaded, b.fake.updateDownloaded]).toEqual([null, null]);
    expect([a.fake.reboots, b.fake.reboots]).toEqual([0, 0]);
  });

  it("stops when many downloads fail, leaving nothing downloaded and nothing rebooted", async () => {
    const broken = (f: FakeRouterOs) => {
      f.updateDownloaded = null;
      f.downloadFails = true;
    };
    const a = await device(2, 1, broken);
    const b = await device(3, 1, broken);
    const result = await runWaves([a.planned, b.planned], login, options());
    expect(result.stopReason).toMatch(
      /2 of 2 downloads in wave 1 failed: check MikroTik's update server/,
    );
    expect([a.fake.updateDownloaded, b.fake.updateDownloaded]).toEqual([null, null]);
    expect([a.fake.reboots, b.fake.reboots]).toEqual([0, 0]);
    expect(result.devices.every((d) => !d.staged)).toBe(true);
  });

  it("cancels downloads on a wave that isn't rebooted: skipped at the prompt", async () => {
    // Downloaded before this run (by the stager, say): a skip mustn't leave it to install later.
    const a = await device(2, 1, () => {}, "attended");
    const b = await device(3, 2, () => {}, "attended");
    const answers = ["s", "y"];
    const result = await runWaves(
      [a.planned, b.planned],
      login,
      options({ attendedGapSec: 0, ask: async () => answers.shift() as string }),
    );
    expect(result.devices.map((d) => d.state)).toEqual(["skipped", "upgraded"]);
    expect(a.fake.updateDownloaded).toBeNull();
    expect(a.fake.reboots).toBe(0);
    expect(result.devices[0]).toMatchObject({ staged: false });
    expect(result.devices[0].notes).toContain("not rebooted: its download was cancelled");
  });

  it("Ctrl-C during the downloads: cancels them, reboots nothing", async () => {
    const a = await device(2, 1, nothingDownloaded);
    const b = await device(3, 1);
    let stop = false;
    const result = await runWaves(
      [a.planned, b.planned],
      login,
      options({
        shouldStop: () => stop,
        log: (line) => {
          if (/downloading on/.test(line)) stop = true;
        },
      }),
    );
    expect(result.stopReason).toMatch(/stopped \(Ctrl-C\) before rebooting wave 1/);
    expect([a.fake.updateDownloaded, b.fake.updateDownloaded]).toEqual([null, null]);
    expect([a.fake.reboots, b.fake.reboots]).toEqual([0, 0]);
  });

  it("doesn't reboot if the window closed during the downloads, and cancels them", async () => {
    const a = await device(2, 1, nothingDownloaded);
    let clock = new Date(2026, 10, 7, 5, 58);
    const result = await runWaves(
      [a.planned],
      login,
      options({
        window: "03:00-06:00",
        now: () => clock,
        log: (line) => {
          if (/downloading on/.test(line)) clock = new Date(2026, 10, 7, 6, 1);
        },
      }),
    );
    expect(result.stopReason).toMatch(/window closed before wave 1 was rebooted/);
    expect(a.fake.updateDownloaded).toBeNull();
    expect(a.fake.reboots).toBe(0);
  });

  it("cancels the download on a device it couldn't reach to reboot, once it answers again", async () => {
    const a = await device(2, 1, nothingDownloaded);
    const opts = options();
    const realConnect = opts.connectTo as NonNullable<WaveOptions["connectTo"]>;
    let rebooting = false;
    const result = await runWaves([a.planned], login, {
      ...opts,
      // The tries to send the reboot fail; by the cleanup after the wave, it answers again.
      connectTo: (host) => (rebooting ? { host: "127.0.0.1", port: 1 } : realConnect(host)),
      log: (line) => {
        if (/rebooting/.test(line)) rebooting = true;
        if (/not-rebooted/.test(line)) rebooting = false;
      },
    });
    expect(result.devices[0].state).toBe("not-rebooted");
    expect(a.fake.reboots).toBe(0);
    expect(a.fake.updateDownloaded).toBeNull();
    expect(result.devices[0]).toMatchObject({ staged: false });
  });

  it("warns, with the command, when it can't cancel a download it leaves behind", async () => {
    const a = await device(2, 1, nothingDownloaded);
    const opts = options();
    const realConnect = opts.connectTo as NonNullable<WaveOptions["connectTo"]>;
    let rebooting = false;
    const lines: string[] = [];
    const result = await runWaves([a.planned], login, {
      ...opts,
      connectTo: (host) => (rebooting ? { host: "127.0.0.1", port: 1 } : realConnect(host)),
      log: (line) => {
        lines.push(line);
        if (/rebooting/.test(line)) rebooting = true;
      },
    });
    expect(result.devices[0]).toMatchObject({ state: "not-rebooted", staged: true });
    expect(a.fake.updateDownloaded).toBe("6.49.23");
    expect(result.devices[0].warnings?.join()).toMatch(
      /its download couldn't be cancelled .*pnpm stage:fleet-upgrade --host 10\.69\.0\.2 --cancel/,
    );
    expect(lines.join("\n")).toMatch(/WARNING: NN 2 10\.69\.0\.2: not rebooted/);
  });

  it("won't start a wave outside the window", async () => {
    const a = await device(2, 1);
    const result = await runWaves(
      [a.planned],
      login,
      options({ window: "02:00-05:00", now: () => new Date(2026, 10, 7, 20) }),
    );
    expect(result.stopReason).toMatch(/outside the 02:00-05:00 window/);
    expect(a.fake.commands).toEqual([]);
  });

  it("with --wait-for-window, waits for the window, then starts", async () => {
    const a = await device(2, 1);
    let clock = new Date(2026, 10, 7, 2, 16).getTime();
    const lines: string[] = [];
    const result = await runWaves(
      [a.planned],
      login,
      options({
        window: "03:00-05:00",
        waitForWindow: true,
        now: () => new Date(clock),
        sleepMs: async (ms) => {
          clock += ms;
        },
        log: (line) => lines.push(line),
      }),
    );
    expect(lines[0]).toMatch(/Waiting for the 03:00-05:00 window \(about 44 min, until 03:00\)/);
    expect(result.stopReason).toBe("");
    expect(a.fake.reboots).toBe(1);
  });

  it("won't wait for a window that's most of a day away, or past the first wave", async () => {
    const a = await device(2, 1);
    const result = await runWaves(
      [a.planned],
      login,
      options({
        window: "03:00-05:00",
        waitForWindow: true,
        now: () => new Date(2026, 10, 7, 5, 30),
      }),
    );
    expect(result.stopReason).toMatch(/opens in 22 hours/);
    expect(a.fake.commands).toEqual([]);
    expect(minutesUntilWindow("03:00-05:00", new Date(2026, 10, 7, 4))).toBe(0);
    expect(minutesUntilWindow("23:00-04:00", new Date(2026, 10, 7, 22, 30))).toBe(30);
  });

  it("asks before attended waves, and stops on no (or no answer)", async () => {
    for (const answer of ["n", "", "q"]) {
      const a = await device(2, 1, () => {}, "attended");
      const questions: string[] = [];
      const result = await runWaves(
        [a.planned],
        login,
        options({
          ask: async (q) => {
            questions.push(q);
            return answer;
          },
        }),
      );
      expect(questions[0]).toMatch(
        /Wave 1 \(attended\): 1 device\n {2}NN 2 nycmesh-2-omni 10\.69\.0\.2/,
      );
      expect(result.stopReason).toMatch(/not confirmed/);
      expect(a.fake.reboots).toBe(0);
    }
  });

  it("shows why the device needs a person, what goes down with it, and what preflight saw", async () => {
    const a = await device(2, 1, () => {}, "attended");
    Object.assign(a.planned, {
      reason: "named attended: hub with backup paths",
      outageNns: [2, 3, 4],
      outageInstalls: 7,
      cutsOffManagement: 2,
      after: [],
    });
    const questions: string[] = [];
    await runWaves(
      [a.planned],
      login,
      options({
        ask: async (q) => {
          questions.push(q);
          return "y";
        },
      }),
    );
    const q = questions[0];
    expect(q).toContain("why a person decides: named attended: hub with backup paths");
    expect(q).toContain("while it reboots: 7 installs lose internet, at NNs 2 and 3, 4");
    expect(q).toContain("the runner also loses 2 more routers until it's back");
    expect(q).toMatch(/baseline: OSPF/);
    expect(q).toMatch(/internet before: device ok/);
    expect(q).toMatch(/\[y\]es \/ \[s\]kip it and carry on \/ \[N\]o, stop here/);
    expect(a.fake.reboots).toBe(1);
  });

  it("skips a device on s and carries on, warning about anything that should have come after it", async () => {
    const hub = await device(2, 1, () => {}, "attended");
    const behind = await device(3, 2, () => {}, "attended");
    Object.assign(behind.planned, { after: ["10.69.0.2"] });
    const questions: string[] = [];
    const answers = ["s", "y"];
    const result = await runWaves(
      [hub.planned, behind.planned],
      login,
      options({
        ask: async (q) => {
          questions.push(q);
          return answers.shift() as string;
        },
      }),
    );
    expect(result.stopReason).toBe("");
    expect(result.devices.map((d) => [d.host, d.state])).toEqual([
      ["10.69.0.2", "skipped"],
      ["10.69.0.3", "upgraded"],
    ]);
    expect(hub.fake.reboots).toBe(0);
    expect(behind.fake.reboots).toBe(1);
    expect(questions[0]).not.toMatch(/WARNING/);
    expect(questions[1]).toMatch(
      /WARNING: it should go after 10\.69\.0\.2, skipped earlier in this run\. If it doesn't come back, that device is cut off/,
    );
  });

  it("doesn't reboot if the window closed while waiting for an answer", async () => {
    const a = await device(2, 1, () => {}, "attended");
    let clock = new Date(2026, 10, 7, 4, 0);
    const result = await runWaves(
      [a.planned],
      login,
      options({
        window: "03:00-06:00",
        now: () => clock,
        ask: async () => {
          clock = new Date(2026, 10, 7, 6, 30); // someone answered late
          return "y";
        },
      }),
    );
    expect(result.stopReason).toMatch(/window closed while wave 1 waited for an answer/);
    expect(a.fake.reboots).toBe(0);
  });

  // ── --attended-continuous and the downstream check ──────────────────────

  /** A router downstream of a hub: something listening, as its SSH port would. */
  async function downstreamRouter(): Promise<{ port: number; server: Server }> {
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    return { port: (server.address() as { port: number }).port, server };
  }
  let servers: Server[] = [];
  afterEach(() => {
    for (const server of servers) server.close();
    servers = [];
  });

  /** options() plus downstream routers at their plan addresses; `down` hosts refuse connections. */
  function withDownstream(
    extra: Record<string, number>,
    down: Set<string>,
    overrides: Partial<WaveOptions> = {},
  ): WaveOptions {
    const base = options(overrides);
    const real = base.connectTo as NonNullable<WaveOptions["connectTo"]>;
    return {
      ...base,
      connectTo: (host) =>
        host in extra ? { host: "127.0.0.1", port: down.has(host) ? 1 : extra[host] } : real(host),
    };
  }

  const routerAt = (nn: number, host: string) =>
    ({ host, nn, kind: "router", phase: "skip" }) as PlannedDevice;

  it("finds the routers to check downstream: worst case included, the device itself left out", () => {
    const hub = {
      host: "10.69.0.2",
      nn: 2,
      kind: "router",
      outageNns: [2, 3],
      outageNnsWorstCase: [2, 3, 4, 9],
    } as PlannedDevice;
    const plan = [
      hub,
      routerAt(2, "10.69.20.2"), // a second router at the hub's NN
      routerAt(3, "10.69.0.3"),
      routerAt(4, "10.69.0.4"),
      { host: "10.70.4.10", nn: 4, kind: "neighbor" } as PlannedDevice, // a radio: not checked
      routerAt(5, "10.69.0.5"), // not cut off
    ];
    expect(downstreamRouters(hub, plan)).toEqual({
      nns: [2, 3, 4, 9],
      routers: ["10.69.0.3", "10.69.0.4", "10.69.20.2"],
      unchecked: [9], // a routerless node: nothing to wait for
    });
    // A radio at NN 2: its own router is downstream of it.
    const radio = { ...hub, host: "10.70.2.10", kind: "neighbor" } as PlannedDevice;
    expect(downstreamRouters(radio, [radio, routerAt(2, "10.69.0.2")]).routers).toEqual([
      "10.69.0.2",
    ]);
  });

  it("waits for the routers it cut off to answer again before going on", async () => {
    const hub = await device(2, 1, () => {}, "attended");
    const next = await device(5, 2, () => {}, "attended");
    const r3 = await downstreamRouter();
    Object.assign(hub.planned, { kind: "router", outageNns: [2, 3], attendedBecause: ["outage"] });
    Object.assign(next.planned, { kind: "router", outageNns: [5], attendedBecause: ["outage"] });
    const down = new Set<string>();
    const lines: string[] = [];
    const opts = withDownstream({ "10.69.0.3": r3.port }, down, {
      planDevices: [hub.planned, next.planned, routerAt(3, "10.69.0.3")],
      attendedContinuous: true,
      attendedGapSec: 0,
      ask: async () => "y",
      log: (line) => {
        lines.push(line);
        // NN 3 drops while the hub reboots, and is back a moment after the hub is.
        if (/Wave 1: rebooting/.test(line)) down.add("10.69.0.3");
        if (/Wave 1: back; waiting/.test(line)) setTimeout(() => down.delete("10.69.0.3"), 300);
      },
    });
    const result = await runWaves([hub.planned, next.planned], login, opts);
    expect(result.stopReason).toBe("");
    expect(result.devices[0]).toMatchObject({
      state: "upgraded",
      downstream: { routers: ["10.69.0.3"], answeredBefore: ["10.69.0.3"], silentBefore: [] },
    });
    expect(result.devices[0].downstream?.backAfterSec).toBeGreaterThanOrEqual(0);
    expect(lines.join("\n")).toMatch(
      /routers it cuts off: 1 of 1 answer now and must answer again/,
    );
    expect(next.fake.reboots).toBe(1);
  });

  it("fails the device and stops when a router it cut off doesn't answer again", async () => {
    const hub = await device(2, 1, () => {}, "attended");
    const next = await device(5, 2, () => {}, "attended");
    const r3 = await downstreamRouter();
    const r4 = await downstreamRouter();
    Object.assign(hub.planned, {
      kind: "router",
      outageNns: [2, 3],
      outageNnsWorstCase: [2, 3, 4],
      attendedBecause: ["outage"],
    });
    const down = new Set<string>();
    const opts = withDownstream({ "10.69.0.3": r3.port, "10.69.0.4": r4.port }, down, {
      planDevices: [hub.planned, next.planned, routerAt(3, "10.69.0.3"), routerAt(4, "10.69.0.4")],
      downstreamTimeoutSec: 0.5,
      ask: async () => "y",
      log: (line) => {
        if (/Wave 1: rebooting/.test(line)) down.add("10.69.0.4"); // and never comes back
      },
    });
    const result = await runWaves([hub.planned, next.planned], login, opts);
    expect(result.stoppedAt).toBe(1);
    expect(result.devices[0].state).toBe("failed");
    expect(result.devices[0].problems[0]).toMatch(
      /upgraded and healthy itself, but 1 of the 2 routers it cut off didn't answer again within 0\.5s: NN 4 10\.69\.0\.4/,
    );
    expect(result.devices[0].downstream?.missingAfter).toEqual(["10.69.0.4"]);
    // The device itself did upgrade; the next one wasn't touched.
    expect(hub.fake.version).toBe("6.49.23 (long-term)");
    expect(next.fake.reboots).toBe(0);
  });

  it("doesn't require a router that wasn't answering before the reboot", async () => {
    const hub = await device(2, 1, () => {}, "attended");
    const r3 = await downstreamRouter();
    Object.assign(hub.planned, {
      kind: "router",
      outageNns: [2, 3, 4],
      attendedBecause: ["outage"],
    });
    const opts = withDownstream({ "10.69.0.3": r3.port, "10.69.0.4": 0 }, new Set(["10.69.0.4"]), {
      planDevices: [hub.planned, routerAt(3, "10.69.0.3"), routerAt(4, "10.69.0.4")],
      downstreamTimeoutSec: 0.5,
      ask: async () => "y",
    });
    const result = await runWaves([hub.planned], login, opts);
    expect(result.stopReason).toBe("");
    expect(result.devices[0]).toMatchObject({
      state: "upgraded",
      downstream: { answeredBefore: ["10.69.0.3"], silentBefore: ["10.69.0.4"] },
    });
    expect(result.devices[0].notes.join("\n")).toMatch(
      /not answering now, so not required: NN 4 10\.69\.0\.4/,
    );
  });

  it("shows the downstream check in a dry run and at the prompt", async () => {
    const hub = await device(2, 1, () => {}, "attended");
    const r3 = await downstreamRouter();
    Object.assign(hub.planned, { kind: "router", outageNns: [2, 3, 7], after: [] });
    const planDevices = [hub.planned, routerAt(3, "10.69.0.3")];
    const dry = await runWaves(
      [hub.planned],
      login,
      withDownstream({ "10.69.0.3": r3.port }, new Set(), { reboot: false, planDevices }),
    );
    expect(dry.devices[0].state).toBe("dry-run-ok");
    expect(dry.devices[0].notes.join("\n")).toMatch(
      /routers it cuts off: 1 of 1 answer now and must answer again after the reboot; NNs with no router to check: 7/,
    );
    const questions: string[] = [];
    await runWaves(
      [hub.planned],
      login,
      withDownstream({ "10.69.0.3": r3.port }, new Set(), {
        planDevices,
        ask: async (q) => {
          questions.push(q);
          return "n";
        },
      }),
    );
    expect(questions[0]).toMatch(/routers it cuts off: 1 of 1 answer now/);
    expect(hub.fake.reboots).toBe(0);
  });

  it("--attended-continuous: asks once, then goes on its own, except before core nodes and the runner's path", async () => {
    const a = await device(2, 1, () => {}, "attended");
    const core = await device(3, 2, () => {}, "attended");
    const path_ = await device(4, 3, () => {}, "attended");
    const b = await device(5, 4, () => {}, "attended");
    Object.assign(a.planned, { attendedBecause: ["outage"], outageInstalls: 20 });
    Object.assign(core.planned, { attendedBecause: ["core", "outage"] });
    Object.assign(path_.planned, { attendedBecause: ["management-path"] });
    Object.assign(b.planned, { attendedBecause: ["named"] });
    const questions: string[] = [];
    const pauses: number[] = [];
    const result = await runWaves(
      [a.planned, core.planned, path_.planned, b.planned],
      login,
      options({
        attendedContinuous: true,
        sleepMs: async (ms) => {
          pauses.push(ms);
        },
        ask: async (q) => {
          questions.push(q);
          return "y";
        },
      }),
    );
    expect(result.stopReason).toBe("");
    expect([a, core, path_, b].map((d) => d.fake.reboots)).toEqual([1, 1, 1, 1]);
    // One go-ahead at the start, then a prompt only for the core node and the runner's path.
    expect(questions).toHaveLength(3);
    expect(questions[0]).toMatch(/Attended devices in this run, one at a time/);
    expect(questions[0]).toMatch(
      /wave 1 {2}NN 2 nycmesh-2-omni 10\.69\.0\.2: 20 installs .*goes on its own/,
    );
    expect(questions[0]).toMatch(
      /wave 2 {2}NN 3 .*ASKS FIRST \(core node or on the runner's path\)/,
    );
    expect(questions[1]).toMatch(/^\nWave 2 \(attended\)/);
    expect(questions[2]).toMatch(/^\nWave 3 \(attended\)/);
    // The gap after each attended wave but the last: 60 s in 5 s steps, three times.
    expect(pauses.reduce((sum, ms) => sum + ms, 0)).toBe(3 * 60_000);
  });

  it("--attended-continuous: nothing happens unless the go-ahead is given", async () => {
    for (const answer of ["", "n", "s"]) {
      const a = await device(2, 1, () => {}, "attended");
      Object.assign(a.planned, { attendedBecause: ["outage"] });
      const result = await runWaves(
        [a.planned],
        login,
        options({ attendedContinuous: true, ask: async () => answer }),
      );
      expect(result.stopReason).toMatch(/continuous attended run wasn't confirmed/);
      expect(a.fake.commands).toEqual([]);
    }
  });

  it("--attended-continuous with a plan that doesn't record why: every attended device asks", async () => {
    const a = await device(2, 1, () => {}, "attended");
    const b = await device(3, 2, () => {}, "attended");
    const questions: string[] = [];
    const lines: string[] = [];
    await runWaves(
      [a.planned, b.planned],
      login,
      options({
        attendedContinuous: true,
        attendedGapSec: 0,
        log: (line) => lines.push(line),
        ask: async (q) => {
          questions.push(q);
          return "y";
        },
      }),
    );
    expect(lines.join("\n")).toMatch(/doesn't record why devices are attended/);
    expect(questions.map((q) => q.split("\n")[1])).toEqual([
      "Wave 1 (attended): 1 device",
      "Wave 2 (attended): 1 device",
    ]);
    expect([a.fake.reboots, b.fake.reboots]).toEqual([1, 1]);
  });

  it("--confirm still asks before every wave, even with --attended-continuous", async () => {
    const a = await device(2, 1, () => {}, "attended");
    Object.assign(a.planned, { attendedBecause: ["outage"] });
    const questions: string[] = [];
    await runWaves(
      [a.planned],
      login,
      options({
        attendedContinuous: true,
        confirmAll: true,
        ask: async (q) => {
          questions.push(q);
          return "y";
        },
      }),
    );
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatch(/^\nWave 1 \(attended\)/);
  });

  it("Ctrl-C during the gap after an attended wave stops before the next", async () => {
    const a = await device(2, 1, () => {}, "attended");
    const b = await device(3, 2, () => {}, "attended");
    let stop = false;
    const result = await runWaves(
      [a.planned, b.planned],
      login,
      options({
        ask: async () => "y",
        shouldStop: () => stop,
        sleepMs: async () => {
          stop = true;
        },
      }),
    );
    expect(result.stopReason).toMatch(/stopped \(Ctrl-C\) after wave 1, before wave 2/);
    expect([a.fake.reboots, b.fake.reboots]).toEqual([1, 0]);
  });

  it("keeps every package through the upgrade, and fails (stopping the run) on a lost one", async () => {
    const withExtras = (f: FakeRouterOs) => {
      f.packages += " 3   name=gps version=6.49.18\n 4   name=tr069-client version=6.49.18\n";
    };
    const kept = await device(2, 1, withExtras);
    const result = await runWaves([kept.planned], login, options());
    expect(result.devices[0]).toMatchObject({ state: "upgraded" });
    expect(result.devices[0].keeps).toEqual(
      expect.arrayContaining(["routeros-mipsbe", "system", "gps", "tr069-client"]),
    );
    expect(result.devices[0].notes.join()).toMatch(/extra packages: gps, tr069-client/);
    expect(kept.fake.packages).toMatch(/ name=gps version=6\.49\.23/);

    // The updater leaves one behind: a failure, and the next wave isn't rebooted.
    const lossy = await device(3, 1, (f) => {
      withExtras(f);
      f.updaterDrops = ["tr069-client"];
    });
    const after = await device(4, 2);
    const stopped = await runWaves([lossy.planned, after.planned], login, options());
    expect(stopped.devices[0].state).toBe("failed");
    expect(stopped.devices[0].problems[0]).toMatch(
      /upgraded, but lost packages: tr069-client isn't enabled any more/,
    );
    expect(stopped.stopReason).toMatch(/didn't come back healthy/);
    expect(after.fake.reboots).toBe(0);
  });

  it("lists the packages that didn't come back on the new version", () => {
    const enabled = new Map([["gps", "6.49.18"]]);
    expect(lostPackages(["gps"], enabled, "6.49.23")).toEqual(["gps is on 6.49.18, not 6.49.23"]);
    expect(lostPackages(["gps"], new Map(), "6.49.23")).toEqual(["gps isn't enabled any more"]);
    expect(lostPackages(["gps"], new Map([["gps", "6.49.23"]]), "6.49.23")).toEqual([]);
  });

  // NN536/NN769, 2026-11-08: SXTs that came back with a DHCP lease from the hub, at a new address.
  async function finder(nn: number, sees: () => string[]) {
    const fake = new FakeRouterOs({ identity: `nycmesh-${nn}-omni` });
    fake.replies["/ip neighbor print terse"] = () =>
      sees()
        .map((line, i) => ` ${i} ${line}\n`)
        .join("");
    await fake.listen();
    fakes.push(fake);
    return fake;
  }
  const neighborLine = (identity: string, address: string) =>
    `interface=wlan1,mesh address=${address} address4=${address} mac-address=02:00:00:00:00:01 identity=${identity} platform=MikroTik version=6.49.23 (stable) board=RBSXTsqG-5acD`;

  /** A DHCP-addressed device (an SXT): its lease is `from` until it reboots, then `to`. */
  const dhcpLease = (fake: FakeRouterOs, from: string, to: string) => () =>
    ` 0 D address=${fake.reboots > 0 ? to : from}/24 network=10.0.0.0 interface=bridge\n`;

  /** Routes the plan address until the device reboots, then only the new one. */
  function movesOnReboot(fake: FakeRouterOs, from: string, to: string, opts: WaveOptions) {
    const real = opts.connectTo as NonNullable<WaveOptions["connectTo"]>;
    return (host: string) => {
      if (host === from && fake.reboots > 0) return { host: "127.0.0.1", port: 1 };
      if (host === to)
        return fake.reboots > 0
          ? { host: "127.0.0.1", port: fake.port }
          : { host: "127.0.0.1", port: 1 };
      return real(host);
    };
  }

  it("finds a device that came back at another (DHCP) address, through its AP", async () => {
    const ap = await finder(9, () => [
      neighborLine("nycmesh-2-omni", target.fake.reboots > 0 ? "10.101.0.2" : "10.69.0.2"),
    ]);
    const target = await device(2, 1, (f) => {
      f.neighbors = [neighborLine("nycmesh-9-omni", "10.69.0.9")];
      f.addresses = dhcpLease(f, "10.69.0.2", "10.101.0.2");
    });
    const opts = options({
      rebootTimeoutSec: 5,
      movedLookupAfterSec: 0.3,
      movedLookupEverySec: 0.2,
    });
    const lines: string[] = [];
    const result = await runWaves([target.planned], login, {
      ...opts,
      connectTo: movesOnReboot(target.fake, "10.69.0.2", "10.101.0.2", opts),
      log: (line) => lines.push(line),
    });
    expect(result.stopReason).toBe("");
    expect(result.devices[0]).toMatchObject({
      state: "upgraded",
      host: "10.69.0.2",
      address: "10.101.0.2",
      finders: ["10.69.0.9"],
    });
    expect(result.devices[0].warnings).toEqual([
      "management address moved from 10.69.0.2 to 10.101.0.2 (DHCP); update records/monitoring",
    ]);
    expect(target.fake.version).toBe("6.49.23 (long-term)");
    expect(lines.join("\n")).toMatch(/back after \d+s at 10\.101\.0\.2/);
    // The AP was only ever asked for its neighbour table.
    expect(new Set(ap.commands)).toEqual(new Set(["/ip neighbor print terse"]));
    expect(ap.reboots).toBe(0);
  });

  it("still fails a device nobody sees again", async () => {
    await finder(9, () => []);
    const target = await device(2, 1, (f) => {
      f.neighbors = [neighborLine("nycmesh-9-omni", "10.69.0.9")];
      f.addresses = dhcpLease(f, "10.69.0.2", "10.101.0.2");
      f.stayDown = true;
    });
    const result = await runWaves(
      [target.planned],
      login,
      options({ rebootTimeoutSec: 1.5, movedLookupAfterSec: 0.2, movedLookupEverySec: 0.2 }),
    );
    expect(result.devices[0].state).toBe("failed");
    expect(result.devices[0].problems[0]).toMatch(/didn't come back/);
    expect(result.devices[0].address).toBeUndefined();
  });

  it("won't take a different device's answer at the new address", async () => {
    // The AP reports nycmesh-2-omni at 10.101.0.2, but whatever answers there is someone else.
    await finder(9, () => [neighborLine("nycmesh-2-omni", "10.101.0.2")]);
    const impostor = await device(7, 9);
    const target = await device(2, 1, (f) => {
      f.neighbors = [neighborLine("nycmesh-9-omni", "10.69.0.9")];
      f.addresses = dhcpLease(f, "10.69.0.2", "10.101.0.2");
      f.stayDown = true;
    });
    const opts = options({
      rebootTimeoutSec: 1.5,
      movedLookupAfterSec: 0.2,
      movedLookupEverySec: 0.2,
    });
    const real = opts.connectTo as NonNullable<WaveOptions["connectTo"]>;
    const result = await runWaves([target.planned], login, {
      ...opts,
      connectTo: (host) =>
        host === "10.101.0.2" ? { host: "127.0.0.1", port: impostor.fake.port } : real(host),
    });
    expect(result.devices[0].state).toBe("failed");
    expect(result.devices[0].address).toBeUndefined();
    expect(impostor.fake.reboots).toBe(0);
  });

  it("won't follow it to a new address that presents a different host key, nor send it the login", async () => {
    // The AP reports nycmesh-2-omni at 10.101.0.2, and what answers there even has its name,
    // but not its host key: it never gets the password.
    await finder(9, () => [neighborLine("nycmesh-2-omni", "10.101.0.2")]);
    const impostor = new FakeRouterOs({ identity: "nycmesh-2-omni", hostKey: newTestHostKey() });
    await impostor.listen();
    fakes.push(impostor);
    const target = await device(2, 1, (f) => {
      f.neighbors = [neighborLine("nycmesh-9-omni", "10.69.0.9")];
      f.addresses = dhcpLease(f, "10.69.0.2", "10.101.0.2");
      f.stayDown = true;
    });
    const opts = options({
      rebootTimeoutSec: 1.5,
      movedLookupAfterSec: 0.2,
      movedLookupEverySec: 0.2,
    });
    const real = opts.connectTo as NonNullable<WaveOptions["connectTo"]>;
    const result = await runWaves([target.planned], login, {
      ...opts,
      connectTo: (host) =>
        host === "10.101.0.2" ? { host: "127.0.0.1", port: impostor.port } : real(host),
    });
    expect(result.devices[0].state).toBe("failed");
    expect(result.devices[0].address).toBeUndefined();
    expect(impostor.authAttempts).toBe(0);
    expect(impostor.commands).toEqual([]);
  });

  it("fails a device that comes back with a different host key, straight away", async () => {
    const target = await device(2, 1);
    const opts = options({ rebootTimeoutSec: 30 });
    const real = opts.connectTo as NonNullable<WaveOptions["connectTo"]>;
    // Made after options(), whose address map would otherwise point 10.69.0.2 at it.
    const swapped = new FakeRouterOs({ identity: "nycmesh-2-omni", hostKey: newTestHostKey() });
    await swapped.listen();
    fakes.push(swapped);
    const started = Date.now();
    const result = await runWaves([target.planned], login, {
      ...opts,
      // Before the reboot it's the real device; after, something with another key answers.
      connectTo: (host) =>
        target.fake.reboots > 0 && host === "10.69.0.2"
          ? { host: "127.0.0.1", port: swapped.port }
          : real(host),
    });
    expect(result.devices[0].state).toBe("failed");
    expect(result.devices[0].problems[0]).toMatch(
      /after the reboot, SSH connection to .* refused: host key for .* changed/,
    );
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(swapped.authAttempts).toBe(0);
  });

  it("doesn't mistake another device at its old address for it", async () => {
    // After the reboot, a different device holds 10.69.0.2; the AP sees ours at 10.101.0.2.
    const ap = await finder(9, () => [
      neighborLine("nycmesh-2-omni", target.fake.reboots > 0 ? "10.101.0.2" : "10.69.0.2"),
    ]);
    const other = await device(7, 9);
    const target = await device(2, 1, (f) => {
      f.neighbors = [neighborLine("nycmesh-9-omni", "10.69.0.9")];
      f.addresses = dhcpLease(f, "10.69.0.2", "10.101.0.2");
    });
    const opts = options({
      rebootTimeoutSec: 5,
      movedLookupAfterSec: 0.3,
      movedLookupEverySec: 0.2,
    });
    const moving = movesOnReboot(target.fake, "10.69.0.2", "10.101.0.2", opts);
    const result = await runWaves([target.planned], login, {
      ...opts,
      connectTo: (host) =>
        host === "10.69.0.2" && target.fake.reboots > 0
          ? { host: "127.0.0.1", port: other.fake.port }
          : moving(host),
    });
    expect(result.devices[0]).toMatchObject({ state: "upgraded", address: "10.101.0.2" });
    expect(other.fake.reboots).toBe(0);
    expect(ap.reboots).toBe(0);
  });

  it("preflight finds a device that moved on an earlier run, or through its via", async () => {
    // NN 2: an earlier run recorded the move. NN 3: the plan's via sees it at its new address.
    const via = await finder(9, () => [neighborLine("nycmesh-3-omni", "10.101.0.3")]);
    const a = await device(2, 1, (f) => {
      f.version = "6.49.23 (stable)";
      f.addresses = " 0 D address=10.101.0.2/24 network=10.101.0.0 interface=bridge\n";
    });
    const b = await device(3, 1, (f) => {
      f.addresses = " 0 D address=10.101.0.3/24 network=10.101.0.0 interface=bridge\n";
    });
    b.planned.via = "10.69.0.9";
    const opts = options({ knownMoves: new Map([["10.69.0.2", "10.101.0.2"]]) });
    const real = opts.connectTo as NonNullable<WaveOptions["connectTo"]>;
    const result = await runWaves([a.planned, b.planned], login, {
      ...opts,
      connectTo: (host) =>
        host === "10.69.0.2" || host === "10.69.0.3"
          ? { host: "127.0.0.1", port: 1 }
          : host === "10.101.0.2"
            ? { host: "127.0.0.1", port: a.fake.port }
            : host === "10.101.0.3"
              ? { host: "127.0.0.1", port: b.fake.port }
              : real(host),
    });
    const byNn = new Map(result.devices.map((d) => [d.nn, d]));
    expect(byNn.get(2)).toMatchObject({ state: "already-upgraded", address: "10.101.0.2" });
    expect(byNn.get(3)).toMatchObject({ state: "upgraded", address: "10.101.0.3" });
    expect(b.fake.reboots).toBe(1);
    expect(byNn.get(3)?.warnings?.[0]).toMatch(/moved from 10\.69\.0\.3 to 10\.101\.0\.3/);
    expect(new Set(via.commands)).toEqual(new Set(["/ip neighbor print terse"]));
  });

  it("doesn't look for a static router elsewhere while its 10.69 address is slow to return", async () => {
    // Waves 4–6, 2026-11-08: omnis reachable at their 10.68 WDS address a while before 10.69.
    const wdsNeighbor = await finder(9, () => [neighborLine("nycmesh-2-omni", "10.68.0.2")]);
    const router = await device(2, 1, (f) => {
      f.neighbors = [neighborLine("nycmesh-9-omni", "10.69.0.9")];
    });
    const opts = options({ rebootTimeoutSec: 5, movedLookupAfterSec: 0, movedLookupEverySec: 0.1 });
    const real = opts.connectTo as NonNullable<WaveOptions["connectTo"]>;
    let rebootedAt = 0;
    const result = await runWaves([router.planned], login, {
      ...opts,
      connectTo: (host) => {
        if (router.fake.reboots > 0 && !rebootedAt) rebootedAt = Date.now();
        // 10.69.0.2 unreachable for 1.5 s after the reboot; 10.68.0.2 would answer all along.
        if (host === "10.69.0.2" && rebootedAt && Date.now() - rebootedAt < 1500) {
          return { host: "127.0.0.1", port: 1 };
        }
        if (host === "10.68.0.2") return { host: "127.0.0.1", port: router.fake.port };
        return real(host);
      },
    });
    expect(result.devices[0]).toMatchObject({ state: "upgraded", dhcp: false });
    expect(result.devices[0].address).toBeUndefined();
    expect(result.devices[0].warnings).toBeUndefined();
    expect(result.devices[0].finders).toBeUndefined();
    expect(wdsNeighbor.commands).toEqual([]);
  });

  it("preflight won't take a static address for a move", async () => {
    // An earlier run's results say it moved, but 10.69.0.2 is still configured, static.
    const a = await device(2, 1);
    const opts = options({
      knownMoves: new Map([["10.69.0.2", "10.68.0.2"]]),
      maxPreflightFailed: 1,
    });
    const real = opts.connectTo as NonNullable<WaveOptions["connectTo"]>;
    const result = await runWaves([a.planned], login, {
      ...opts,
      connectTo: (host) =>
        host === "10.69.0.2"
          ? { host: "127.0.0.1", port: 1 }
          : host === "10.68.0.2"
            ? { host: "127.0.0.1", port: a.fake.port }
            : real(host),
    });
    expect(result.devices[0].state).toBe("preflight-failed");
    expect(result.devices[0].problems[0]).toMatch(/a static address it still has.*not a move/);
    expect(a.fake.reboots).toBe(0);
  });

  it("remembers moves from earlier runs' results", () => {
    const fleetData = mkdtempSync(path.join(tmpdir(), "fleet-data-"));
    const write = (name: string, devices: object[]) => {
      mkdirSync(path.join(fleetData, name));
      writeFileSync(
        path.join(fleetData, name, "results.json"),
        JSON.stringify({
          planPath: "",
          mode: "reboot",
          result: { devices, stoppedAt: null, stopReason: "" },
        }),
      );
    };
    write("upgrade-20261108-032209-reboot", [
      { host: "10.96.134.56", address: "10.101.148.57" },
      { host: "10.96.192.117", address: "10.101.3.180" },
      { host: "10.69.4.43" },
    ]);
    write("upgrade-20261109-030000-reboot", [{ host: "10.96.192.117", address: "10.101.3.183" }]);
    mkdirSync(path.join(fleetData, "check-20261109-040000"));
    expect(loadKnownMoves(fleetData)).toEqual(
      new Map([
        ["10.96.134.56", "10.101.148.57"],
        ["10.96.192.117", "10.101.3.183"],
      ]),
    );
    expect(loadKnownMoves(path.join(fleetData, "missing"))).toEqual(new Map());
  });

  it("checks internet from the device, and from the node's router for a bridged SXT", async () => {
    const router = await device(9, 2); // NN 9's router, not in this run
    const sxt = await device(2, 1);
    Object.assign(sxt.planned, { kind: "neighbor", via: "10.69.0.9" });
    const lines: string[] = [];
    const result = await runWaves([sxt.planned], login, {
      ...options(),
      log: (line) => lines.push(line),
    });
    expect(result.stopReason).toBe("");
    expect(result.devices[0].state).toBe("upgraded");
    expect(result.devices[0].internet).toMatchObject([
      { from: "device", host: "10.69.0.2", before: true, after: true },
      { from: "node router", host: "10.69.0.9", before: true, after: true },
    ]);
    expect(lines.join("\n")).toMatch(
      /internet before: device ok \(1\.1\.1\.1 3\/3 4ms\), node router 10\.69\.0\.9 ok/,
    );
    expect(lines.join("\n")).toMatch(/healthy after \d+s, internet after: device ok/);
    // The router was only pinged from, never rebooted.
    expect(new Set(router.fake.commands)).toEqual(new Set([UPGRADE_COMMANDS.pingCloudflare]));
    expect(router.fake.reboots).toBe(0);
  });

  it("fails, and stops, when a member loses internet", async () => {
    const router = await device(9, 3);
    // The SXT itself is fine; the member's router can't get out after the SXT's reboot.
    const sxt = await device(2, 1);
    Object.assign(sxt.planned, { kind: "neighbor", via: "10.69.0.9" });
    router.fake.internet = () => sxt.fake.reboots === 0;
    const next = await device(3, 2);
    const result = await runWaves([sxt.planned, next.planned], login, options());
    expect(result.stoppedAt).toBe(1);
    expect(result.devices[0].state).toBe("failed");
    expect(result.devices[0].problems[0]).toMatch(
      /upgraded, but internet after: node router 10\.69\.0\.9 NO \(1\.1\.1\.1 0\/3, 8\.8\.8\.8 0\/3\)/,
    );
    expect(next.fake.reboots).toBe(0);
  });

  it("falls back to 8.8.8.8, and doesn't require internet a device never had", async () => {
    const cloudflareDown = await device(2, 1, (f) => {
      f.replies["/ping 1.1.1.1 count=3"] = "    sent=3 received=0 packet-loss=100%\n";
    });
    const offline = await device(3, 1, (f) => {
      f.internet = false;
    });
    const result = await runWaves([cloudflareDown.planned, offline.planned], login, options());
    expect(result.stopReason).toBe("");
    const byNn = new Map(result.devices.map((d) => [d.nn, d]));
    expect(byNn.get(2)?.internet?.[0]).toMatchObject({
      before: true,
      after: true,
      afterDetail: "8.8.8.8 3/3 4ms",
    });
    expect(byNn.get(3)).toMatchObject({ state: "upgraded" });
    expect(byNn.get(3)?.notes.join("; ")).toMatch(
      /no internet before the reboot from device: not required after/,
    );
  });

  it("Ctrl-C during preflight: that wave isn't rebooted", async () => {
    const a = await device(2, 1);
    let stop = false;
    const result = await runWaves([a.planned], login, {
      ...options(),
      shouldStop: () => stop,
      log: (line) => {
        if (/preflight/.test(line)) stop = true; // pressed while the wave is being checked
      },
    });
    expect(result.stopReason).toMatch(
      /stopped \(Ctrl-C\) after preflight, before rebooting wave 1/,
    );
    expect(a.fake.reboots).toBe(0);
  });

  it("only ever sends commands from its list", async () => {
    const a = await device(2, 1);
    await runWaves([a.planned], login, options({ binaryBackup: true }));
    const allowed = new Set<string>(Object.values(UPGRADE_COMMANDS));
    expect(a.fake.commands.filter((c) => !allowed.has(c))).toEqual([]);
  });
});

describe("parseAnswer", () => {
  it("reboots only on y, skips on s, and stops on anything else", () => {
    expect(parseAnswer("y")).toBe("reboot");
    expect(parseAnswer(" YES\n")).toBe("reboot");
    expect(parseAnswer("s")).toBe("skip");
    expect(parseAnswer("skip")).toBe("skip");
    for (const raw of ["", "n", "no", "q", "yy", "sure"]) expect(parseAnswer(raw)).toBe("stop");
  });
});

describe("the OSPF recheck of each wave (wave-recheck.ts)", () => {
  /** A rechecker whose verdicts come from `judge`: per host, or why the run stops. */
  const rechecker = (
    judge: (
      wave: number,
      hosts: string[],
      stage: RecheckStage,
    ) => { [host: string]: Partial<RecheckVerdict> | undefined } | { stop: string },
    calls: string[] = [],
  ): WaveRechecker => ({
    describe: () => "test",
    ready: async ({ wave }) => {
      calls.push(`ready ${wave}`);
      return null;
    },
    check: (wave, members, stage): RecheckOutcome => {
      const hosts = members.map((d) => d.host);
      calls.push(`${stage} ${wave}: ${hosts.join(",")}`);
      const judged = judge(wave, hosts, stage);
      if ("stop" in judged && typeof judged.stop === "string") return { stop: judged.stop };
      const verdicts = hosts.map(
        (host): RecheckVerdict => ({
          host,
          newNns: [],
          installsNow: 1,
          installsPlanned: 1,
          notes: [],
          ...((judged as { [host: string]: Partial<RecheckVerdict> | undefined })[host] ?? {}),
        }),
      );
      return {
        record: {
          wave,
          stage,
          at: new Date().toISOString(),
          lsdb: {
            from: "2026-12-15T03:00:00.000Z",
            to: "2026-12-15T03:15:00.000Z",
            snapshots: 15,
            polls: 30,
            failures: 0,
            saved: "/tmp/x",
            warnings: [],
          },
          verdicts,
        },
        verdicts: new Map(verdicts.map((v) => [v.host, v])),
      };
    },
  });
  const nothingDownloaded = (f: FakeRouterOs) => {
    f.updateDownloaded = null;
  };

  it("holds back a device that's no longer safe after preflight; the rest of the wave goes", async () => {
    const a = await device(2, 1, nothingDownloaded);
    const b = await device(3, 1, nothingDownloaded);
    const calls: string[] = [];
    const result = await runWaves(
      [a.planned, b.planned],
      login,
      options({
        recheck: rechecker(
          (_, __, stage) =>
            stage === "after-preflight" ? { "10.69.0.3": { hold: "would be attended" } } : {},
          calls,
        ),
      }),
    );
    expect(result.stopReason).toBe("");
    expect(calls).toEqual([
      "ready 1",
      "after-preflight 1: 10.69.0.2,10.69.0.3",
      "before-reboot 1: 10.69.0.2",
    ]);
    expect(result.devices.map((d) => d.state)).toEqual(["upgraded", "held"]);
    expect(result.devices[1]?.notes.join()).toMatch(
      /held back \(after-preflight\): would be attended/,
    );
    // Held before its download: nothing downloaded, not rebooted.
    expect([a.fake.reboots, b.fake.reboots]).toEqual([1, 0]);
    expect(b.fake.updateDownloaded).toBeNull();
    expect(result.lsdbRechecks).toHaveLength(2);
  });

  it("held right before the reboot: its download is cancelled", async () => {
    const a = await device(2, 1, nothingDownloaded);
    const result = await runWaves(
      [a.planned],
      login,
      options({
        recheck: rechecker((_, __, stage) =>
          stage === "before-reboot" ? { "10.69.0.2": { hold: "overlaps" } } : {},
        ),
      }),
    );
    expect(result.devices[0]).toMatchObject({ state: "held", staged: false });
    expect(a.fake.reboots).toBe(0);
    expect(a.fake.commands).toContain("/system package update download");
    expect(a.fake.updateDownloaded).toBeNull();
  });

  it("stops the run without a fresh LSDB, leaving nothing downloaded", async () => {
    const a = await device(2, 1, nothingDownloaded);
    const b = await device(3, 2);
    const result = await runWaves(
      [a.planned, b.planned],
      login,
      options({
        recheck: rechecker((_, __, stage) =>
          stage === "before-reboot" ? { stop: "no fresh LSDB" } : {},
        ),
      }),
    );
    expect(result).toMatchObject({ stoppedAt: 1, stopReason: "no fresh LSDB" });
    expect([a.fake.reboots, b.fake.reboots]).toEqual([0, 0]);
    expect(a.fake.updateDownloaded).toBeNull();
  });

  it("--attended-continuous: a device that's now a core node asks; one that only became one at the last check is held", async () => {
    const a = await device(2, 1, () => {}, "attended");
    const b = await device(3, 2, () => {}, "attended");
    Object.assign(a.planned, { attendedBecause: ["outage"] });
    Object.assign(b.planned, { attendedBecause: ["outage"] });
    const questions: string[] = [];
    const result = await runWaves(
      [a.planned, b.planned],
      login,
      options({
        attendedContinuous: true,
        attendedGapSec: 0,
        ask: async (q) => {
          questions.push(q);
          return "y";
        },
        recheck: rechecker((wave, _, stage) =>
          wave === 1 && stage === "after-preflight"
            ? { "10.69.0.2": { ask: "a core node now" } }
            : wave === 2 && stage === "before-reboot"
              ? { "10.69.0.3": { ask: "a core node now" } }
              : {},
        ),
      }),
    );
    expect(result.stopReason).toBe("");
    // The go-ahead for the run, then wave 1's prompt, showing why.
    expect(questions).toHaveLength(2);
    expect(questions[1]).toMatch(/Wave 1 [\s\S]*asks first: a core node now/);
    expect(result.devices.map((d) => d.state)).toEqual(["upgraded", "held"]);
    expect(result.devices[1]?.notes.join()).toMatch(/a person has to say go first/);
    expect(b.fake.reboots).toBe(0);
  });

  it("a dry run shows what it would hold back", async () => {
    const a = await device(2, 1);
    const result = await runWaves(
      [a.planned],
      login,
      options({
        reboot: false,
        recheck: rechecker(() => ({ "10.69.0.2": { hold: "would be attended" } })),
      }),
    );
    expect(result.devices[0]?.state).toBe("held");
    expect(result.lsdbRechecks).toHaveLength(1);
  });

  it("stops before preflight when the watch before the first wave is called off", async () => {
    const a = await device(2, 1);
    const r = rechecker(() => ({}));
    r.ready = async () => "stopped (Ctrl-C) while watching the OSPF LSDB";
    const result = await runWaves([a.planned], login, options({ recheck: r }));
    expect(result.stopReason).toMatch(/while watching the OSPF LSDB/);
    expect(a.fake.commands).toEqual([]);
  });
});
