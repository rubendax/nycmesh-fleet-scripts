import { describe, expect, it } from "vitest";

import { failureOutcome, runExit } from "./run-exit.ts";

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
