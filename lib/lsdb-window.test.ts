import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import {
  type LsdbSnapshot,
  checkWindow,
  collectLsdbWindow,
  histories,
  loadSnapshots,
  saveWindow,
  stableLsdb,
  summarizeWindow,
  topologyFacts,
  watchLsdb,
} from "./lsdb-window.ts";
import type { Lsdb } from "./ospf.ts";

// exit 1 ── 5 ── 7 ── 6 ── 1, and 1 ── 8. 7 is dual-homed through 5 and 6.
const LINKS: [number, number][] = [
  [1, 5],
  [1, 6],
  [5, 7],
  [6, 7],
  [1, 8],
];

/** An LSDB with these links; `oneWay` lists links only their first end announces. */
function lsdb(links: [number, number][], oneWay: [number, number][] = [], updated = 1): Lsdb {
  const routers: Lsdb["areas"]["0.0.0.0"]["routers"] = {};
  for (const nn of [1, 5, 6, 7, 8]) {
    const id = `10.69.0.${nn}`;
    const peers = [
      ...links.filter(([a, b]) => a === nn || b === nn).map(([a, b]) => (a === nn ? b : a)),
      ...oneWay.filter(([a]) => a === nn).map(([, b]) => b),
    ];
    routers[id] = {
      links: {
        ...(nn === 1 ? { external: [{ id: "0.0.0.0/0", metric: 0 }] } : {}),
        router: peers.map((p) => ({ id: `10.69.0.${p}`, metric: 10 })),
      },
    };
  }
  return { updated, areas: { "0.0.0.0": { routers } } };
}

const withBackup = lsdb(LINKS);
const withoutBackup = lsdb(LINKS.filter(([a, b]) => !(a === 6 && b === 7)));
const halfBackup = lsdb(
  LINKS.filter(([a, b]) => !(a === 6 && b === 7)),
  [[6, 7]],
);

describe("topologyFacts", () => {
  it("pairs both halves of an adjacency", () => {
    const f = topologyFacts(halfBackup);
    expect(f.links.get("p2p 10.69.0.5 10.69.0.7")).toBe("two-way");
    expect(f.links.get("p2p 10.69.0.6 10.69.0.7")).toBe("one-way");
    expect(f.exits).toEqual(new Set(["10.69.0.1"]));
  });

  it("hashes topology, not metrics", () => {
    const heavier = structuredClone(withBackup);
    for (const r of Object.values(heavier.areas["0.0.0.0"].routers))
      for (const l of r.links?.router ?? []) l.metric = 99;
    expect(topologyFacts(heavier).hash).toBe(topologyFacts(withBackup).hash);
    expect(topologyFacts(withoutBackup).hash).not.toBe(topologyFacts(withBackup).hash);
  });
});

describe("histories", () => {
  it("lists only what changed, with its timeline", () => {
    const h = histories([withBackup, halfBackup, withoutBackup, withBackup].map(topologyFacts));
    expect(h).toEqual([
      {
        key: "p2p 10.69.0.6 10.69.0.7",
        states: ["two-way", "one-way", null, "two-way"],
        changes: 3,
      },
    ]);
  });
});

describe("stableLsdb", () => {
  it("keeps only links two-way in every snapshot", () => {
    const stable = stableLsdb([withBackup, halfBackup, withBackup]);
    const f = topologyFacts(stable);
    expect(f.links.has("p2p 10.69.0.6 10.69.0.7")).toBe(false);
    expect(f.links.get("p2p 10.69.0.5 10.69.0.7")).toBe("two-way");
    expect(f.exits.size).toBe(1);
  });

  it("drops an exit that wasn't announcing throughout", () => {
    const noExit = structuredClone(withBackup);
    const exit = noExit.areas["0.0.0.0"].routers["10.69.0.1"];
    if (exit?.links) exit.links.external = [];
    expect(topologyFacts(stableLsdb([withBackup, noExit])).exits.size).toBe(0);
  });
});

