import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { InventoryDevice } from "../lib/inventory.ts";
import { FakeRouterOs } from "../lib/routeros/fake-routeros.ts";
import { parseSize } from "../lib/routeros/parse.ts";
import { selectDevices } from "./plan.ts";
import {
  type CheckOptions,
  type DeviceFacts,
  type LocalPackage,
  type RunOptions,
  checkDevice,
  devicesFromSurvey,
  loadPackages,
  parseChecksums,
  stageDevice,
  verifyPackages,
} from "./stage-packages.ts";
import { assertPackageName } from "./staging-ssh.ts";
import { TEST_VERSIONS } from "./test-versions.ts";
import type { PlannedDevice, UpgradePlan } from "./wave-planner.ts";

const MiB = 1024 * 1024;

const pkg = (arch: string, size = 12 * MiB): LocalPackage => ({
  name: `routeros-${arch}-6.49.23.npk`,
  arch,
  version: "6.49.23",
  path: "",
  size,
  sha256: "a".repeat(64),
});
const packages = [pkg("mipsbe"), pkg("arm")];
const checkOptions: CheckOptions = {
  versions: TEST_VERSIONS,
  spaceMargin: 512 * 1024,
  ramHeadroom: 32 * MiB,
  allowExtraPackages: false,
};
const facts = (overrides: Partial<DeviceFacts> = {}): DeviceFacts => ({
  identity: "nycmesh-227-omni",
  version: "6.49.18 (long-term)",
  arch: "mipsbe",
  board: "OmniTIK 5 PoE ac",
  freeHdd: 14 * MiB,
  freeMemory: 90 * MiB,
  packages: ["routeros-mipsbe", "system", "wireless", "dhcp", "routing", "security"],
  rootFiles: [{ name: "skins", size: 0, isDirectory: true }],
  update: { kind: "clear" },
  ...overrides,
});
const planned = { identity: "nycmesh-227-omni", host: "10.69.2.27" };
const check = (f: Partial<DeviceFacts> = {}, o: Partial<CheckOptions> = {}) =>
  checkDevice(planned, facts(f), packages, { ...checkOptions, ...o });

