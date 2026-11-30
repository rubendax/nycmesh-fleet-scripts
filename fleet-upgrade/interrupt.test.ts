import { describe, expect, it } from "vitest";

import { interruptTracker } from "./interrupt.ts";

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
