import { describe, expect, it } from "vitest";

import { failureOutcome, interruptTracker, runExit } from "./cli.ts";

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
