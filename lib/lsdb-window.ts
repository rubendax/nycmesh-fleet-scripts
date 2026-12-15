/**
 * The OSPF LSDB over a window of time, not one moment.
 *
 * Links in the mesh come and go by the minute (wireless backups near their signal threshold,
 * 60 GHz in rain): a 1-hour capture on 2026-12-14 saw ~5,500 router-LSA changes beyond the
 * refresh, and a plan made from one snapshot had a problem in ~9% of its automatic waves when
 * judged at another moment. So the planner watches the LSDB for a while and plans on what held
 * up throughout (stableLsdb), and on the worst of every moment it saw.
 *
 * - collectLsdbWindow: polls a source every few seconds for some minutes.
 * - watchLsdb: keeps polling in the background, for the runner to recheck each wave on the
 *   last few minutes (upgrade/wave-recheck.ts).
 * - checkWindow: refuses a window that can't be trusted (mostly failed polls, a source that
 *   never updated), and drops snapshots that are missing much of the mesh.
 * - stableLsdb: only the routers, two-way adjacencies and exits present in every snapshot.
 * - saveWindow / loadSnapshots: the snapshots next to the plan, so it can be made again; and
 *   the LSDB-churn diagnostic's folders (upgrade/lsdb-churn.ts) too.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import type { Lsdb } from "./ospf.ts";

// ── Topology facts ─────────────────────────────────────────────────────────

/** "two-way": both ends list the link. "one-way": only one does (mid-flap, or stale LSA). */
export type LinkState = "two-way" | "one-way";

export interface TopologyFacts {
  routers: Set<string>;
  /** Routers announcing a default route. */
  exits: Set<string>;
  /**
   * Adjacencies: "p2p <a> <b>" (a < b) between two routers, "net <prefix> <router>" for a
   * router on a transit network.
   */
  links: Map<string, LinkState>;
  /** Directed halves: "<r>><t>", "<r>>net:<prefix>", "net:<prefix>><r>". */
  directed: Set<string>;
  /** A hash of everything the planner's reachability reads (not metrics). */
  hash: string;
}

export function topologyFacts(lsdb: Lsdb): TopologyFacts {
  const area = lsdb.areas["0.0.0.0"];
  const routers = new Set(Object.keys(area.routers));
  const exits = new Set<string>();
  const directed = new Set<string>();
  for (const [r, router] of Object.entries(area.routers)) {
    const links = router.links ?? {};
    if ((links.external ?? []).some((e) => e.id === "0.0.0.0/0")) exits.add(r);
    for (const l of links.router ?? []) directed.add(`${r}>${l.id}`);
    for (const l of links.network ?? []) directed.add(`${r}>net:${l.id}`);
  }
  for (const [prefix, net] of Object.entries(area.networks ?? {})) {
    for (const r of net.routers ?? []) directed.add(`net:${prefix}>${r}`);
  }
  const links = new Map<string, LinkState>();
  for (const half of directed) {
    const [from, to] = half.split(">") as [string, string];
    let key: string;
    if (from.startsWith("net:")) key = `net ${from.slice(4)} ${to}`;
    else if (to.startsWith("net:")) key = `net ${to.slice(4)} ${from}`;
    else key = from < to ? `p2p ${from} ${to}` : `p2p ${to} ${from}`;
    links.set(key, directed.has(`${to}>${from}`) ? "two-way" : "one-way");
  }
  const hash = createHash("sha1")
    .update([...routers].sort().join(","))
    .update("|")
    .update([...exits].sort().join(","))
    .update("|")
    .update([...directed].sort().join(","))
    .digest("hex")
    .slice(0, 12);
  return { routers, exits, links, directed, hash };
}

export interface History {
  key: string;
  /** Per snapshot: the state, or null when absent. */
  states: (string | null)[];
  /** State changes between consecutive snapshots. */
  changes: number;
}