describe("helpers", () => {
  it("parses RouterOS sizes", () => {
    expect(parseSize("3368.0KiB")).toBe(3368 * 1024);
    expect(parseSize("12.5MiB")).toBe(Math.round(12.5 * MiB));
    expect(parseSize("123456")).toBe(123456);
    expect(parseSize("")).toBeNull();
  });

  it("reads SHA256SUMS and refuses mismatches", () => {
    const sums = parseChecksums(`${"a".repeat(64)}  routeros-mipsbe-6.49.23.npk\n# comment\n`);
    expect(sums.get("routeros-mipsbe-6.49.23.npk")).toBe("a".repeat(64));
    expect(() => verifyPackages([pkg("mipsbe")], sums)).not.toThrow();
    expect(() => verifyPackages([pkg("arm")], sums)).toThrow(/isn't in SHA256SUMS/);
    expect(() => verifyPackages([{ ...pkg("mipsbe"), sha256: "b".repeat(64) }], sums)).toThrow(
      /doesn't match/,
    );
  });

  it("only accepts plain RouterOS package names", () => {
    expect(() => assertPackageName("routeros-mipsbe-6.49.23.npk")).not.toThrow();
    expect(() => assertPackageName("gps-6.49.23-arm.npk")).not.toThrow();
    expect(() => assertPackageName("tr069-client-6.49.23-mipsbe.npk")).not.toThrow();
    for (const bad of [
      "routeros-mipsbe-6.49.23.auto.npk", // would install and reboot on upload
      "flash/routeros-mipsbe-6.49.23.npk",
      "../routeros-mipsbe-6.49.23.npk",
      "pre-mgmt-ip-change.backup",
      "wireless-6.49.23-mipsbe.npk", // bundled: comes with routeros-*.npk
      "system-6.49.23-arm.npk",
      "gps-6.49.23-arm.auto.npk",
      "gps-6.49.23-sparc.npk",
    ]) {
      expect(() => assertPackageName(bad), bad).toThrow(/Refusing/);
    }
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
  it("passes a normal OmniTik", () => {
    const result = check();
    expect(result).toMatchObject({ ok: true, skip: false, alreadyStaged: false, problems: [] });
    expect(result.package?.name).toBe("routeros-mipsbe-6.49.23.npk");
  });

  it("skips a device that has since been upgraded", () => {
    expect(check({ version: "6.49.23 (stable)" })).toMatchObject({ ok: false, skip: true });
  });

  it("blocks when the identity changed", () => {
    expect(check({ identity: "nycmesh-228-omni" }).problems[0]).toMatch(/identity/);
  });

  it("blocks architectures without a package", () => {
    expect(check({ arch: "mmips" }).problems).toEqual([
      'no 6.49.23 package for architecture "mmips"',
    ]);
  });

  it("blocks enabled extra packages unless allowed", () => {
    const withExtra = { packages: [...facts().packages, "tr069-client"] };
    expect(check(withExtra).problems[0]).toMatch(/tr069-client/);
    const allowed = check(withExtra, { allowExtraPackages: true });
    expect(allowed.ok).toBe(true);
    expect(allowed.notes[0]).toMatch(/tr069-client/);
  });

  it("stages a matching separate package alongside, instead of blocking", () => {
    const gps: LocalPackage = { ...pkg("arm", 53_000), name: "gps-6.49.23-arm.npk", extra: "gps" };
    const cube = facts({
      arch: "arm",
      packages: [...facts().packages, "gps", "tr069-client"],
      rootFiles: [{ name: "flash", size: 0, isDirectory: true }],
    });
    const local = [...packages, gps];
    const blocked = checkDevice(planned, cube, local, checkOptions);
    expect(blocked.problems).toEqual([
      "enabled extra packages that won't be upgraded: tr069-client (--allow-extra-packages to go ahead anyway)",
    ]);
    const result = checkDevice(
      planned,
      { ...cube, packages: facts().packages.concat("gps") },
      local,
      checkOptions,
    );
    expect(result).toMatchObject({ ok: true, problems: [] });
    expect(result.extras.map((p) => p.name)).toEqual(["gps-6.49.23-arm.npk"]);
    expect(result.toUpload.map((p) => p.name)).toEqual([
      "routeros-arm-6.49.23.npk",
      "gps-6.49.23-arm.npk",
    ]);
    // Main package already staged by hand: only gps is left to upload, and it's not "already staged".
    const handStaged = checkDevice(
      planned,
      {
        ...cube,
        packages: facts().packages.concat("gps"),
        rootFiles: [
          { name: "flash", size: 0, isDirectory: true },
          { name: "routeros-arm-6.49.23.npk", size: 12 * MiB, isDirectory: false },
        ],
        freeMemory: 33 * MiB, // room for gps, not for another routeros package
      },
      local,
      checkOptions,
    );
    expect(handStaged).toMatchObject({ ok: true, alreadyStaged: false });
    expect(handStaged.toUpload.map((p) => p.name)).toEqual(["gps-6.49.23-arm.npk"]);
    // A gps package for another architecture doesn't count.
    expect(check({ packages: [...facts().packages, "gps"] }, {}).problems[0]).toMatch(/gps/);
  });

  it("blocks when another package is waiting to install", () => {
    const rootFiles = [{ name: "routeros-mipsbe-6.49.19.npk", size: 11 * MiB, isDirectory: false }];
    expect(check({ rootFiles }).problems[0]).toMatch(/another package/);
  });

  it("skips, without blocking, when RouterOS's own updater has a release downloaded (NN4462)", () => {
    const pending = check({
      update: {
        kind: "pending",
        latest: "7.25.1",
        status: "Downloaded, please reboot router to upgrade it",
      },
    });
    expect(pending).toMatchObject({ ok: false, updatePending: true, problems: [], toUpload: [] });
    // A v6 device: the updater's 7.25.1 would be a jump to v7.
    expect(pending.notes[0]).toMatch(/7\.25\.1 pending .*a jump from v6 to v7.*left alone/);
    const unknown = check({ update: { kind: "unknown", output: "bad command name" } });
    expect(unknown.updatePending).toBe(false);
    expect(unknown.problems[0]).toMatch(/couldn't read \/system package update/);
  });

  it("counts any patched release the updater downloaded as staged, and trusts only our own files next to it", () => {
    const downloaded = (latest: string) => ({
      kind: "pending" as const,
      latest,
      status: "Downloaded, please reboot router to upgrade it",
    });
    // The target, or another patched release (here 6.49.24): staged, nothing to upload.
    for (const latest of ["6.49.23", "6.49.24"]) {
      const byUpdater = check({ update: downloaded(latest) });
      expect(byUpdater).toMatchObject({ ok: true, stagedByUpdater: true, updatePending: false });
      expect(byUpdater.toUpload).toEqual([]);
      expect(byUpdater.notes[0]).toMatch(
        new RegExp(`has ${latest.replace(/\./g, "\\.")} downloaded`),
      );
    }
    // Our own complete upload next to it is fine: either may install.
    const ours = [{ name: "routeros-mipsbe-6.49.23.npk", size: 12 * MiB, isDirectory: false }];
    const both = check({ update: downloaded("6.49.24"), rootFiles: ours });
    expect(both.ok).toBe(true);
    expect(both.notes).toContain(
      "our routeros-mipsbe-6.49.23.npk is staged too; either may install",
    );
    // Ours, but partial: blocked.
    const partial = [{ name: "routeros-mipsbe-6.49.23.npk", size: 3 * MiB, isDirectory: false }];
    expect(check({ update: downloaded("6.49.24"), rootFiles: partial }).problems[0]).toMatch(
      /partial/,
    );
    // Any other package file, even of a patched version, isn't trusted: blocked.
    for (const name of ["routeros-mipsbe-6.49.19.npk", "routeros-mipsbe-6.49.24.npk"]) {
      const stray = check({
        update: downloaded("6.49.24"),
        rootFiles: [{ name, size: 11 * MiB, isDirectory: false }],
      });
      expect(stray.ok).toBe(false);
      expect(stray.problems[0]).toMatch(/another package/);
    }
    // Not patched: left alone.
    expect(check({ update: downloaded("6.49.22") })).toMatchObject({
      ok: false,
      updatePending: true,
      stagedByUpdater: false,
    });
  });

  it("recognises our package, whole or partial", () => {
    const whole = [{ name: "routeros-mipsbe-6.49.23.npk", size: 12 * MiB, isDirectory: false }];
    expect(check({ rootFiles: whole, freeHdd: 0 })).toMatchObject({
      ok: true,
      alreadyStaged: true,
    });
    const partial = [{ name: "routeros-mipsbe-6.49.23.npk", size: 3 * MiB, isDirectory: false }];
    expect(check({ rootFiles: partial }).problems[0]).toMatch(/partial/);
  });

  it("checks storage, or RAM when the root is a RAM disk", () => {
    expect(check({ freeHdd: 4 * MiB }).problems[0]).toMatch(/not enough storage/);
    const flash = [{ name: "flash", size: 0, isDirectory: true }];
    expect(check({ freeHdd: 4 * MiB, rootFiles: flash })).toMatchObject({
      ok: true,
      hasFlashDir: true,
    });
    expect(check({ freeMemory: 30 * MiB, rootFiles: flash }).problems[0]).toMatch(/free memory/);
    // 12 MiB package + 32 MiB headroom = 44 MiB.
    expect(check({ freeMemory: 43 * MiB, rootFiles: flash }).ok).toBe(false);
    expect(check({ freeMemory: 43 * MiB, rootFiles: flash }, { ramHeadroom: 24 * MiB }).ok).toBe(
      true,
    );
  });
});

// ── Against a fake RouterOS over real SSH/SFTP ────────────────────────────

describe("stageDevice against a fake RouterOS", () => {
  let fake: FakeRouterOs;
  let local: LocalPackage[];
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
    stageDevice(device, login, local, {
      ...checkOptions,
      mode,
      readback: mode === "upload",
      readbackStaged: false,
      uploadTimeoutSec: 30,
      removeStale: false,
      sshPort: fake.port,
      ...extra,
    });
  const name = "/routeros-mipsbe-6.49.23.npk";

  beforeAll(async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "npk-"));
    const content = Buffer.alloc(300_000, 7);
    writeFileSync(path.join(dir, "routeros-mipsbe-6.49.23.npk"), content);
    local = await loadPackages(dir);
    expect(local[0].sha256).toBe(createHash("sha256").update(content).digest("hex"));
    fake = new FakeRouterOs();
    await fake.listen();
  });
  afterAll(() => fake.close());

  it("--check changes nothing", async () => {
    const result = await run("check");
    expect(result).toMatchObject({
      outcome: "ready",
      problems: [],
      version: "6.49.18 (long-term)",
    });
    expect(fake.sftpOps.filter((op) => !op.startsWith("opendir"))).toEqual([]);
    expect(fake.files.has(name)).toBe(false);
  });

  it("--upload stages and verifies the package", async () => {
    const result = await run("upload");
    expect(result).toMatchObject({ outcome: "staged", remoteSha256: local[0].sha256 });
    expect(fake.files.get(name)?.length).toBe(300_000);
    // Running it again finds it staged, without uploading or reading it again.
    fake.sftpOps = [];
    expect(await run("upload")).toMatchObject({ outcome: "already-staged" });
    expect(fake.sftpOps).not.toContain(`open ${name} w`);
    expect(fake.sftpOps).not.toContain(`open ${name} r`);
    // --readback re-reads it.
    expect(await run("upload", { readbackStaged: true })).toMatchObject({
      outcome: "already-staged",
      remoteSha256: local[0].sha256,
    });
    expect(fake.sftpOps).toContain(`open ${name} r`);
  });

  it("--unstage deletes only our package", async () => {
    fake.files.set("/pre-mgmt-ip-change.backup", Buffer.from("x"));
    fake.files.set("/routeros-mipsbe-6.49.19.npk", Buffer.from("old"));
    const result = await run("unstage");
    expect(result.outcome).toBe("unstaged");
    expect(result.notes).toEqual([
      "left alone: routeros-mipsbe-6.49.19.npk",
      "deleted routeros-mipsbe-6.49.23.npk",
    ]);
    expect(fake.files.has(name)).toBe(false);
    expect(fake.files.has("/pre-mgmt-ip-change.backup")).toBe(true);
    expect(fake.files.has("/routeros-mipsbe-6.49.19.npk")).toBe(true);
  });

  it("--unstage --remove-stale also deletes older routeros uploads, and nothing else", async () => {
    fake.files.set("/routeros-7.20-arm.npk", Buffer.from("v7 naming"));
    fake.files.set("/wireless-7.20-arm.npk", Buffer.from("v7 extra"));
    const result = await run("unstage", { removeStale: true });
    expect(result.outcome).toBe("unstaged");
    expect(result.notes).toEqual([
      "left alone: wireless-7.20-arm.npk",
      "deleted routeros-mipsbe-6.49.19.npk, routeros-7.20-arm.npk",
    ]);
    expect(fake.files.has("/routeros-mipsbe-6.49.19.npk")).toBe(false);
    expect(fake.files.has("/routeros-7.20-arm.npk")).toBe(false);
    expect(fake.files.has("/wireless-7.20-arm.npk")).toBe(true);
    expect(fake.files.has("/pre-mgmt-ip-change.backup")).toBe(true);
    fake.files.delete("/wireless-7.20-arm.npk");
  });

  it("doesn't upload to a device whose own updater has an unusable release downloaded", async () => {
    fake.updateStatus = [
      "latest-version: 7.25.1",
      "status: Downloaded, please reboot router to upgrade it",
    ];
    const before = fake.sftpOps.length;
    const result = await run("upload");
    fake.updateStatus = [];
    expect(result.outcome).toBe("update-pending");
    expect(result.problems).toEqual([]);
    expect(fake.sftpOps.slice(before).filter((op) => /^open .* w$/.test(op))).toEqual([]);
  });

  it("uploads nothing when the updater already has a patched release downloaded", async () => {
    fake.updateStatus = [
      "latest-version: 6.49.24",
      "status: Downloaded, please reboot router to upgrade it",
    ];
    const before = fake.sftpOps.length;
    const result = await run("upload");
    fake.updateStatus = [];
    expect(result.outcome).toBe("staged-by-updater");
    expect(result.problems).toEqual([]);
    expect(fake.sftpOps.slice(before).filter((op) => /^open .* w$/.test(op))).toEqual([]);
  });

  it("cleans up after an upload that fails part-way", async () => {
    fake.breakUploadAfter = 100_000;
    const result = await run("upload");
    fake.breakUploadAfter = null;
    expect(result.outcome).toBe("error");
    expect(result.problems[0]).toMatch(/upload failed/);
    expect(result.notes).toContain("removed this run's upload: routeros-mipsbe-6.49.23.npk");
    expect(fake.files.has(name)).toBe(false);
  });

  it("only ever sends the four print commands", () => {
    expect(new Set(fake.commands)).toEqual(
      new Set([
        "/system identity print",
        "/system resource print",
        "/system package print terse",
        "/system package update print",
      ]),
    );
  });
});

describe("staging gps alongside, against a fake RouterOS Cube", () => {
  let fake: FakeRouterOs;
  let local: LocalPackage[];
  const device = {
    host: "127.0.0.1",
    nn: 1447,
    identity: "nycmesh-1447-cubesa-west",
    phase: "automatic",
    night: 2,
    wave: 9,
  } as PlannedDevice;
  const run = (mode: RunOptions["mode"]) =>
    stageDevice(device, { username: "admin", password: "pw" }, local, {
      ...checkOptions,
      mode,
      readback: true,
      readbackStaged: false,
      uploadTimeoutSec: 30,
      removeStale: false,
      sshPort: fake.port,
    });

  beforeAll(async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "npk-"));
    writeFileSync(path.join(dir, "routeros-arm-6.49.23.npk"), Buffer.alloc(200_000, 1));
    writeFileSync(path.join(dir, "gps-6.49.23-arm.npk"), Buffer.alloc(5_000, 2));
    local = await loadPackages(dir);
    expect(local.map((p) => [p.name, p.extra])).toEqual([
      ["gps-6.49.23-arm.npk", "gps"],
      ["routeros-arm-6.49.23.npk", undefined],
    ]);
    fake = new FakeRouterOs({ identity: device.identity, arch: "arm" });
    fake.packages += " 3   name=gps version=6.49.18\n";
    await fake.listen();
  });
  afterAll(() => fake.close());

  it("uploads gps first, then routeros; and on failure removes both", async () => {
    fake.breakUploadAfter = 100_000; // gps fits, routeros doesn't
    const failed = await run("upload");
    fake.breakUploadAfter = null;
    expect(failed.outcome).toBe("error");
    expect(failed.notes).toContain(
      "removed this run's upload: gps-6.49.23-arm.npk, routeros-arm-6.49.23.npk",
    );
    expect([...fake.files.keys()].filter((f) => f.endsWith(".npk"))).toEqual([]);

    const staged = await run("upload");
    expect(staged).toMatchObject({ outcome: "staged", extras: ["gps-6.49.23-arm.npk"] });
    expect(fake.files.get("/gps-6.49.23-arm.npk")?.length).toBe(5_000);
    expect(fake.files.get("/routeros-arm-6.49.23.npk")?.length).toBe(200_000);
    expect(await run("upload")).toMatchObject({ outcome: "already-staged" });

    const unstaged = await run("unstage");
    expect(unstaged.notes).toEqual(["deleted gps-6.49.23-arm.npk, routeros-arm-6.49.23.npk"]);
  });

  it("adds gps where routeros was already staged by hand, keeping that copy", async () => {
    fake.files.set("/routeros-arm-6.49.23.npk", Buffer.alloc(200_000, 1));
    fake.sftpOps = [];
    const result = await run("upload");
    expect(result.outcome).toBe("staged");
    expect(result.notes).toContain("already staged: routeros-arm-6.49.23.npk");
    expect(fake.sftpOps).toContain("open /gps-6.49.23-arm.npk w");
    expect(fake.sftpOps).not.toContain("open /routeros-arm-6.49.23.npk w");
  });
});

