import { describe, expect, it } from "vitest";

import type { InventoryDevice } from "../inventory.ts";
import {
  type ChangeSteps,
  type FixSession,
  type HealthCommand,
  applyAndVerify,
  confirmAll,
  nonWdsNeighbours,
  readFixArgs,
  resultsCsv,
  selectFixTargets,
  wrongDevice,
} from "./fix-runner.ts";

// ── applyAndVerify, against an in-memory device ──────────────────────────

const FULL = (id: string, extra = "") =>
  ` 0 instance=default router-id=${id} address=10.70.0.1 interface=wlan1 state="Full" ${extra}\n`;
const PING = (received: number) => `  sent=3 received=${received} packet-loss=0% avg-rtt=4ms\n`;

/** A device: OSPF neighbours, which pings answer, and whether logins work. */
function device() {
  const state = {
    ospf: FULL("10.69.0.1") + FULL("10.69.0.2"),
    ping1: true,
    ping8: true,
    logins: true,
    opened: 0,
    closed: 0,
  };
  const session = (): FixSession & { dead?: boolean } => {
    const s: FixSession & { dead?: boolean } = {
      run: async (command: HealthCommand) => {
        if (s.dead) throw new Error("connection lost");
        if (command === "ospfNeighbors") return state.ospf;
        if (command === "ping") return PING(state.ping1 ? 3 : 0);
        if (command === "pingFallback") return PING(state.ping8 ? 3 : 0);
        return "name: x";
      },
      close: () => {
        state.closed += 1;
      },
    };
    return s;
  };
  const reopen = async () => {
    if (!state.logins) throw new Error("Authentication failed");
    state.opened += 1;
    return session();
  };
  return { state, session: session(), reopen };
}

/** A change that records what it did; `breakAfter` throws after that many changes. */
function steps(
  options: {
    readBack?: string[];
    undoTakes?: boolean;
    onApply?: () => void;
    breakAfter?: number;
  } = {},
) {
  const log: string[] = [];
  let changed = 0;
  const s: ChangeSteps<FixSession> = {
    apply: async () => {
      for (let i = 0; i < 2; i++) {
        if (options.breakAfter === i) throw new Error("timed out");
        changed += 1;
        log.push(`apply ${i}`);
      }
      options.onApply?.();
      return options.readBack ?? [];
    },
    changed: () => changed > 0,
    undo: async (x) => {
      await x.run("identity", 1); // throws on a dead session
      log.push(`undo ${changed}`);
      return options.undoTakes ?? true;
    },
  };
  return { steps: s, log };
}

const verify = (d: ReturnType<typeof device>, change: ChangeSteps<FixSession>) =>
  applyAndVerify({
    session: d.session,
    reopen: d.reopen,
    settleSec: 0,
    steps: change,
    sleep: async () => {},
  });