/** Everything that wasn't the same in every snapshot: links, routers and exits. */
export function histories(facts: TopologyFacts[]): History[] {
  const keys = new Set<string>();
  for (const f of facts) {
    for (const k of f.links.keys()) keys.add(k);
    for (const r of f.routers) keys.add(`router ${r}`);
    for (const r of f.exits) keys.add(`exit ${r}`);
  }
  const stateOf = (f: TopologyFacts, key: string): string | null => {
    if (key.startsWith("router ")) return f.routers.has(key.slice(7)) ? "up" : null;
    if (key.startsWith("exit ")) return f.exits.has(key.slice(5)) ? "up" : null;
    return f.links.get(key) ?? null;
  };
  const out: History[] = [];
  for (const key of keys) {
    const states = facts.map((f) => stateOf(f, key));
    let changes = 0;
    for (let i = 1; i < states.length; i += 1) if (states[i] !== states[i - 1]) changes += 1;
    if (changes > 0 || states.some((s) => s !== states[0])) out.push({ key, states, changes });
  }
  return out.sort((a, b) => b.changes - a.changes || a.key.localeCompare(b.key));
}

/**
 * The LSDB with only what was up in every snapshot: routers present throughout, adjacencies
 * two-way throughout, default routes announced throughout. The worst case a plan could make
 * from these snapshots (fewer paths, fewer exits, so bigger outages). Built on the last one.
 */
export function stableLsdb(snapshots: Lsdb[]): Lsdb {
  if (snapshots.length === 0) throw new Error("stableLsdb: no snapshots");
  const facts = snapshots.map(topologyFacts);
  const last = snapshots[snapshots.length - 1] as Lsdb;
  const always = (pred: (f: TopologyFacts) => boolean) => facts.every(pred);
  const twoWay = (key: string) => always((f) => f.links.get(key) === "two-way");
  const area = last.areas["0.0.0.0"];
  const routers: Lsdb["areas"]["0.0.0.0"]["routers"] = {};
  for (const [r, router] of Object.entries(area.routers)) {
    if (!always((f) => f.routers.has(r))) continue;
    const links = router.links ?? {};
    const exitThroughout = always((f) => f.exits.has(r));
    routers[r] = {
      links: {
        router: (links.router ?? []).filter(
          (l) => twoWay(r < l.id ? `p2p ${r} ${l.id}` : `p2p ${l.id} ${r}`) && l.id in area.routers,
        ),
        network: (links.network ?? []).filter((l) => twoWay(`net ${l.id} ${r}`)),
        stubnet: links.stubnet ?? [],
        external: (links.external ?? []).filter((e) => e.id !== "0.0.0.0/0" || exitThroughout),
      },
    };
  }
  const networks: NonNullable<Lsdb["areas"]["0.0.0.0"]["networks"]> = {};
  for (const [prefix, net] of Object.entries(area.networks ?? {})) {
    networks[prefix] = {
      ...net,
      routers: (net.routers ?? []).filter((r) => r in routers && twoWay(`net ${prefix} ${r}`)),
    };
  }
  return { updated: last.updated, areas: { "0.0.0.0": { routers, networks } } };
}

// ── Collecting a window ────────────────────────────────────────────────────

export interface LsdbSnapshot {
  /** When it was fetched (ms since the epoch). */
  at: number;
  /** Where it came from ("OSPF API …", "router …", or a file). */
  source: string;
  lsdb: Lsdb;
}

export interface CollectedWindow {
  /** In time order; a snapshot identical to the one before it isn't repeated. */
  snapshots: LsdbSnapshot[];
  /** Polls made, and why each failed one failed. */
  polls: number;
  failures: string[];
  /** The LSDB's own `updated` (s) of every successful poll, repeats included. */
  updated: number[];
  /** ms since the epoch. */
  from: number;
  to: number;
}