describe("collectLsdbWindow", () => {
  /** A fake clock: sleep moves it on. */
  const clock = () => {
    let t = 1_000_000;
    return {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
    };
  };

  it("polls for the window, keeping each change once", async () => {
    const c = clock();
    const served = [withBackup, withBackup, withoutBackup, withoutBackup, withBackup];
    let i = 0;
    const w = await collectLsdbWindow({
      minutes: 2,
      intervalSec: 30,
      fetch: async () => ({ lsdb: served[i++] ?? withBackup, source: "test" }),
      ...c,
    });
    expect(w.polls).toBe(5); // 0, 30, 60, 90, 120 s
    expect(w.snapshots.map((s) => s.lsdb)).toEqual([withBackup, withoutBackup, withBackup]);
    expect(w.snapshots.map((s) => s.at - 1_000_000)).toEqual([0, 60_000, 120_000]);
  });

  it("counts failed polls and carries on", async () => {
    const c = clock();
    let i = 0;
    const w = await collectLsdbWindow({
      minutes: 1,
      intervalSec: 30,
      fetch: async () => {
        i += 1;
        if (i === 2) throw new Error("Unexpected end of JSON input");
        return { lsdb: withBackup, source: "test" };
      },
      ...c,
    });
    expect(w.polls).toBe(3);
    expect(w.failures).toEqual(["Unexpected end of JSON input"]);
    expect(w.snapshots).toHaveLength(1);
  });

  it("stops early on abort, with what it has", async () => {
    const c = clock();
    const stop = new AbortController();
    const w = await collectLsdbWindow({
      minutes: 10,
      intervalSec: 30,
      signal: stop.signal,
      fetch: async () => {
        stop.abort();
        return { lsdb: withBackup, source: "test" };
      },
      ...c,
    });
    expect(w.polls).toBe(1);
    expect(w.snapshots).toHaveLength(1);
  });
});

describe("watchLsdb", () => {
  /** A fake clock whose sleeps only end when the test moves it on a poll. */
  const steppedClock = () => {
    let t = 1_000_000;
    const waiting: (() => void)[] = [];
    return {
      now: () => t,
      sleep: (ms: number, signal?: AbortSignal) =>
        new Promise<void>((resolve) => {
          const done = () => {
            t += ms;
            resolve();
          };
          if (signal?.aborted) return resolve();
          signal?.addEventListener("abort", () => resolve());
          waiting.push(done);
        }),
      /** Ends the current sleep; resolves once the next poll has been made. */
      step: async () => {
        const settle = async () => {
          for (let i = 0; i < 10; i++) await Promise.resolve();
        };
        await settle();
        waiting.shift()?.();
        await settle();
      },
    };
  };

  it("keeps a rolling window, with the state at its start", async () => {
    const c = steppedClock();
    // One poll a minute: backup up, down at minutes 1–2, then up again.
    const served = [withBackup, withoutBackup, withoutBackup, withBackup, withBackup, withBackup];
    let i = 0;
    const watcher = watchLsdb({
      intervalSec: 60,
      keepMinutes: 10,
      fetch: async () => {
        if (i === 4) {
          i += 1;
          throw new Error("Unexpected end of JSON input");
        }
        return { lsdb: served[i++] ?? withBackup, source: "test" };
      },
      now: c.now,
      sleep: c.sleep,
    });
    // The first poll is made straight away; each step ends a sleep, and the next poll is made.
    for (let n = 0; n < 5; n++) await c.step();
    // Polls at minutes 0..5 (4 failed); it's minute 5 now.
    expect(watcher.lastOk()).toBe(1_000_000 + 5 * 60_000);
    const all = watcher.window(60);
    expect(all.from).toBe(1_000_000); // not before it started
    expect(all.polls).toBe(6);
    expect(all.failures).toEqual(["Unexpected end of JSON input"]);
    expect(all.snapshots.map((s) => s.lsdb)).toEqual([withBackup, withoutBackup, withBackup]);
    // The last 1.5 minutes: nothing changed in them, but the snapshot in effect is there.
    const recent = watcher.window(1.5);
    expect(recent.snapshots.map((s) => (s.at - 1_000_000) / 60_000)).toEqual([3]);
    expect(recent.polls).toBe(2);
    await watcher.stop();
  });

  it("forgets what's older than it keeps, but not the state then", async () => {
    const c = steppedClock();
    const served = [withoutBackup, withBackup];
    let i = 0;
    const watcher = watchLsdb({
      intervalSec: 60,
      keepMinutes: 2,
      fetch: async () => ({ lsdb: served[i++] ?? withBackup, source: "test" }),
      now: c.now,
      sleep: c.sleep,
    });
    for (let n = 0; n < 6; n++) await c.step();
    const w = watcher.window(60);
    expect(w.snapshots.map((s) => s.lsdb)).toEqual([withBackup]);
    expect(w.polls).toBe(3); // minutes 4, 5, 6
    await watcher.stop();
  });
});

