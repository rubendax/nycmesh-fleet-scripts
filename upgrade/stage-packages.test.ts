import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { InventoryDevice } from "../lib/inventory.ts";
import { FakeRouterOs } from "../lib/routeros/fake-routeros.ts";
import { parseSize } from "../lib/routeros/parse.ts";
import { parseUpdateState } from "./pending-update.ts";
import { selectDevices } from "./plan.ts";
import {
  type CheckOptions,
  type DeviceFacts,
  type RunOptions,
  checkDevice,
  devicesFromSurvey,
  extraPackageNames,
  stageDevice,
} from "./stage-packages.ts";
import { STAGING_COMMANDS, assertPackageName } from "./staging-ssh.ts";
import { TEST_VERSIONS } from "./test-versions.ts";
import type { PlannedDevice, UpgradePlan } from "./wave-planner.ts";

const MiB = 1024 * 1024;

const checkOptions: CheckOptions = {
  versions: TEST_VERSIONS,
  spaceMargin: 512 * 1024,
  ramHeadroom: 32 * MiB,
  channel: "long-term",
};
const nothingDownloaded = parseUpdateState("channel: stable\ninstalled-version: 6.49.18\n");
const downloaded = (latest: string, channel = "long-term") =>
  parseUpdateState(
    `channel: ${channel}\ninstalled-version: 6.49.18\nlatest-version: ${latest}\nstatus: Downloaded, please reboot router to upgrade it\n`,
  );
const facts = (overrides: Partial<DeviceFacts> = {}): DeviceFacts => ({
  identity: "nycmesh-227-omni",
  version: "6.49.18 (long-term)",
  arch: "mipsbe",
  board: "OmniTIK 5 PoE ac",
  freeHdd: 14 * MiB,
  freeMemory: 90 * MiB,
  packages: ["routeros-mipsbe", "system", "wireless", "dhcp", "routing", "security"],
  rootFiles: [{ name: "skins", size: 0, isDirectory: true }],
  update: nothingDownloaded,
  ...overrides,
});
const planned = { identity: "nycmesh-227-omni", host: "10.69.2.27" };
const check = (f: Partial<DeviceFacts> = {}, o: Partial<CheckOptions> = {}) =>
  checkDevice(planned, facts(f), { ...checkOptions, ...o });
const flash = [{ name: "flash", size: 0, isDirectory: true }];

describe("helpers", () => {
  it("parses RouterOS sizes", () => {
    expect(parseSize("3368.0KiB")).toBe(3368 * 1024);
    expect(parseSize("12.5MiB")).toBe(Math.round(12.5 * MiB));
    expect(parseSize("123456")).toBe(123456);
    expect(parseSize("")).toBeNull();
  });

  it("deletes only plain RouterOS package files", () => {
    for (const ok of [
      "routeros-mipsbe-6.49.23.npk",
      "routeros-7.24.7-arm.npk",
      "gps-6.49.23-arm.npk",
      "tr069-client-6.49.23-mipsbe.npk",
      "wireless-7.24.7-mipsbe.npk",
    ]) {
      expect(() => assertPackageName(ok), ok).not.toThrow();
    }
    for (const bad of [
      "routeros-mipsbe-6.49.23.auto.npk",
      "flash/routeros-mipsbe-6.49.23.npk",
      "../routeros-mipsbe-6.49.23.npk",
      "pre-mgmt-ip-change.backup",
      "gps-6.49.23-arm.auto.npk",
      "gps-6.49.23-sparc.npk",
    ]) {
      expect(() => assertPackageName(bad), bad).toThrow(/Refusing/);
    }
  });

  it("never sets the upgrade, testing or development channel", () => {
    const sent = Object.values(STAGING_COMMANDS).join("\n");
    expect(sent).not.toMatch(/channel=(upgrade|testing|development)/);
    expect(sent).toMatch(/channel=long-term/);
  });

  it("knows which packages are extra, v6 and v7", () => {
    expect(
      extraPackageNames(["routeros-mipsbe", "system", "wireless", "gps", "tr069-client"]),
    ).toEqual(["gps", "tr069-client"]);
    expect(extraPackageNames(["routeros", "wireless", "wifi-qcom"], 7)).toEqual([
      "wireless",
      "wifi-qcom",
    ]);
  });

  it("selects only planned devices, by every filter given", () => {
    const device = (host: string, phase: PlannedDevice["phase"], wave: number | null) =>
      ({ host, phase, wave, night: wave ? 1 : null, nn: 1 }) as PlannedDevice;
    const plan = {
      devices: [
        device("a", "canary", 1),
        device("b", "automatic", 2),
        device("c", "automatic", 3),
        device("d", "manual", null),
      ],
    } as UpgradePlan;
    const none = { phases: [], nights: [], waves: [], nns: [], hosts: [] };
    expect(selectDevices(plan, { ...none, phases: ["canary"] }).map((d) => d.host)).toEqual(["a"]);
    expect(selectDevices(plan, { ...none, waves: [3, 2] }).map((d) => d.host)).toEqual(["b", "c"]);
    // Manual devices can't be selected, even by host.
    expect(selectDevices(plan, { ...none, hosts: ["d"] })).toEqual([]);
  });
});