export interface CollectWindowOptions {
  minutes: number;
  intervalSec: number;
  fetch: (signal?: AbortSignal) => Promise<{ lsdb: Lsdb; source: string }>;
  signal?: AbortSignal;
  /** After every poll. */
  onPoll?: (progress: {
    polls: number;
    failures: number;
    snapshots: number;
    leftMs: number;
  }) => void;
  /** Injected for tests. */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Content without `updated`, so an unchanged LSDB re-served later counts as the same. */
function contentKey(lsdb: Lsdb): string {
  return createHash("sha1").update(JSON.stringify(lsdb.areas)).digest("hex");
}

const realSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });

/** Poll every `intervalSec` for `minutes`, from now. Stops early (with what it has) on abort. */
export async function collectLsdbWindow(o: CollectWindowOptions): Promise<CollectedWindow> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? realSleep;
  const from = now();
  const until = from + o.minutes * 60_000;
  const window: CollectedWindow = {
    snapshots: [],
    polls: 0,
    failures: [],
    updated: [],
    from,
    to: from,
  };
  let lastKey = "";
  for (;;) {
    if (o.signal?.aborted) break;
    const at = now();
    window.polls += 1;
    try {
      const { lsdb, source } = await o.fetch(o.signal);
      window.updated.push(lsdb.updated ?? Math.floor(at / 1000));
      const key = contentKey(lsdb);
      if (key !== lastKey) window.snapshots.push({ at, source, lsdb });
      lastKey = key;
    } catch (error) {
      if (o.signal?.aborted) break;
      window.failures.push(
        String(error instanceof Error ? error.message : error).split("\n")[0] as string,
      );
    }
    window.to = now();
    const left = until - now();
    o.onPoll?.({
      polls: window.polls,
      failures: window.failures.length,
      snapshots: window.snapshots.length,
      leftMs: Math.max(0, left),
    });
    if (left <= 0) break;
    await sleep(Math.min(o.intervalSec * 1000, left), o.signal);
  }
  return window;
}

// ── Watching in the background ─────────────────────────────────────────────

export interface LsdbWatcher {
  /**
   * What it saw in the last `minutes` (or since it started, if that's less), for checkWindow:
   * the snapshot in effect when that began included (a repeat isn't kept, so the state at the
   * start can be an older snapshot).
   */
  window(minutes: number): CollectedWindow;
  /** When it started (ms since the epoch). */
  readonly since: number;
  /** When the newest poll that worked was made (ms since the epoch); null before one has. */
  lastOk(): number | null;
  /** Stops polling (an LSDB fetch in progress is aborted). */
  stop(): Promise<void>;
}

