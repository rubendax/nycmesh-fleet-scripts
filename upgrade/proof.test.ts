import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  ProofBook,
  type Recheck,
  type UpgradeRecord,
  loadProofBook,
  proofKeys,
  recordFromRun,
} from "./proof.ts";
import { readStop, stopFile } from "./stop.ts";

const HOUR = 3600_000;
const omni = proofKeys("OmniTIK 5 PoE ac", "mipsbe");
const now = Date.parse("2026-12-05T03:00:00Z");

function record(overrides: Partial<UpgradeRecord> = {}): UpgradeRecord {
  return {
    host: "10.69.0.2",
    nn: 2,
    identity: "nycmesh-2-omni",
    release: "6.49.23",
    keys: omni,
    rebootAt: now - 30 * HOUR - 120_000,
    backAt: now - 30 * HOUR,
    hadOspf: true,
    internet: [{ from: "device", host: "10.69.0.2" }],
    ...overrides,
  };
}

function recheck(round: string, ok: boolean, overrides: Partial<Recheck> = {}): Recheck {
  return {
    round,
    key: omni.board,
    arch: omni.arch,
    release: "6.49.23",
    host: "10.69.0.2",
    nn: 2,
    at: round,
    ok,
    problems: ok ? [] : ["no internet from the device: timeout"],
    ...overrides,
  };
}