describe("checkDevice", () => {
  it("is ready on a vulnerable device with room and nothing waiting", () => {
    expect(check()).toMatchObject({ ok: true, skip: false, downloaded: null, problems: [] });
  });

  it("skips a device that no longer needs the upgrade", () => {
    expect(check({ version: "6.49.23 (stable)" })).toMatchObject({ skip: true, ok: false });
  });

  it("blocks on the wrong identity", () => {
    expect(check({ identity: "nycmesh-999-omni" }).problems[0]).toMatch(/identity/);
  });

  it("counts a patched release already downloaded as staged", () => {
    expect(check({ update: downloaded("6.49.23") })).toMatchObject({
      ok: true,
      downloaded: "6.49.23",
    });
  });

  it("would replace a patched download from another channel", () => {
    const fromStable = check({ update: downloaded("6.49.23", "stable") });
    expect(fromStable).toMatchObject({ ok: true, downloaded: null, replace: "stable" });
    expect(fromStable.notes[0]).toMatch(
      /from the stable channel, not long-term.*--download replaces it/,
    );
  });

  it("leaves a device alone with something else downloaded, without blocking", () => {
    for (const latest of ["6.49.22", "7.25.1"]) {
      const pending = check({ update: downloaded(latest) });
      expect(pending).toMatchObject({ ok: false, updatePending: true, problems: [] });
      expect(pending.notes[0]).toMatch(/--cancel removes it/);
    }
  });

  it("blocks when the updater's state can't be read", () => {
    expect(check({ update: parseUpdateState("bad command name\n") }).problems[0]).toMatch(
      /couldn't read/,
    );
  });

  it("blocks on any package file waiting in the root directory", () => {
    const rootFiles = [{ name: "routeros-mipsbe-6.49.23.npk", size: 12 * MiB, isDirectory: false }];
    const result = check({ rootFiles });
    expect(result.ok).toBe(false);
    expect(result.problems[0]).toMatch(/package file is waiting.*--remove-uploads/);
    // Next to a download too: it would install on the same reboot.
    expect(check({ rootFiles, update: downloaded("6.49.23") }).ok).toBe(false);
  });

  it("checks free RAM on RAM-disk devices, free flash on the rest", () => {
    // 12 MiB estimated for a v6 mipsbe download, plus 32 MiB headroom.
    expect(check({ rootFiles: flash, freeMemory: 45 * MiB }).ok).toBe(true);
    expect(check({ rootFiles: flash, freeMemory: 43 * MiB }).problems[0]).toMatch(
      /not enough free memory/,
    );
    expect(check({ rootFiles: flash, freeMemory: 43 * MiB }, { ramHeadroom: 24 * MiB }).ok).toBe(
      true,
    );
    expect(check({ freeHdd: 10 * MiB }).problems[0]).toMatch(/not enough storage/);
    // Extra packages come with the download: wifi-qcom is big.
    const ax = check({
      version: "7.21.5 (long-term)",
      arch: "arm",
      packages: ["routeros", "wifi-qcom"],
      rootFiles: flash,
      freeMemory: 50 * MiB,
    });
    expect(ax.problems[0]).toMatch(/not enough free memory/);
    // Already downloaded: nothing more to fit.
    expect(
      check({ rootFiles: flash, freeMemory: 33 * MiB, update: downloaded("6.49.23") }).ok,
    ).toBe(true);
  });
});