export interface WatchOptions {
  intervalSec: number;
  /** How far back to keep what it saw. */
  keepMinutes: number;
  fetch: (signal?: AbortSignal) => Promise<{ lsdb: Lsdb; source: string }>;
  /** Injected for tests. */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Polls every `intervalSec` until stopped, keeping the last `keepMinutes` (see LsdbWatcher). */
export function watchLsdb(o: WatchOptions): LsdbWatcher {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? realSleep;
  const stop = new AbortController();
  const since = now();
  const snapshots: LsdbSnapshot[] = [];
  const polls: { at: number; updated?: number; error?: string }[] = [];
  let lastKey = "";
  let lastOk: number | null = null;
  const prune = () => {
    const cutoff = now() - o.keepMinutes * 60_000;
    while (polls.length && (polls[0] as { at: number }).at < cutoff) polls.shift();
    // Keep the newest snapshot from before the cutoff: it's the state when the window begins.
    while (snapshots.length > 1 && (snapshots[1] as LsdbSnapshot).at <= cutoff) snapshots.shift();
  };
  const loop = (async () => {
    while (!stop.signal.aborted) {
      const at = now();
      try {
        const { lsdb, source } = await o.fetch(stop.signal);
        if (stop.signal.aborted) break;
        polls.push({ at, updated: lsdb.updated ?? Math.floor(at / 1000) });
        lastOk = at;
        const key = contentKey(lsdb);
        if (key !== lastKey) snapshots.push({ at, source, lsdb });
        lastKey = key;
      } catch (error) {
        if (stop.signal.aborted) break;
        polls.push({
          at,
          error: String(error instanceof Error ? error.message : error).split("\n")[0] as string,
        });
      }
      prune();
      await sleep(o.intervalSec * 1000, stop.signal);
    }
  })();
  return {
    since,
    lastOk: () => lastOk,
    window(minutes) {
      const to = now();
      const from = Math.max(since, to - minutes * 60_000);
      const inside = polls.filter((p) => p.at >= from);
      let first = 0;
      for (const [i, s] of snapshots.entries()) if (s.at <= from) first = i;
      return {
        snapshots: snapshots.slice(first),
        polls: inside.length,
        failures: inside.flatMap((p) => (p.error === undefined ? [] : [p.error])),
        updated: inside.flatMap((p) => (p.updated === undefined ? [] : [p.updated])),
        from,
        to,
      };
    },
    async stop() {
      stop.abort();
      await loop;
    },
  };
}

export interface WindowCheck {
  /** The snapshots to plan on. */
  snapshots: LsdbSnapshot[];
  /** Snapshots left out, and why. */
  dropped: string[];
  /** Anything that makes the window unusable: plan nothing. */
  errors: string[];
  warnings: string[];
}

/** A snapshot with fewer routers than this share of the median is a partial LSDB. */
const PARTIAL_SHARE = 0.95;

/**
 * Whether a window can be planned on. A source that failed most polls, or never updated
 * (a stuck API serves the same LSDB for ever, which would look perfectly stable), is refused.
 * A snapshot missing much of the mesh (a truncated or half-built LSDB) is dropped: in the
 * stable LSDB it would take every router it lacks out of the plan.
 */
export function checkWindow(
  window: Pick<CollectedWindow, "snapshots" | "polls" | "failures" | "updated">,
  minutes: number,
): WindowCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  const dropped: string[] = [];
  if (window.failures.length * 2 > window.polls) {
    errors.push(
      `${window.failures.length} of ${window.polls} LSDB polls failed (last: ${window.failures.at(-1)})`,
    );
  } else if (window.failures.length > 0) {
    warnings.push(
      `${window.failures.length} of ${window.polls} LSDB polls failed and were skipped`,
    );
  }
  const counts = window.snapshots.map((s) => Object.keys(s.lsdb.areas["0.0.0.0"].routers).length);
  const median = [...counts].sort((a, b) => a - b)[Math.floor(counts.length / 2)] ?? 0;
  const snapshots = window.snapshots.filter((s, i) => {
    const count = counts[i] as number;
    if (count >= median * PARTIAL_SHARE) return true;
    dropped.push(
      `${new Date(s.at).toISOString()}: ${count} routers, against a median of ${median} (partial LSDB)`,
    );
    return false;
  });
  if (snapshots.length === 0) errors.push("no usable LSDB snapshot");
  if (minutes > 0 && window.updated.length > 0) {
    const spanMin = (Math.max(...window.updated) - Math.min(...window.updated)) / 60;
    if (spanMin < minutes / 2) {
      errors.push(
        `the LSDB only changed its timestamp over ${spanMin.toFixed(1)} of the ${minutes} minutes watched: is the source stuck? A stuck LSDB looks perfectly stable`,
      );
    }
  }
  return { snapshots, dropped, errors, warnings };
}

// ── Saving and loading ─────────────────────────────────────────────────────

interface WindowIndexEntry {
  at: number;
  source: string;
  file: string;
}

/** The snapshots, one gzipped file each, and window.json listing them in order. */
export function saveWindow(dir: string, snapshots: LsdbSnapshot[]): void {
  mkdirSync(dir, { recursive: true });
  const index: WindowIndexEntry[] = snapshots.map((s, i) => {
    const file = `${String(i + 1).padStart(3, "0")}.json.gz`;
    writeFileSync(path.join(dir, file), gzipSync(JSON.stringify(s.lsdb)));
    return { at: s.at, source: s.source, file };
  });
  writeFileSync(path.join(dir, "window.json"), `${JSON.stringify(index, null, 2)}\n`);
}