describe("ProofBook", () => {
  it("soaking, then re-check, then proven; a failed re-check blocks until one passes", () => {
    const soak = 20 * 3600;
    const fresh = new ProofBook(soak, [record({ backAt: now - 2 * HOUR })]);
    expect(fresh.state(omni.board, "6.49.23", now)).toEqual({
      kind: "soaking",
      until: now - 2 * HOUR + 20 * HOUR,
    });
    expect(fresh.readiness(omni, now)).toMatchObject({ kind: "wait", release: "6.49.23" });
    expect(fresh.problem(omni, "6.49.23", now).why).toMatch(/soaking until/);

    const book = new ProofBook(soak, [record()]);
    expect(book.state(omni.board, "6.49.23", now)).toMatchObject({ kind: "recheck", failed: [] });
    expect(book.readiness(omni, now)).toMatchObject({ kind: "recheck" });
    expect(book.problem(omni, "6.49.23", now).why).toMatch(/haven't been re-checked/);

    book.addRechecks([recheck("2026-12-05T03:00:00Z", false)]);
    const failed = book.state(omni.board, "6.49.23", now);
    expect(failed).toMatchObject({ kind: "recheck", failed: [{ ok: false }] });
    expect(book.problem(omni, "6.49.23", now).why).toMatch(
      /the last re-check failed: NN 2 10\.69\.0\.2: no internet/,
    );

    // One healthy device in a round doesn't outweigh another's failure.
    book.addRechecks([
      recheck("2026-12-05T04:00:00Z", true, { host: "10.69.0.7" }),
      recheck("2026-12-05T04:00:00Z", false),
    ]);
    expect(book.state(omni.board, "6.49.23", now).kind).toBe("recheck");

    book.addRechecks([recheck("2026-12-06T03:00:00Z", true)]);
    expect(book.state(omni.board, "6.49.23", now)).toEqual({
      kind: "proven",
      round: "2026-12-06T03:00:00Z",
    });
    expect(book.readiness(omni, now)).toEqual({
      kind: "go",
      key: omni.board,
      release: "6.49.23",
    });
    expect(book.problem(omni, "6.49.23", now)).toEqual({ why: null, note: undefined });
    // Proof is per release: another release isn't.
    expect(book.problem(omni, "6.49.24", now).why).toMatch(/6\.49\.24 .*isn't proven/);
  });

  it("re-checks at most the oldest few, and decides on the newest release", () => {
    const records = Array.from({ length: 8 }, (_, i) =>
      record({ host: `10.69.0.${10 + i}`, backAt: now - (30 + i) * HOUR }),
    );
    const book = new ProofBook(20 * 3600, [
      ...records,
      record({ host: "10.69.0.50", release: "6.49.24", backAt: now - HOUR }),
    ]);
    const old = book.state(omni.board, "6.49.23", now);
    expect(old.kind === "recheck" && old.records.map((r) => r.host)).toEqual([
      "10.69.0.17",
      "10.69.0.16",
      "10.69.0.15",
      "10.69.0.14",
      "10.69.0.13",
    ]);
    // 6.49.24 is what the channel offers now: wait for it, not the older one.
    expect(book.readiness(omni, now)).toMatchObject({ kind: "wait", release: "6.49.24" });
  });

  it("a board nobody has upgraded goes by its architecture, and its boards' re-checks count", () => {
    const ccr = proofKeys("CCR2004-1G-12S+2XS", "arm64");
    const hap = proofKeys("hAP ax^3", "arm64");
    const book = new ProofBook(20 * 3600, [record({ keys: hap })]);
    expect(book.keyFor(ccr)).toEqual({ key: ccr.arch, fallback: true });
    book.addRechecks([recheck("2026-12-05T03:00:00Z", true, { key: hap.board, arch: hap.arch })]);
    expect(book.problem(ccr, "6.49.23", now)).toEqual({
      why: null,
      note: "no device of its board has taken 6.49.23: proven on its architecture",
    });
    // Nothing on its architecture either: unproven.
    const mips = proofKeys("RB750Gr3", "mmips");
    expect(book.readiness(mips, now)).toEqual({ kind: "unproven", key: mips.arch });
    expect(book.problem(mips, "6.49.23", now).why).toMatch(
      /6\.49\.23 on RB750Gr3 \(mmips\) \(or any mmips board\) isn't proven: no device of its kind/,
    );
  });

  it("summarises each class", () => {
    const book = new ProofBook(20 * 3600, [record()], [recheck("2026-12-05T03:00:00Z", true)]);
    expect(book.summary([omni.board, "arch tile"], now)).toEqual([
      "arch tile: nothing yet",
      "board OmniTIK 5 PoE ac (mipsbe) 6.49.23: proven (re-checked 2026-12-05T03:00:00Z)",
    ]);
  });
});

describe("records from runs", () => {
  it("only from devices that came back healthy", () => {
    const run = {
      host: "10.69.0.2",
      nn: 2,
      identity: "nycmesh-2-omni",
      state: "upgraded",
      rebootAt: "2026-12-04T03:10:00.000Z",
      backAfterSec: 140,
      board: "OmniTIK 5 PoE ac",
      architecture: "mipsbe",
      after: { version: "6.49.23 (long-term)", ospf: [{}] },
      internet: [
        { from: "device" as const, host: "10.69.0.2", after: true },
        { from: "node router" as const, host: "10.69.0.9", after: false },
      ],
    };
    expect(recordFromRun(run)).toEqual({
      host: "10.69.0.2",
      nn: 2,
      identity: "nycmesh-2-omni",
      release: "6.49.23",
      keys: omni,
      rebootAt: Date.parse("2026-12-04T03:10:00.000Z"),
      backAt: Date.parse("2026-12-04T03:12:20.000Z"),
      hadOspf: true,
      internet: [{ from: "device", host: "10.69.0.2" }],
    });
    expect(recordFromRun({ ...run, state: "failed" })).toBeNull();
    expect(recordFromRun({ ...run, rebootAt: undefined })).toBeNull();
  });

  it("loads every reboot run, any plan, taking old runs' boards from their plan", () => {
    const fleetData = mkdtempSync(path.join(tmpdir(), "proof-"));
    const planPath = path.join(fleetData, "plan.json");
    writeFileSync(
      planPath,
      JSON.stringify({
        devices: [{ host: "10.69.0.3", boardName: "OmniTIK 5 PoE ac", architecture: "mipsbe" }],
      }),
    );
    const write = (name: string, body: object) => {
      mkdirSync(path.join(fleetData, name));
      writeFileSync(path.join(fleetData, name, "results.json"), JSON.stringify(body));
    };
    const upgraded = (host: string, extra: object = {}) => ({
      host,
      nn: 2,
      identity: "x",
      state: "upgraded",
      rebootAt: "2026-12-03T03:10:00.000Z",
      backAfterSec: 100,
      after: { version: "6.49.23 (long-term)", arch: "mipsbe" },
      ...extra,
    });
    // A dry run doesn't count.
    write("upgrade-20261202-030000-dry-run", {
      mode: "dry-run",
      result: { devices: [upgraded("10.69.0.9")] },
    });
    // From before boards were recorded: the plan says what it is.
    write("upgrade-20261203-030000-reboot", {
      mode: "reboot",
      planPath,
      result: { devices: [upgraded("10.69.0.3")] },
    });
    write("upgrade-20261204-030000-reboot", {
      mode: "reboot",
      planPath: "",
      result: {
        devices: [upgraded("10.69.0.4", { board: "hAP ac^2", architecture: "arm" })],
        rechecks: [recheck("2026-12-04T03:00:00Z", true)],
      },
    });
    // The current run's own folder is left out (it adds its own as it goes).
    write("upgrade-20261205-030000-reboot", {
      mode: "reboot",
      result: { devices: [upgraded("10.69.0.5", { board: "RB4011", architecture: "arm" })] },
    });
    const book = loadProofBook(
      fleetData,
      20 * 3600,
      path.join(fleetData, "upgrade-20261205-030000-reboot"),
    );
    expect(book.records.map((r) => [r.host, r.keys.board])).toEqual([
      ["10.69.0.3", omni.board],
      ["10.69.0.4", "board hAP ac^2 (arm)"],
    ]);
    expect(book.rechecks).toHaveLength(1);
    expect(book.state(omni.board, "6.49.23", now).kind).toBe("proven");
  });
});

describe("the stop file", () => {
  it("is read from the data directory", () => {
    const fleetData = mkdtempSync(path.join(tmpdir(), "stop-"));
    expect(readStop(fleetData)).toBeNull();
    writeFileSync(stopFile(fleetData), "2026-12-04T10:00:00Z by ruben@x: NN227 lost a radio\n");
    expect(readStop(fleetData)).toBe("2026-12-04T10:00:00Z by ruben@x: NN227 lost a radio");
  });
});