describe("applyAndVerify", () => {
  it("keeps a change that leaves the device healthy, after a fresh login", async () => {
    const d = device();
    const c = steps();
    const result = await verify(d, c.steps);
    expect(result).toMatchObject({
      outcome: "changed",
      problems: [],
      ospfBefore: ["10.69.0.1", "10.69.0.2"],
      ospfAfter: ["10.69.0.1", "10.69.0.2"],
    });
    expect(c.log).toEqual(["apply 0", "apply 1"]);
    expect(d.state.opened).toBe(1);
    expect(d.state.closed).toBe(1); // the fresh session; the caller's stays open
  });

  it("undoes it when the read-back is wrong, without going further", async () => {
    const d = device();
    const c = steps({ readBack: ["not there after the add"] });
    const result = await verify(d, c.steps);
    expect(result).toMatchObject({
      outcome: "reverted",
      problems: ["not there after the add"],
      undo: "undone",
    });
    expect(d.state.opened).toBe(0);
    expect(c.log.at(-1)).toBe("undo 2");
  });

  it("undoes it when a fresh login fails", async () => {
    const d = device();
    const c = steps({
      onApply: () => {
        d.state.logins = false;
      },
    });
    const result = await verify(d, c.steps);
    expect(result.outcome).toBe("reverted");
    expect(result.problems[0]).toMatch(/fresh SSH login failed \(Authentication failed\)/);
  });

  it("undoes it when an OSPF neighbour is lost", async () => {
    const d = device();
    const c = steps({
      onApply: () => {
        d.state.ospf = FULL("10.69.0.1");
      },
    });
    const result = await verify(d, c.steps);
    expect(result).toMatchObject({
      outcome: "reverted",
      problems: ["lost OSPF neighbours 10.69.0.2"],
    });
  });

  it("undoes it when the internet goes, but takes 8.8.8.8 for 1.1.1.1", async () => {
    const d = device();
    const fallback = await verify(
      d,
      steps({
        onApply: () => {
          d.state.ping1 = false;
        },
      }).steps,
    );
    expect(fallback.outcome).toBe("changed");

    const d2 = device();
    const gone = await verify(
      d2,
      steps({
        onApply: () => {
          d2.state.ping1 = false;
          d2.state.ping8 = false;
        },
      }).steps,
    );
    expect(gone).toMatchObject({
      outcome: "reverted",
      problems: ["pings to 1.1.1.1 and 8.8.8.8 stopped answering"],
    });
  });

  it("doesn't require internet that wasn't there before", async () => {
    const d = device();
    d.state.ping1 = false;
    d.state.ping8 = false;
    expect((await verify(d, steps().steps)).outcome).toBe("changed");
  });

  it("undoes a partial change when the apply throws part way", async () => {
    const d = device();
    const c = steps({ breakAfter: 1 });
    const result = await verify(d, c.steps);
    expect(result).toMatchObject({ outcome: "reverted", problems: ["timed out"] });
    expect(c.log).toEqual(["apply 0", "undo 1"]);
  });

  it("reports nothing changed when the apply throws before changing anything", async () => {
    const d = device();
    const c = steps({ breakAfter: 0 });
    const result = await verify(d, c.steps);
    expect(result).toMatchObject({ outcome: "error", undo: "nothing changed; look at it by hand" });
    expect(c.log).toEqual([]);
  });

  it("undoes on a fresh session when the one it has has died", async () => {
    const d2 = device();
    const c2 = steps({
      readBack: ["wrong"],
      onApply: () => {
        d2.session.dead = true;
      },
    });
    const broken = await verify(d2, c2.steps);
    expect(broken).toMatchObject({ outcome: "reverted", undo: "undone" });
    expect(d2.state.opened).toBe(1);
    expect(d2.state.closed).toBe(1);
  });

  it("is an error when the undo doesn't take", async () => {
    const d = device();
    const result = await verify(d, steps({ readBack: ["wrong"], undoTakes: false }).steps);
    expect(result).toMatchObject({
      outcome: "error",
      undo: "the undo didn't take; look at it by hand",
    });
  });
});

describe("nonWdsNeighbours", () => {
  it("leaves out WDS adjacencies", () => {
    const raw = [
      FULL("10.69.0.1"),
      ' 1 instance=default router-id=10.69.0.3 address=10.68.0.3 interface=wds1 state="Full"\n',
      ' 2 instance=default router-id=10.69.0.4 address=10.70.0.4 interface=wlan1 state="Init"\n',
    ].join("");
    expect(nonWdsNeighbours(raw)).toEqual(["10.69.0.1"]);
  });
});

describe("wrongDevice", () => {
  it("passes the expected identity, or none to compare with", () => {
    expect(wrongDevice("nycmesh-1-omni", "nycmesh-1-omni")).toBeNull();
    expect(wrongDevice("", "anything")).toBeNull();
    expect(wrongDevice("nycmesh-1-omni", "nycmesh-2-omni")).toBe(
      "nycmesh-2-omni answers, not nycmesh-1-omni",
    );
  });
});

// ── Command line ──────────────────────────────────────────────────────────