const readJson = (file: string): unknown =>
  JSON.parse(
    file.endsWith(".gz") ? gunzipSync(readFileSync(file)).toString() : readFileSync(file, "utf8"),
  );

/**
 * Snapshots from files, in time order: a saved window (its folder, with window.json), an
 * LSDB-churn diagnostic folder (index.jsonl), or single LSDB files (.json, .json.gz).
 */
export function loadSnapshots(paths: string[]): LsdbSnapshot[] {
  const out: LsdbSnapshot[] = [];
  for (const p of paths) {
    if (!existsSync(p)) throw new Error(`--lsdb ${p}: not found`);
    if (statSync(p).isDirectory()) {
      if (existsSync(path.join(p, "window.json"))) {
        const index = readJson(path.join(p, "window.json")) as WindowIndexEntry[];
        for (const e of index) {
          out.push({ at: e.at, source: e.source, lsdb: readJson(path.join(p, e.file)) as Lsdb });
        }
      } else if (existsSync(path.join(p, "index.jsonl"))) {
        // The LSDB-churn diagnostic: API polls, each naming its content file.
        let last = "";
        for (const line of readFileSync(path.join(p, "index.jsonl"), "utf8").split("\n")) {
          if (!line.trim()) continue;
          const entry = JSON.parse(line) as { t: number; source: string; file?: string };
          if (entry.source !== "api" || !entry.file || entry.file === last) continue;
          last = entry.file;
          out.push({
            at: entry.t,
            source: `${path.basename(p)} (OSPF API)`,
            lsdb: readJson(path.join(p, entry.file)) as Lsdb,
          });
        }
      } else {
        const files = readdirSync(p).filter((f) => /\.json(\.gz)?$/.test(f));
        throw new Error(
          `--lsdb ${p}: a folder needs window.json (a saved planning window) or index.jsonl (an LSDB-churn folder)${files.length ? `; pass its files instead (${files.length} .json)` : ""}`,
        );
      }
    } else {
      const lsdb = readJson(p) as Lsdb;
      const at = lsdb.updated ? lsdb.updated * 1000 : statSync(p).mtimeMs;
      out.push({ at, source: p, lsdb });
    }
  }
  for (const s of out) {
    if (!s.lsdb?.areas?.["0.0.0.0"]?.routers) throw new Error(`${s.source}: not an LSDB`);
  }
  return out.sort((a, b) => a.at - b.at);
}

// ── Summary for the plan ───────────────────────────────────────────────────

export interface WindowSummary {
  /** ISO times of the first and last snapshot. */
  from: string;
  to: string;
  /** Distinct snapshots planned on, and distinct topologies among them. */
  snapshots: number;
  topologies: number;
  sources: string[];
  /** Adjacencies, routers and exits that weren't the same throughout. */
  changedLinks: number;
  changedRouters: number;
  changedExits: number;
  /** The links that changed most: "p2p <a> <b>" or "net <prefix> <router>". */
  topLinks: { key: string; changes: number; upShare: number }[];
}

export function summarizeWindow(snapshots: LsdbSnapshot[], top = 30): WindowSummary {
  const facts = snapshots.map((s) => topologyFacts(s.lsdb));
  const hist = histories(facts);
  const links = hist.filter((h) => h.key.startsWith("p2p ") || h.key.startsWith("net "));
  return {
    from: new Date(snapshots[0]?.at ?? 0).toISOString(),
    to: new Date(snapshots.at(-1)?.at ?? 0).toISOString(),
    snapshots: snapshots.length,
    topologies: new Set(facts.map((f) => f.hash)).size,
    sources: [...new Set(snapshots.map((s) => s.source))],
    changedLinks: links.length,
    changedRouters: hist.filter((h) => h.key.startsWith("router ")).length,
    changedExits: hist.filter((h) => h.key.startsWith("exit ")).length,
    topLinks: links.slice(0, top).map((h) => ({
      key: h.key,
      changes: h.changes,
      upShare: h.states.filter((s) => s === "two-way").length / h.states.length,
    })),
  };
}