describe("checkWindow", () => {
  const snap = (l: Lsdb, at = 0): LsdbSnapshot => ({ at, source: "test", lsdb: l });
  const minutes = (n: number) => Array.from({ length: n + 1 }, (_, i) => 1000 + i * 60);

  it("accepts a healthy window", () => {
    const c = checkWindow(
      {
        snapshots: [snap(withBackup), snap(withoutBackup)],
        polls: 31,
        failures: ["x"],
        updated: minutes(15),
      },
      15,
    );
    expect(c.errors).toEqual([]);
    expect(c.snapshots).toHaveLength(2);
    expect(c.warnings).toEqual(["1 of 31 LSDB polls failed and were skipped"]);
  });

  it("refuses a source that mostly failed", () => {
    const c = checkWindow(
      {
        snapshots: [snap(withBackup)],
        polls: 10,
        failures: Array(6).fill("down"),
        updated: minutes(15),
      },
      15,
    );
    expect(c.errors.join()).toMatch(/6 of 10 LSDB polls failed/);
  });

  it("refuses a source that never updated: stuck looks stable", () => {
    const c = checkWindow(
      { snapshots: [snap(withBackup)], polls: 31, failures: [], updated: Array(31).fill(1000) },
      15,
    );
    expect(c.errors.join()).toMatch(/stuck/);
  });

  it("drops a partial snapshot", () => {
    const partial = structuredClone(withBackup);
    for (const id of ["10.69.0.5", "10.69.0.6"]) delete partial.areas["0.0.0.0"].routers[id];
    const c = checkWindow(
      {
        snapshots: [snap(withBackup), snap(partial), snap(withBackup)],
        polls: 31,
        failures: [],
        updated: minutes(15),
      },
      15,
    );
    expect(c.snapshots).toHaveLength(2);
    expect(c.dropped.join()).toMatch(/3 routers, against a median of 5/);
  });
});

describe("saving and loading", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("loads a saved window back in order", () => {
    dir = mkdtempSync(path.join(tmpdir(), "lsdb-window-"));
    const snaps: LsdbSnapshot[] = [
      { at: 2000, source: "api", lsdb: withoutBackup },
      { at: 1000, source: "api", lsdb: withBackup },
    ];
    saveWindow(path.join(dir, "w"), snaps);
    expect(loadSnapshots([path.join(dir, "w")]).map((s) => s.at)).toEqual([1000, 2000]);
  });

  it("reads an LSDB-churn folder, skipping repeats and router reads", () => {
    dir = mkdtempSync(path.join(tmpdir(), "lsdb-churn-"));
    writeFileSync(path.join(dir, "a.json.gz"), gzipSync(JSON.stringify(withBackup)));
    writeFileSync(path.join(dir, "b.json.gz"), gzipSync(JSON.stringify(withoutBackup)));
    const lines = [
      { t: 1, source: "api", file: "a.json.gz" },
      { t: 2, source: "api", file: "a.json.gz" },
      { t: 3, source: "router", file: "r.json.gz" },
      { t: 4, source: "api", error: "boom" },
      { t: 5, source: "api", file: "b.json.gz" },
    ];
    writeFileSync(path.join(dir, "index.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
    const loaded = loadSnapshots([dir]);
    expect(loaded.map((s) => s.at)).toEqual([1, 5]);
    expect(loaded[1]?.lsdb).toEqual(withoutBackup);
  });

  it("reads single LSDB files, and refuses what isn't one", () => {
    dir = mkdtempSync(path.join(tmpdir(), "lsdb-file-"));
    writeFileSync(path.join(dir, "one.json"), JSON.stringify(lsdb(LINKS, [], 1_700_000_000)));
    expect(loadSnapshots([path.join(dir, "one.json")])[0]?.at).toBe(1_700_000_000_000);
    writeFileSync(path.join(dir, "bad.json"), "{}");
    expect(() => loadSnapshots([path.join(dir, "bad.json")])).toThrow(/not an LSDB/);
    expect(readFileSync(path.join(dir, "one.json"), "utf8")).toContain("10.69.0.7");
  });
});

describe("summarizeWindow", () => {
  it("counts what changed and ranks the links", () => {
    const snaps = [withBackup, withoutBackup, withBackup, withBackup].map((l, i) => ({
      at: i * 60_000,
      source: "api",
      lsdb: l,
    }));
    const s = summarizeWindow(snaps);
    expect(s).toMatchObject({ snapshots: 4, topologies: 2, changedLinks: 1, changedRouters: 0 });
    expect(s.topLinks).toEqual([{ key: "p2p 10.69.0.6 10.69.0.7", changes: 2, upShare: 0.75 }]);
  });
});
