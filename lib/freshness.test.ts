import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { dataAgeDays, dataDate, formatDataDay, staleWarning, warnIfStale } from "./freshness.ts";

const now = new Date(2026, 11, 10, 12, 0, 0); // 2026-12-10 12:00 local

describe("dataDate", () => {
  it("reads the stamp from a survey folder", () => {
    expect(dataDate("/data/20261203-034500/inventory.json")).toEqual(
      new Date(2026, 11, 3, 3, 45, 0),
    );
  });

  it("reads the stamp from a plan file", () => {
    expect(dataDate("/data/20261203-034500/upgrade-plan-20261203-034500.json")).toEqual(
      new Date(2026, 11, 3, 3, 45, 0),
    );
  });

  it("uses the last stamp in the path", () => {
    expect(dataDate("/data/20260101-000000/upgrade-plan-20261203-034500.json")).toEqual(
      new Date(2026, 11, 3, 3, 45, 0),
    );
  });
});

describe("dataAgeDays", () => {
  it("counts from the stamp, not another file with the same name", () => {
    expect(dataAgeDays("/data/20261203-120000/inventory.json", now)).toBe(7);
    expect(dataAgeDays("/data/20261209-120000/inventory.json", now)).toBe(1);
  });

  it("falls back to the file's mtime when there's no stamp", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "freshness-"));
    try {
      const file = path.join(dir, "inventory.json");
      writeFileSync(file, "[]");
      utimesSync(file, new Date(2026, 11, 4, 12, 0, 0), new Date(2026, 11, 4, 12, 0, 0));
      expect(dataAgeDays(file, now)).toBe(6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("staleWarning", () => {
  it("is silent for data younger than the limit", () => {
    expect(staleWarning("the survey", "/data/20261209-120000/inventory.json", "x", now)).toBeNull();
  });

  it("warns at and past the limit, with the date and the advice", () => {
    const warning = staleWarning(
      "the survey",
      "/data/20261203-120000/inventory.json",
      "re-run pnpm survey:fleet",
      now,
    );
    expect(warning).toMatch(/^WARNING: the survey .* is 7 days old, made 2026-12-03:/);
    expect(warning).toMatch(/re-run pnpm survey:fleet if the fleet has changed since\.$/);
  });

  it("takes another limit", () => {
    expect(
      staleWarning(
        "the plan",
        "/data/20261208-120000/upgrade-plan-20261208-120000.json",
        "x",
        now,
        1,
      ),
    ).toMatch(/is 2 days old/);
  });
});

describe("warnIfStale", () => {
  afterEach(() => vi.restoreAllMocks());

  it("prints the warning and says it did", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      warnIfStale("the plan", "/data/20261101-120000/upgrade-plan-20261101-120000.json", "x", now),
    ).toBe(true);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("prints nothing for fresh data", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      warnIfStale("the plan", "/data/20261209-120000/upgrade-plan-20261209-120000.json", "x", now),
    ).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("formatDataDay", () => {
  it("is local time, zero-padded", () => {
    expect(formatDataDay(new Date(2026, 0, 5, 23, 59, 59))).toBe("2026-01-05");
  });
});
