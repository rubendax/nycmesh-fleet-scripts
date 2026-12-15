import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  checkEnvFile,
  checkKnownHosts,
  checkLsdbRouterKeys,
  checkMesh,
  checkMgmtNn,
  checkMgmtNnInLsdb,
  checkNode,
  checkRequiredEnv,
  checkSurvey,
  meshAddresses,
} from "./doctor.ts";

describe("checkNode", () => {
  it("accepts 22.6 and newer", () => {
    expect(checkNode("22.6.0").level).toBe("ok");
    expect(checkNode("23.1.0").level).toBe("ok");
    expect(checkNode("24.0.0").level).toBe("ok");
  });

  it("fails older Node, with what's needed", () => {
    const old = checkNode("20.11.1");
    expect(old.level).toBe("fail");
    expect(old.detail).toMatch(/install Node 22\.6 or newer/);
  });
});

describe("environment checks", () => {
  it("reports a missing .env and a present one", () => {
    expect(checkEnvFile("/repo/.env", false).level).toBe("fail");
    expect(checkEnvFile("/repo/.env", false).detail).toMatch(/copy the template/);
    expect(checkEnvFile("/repo/.env", true).level).toBe("ok");
  });

  it("names the missing settings", () => {
    const check = checkRequiredEnv({ MIKROTIK_SSH_USER: "me", MIKROTIK_SSH_PASSWORD: " " });
    expect(check.level).toBe("fail");
    expect(check.detail).toMatch(/MIKROTIK_SSH_PASSWORD, FLEET_MGMT_NN/);
    expect(check.detail).not.toMatch(/MIKROTIK_SSH_USER/);
    expect(
      checkRequiredEnv({
        MIKROTIK_SSH_USER: "me",
        MIKROTIK_SSH_PASSWORD: "pw",
        FLEET_MGMT_NN: "2481",
      }).level,
    ).toBe("ok");
  });

  it("wants FLEET_MGMT_NN to be a positive whole number", () => {
    expect(checkMgmtNn(undefined).level).toBe("fail");
    expect(checkMgmtNn("0").detail).toMatch(/isn't an NN/);
    expect(checkMgmtNn("2.5").detail).toMatch(/isn't an NN/);
    expect(checkMgmtNn("2481").detail).toBe("NN 2481");
  });
});

describe("mesh address check", () => {
  it("finds 10.68/10.69 addresses only", () => {
    expect(
      meshAddresses(["127.0.0.1", "10.68.1.2", "10.69.2.27", "10.96.0.5", "192.168.1.2"]),
    ).toEqual(["10.68.1.2", "10.69.2.27"]);
  });

  it("warns, not fails, without one", () => {
    expect(checkMesh(["192.168.1.2"]).level).toBe("warn");
    expect(checkMesh(["10.69.2.27"]).level).toBe("ok");
  });
});

describe("runner's NN check", () => {
  it("accepts an NN that is a router in the LSDB", () => {
    expect(checkMgmtNnInLsdb(2481, [227, 2481]).level).toBe("ok");
  });

  it("warns when it isn't, naming the consequence", () => {
    const check = checkMgmtNnInLsdb(9999, [227, 2481]);
    expect(check.level).toBe("warn");
    expect(check.detail).toMatch(/isn't a router in the live LSDB/);
  });
});

describe("survey check", () => {
  const now = new Date(2026, 11, 10, 12, 0, 0);

  it("warns when there is none", () => {
    const check = checkSurvey(null);
    expect(check.level).toBe("warn");
    expect(check.detail).toMatch(/pnpm survey:fleet/);
  });

  it("accepts a recent one and warns about an old one", () => {
    expect(checkSurvey("/data/20261208-120000/inventory.json", now).level).toBe("ok");
    const old = checkSurvey("/data/20261101-120000/inventory.json", now);
    expect(old.level).toBe("warn");
    expect(old.detail).toMatch(/is 39 days old \(made 2026-11-01\)/);
  });
});

describe("known-hosts check", () => {
  let dir = "";

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  it("warns when nothing has been recorded yet", () => {
    dir = mkdtempSync(path.join(tmpdir(), "doctor-"));
    const check = checkKnownHosts(path.join(dir, "known-hosts.json"));
    expect(check.level).toBe("warn");
    expect(check.detail).toMatch(/run pnpm survey:fleet/);
  });

  it("counts recorded keys", () => {
    dir = mkdtempSync(path.join(tmpdir(), "doctor-"));
    const file = path.join(dir, "known-hosts.json");
    writeFileSync(
      file,
      JSON.stringify({
        "10.69.0.2": { fingerprint: "SHA256:x", type: "ssh-ed25519", firstSeen: "x" },
        "10.69.0.3": { fingerprint: "SHA256:y", type: "ssh-ed25519", firstSeen: "y" },
      }),
    );
    const check = checkKnownHosts(file);
    expect(check.level).toBe("ok");
    expect(check.detail).toMatch(/2 devices/);
  });

  it("fails a file that can't be read", () => {
    dir = mkdtempSync(path.join(tmpdir(), "doctor-"));
    const file = path.join(dir, "known-hosts.json");
    writeFileSync(file, "not json");
    const check = checkKnownHosts(file);
    expect(check.level).toBe("fail");
    expect(check.detail).toMatch(/can't be read/);
  });
});

describe("checkLsdbRouterKeys", () => {
  it("is fine without a fallback, or with recorded keys", () => {
    expect(checkLsdbRouterKeys([], () => false)).toMatchObject({ level: "ok" });
    expect(checkLsdbRouterKeys(["10.69.24.81"], () => true)).toMatchObject({ level: "ok" });
  });

  it("warns about a fallback router the survey hasn't reached", () => {
    const check = checkLsdbRouterKeys(["10.69.24.81", "10.69.0.9"], (h) => h === "10.69.24.81");
    expect(check.level).toBe("warn");
    expect(check.detail).toMatch(/no recorded host key for 10\.69\.0\.9 \(OSPF_LSDB_ROUTERS\)/);
  });
});