describe("RouterOS 7", () => {
  const v7 = (name: string, arch: string, extra?: string): LocalPackage => ({
    name,
    arch,
    version: "7.24.7",
    path: "",
    size: 12 * MiB,
    sha256: "a".repeat(64),
    ...(extra ? { extra } : {}),
  });
  const v7Packages = [
    ...packages,
    v7("routeros-7.24.7-mipsbe.npk", "mipsbe"),
    v7("wireless-7.24.7-mipsbe.npk", "mipsbe", "wireless"),
    v7("routeros-7.24.7-arm64.npk", "arm64"),
  ];
  const omniV7 = (o: Partial<DeviceFacts> = {}) =>
    facts({
      version: "7.20.4 (stable)",
      packages: ["routeros", "wireless"],
      freeHdd: 40 * MiB,
      ...o,
    });
  const checkV7 = (f: Partial<DeviceFacts> = {}, o: Partial<CheckOptions> = {}) =>
    checkDevice(planned, omniV7(f), v7Packages, { ...checkOptions, ...o });

  it("accepts v7 package names, still refusing everything else", () => {
    for (const ok of [
      "routeros-7.24.7-arm64.npk",
      "routeros-7.24.7-mipsbe.npk",
      "wireless-7.24.7-mipsbe.npk",
      "wifi-qcom-7.24.7-arm.npk",
      "tr069-client-7.24.7-tile.npk",
    ]) {
      expect(() => assertPackageName(ok), ok).not.toThrow();
    }
    for (const bad of [
      "routeros-7.24.7-arm64.auto.npk",
      "wireless-7.24.7-mipsbe.auto.npk",
      "routeros-mipsbe-7.24.7.npk", // v7 never uses the v6 order
      "routeros-6.49.23-mipsbe.npk",
      "routeros-8.1-arm.npk",
      "system-7.24.7-arm.npk",
      "wireless-6.49.23-mipsbe.npk",
    ]) {
      expect(() => assertPackageName(bad), bad).toThrow(/Refusing/);
    }
  });

  it("loads v6 and v7 main packages from their file names", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "npk-"));
    for (const n of [
      "routeros-mipsbe-6.49.23.npk",
      "routeros-7.24.7-arm64.npk",
      "wireless-7.24.7-arm64.npk",
      "gps-6.49.23-arm.npk",
    ]) {
      writeFileSync(path.join(dir, n), n);
    }
    const loaded = await loadPackages(dir);
    const by = (n: string) => loaded.find((p) => p.name === n);
    expect(by("routeros-mipsbe-6.49.23.npk")).toMatchObject({ arch: "mipsbe", version: "6.49.23" });
    expect(by("routeros-7.24.7-arm64.npk")).toMatchObject({ arch: "arm64", version: "7.24.7" });
    expect(by("routeros-7.24.7-arm64.npk")?.extra).toBeUndefined();
    expect(by("wireless-7.24.7-arm64.npk")).toMatchObject({ extra: "wireless", arch: "arm64" });
    expect(by("gps-6.49.23-arm.npk")).toMatchObject({ extra: "gps", version: "6.49.23" });
  });

  it("stages v7 devices to the policy's v7 target", () => {
    const result = checkDevice(planned, omniV7(), v7Packages, checkOptions);
    expect(result.ok).toBe(true);
    expect(result.skip).toBe(false);
    expect(result.package?.version).toBe("7.24.7");
  });

  it("stages routeros and wireless together on a v7 OmniTik", () => {
    const result = checkV7();
    expect(result.ok).toBe(true);
    expect(result.package?.name).toBe("routeros-7.24.7-mipsbe.npk");
    expect(result.extras.map((p) => p.name)).toEqual(["wireless-7.24.7-mipsbe.npk"]);
    expect(result.notes).toContain("7.20.4 (stable) → 7.24.7");
  });

  it("never stages v7 without its radio packages, even with --allow-extra-packages", () => {
    for (const allowExtraPackages of [false, true]) {
      const result = checkV7(
        { arch: "arm64", packages: ["routeros", "wifi-qcom"] },
        { allowExtraPackages },
      );
      expect(result.ok).toBe(false);
      expect(result.problems.join()).toMatch(/wifi-qcom/);
    }
  });

  it("upgrades release candidates but refuses what would be a downgrade", () => {
    expect(checkV7({ version: "7.23rc3 (testing)" }).ok).toBe(true);
    const beta = checkV7({ version: "7.26beta5" });
    expect(beta.ok).toBe(false);
    expect(beta.problems[0]).toMatch(/isn't below .*7\.24\.7/);
  });

  it("leaves fixed v7 devices alone", () => {
    expect(checkV7({ version: "7.24.7 (long-term)" }).skip).toBe(true);
    expect(checkV7({ version: "7.25.1" }).skip).toBe(true);
  });

  it("still blocks when another package (e.g. a v7 one on a v6 device) is waiting", () => {
    const result = check({
      rootFiles: [{ name: "routeros-7.20-arm.npk", size: 1, isDirectory: false }],
    });
    expect(result.problems.join()).toMatch(/another package is waiting/);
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
