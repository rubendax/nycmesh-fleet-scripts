import { describe, expect, it } from "vitest";

import {
  failureOutcome,
  haltedLine,
  interruptTracker,
  runDevices,
  runExit,
  stopsTheRun,
} from "./cli.ts";

describe("Ctrl-C", () => {
  it("counts the duplicate SIGINT pnpm forwards as the same press", () => {
    let clock = 1_000;
    const tracker = interruptTracker(1500, () => clock);
    expect(tracker.stopping()).toBe(false);
    // One Ctrl-C under pnpm: the terminal's SIGINT and pnpm's forwarded one, the same millisecond.
    expect(tracker.press()).toBe("stop");
    expect(tracker.press()).toBe("duplicate");
    expect(tracker.stopping()).toBe(true);
    clock += 1_000;
    expect(tracker.press()).toBe("duplicate");
    // A real second press, later: quit now.
    clock += 2_000;
    expect(tracker.press()).toBe("quit");
  });
});

describe("runExit", () => {
  it("exits 0 when only unreachable devices and known odd configs are left", () => {
    expect(runExit({ error: 0, unreachable: 21, needsAPerson: 1 }, "r.csv")).toEqual({
      code: 0,
      line: "Every device that answered is done. Not touched: 21 unreachable, 1 left for a person.",
    });
    expect(runExit({ reverted: 0, error: 0, unreachable: 0, needsAPerson: 0 }, "r.csv").line).toBe(
      "Every device that answered is done.",
    );
  });

  it("exits 3 for a revert or an error on a device that answered, and says why", () => {
    expect(runExit({ reverted: 1, error: 2, unreachable: 3, needsAPerson: 0 }, "r.csv")).toEqual({
      code: 3,
      line: "Exit code 3: 1 reverted, 2 errors need a look; see r.csv. Not touched: 3 unreachable.",
    });
    expect(runExit({ error: 1, unreachable: 0, needsAPerson: 0 }, "r.csv").code).toBe(3);
  });

  it("calls a failure before any answer unreachable", () => {
    expect(failureOutcome(false)).toBe("unreachable");
    expect(failureOutcome(true)).toBe("error");
  });
});

describe("stopping at the first failure", () => {
  it("stops on reverted and error only", () => {
    expect(stopsTheRun("reverted")).toBe(true);
    expect(stopsTheRun("error")).toBe(true);
    for (const o of ["ok", "added", "enabled", "unreachable", "needs-a-person", "skipped"])
      expect(stopsTheRun(o)).toBe(false);
  });

  it("says what failed and how to carry on", () => {
    const line = haltedLine({ nn: 527, host: "10.69.5.27", outcome: "reverted", detail: "x" }, 3);
    expect(line).toMatch(/reverted on NN 527 10\.69\.5\.27: x/);
    expect(line).toMatch(/3 devices not started/);
    expect(line).toMatch(/--keep-going/);
  });

  const outcomes = (list: string[]) => list.map((outcome, i) => ({ i, outcome }));
  const run = (
    items: { i: number; outcome: string }[],
    options: { workers?: number; haltOnFailure?: boolean; stopping?: () => boolean } = {},
  ) =>
    runDevices(
      items,
      {
        workers: options.workers ?? 1,
        haltOnFailure: options.haltOnFailure ?? true,
        stopping: options.stopping ?? (() => false),
      },
      async (item) => item,
    );

  it("starts no more devices after the first failure", async () => {
    const { results, notStarted, firstFailure } = await run(
      outcomes(["ok", "unreachable", "reverted", "ok", "ok"]),
    );
    expect(results.map((r) => r.i)).toEqual([0, 1, 2]);
    expect(notStarted).toBe(2);
    expect(firstFailure?.i).toBe(2);
  });

  it("lets devices already in progress finish", async () => {
    const items = outcomes(["error", "ok", "ok", "ok"]);
    const { results, notStarted } = await runDevices(
      items,
      { workers: 2, haltOnFailure: true, stopping: () => false },
      async (item) => {
        // The second device is still going when the first fails.
        await new Promise((r) => setTimeout(r, item.i === 1 ? 20 : 0));
        return item;
      },
    );
    expect(results.map((r) => r.i).sort()).toEqual([0, 1]);
    expect(notStarted).toBe(2);
  });

  it("carries on with --keep-going, still noting the first failure", async () => {
    const { results, notStarted, firstFailure } = await run(
      outcomes(["error", "ok", "reverted", "ok"]),
      { haltOnFailure: false, workers: 3 },
    );
    expect(results).toHaveLength(4);
    expect(notStarted).toBe(0);
    expect(firstFailure?.i).toBe(0);
  });

  it("stops on Ctrl-C", async () => {
    let calls = 0;
    const { results, notStarted } = await run(outcomes(["ok", "ok", "ok"]), {
      stopping: () => calls++ >= 1,
    });
    expect(results).toHaveLength(1);
    expect(notStarted).toBe(2);
  });
});
