import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { newestInventoryFile, partialReasons, surveyRunPrefix } from "./inventory.ts";

describe("surveyRunPrefix", () => {
  it("is empty only for a full fleet survey", () => {
    expect(surveyRunPrefix({ nn: [], max: null, noNeighbors: false, includeCore: false })).toBe("");
    expect(surveyRunPrefix({})).toBe("");
  });

  it("keeps --exclude-nn runs full", () => {
    expect(surveyRunPrefix({ nn: [] })).toBe("");
  });

  it("marks --nn, --max and --no-neighbors runs partial", () => {
    expect(surveyRunPrefix({ nn: [227] })).toBe("partial-");
    expect(surveyRunPrefix({ max: 10 })).toBe("partial-");
    expect(surveyRunPrefix({ noNeighbors: true })).toBe("partial-");
    expect(partialReasons({ nn: [227, 1932], max: 5 })).toEqual(["--nn 227,1932", "--max 5"]);
  });

  it("marks --include-core runs core, even when also partial", () => {
    expect(surveyRunPrefix({ includeCore: true })).toBe("core-");
    expect(surveyRunPrefix({ includeCore: true, nn: [227] })).toBe("core-");
  });
});

describe("newestInventoryFile", () => {
  let root: string;
  const run = (name: string, scope?: object) => {
    mkdirSync(path.join(root, name), { recursive: true });
    writeFileSync(path.join(root, name, "inventory.json"), "[]");
    if (scope) writeFileSync(path.join(root, name, "run.json"), JSON.stringify(scope));
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "inventory-test-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("takes the newest full run", () => {
    run("20261101-030000", { nn: [] });
    run("20261102-030000", { nn: [] });
    expect(newestInventoryFile(root)).toBe(path.join(root, "20261102-030000", "inventory.json"));
  });

  it("skips newer partial-, core- and in-place partial runs", () => {
    run("20261101-030000", { nn: [] });
    run("partial-20261102-030000", { nn: [227] });
    run("core-20261103-030000", { includeCore: true });
    // A partial run from before partial-<stamp> folders existed.
    run("20261104-030000", { nn: [227], max: null });
    run("20261105-030000", { noNeighbors: true });
    expect(newestInventoryFile(root)).toBe(path.join(root, "20261101-030000", "inventory.json"));
  });

  it("counts a run without run.json (can't tell it apart)", () => {
    run("20261101-030000", { nn: [] });
    run("20261102-030000");
    expect(newestInventoryFile(root)).toBe(path.join(root, "20261102-030000", "inventory.json"));
  });

  it("skips runs that never finished (no inventory.json)", () => {
    run("20261101-030000", { nn: [] });
    mkdirSync(path.join(root, "20261102-030000"));
    expect(newestInventoryFile(root)).toBe(path.join(root, "20261101-030000", "inventory.json"));
  });

  it("says so when only partial runs exist", () => {
    run("20261101-030000", { nn: [227] });
    expect(() => newestInventoryFile(root)).toThrow(/No full fleet survey inventory/);
  });
});