describe("readFixArgs", () => {
  it("reads the common flags", () => {
    expect(
      readFixArgs(
        { nn: "527, 648", host: "10.69.5.27", apply: true, settle: "90", workers: "2" },
        4,
      ),
    ).toMatchObject({
      nns: [527, 648],
      hosts: ["10.69.5.27"],
      apply: true,
      all: false,
      keepGoing: false,
      settleSec: 90,
      workers: 2,
    });
    expect(readFixArgs({}, 4)).toMatchObject({ settleSec: 60, workers: 4 });
  });

  it("refuses nonsense", () => {
    expect(() => readFixArgs({ nn: "abc" }, 4)).toThrow(/isn't an NN/);
    expect(() => readFixArgs({ settle: "-5" }, 4)).toThrow(/--settle/);
    expect(() => readFixArgs({ workers: "0" }, 4)).toThrow(/--workers/);
    expect(() => readFixArgs({ all: true, nn: "1" }, 4)).toThrow(/--all means every device/);
  });
});

describe("selectFixTargets", () => {
  const dev = (
    nn: number,
    host: string,
    extra: Partial<InventoryDevice> = {},
  ): InventoryDevice => ({
    nn,
    host,
    kind: "router",
    ok: true,
    identity: `nycmesh-${nn}`,
    rosVersion: "6.49.18",
    ...extra,
  });
  const devices = [
    dev(527, "10.69.5.27"),
    dev(4666, "10.69.46.66", { kind: "neighbor" }),
    dev(254, "10.69.2.54", { ok: false, identity: undefined, rosVersion: undefined }),
    dev(527, "10.69.5.27"), // listed twice
  ];
  const args = (over: Partial<ReturnType<typeof readFixArgs>> = {}) => ({
    ...readFixArgs({}, 4),
    ...over,
  });

  it("takes every wanted device once, with what the survey saw", () => {
    expect(selectFixTargets(devices, args(), (d) => d.kind === "router")).toEqual([
      { nn: 254, host: "10.69.2.54", identity: "", rosVersion: "" },
      { nn: 527, host: "10.69.5.27", identity: "nycmesh-527", rosVersion: "6.49.18" },
    ]);
  });

  it("narrows by --nn and --host, and adds hosts the inventory doesn't know without an identity", () => {
    expect(selectFixTargets(devices, args({ nns: [4666] })).map((t) => t.host)).toEqual([
      "10.69.46.66",
    ]);
    expect(selectFixTargets(devices, args({ hosts: ["10.69.9.9"] }))).toEqual([
      { nn: null, host: "10.69.9.9", identity: "", rosVersion: "" },
    ]);
  });

  it("won't --apply to everything without --all", () => {
    expect(() => selectFixTargets(devices, args({ apply: true }))).toThrow(
      /--apply without --nn or --host would change every device this tool looks at \(3\)/,
    );
    expect(selectFixTargets(devices, args({ apply: true, all: true }))).toHaveLength(3);
    expect(selectFixTargets(devices, args({ apply: true, nns: [527] }))).toHaveLength(1);
  });
});

describe("confirmAll", () => {
  it("goes ahead only when the number of devices is typed", async () => {
    const questions: string[] = [];
    const ask = (answer: string) => async (q: string) => {
      questions.push(q);
      return answer;
    };
    expect(await confirmAll(42, ask("42\n"))).toBe(true);
    expect(questions[0]).toMatch(/Type 42 to go ahead/);
    expect(await confirmAll(42, ask("y"))).toBe(false);
    expect(await confirmAll(42, ask(""))).toBe(false);
    expect(await confirmAll(42, null)).toBe(false);
  });
});

describe("resultsCsv", () => {
  it("puts the common columns first, the tool's next, the detail last", () => {
    const csv = resultsCsv(
      [
        {
          nn: 527,
          host: "10.69.5.27",
          identity: "nycmesh-527",
          version: "7.22.1",
          outcome: "added",
          detail: 'said "ok", fine',
          ospfBefore: ["a"],
          ospfAfter: ["a"],
          extra: "x",
        },
      ],
      [["extra", (r) => r.extra]],
    );
    expect(csv).toBe(
      'outcome,nn,host,identity,version,ospf_before,ospf_after,extra,detail\nadded,527,10.69.5.27,nycmesh-527,7.22.1,1,1,x,"said ""ok"", fine"\n',
    );
  });
});