// ── Against a fake RouterOS over real SSH/SFTP ────────────────────────────

describe("stageDevice against a fake RouterOS", () => {
  let fake: FakeRouterOs;
  const device = {
    host: "127.0.0.1",
    nn: 227,
    identity: "nycmesh-227-omni",
    phase: "canary",
    night: 1,
    wave: 1,
  } as PlannedDevice;
  const login = { username: "admin", password: "pw" };
  const run = (mode: RunOptions["mode"], extra: Partial<RunOptions> = {}) =>
    stageDevice(device, login, {
      ...checkOptions,
      mode,
      downloadTimeoutSec: 30,
      pollSec: 0.05,
      sshPort: fake.port,
      ...extra,
    });

  beforeAll(async () => {
    fake = new FakeRouterOs();
    await fake.listen();
  });
  afterAll(() => fake.close());
  beforeEach(() => {
    fake.updateChannel = "stable";
    fake.updateOffers = {};
    fake.updateChecked = null;
    fake.updateDownloaded = null;
    fake.downloadFails = false;
    fake.freeMemory = "90.0MiB";
    fake.dirs = new Set(["/skins"]);
    fake.files = new Map([["/skins", Buffer.alloc(0)]]);
  });

  it("check: reports ready and changes nothing", async () => {
    const before = fake.commands.length;
    const result = await run("check");
    expect(result.outcome).toBe("ready");
    const sent = fake.commands.slice(before);
    expect(sent).not.toContain(STAGING_COMMANDS.download);
    expect(sent).not.toContain(STAGING_COMMANDS.channelLongTerm);
    expect(sent).not.toContain(STAGING_COMMANDS.checkForUpdates);
    expect(fake.updateDownloaded).toBeNull();
  });

  it("download: sets the channel, checks, downloads", async () => {
    const result = await run("download");
    expect(result).toMatchObject({
      outcome: "downloaded",
      release: "6.49.23",
      channel: "long-term",
      problems: [],
    });
    expect(result.notes).toContain("channel stable → long-term");
    expect(fake.updateDownloaded).toBe("6.49.23");
    expect(fake.updateChannel).toBe("long-term");
    // Run again: nothing more to do.
    expect((await run("download")).outcome).toBe("already-downloaded");
  });

  it("download: refuses what the channel offers unless it's a patched, newer release on the same major version", async () => {
    for (const offer of ["6.49.22", "7.24.7", "6.49.18"]) {
      fake.updateOffers = { "long-term": offer };
      const result = await run("download");
      expect(result.outcome, offer).toBe("blocked");
      expect(result.problems[0]).toContain(`long-term offers ${offer}`);
      expect(fake.updateDownloaded).toBeNull();
    }
  });

  it("download: a download that doesn't finish is cancelled", async () => {
    fake.downloadFails = true;
    const result = await run("download");
    expect(result.outcome).toBe("error");
    expect(result.problems[0]).toMatch(/didn't finish/);
    expect(fake.updateDownloaded).toBeNull();
  });

  it("download: cancelled again if it leaves too little free RAM", async () => {
    fake.dirs.add("/flash");
    fake.files.set("/flash", Buffer.alloc(0));
    fake.freeMemory = "46.0MiB"; // passes the 12 MiB estimate + 32 headroom; the real 15 doesn't
    fake.downloadMiB = 15;
    const result = await run("download");
    fake.downloadMiB = 12;
    expect(result.outcome).toBe("blocked");
    expect(result.problems[0]).toMatch(/of RAM free after the download.*cancelled it/);
    expect(fake.updateDownloaded).toBeNull();
  });

  it("download: replaces a download from another channel with one from long-term", async () => {
    fake.updateChannel = "stable";
    fake.updateDownloaded = "6.49.23";
    expect((await run("check")).outcome).toBe("ready");
    const result = await run("download");
    expect(result.outcome).toBe("downloaded");
    expect(result.notes).toEqual(
      expect.arrayContaining([
        "cancelled the 6.49.23 download from the stable channel",
        "channel stable → long-term",
      ]),
    );
    expect(fake.updateChannel).toBe("long-term");
    expect(fake.updateDownloaded).toBe("6.49.23");
  });

  it("leaves a device with another release downloaded alone", async () => {
    fake.updateDownloaded = "7.25.1";
    const result = await run("download");
    expect(result.outcome).toBe("update-pending");
    expect(fake.updateDownloaded).toBe("7.25.1");
  });

  it("remove-uploads: deletes leftover package files only, and leaves the download", async () => {
    fake.files.set("/routeros-mipsbe-6.49.23.npk", Buffer.from("old upload"));
    fake.files.set("/tr069-client-6.49.23-mipsbe.npk", Buffer.from("old upload"));
    fake.files.set("/pre-mgmt-ip-change.backup", Buffer.from("keep"));
    fake.updateDownloaded = "6.49.23";
    const result = await run("remove-uploads");
    expect(result.outcome).toBe("removed");
    expect(fake.files.has("/routeros-mipsbe-6.49.23.npk")).toBe(false);
    expect(fake.files.has("/tr069-client-6.49.23-mipsbe.npk")).toBe(false);
    expect(fake.files.has("/pre-mgmt-ip-change.backup")).toBe(true);
    expect(fake.updateDownloaded).toBe("6.49.23");
    expect((await run("remove-uploads")).outcome).toBe("nothing-to-remove");
  });

  it("cancel: cancels the download and deletes package files", async () => {
    fake.updateDownloaded = "6.49.23";
    fake.files.set("/routeros-mipsbe-6.49.23.npk", Buffer.from("old upload"));
    const result = await run("cancel");
    expect(result.outcome).toBe("cancelled");
    expect(fake.updateDownloaded).toBeNull();
    expect(fake.files.has("/routeros-mipsbe-6.49.23.npk")).toBe(false);
    expect((await run("cancel")).outcome).toBe("nothing-to-cancel");
  });

  it("only ever sends commands from its list", () => {
    const allowed = new Set<string>(Object.values(STAGING_COMMANDS));
    expect(fake.commands.filter((c) => !allowed.has(c))).toEqual([]);
  });
});

describe("devicesFromSurvey", () => {
  const record = (host: string, nn: number, rosVersion: string, ok = true): InventoryDevice => ({
    host,
    nn,
    kind: "router",
    ok,
    identity: `nycmesh-${nn}`,
    rosVersion,
  });
  const inventory = [
    record("10.69.0.3", 3, "6.49.23 (stable)"),
    record("10.69.0.5", 5, "6.49.18 (long-term)"),
    record("10.69.0.4", 4, "7.24.2 (stable)"),
    record("10.69.0.6", 6, "7.25.1"),
    record("10.69.0.7", 7, "", false),
    record("10.69.0.8", 8, "7.26beta5"),
  ];
  const fixed = TEST_VERSIONS;

  it("selects every vulnerable device the survey reached, by NN", () => {
    const all = devicesFromSurvey(inventory, fixed, { nns: [], hosts: [] });
    expect(all.map((d) => [d.nn, d.need])).toEqual([
      [4, "upgrade-v7"],
      [5, "upgrade-v6"],
      [8, "upgrade-v7"],
    ]);
  });

  it("narrows by NN and host", () => {
    expect(devicesFromSurvey(inventory, fixed, { nns: [5], hosts: [] }).map((d) => d.nn)).toEqual([
      5,
    ]);
    expect(devicesFromSurvey(inventory, fixed, { nns: [3], hosts: [] })).toEqual([]);
    expect(
      devicesFromSurvey(inventory, fixed, { nns: [], hosts: ["10.69.0.4"] }).map((d) => d.nn),
    ).toEqual([4]);
  });
});
