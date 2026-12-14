/**
 * Diagnostic: how much the OSPF LSDB changes from minute to minute, and what that does to an
 * upgrade plan. Read-only: it fetches the LSDB, optionally prints one router's LSAs over SSH
 * (the same read-only print the LSDB fallback uses), and runs the planner on saved snapshots.
 * It changes nothing on any device.
 *
 * The planner reads the LSDB once and the runner reuses that plan for days. This measures
 * whether that's safe:
 *
 * 1. collect: polls the OSPF API's linkdb every --interval seconds for --minutes. With
 *    --router HOST, also reads that router's LSAs (with their sequence numbers) every
 *    --router-interval seconds, which counts re-originations between polls too, and shows how
 *    far the API lags the mesh.
 * 2. analyze: which adjacencies, routers and exits come and go; how often; one-way
 *    adjacencies (a half-up link the planner would count as a path); API lag. With
 *    --plan-each (on by default after collect) it runs the real planner on up to --max-plans
 *    distinct topologies, plus a "stable" LSDB (only links that were up in every snapshot), and
 *    checks every plan's automatic waves against every snapshot's outages: is a plan made at
 *    one moment still safe at another?
 *
 * Usage (from the repo root, with .env as for the planner):
 *   pnpm diag:lsdb-churn collect                          # 60 min, every 30 s, then analyze
 *   pnpm diag:lsdb-churn collect --router 10.69.X.Y      # also count LSA re-originations
 *   pnpm diag:lsdb-churn analyze data/lsdb-churn-<stamp> [-- planner flags, e.g. --no-uisp]
 *
 * Results go to data/lsdb-churn-<stamp>/; send back report.md. Plans it makes are kept two
 * levels down (plans/<label>/) so the runner never mistakes one for the newest plan.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";

import { FLEET_DATA_DIR, REPO_ROOT } from "../lib/data-dir.ts";
import { formatStamp, writeFileAtomic } from "../lib/files.ts";
import { MIN_ROUTERS, parseLsaDetail } from "../lib/lsdb.ts";
import {
  DEFAULT_OSPF_API_PREFIX,
  type Lsdb,
  attributeUnnumberedRouters,
  buildTopology,
  fetchLsdb,
  lsdbFromRouterOsLsas,
} from "../lib/ospf.ts";
import { parseKeyValuePrint } from "../lib/routeros/parse.ts";
import { openReadOnlySession } from "../lib/routeros/readonly-ssh.ts";
import { resolvePlan } from "./plan.ts";
import type { VersionPolicy } from "./versions.ts";
import type { UpgradePlan } from "./wave-planner.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** OSPF's LSRefreshTime: an unchanged LSA is re-originated this often. */
const LSA_REFRESH_SEC = 1800;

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
    let reverse: string;
    if (from.startsWith("net:")) {
      key = `net ${from.slice(4)} ${to}`;
      reverse = `${to}>${from}`;
    } else if (to.startsWith("net:")) {
      key = `net ${to.slice(4)} ${from}`;
      reverse = `${to}>${from}`;
    } else {
      key = from < to ? `p2p ${from} ${to}` : `p2p ${to} ${from}`;
      reverse = `${to}>${from}`;
    }
    links.set(key, directed.has(reverse) ? "two-way" : "one-way");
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

// ── LSA sequence numbers (router reads) ────────────────────────────────────

export interface RouterRead {
  /** ms since the epoch. */
  t: number;
  records: Record<string, string>[];
}

export interface SeqChurn {
  spanSec: number;
  /** The LSA print had no sequence-number field we recognise. */
  noSeqField: boolean;
  byType: Record<string, { lsas: number; raw: number; excess: number }>;
  /** LSAs (per originator) re-originated more often than the refresh explains. */
  top: { originator: string; raw: number; excess: number }[];
  appeared: number;
  disappeared: number;
  /** Sequence went backwards (flushed and started over). */
  resets: number;
}

const SEQ_KEY = /^(seq|sequence|sequence-number|seq-num)$/i;

function seqOf(record: Record<string, string>): number | null {
  const key = Object.keys(record).find((k) => SEQ_KEY.test(k));
  if (!key) return null;
  const raw = record[key] as string;
  const n = /^0x/i.test(raw) ? Number.parseInt(raw, 16) : Number(raw);
  return Number.isFinite(n) ? n : null;
}

const lsaKey = (r: Record<string, string>) =>
  `${r.type ?? "?"}|${r.originator ?? "?"}|${r.id ?? "?"}|${r.area ?? ""}`;

/**
 * Re-originations between the first and last read of the same router. An LSA's sequence
 * number goes up by one each time its originator re-issues it: on any change, and every 30
 * min regardless. `raw` counts all; `excess` takes off the refreshes the span allows.
 */
export function seqChurn(reads: RouterRead[]): SeqChurn | null {
  if (reads.length < 2) return null;
  const first = reads[0] as RouterRead;
  const last = reads[reads.length - 1] as RouterRead;
  const spanSec = (last.t - first.t) / 1000;
  const allowance = Math.floor(spanSec / LSA_REFRESH_SEC) + 1;
  const before = new Map(first.records.map((r) => [lsaKey(r), r]));
  const after = new Map(last.records.map((r) => [lsaKey(r), r]));
  const result: SeqChurn = {
    spanSec,
    noSeqField: !first.records.some((r) => seqOf(r) !== null),
    byType: {},
    top: [],
    appeared: [...after.keys()].filter((k) => !before.has(k)).length,
    disappeared: [...before.keys()].filter((k) => !after.has(k)).length,
    resets: 0,
  };
  const byOriginator = new Map<string, { raw: number; excess: number }>();
  for (const [key, a] of before) {
    const b = after.get(key);
    if (!b) continue;
    const s1 = seqOf(a);
    const s2 = seqOf(b);
    if (s1 === null || s2 === null) continue;
    const type = a.type ?? "?";
    const t = result.byType[type] ?? { lsas: 0, raw: 0, excess: 0 };
    result.byType[type] = t;
    t.lsas += 1;
    if (s2 < s1) {
      result.resets += 1;
      continue;
    }
    const raw = s2 - s1;
    const excess = Math.max(0, raw - allowance);
    t.raw += raw;
    t.excess += excess;
    const o = byOriginator.get(a.originator ?? "?") ?? { raw: 0, excess: 0 };
    o.raw += raw;
    o.excess += excess;
    byOriginator.set(a.originator ?? "?", o);
  }
  result.top = [...byOriginator]
    .map(([originator, v]) => ({ originator, ...v }))
    .filter((o) => o.excess > 0)
    .sort((a, b) => b.excess - a.excess)
    .slice(0, 40);
  return result;
}

// ── Plans against each other ──────────────────────────────────────────────

interface DeviceView {
  host: string;
  nn: number | null;
  phase: string;
  reason: string;
  installs: number;
  nns: number[];
}

export function planView(plan: UpgradePlan): Map<string, DeviceView> {
  return new Map(
    plan.devices.map((d) => [
      d.host,
      {
        host: d.host,
        nn: d.nn,
        phase: d.phase,
        reason: d.reason,
        installs: d.outageInstallsWorstCase ?? d.outageInstalls,
        nns: d.outageNnsWorstCase ?? d.outageNns,
      },
    ]),
  );
}

export interface WaveIssue {
  wave: number;
  problems: string[];
}

const label = (d: { host: string; nn: number | null }) => `NN${d.nn ?? "?"} ${d.host}`;

/**
 * `plan`'s canary and automatic waves, judged by `other`'s outages (another moment's LSDB):
 * would a member have been attended, or lost its route, are the wave's installs over the cap,
 * and do two members' outages now overlap when they didn't in `plan`? Overlap is by NN, an
 * approximation of the planner's router-level check, so only new overlaps count.
 */
export function checkWavesUnder(plan: UpgradePlan, other: UpgradePlan): WaveIssue[] {
  const own = planView(plan);
  const then = planView(other);
  const issues: WaveIssue[] = [];
  for (const wave of plan.waves) {
    if (wave.phase === "attended") continue;
    const problems: string[] = [];
    const members = wave.hosts
      .map((h) => ({ mine: own.get(h), theirs: then.get(h) }))
      .filter((m): m is { mine: DeviceView; theirs: DeviceView } => !!m.mine && !!m.theirs)
      .filter((m) => m.theirs.phase !== "skip");
    for (const { theirs } of members) {
      if (theirs.phase === "attended") {
        problems.push(`${label(theirs)} would be attended: ${theirs.reason}`);
      } else if (theirs.phase === "manual" && /route/.test(theirs.reason)) {
        problems.push(`${label(theirs)}: ${theirs.reason}`);
      }
    }
    const installs = members.reduce((sum, m) => sum + m.theirs.installs, 0);
    if (installs > plan.options.maxInstallsPerWave) {
      problems.push(`${installs} installs at risk (cap ${plan.options.maxInstallsPerWave})`);
    }
    const overlap = (a: number[], b: number[]) => a.filter((n) => b.includes(n));
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        const a = members[i] as { mine: DeviceView; theirs: DeviceView };
        const b = members[j] as { mine: DeviceView; theirs: DeviceView };
        const now = overlap(a.theirs.nns, b.theirs.nns);
        if (now.length > 0 && overlap(a.mine.nns, b.mine.nns).length === 0) {
          problems.push(
            `${label(a.theirs)} and ${label(b.theirs)} outages overlap (NN ${now.slice(0, 5).join(", ")})`,
          );
        }
      }
    }
    if (problems.length) issues.push({ wave: wave.index, problems });
  }
  return issues;
}

// ── Files ──────────────────────────────────────────────────────────────────

interface IndexLine {
  /** ms since the epoch. */
  t: number;
  source: "api" | "router";
  ms: number;
  /** The LSDB's own `updated` (s), API only. */
  updated?: number | null;
  /** Content file under api/ or router/. */
  file?: string;
  routers?: number;
  /** Router reads: LSAs the parser found in the raw print. */
  lsas?: number;
  error?: string;
}

/** A router read as saved: the raw print, parsed again at analysis (so a parser fix applies). */
interface SavedRouterRead {
  t: number;
  host: string;
  version: string;
  raw: string;
}

const writeGz = (file: string, value: unknown) =>
  writeFileSync(file, gzipSync(JSON.stringify(value)));
const readGz = <T>(file: string): T => JSON.parse(gunzipSync(readFileSync(file)).toString()) as T;

function readIndex(dir: string): IndexLine[] {
  const file = path.join(dir, "index.jsonl");
  if (!existsSync(file)) throw new Error(`${file} not found: is ${dir} a collect folder?`);
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as IndexLine);
}

// ── Collect ────────────────────────────────────────────────────────────────

interface CollectOptions {
  dir: string;
  minutes: number;
  intervalSec: number;
  router: string | null;
  routerIntervalSec: number;
  apiPrefix: string;
}

async function collect(o: CollectOptions): Promise<void> {
  mkdirSync(path.join(o.dir, "api"), { recursive: true });
  if (o.router) mkdirSync(path.join(o.dir, "router"), { recursive: true });
  const index = path.join(o.dir, "index.jsonl");
  const log = (line: IndexLine) => appendFileSync(index, `${JSON.stringify(line)}\n`);
  const stop = new AbortController();
  let interrupts = 0;
  process.on("SIGINT", () => {
    interrupts += 1;
    if (interrupts > 1) process.exit(130);
    console.log("\nStopping collection (Ctrl-C again to quit without analyzing)...");
    stop.abort();
  });
  const until = Date.now() + o.minutes * 60_000;
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (stop.signal.aborted) return resolve();
      const timer = setTimeout(resolve, ms);
      stop.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  const loop = async (intervalSec: number, poll: () => Promise<void>) => {
    while (!stop.signal.aborted && Date.now() < until) {
      const started = Date.now();
      await poll();
      await sleep(Math.max(0, intervalSec * 1000 - (Date.now() - started)));
    }
  };

  const url = `${o.apiPrefix}linkdb`;
  let apiPolls = 0;
  let apiChanges = 0;
  let lastHash = "";
  const pollApi = async () => {
    const t = Date.now();
    try {
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(60_000)]);
      const lsdb = await fetchLsdb(url, { attempts: 1, signal });
      const ms = Date.now() - t;
      const { updated, ...rest } = lsdb;
      const content = createHash("sha1").update(JSON.stringify(rest)).digest("hex").slice(0, 16);
      const file = `api/${content}.json.gz`;
      if (!existsSync(path.join(o.dir, file))) writeGz(path.join(o.dir, file), lsdb);
      const routers = Object.keys(lsdb.areas["0.0.0.0"].routers).length;
      log({ t, source: "api", ms, updated: updated ?? null, file, routers });
      apiPolls += 1;
      if (content !== lastHash) apiChanges += 1;
      lastHash = content;
    } catch (error) {
      if (stop.signal.aborted) return;
      log({ t, source: "api", ms: Date.now() - t, error: String(error) });
    }
  };

  let routerReads = 0;
  let routerFailure: string | null = null;
  const pollRouter = async () => {
    const t = Date.now();
    try {
      const username = process.env.MIKROTIK_SSH_USER;
      const password = process.env.MIKROTIK_SSH_PASSWORD;
      if (!username || !password) throw new Error("MIKROTIK_SSH_USER / _PASSWORD not set");
      // Only to a router whose host key the survey recorded: no credentials to a stranger.
      // The same two read-only prints as lib/lsdb.ts's readRouterLsas, but the raw output is
      // kept: the parser hasn't been checked against every RouterOS version.
      const host = o.router as string;
      const session = await openReadOnlySession(host, { username, password }, 15, {
        policy: "require",
      });
      let saved: SavedRouterRead;
      try {
        const version = parseKeyValuePrint(await session.run("resource", 30)).version ?? "";
        const v7 = Number.parseInt(version, 10) >= 7;
        const raw = await session.run(v7 ? "ospfLsaV7" : "ospfLsaV6", 90);
        saved = { t, host, version, raw };
      } finally {
        session.close();
      }
      const file = `router/${formatStamp(new Date(t))}.json.gz`;
      writeGz(path.join(o.dir, file), saved);
      const lsas = parseLsaDetail(saved.raw).length;
      log({ t, source: "router", ms: Date.now() - t, file, lsas });
      if (routerReads === 0) {
        console.log(
          lsas > 0
            ? `  first router read: RouterOS ${saved.version}, ${lsas} LSAs parsed`
            : `  first router read: RouterOS ${saved.version}, but the parser found no LSAs. The raw output is saved; carrying on (send report.md: it includes a sample)`,
        );
      }
      routerReads += 1;
    } catch (error) {
      log({ t, source: "router", ms: Date.now() - t, error: String(error) });
      if (routerReads === 0) {
        // The first read failed: stop now rather than collect an hour without it.
        routerFailure = String(error).split("\n")[0] as string;
        stop.abort();
      }
    }
  };

  const status = setInterval(() => {
    const left = Math.max(0, Math.round((until - Date.now()) / 60_000));
    console.log(
      `  ${new Date().toLocaleTimeString()}  API polls ${apiPolls} (${apiChanges} changed)${o.router ? `, router reads ${routerReads}` : ""}; ${left} min left`,
    );
  }, 60_000);
  console.log(
    `Collecting for ${o.minutes} min: ${url} every ${o.intervalSec} s${o.router ? `, LSAs from ${o.router} every ${o.routerIntervalSec} s` : ""}. Ctrl-C stops early and analyzes what's there.\nWriting to ${o.dir}`,
  );
  await Promise.all([
    loop(o.intervalSec, pollApi),
    o.router ? loop(o.routerIntervalSec, pollRouter) : Promise.resolve(),
  ]);
  clearInterval(status);
  if (routerFailure) {
    throw new Error(
      `the first read of ${o.router} failed, so collection stopped: ${routerFailure}\nFix it and run again, or leave out --router.`,
    );
  }
  console.log(
    `Collected ${apiPolls} API polls (${apiChanges} changed), ${routerReads} router reads.`,
  );
}

// ── Analyze ────────────────────────────────────────────────────────────────

interface AnalyzeOptions {
  dir: string;
  planEach: boolean;
  maxPlans: number;
  referencePlan: string | undefined;
  /** Plan as if every device were vulnerable (WHOLE_FLEET_POLICY), to see the whole fleet's waves. */
  wholeFleet: boolean;
  plannerArgs: string[];
}

const pct = (values: number[], p: number) => {
  if (!values.length) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] as number;
};
const fmt = (n: number, digits = 0) => (Number.isFinite(n) ? n.toFixed(digits) : "–");
const hhmmss = (t: number) => new Date(t).toLocaleTimeString("en-GB", { hour12: false });

function runPlanner(lsdbFile: string, outDir: string, extra: string[]): string {
  mkdirSync(outDir, { recursive: true });
  const logFile = path.join(outDir, "planner.log");
  const fd = openSync(logFile, "w");
  try {
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--disable-warning=ExperimentalWarning",
        path.join(HERE, "wave-planner.ts"),
        "--lsdb",
        lsdbFile,
        "--output-dir",
        outDir,
        ...extra,
      ],
      { cwd: REPO_ROOT, stdio: ["ignore", fd, fd], timeout: 15 * 60_000 },
    );
    if (result.status !== 0) {
      throw new Error(`planner exited ${result.status ?? result.signal}; see ${logFile}`);
    }
  } finally {
    closeSync(fd);
  }
  const plan = readdirSync(outDir).find((f) => /^upgrade-plan-.*\.json$/.test(f));
  if (!plan) throw new Error(`planner wrote no plan; see ${logFile}`);
  return path.join(outDir, plan);
}

async function analyze(o: AnalyzeOptions): Promise<string> {
  const index = readIndex(o.dir);
  const md: string[] = [];
  const out = (line = "") => md.push(line);
  const apiLines = index.filter((l) => l.source === "api");
  const apiOk = apiLines.filter((l) => l.file);
  const apiErr = apiLines.filter((l) => l.error);
  if (apiOk.length < 2) throw new Error(`only ${apiOk.length} good API snapshots in ${o.dir}`);

  // Snapshots in time order (a file may repeat: unchanged content).
  const cache = new Map<string, { lsdb: Lsdb; facts: TopologyFacts }>();
  const load = (file: string) => {
    let entry = cache.get(file);
    if (!entry) {
      const lsdb = readGz<Lsdb>(path.join(o.dir, file));
      entry = { lsdb, facts: topologyFacts(lsdb) };
      cache.set(file, entry);
    }
    return entry;
  };
  const snaps = apiOk.map((l) => ({ line: l, ...load(l.file as string) }));
  const first = snaps[0] as (typeof snaps)[number];
  const last = snaps[snaps.length - 1] as (typeof snaps)[number];
  const spanH = (last.line.t - first.line.t) / 3_600_000;

  // Labels: router ID → NN, from the last snapshot.
  const topo = buildTopology(last.lsdb);
  attributeUnnumberedRouters(topo);
  const nnOf = (id: string) => {
    const r = topo.routers.get(id);
    return r?.nn != null ? `NN${r.nn}${r.nnInferred ? "?" : ""} (${id})` : id;
  };
  const describeKey = (key: string) => {
    const [kind, a, b] = key.split(" ") as [string, string, string?];
    if (kind === "p2p") return `${nnOf(a)} ↔ ${nnOf(b as string)}`;
    if (kind === "net") return `${nnOf(b as string)} on ${a}`;
    return `${kind} ${nnOf(a)}`;
  };

  out("# LSDB churn diagnostic");
  out();
  out(`- Folder: \`${path.basename(o.dir)}\``);
  out(
    `- Window: ${new Date(first.line.t).toISOString()} → ${new Date(last.line.t).toISOString()} (${fmt(spanH * 60, 1)} min)`,
  );
  out();
  out("## 1. The API as a source");
  out();
  const ms = apiOk.map((l) => l.ms);
  const lags = apiOk
    .filter((l) => l.updated)
    .map((l) => l.t / 1000 - (l.updated as number))
    .filter(Number.isFinite);
  const distinctUpdated = new Set(apiOk.map((l) => l.updated)).size;
  const distinctContent = new Set(apiOk.map((l) => l.file)).size;
  const distinctTopo = new Set(snaps.map((s) => s.facts.hash)).size;
  const routerCounts = snaps.map((s) => s.facts.routers.size);
  out("| | |");
  out("|---|---|");
  out(`| Polls OK / failed | ${apiOk.length} / ${apiErr.length} |`);
  out(
    `| Fetch time p50 / p95 / max | ${fmt(pct(ms, 50))} / ${fmt(pct(ms, 95))} / ${fmt(Math.max(...ms))} ms |`,
  );
  out(
    `| Age of \`updated\` at fetch p50 / p95 / max | ${fmt(pct(lags, 50))} / ${fmt(pct(lags, 95))} / ${fmt(Math.max(...lags))} s |`,
  );
  out(`| Distinct \`updated\` values | ${distinctUpdated} |`);
  out(`| Distinct contents / distinct topologies | ${distinctContent} / ${distinctTopo} |`);
  out(`| Routers min / max | ${Math.min(...routerCounts)} / ${Math.max(...routerCounts)} |`);
  out(
    `| Snapshots under ${MIN_ROUTERS} routers (broken) | ${routerCounts.filter((c) => c < MIN_ROUTERS).length} |`,
  );
  if (apiErr.length) {
    out();
    out("Failures:");
    for (const e of apiErr.slice(0, 10)) out(`- ${hhmmss(e.t)}: ${e.error?.split("\n")[0]}`);
  }

  // ── Churn ──
  out();
  out("## 2. What changes between snapshots");
  out();
  const facts = snaps.map((s) => s.facts);
  const hist = histories(facts);
  const linkHist = hist.filter((h) => h.key.startsWith("p2p ") || h.key.startsWith("net "));
  const routerHist = hist.filter((h) => h.key.startsWith("router "));
  const exitHist = hist.filter((h) => h.key.startsWith("exit "));
  const totalChanges = linkHist.reduce((s, h) => s + h.changes, 0);
  const oneWay = facts.map((f) => [...f.links.values()].filter((s) => s === "one-way").length);
  const links = facts.map((f) => f.links.size);
  out("| | |");
  out("|---|---|");
  out(`| Adjacencies per snapshot min / max | ${Math.min(...links)} / ${Math.max(...links)} |`);
  out(
    `| Adjacencies that weren't the same in every snapshot | ${linkHist.length} (p2p ${linkHist.filter((h) => h.key.startsWith("p2p")).length}, transit ${linkHist.filter((h) => h.key.startsWith("net")).length}) |`,
  );
  out(
    `| Adjacency state changes seen (lower bound: polls miss short flaps) | ${totalChanges}, ≈ ${fmt(totalChanges / spanH)}/h |`,
  );
  out(
    `| One-way adjacencies per snapshot min / median / max | ${Math.min(...oneWay)} / ${pct(oneWay, 50)} / ${Math.max(...oneWay)} |`,
  );
  out(`| Routers that came or went | ${routerHist.length} |`);
  out(`| Exits (default route) that came or went | ${exitHist.length} |`);
  const alwaysOneWay = [...last.facts.links].filter(
    ([k, s]) => s === "one-way" && facts.every((f) => f.links.get(k) === "one-way"),
  );
  out(`| One-way in every snapshot (not a flap: stale or asymmetric) | ${alwaysOneWay.length} |`);
  out();
  out("Timeline legend: `#` two-way/up, `-` one-way, `.` absent. One column per poll.");
  out();
  const glyph = (s: string | null) => (s === null ? "." : s === "one-way" ? "-" : "#");
  const timeline = (h: History) => {
    const t = h.states.map(glyph).join("");
    return t.length > 120 ? `${t.slice(0, 120)}…` : t;
  };
  const table = (title: string, rows: History[], limit: number) => {
    if (!rows.length) return;
    out(`### ${title} (${rows.length}${rows.length > limit ? `, top ${limit}` : ""})`);
    out();
    out("| What | Changes | Up share | Timeline |");
    out("|---|---|---|---|");
    for (const h of rows.slice(0, limit)) {
      const up = h.states.filter((s) => s === "two-way" || s === "up").length / h.states.length;
      out(`| ${describeKey(h.key)} | ${h.changes} | ${fmt(up * 100)}% | \`${timeline(h)}\` |`);
    }
    out();
  };
  table("Adjacencies", linkHist, 60);
  table("Routers", routerHist, 30);
  table("Exits", exitHist, 20);
  if (alwaysOneWay.length) {
    out(`### Always one-way (${alwaysOneWay.length}, first 20)`);
    out();
    for (const [k] of alwaysOneWay.slice(0, 20)) out(`- ${describeKey(k)}`);
    out();
  }

  // ── Router reads ──
  const routerLines = index.filter((l) => l.source === "router");
  if (routerLines.length) {
    out("## 3. LSAs read from a router");
    out();
    const ok = routerLines.filter((l) => l.file);
    out(
      `- Reads OK / failed: ${ok.length} / ${routerLines.length - ok.length}; print time p50 ${fmt(
        pct(
          ok.map((l) => l.ms),
          50,
        ),
      )} ms`,
    );
    for (const e of routerLines.filter((l) => l.error).slice(0, 5))
      out(`- ${hhmmss(e.t)}: ${e.error?.split("\n")[0]}`);
    const saved = ok.map((l) => readGz<SavedRouterRead>(path.join(o.dir, l.file as string)));
    const reads: RouterRead[] = saved.map((s) => ({ t: s.t, records: parseLsaDetail(s.raw) }));
    if (saved[0]) out(`- RouterOS ${saved[0].version}`);
    const counts = new Map<string, number>();
    for (const r of reads[0]?.records ?? [])
      counts.set(r.type ?? "?", (counts.get(r.type ?? "?") ?? 0) + 1);
    out(
      `- LSAs parsed from the first read: ${reads[0]?.records.length ?? 0} (${[...counts].map(([k, v]) => `${k} ${v}`).join(", ") || "none"})`,
    );
    const sample = reads[0]?.records[0];
    if (sample) out(`- Fields in an LSA record: \`${Object.keys(sample).join(", ")}\``);
    const seq = seqChurn(reads);
    if (seq?.noSeqField) out("- No sequence-number field recognised; can't count re-originations.");
    else if (seq) {
      const hours = seq.spanSec / 3600;
      out(
        `- Over ${fmt(seq.spanSec / 60, 1)} min: ${seq.appeared} LSAs appeared, ${seq.disappeared} disappeared, ${seq.resets} sequence resets`,
      );
      out();
      out("| LSA type | LSAs | Re-originations | Beyond the 30-min refresh | Beyond, per hour |");
      out("|---|---|---|---|---|");
      for (const [type, v] of Object.entries(seq.byType)) {
        out(`| ${type} | ${v.lsas} | ${v.raw} | ${v.excess} | ${fmt(v.excess / hours)} |`);
      }
      out();
      if (seq.top.length) {
        out("Originators re-issuing most beyond the refresh:");
        out();
        out("| Originator | Re-originations | Beyond refresh |");
        out("|---|---|---|");
        for (const t of seq.top.slice(0, 30))
          out(`| ${nnOf(t.originator)} | ${t.raw} | ${t.excess} |`);
        out();
      }
    }
    // The router's view vs the API's nearest snapshot.
    const diffs: string[] = [];
    for (const read of reads) {
      let facts: TopologyFacts;
      try {
        facts = topologyFacts(lsdbFromRouterOsLsas(read.records, Math.floor(read.t / 1000)));
      } catch (error) {
        diffs.push(`| ${hhmmss(read.t)} | conversion failed: ${String(error)} | | |`);
        continue;
      }
      const nearest = snaps.reduce((best, s) =>
        Math.abs(s.line.t - read.t) < Math.abs(best.line.t - read.t) ? s : best,
      );
      const onlyRouter = [...facts.directed].filter((d) => !nearest.facts.directed.has(d));
      const onlyApi = [...nearest.facts.directed].filter((d) => !facts.directed.has(d));
      diffs.push(
        `| ${hhmmss(read.t)} | ${facts.routers.size} vs ${nearest.facts.routers.size} | ${onlyRouter.length} / ${onlyApi.length} | ${fmt((nearest.line.t - read.t) / 1000)} s |`,
      );
    }
    out("Router's LSDB vs the API snapshot nearest in time:");
    out();
    out(
      "| Read | Routers (router vs API) | Link halves only in router / only in API | API poll offset |",
    );
    out("|---|---|---|---|");
    for (const d of diffs) out(d);
    out();
    // A sample of the raw print, to check the parser against (LSAs of the first read).
    const raw = saved[0]?.raw ?? "";
    const lines = raw.replace(/\r\n?/g, "\n").split("\n");
    const routerAt = lines.findIndex((l) => /type=router/.test(l));
    const networkAt = lines.findIndex((l) => /type=network/.test(l));
    const externalAt = lines.findIndex((l) => /type=(as-)?external/.test(l));
    out("Raw print sample (first lines, then the first router, network and external LSA):");
    out();
    out("```");
    for (const line of lines.slice(0, 15)) out(line);
    for (const at of [routerAt, networkAt, externalAt]) {
      if (at < 15) continue;
      out("…");
      for (const line of lines.slice(at, at + 25)) out(line);
    }
    out("```");
    out();
  }

  // ── Planner impact ──
  if (o.planEach) {
    out("## 4. What it does to a plan");
    out();
    // One snapshot per distinct topology, spread over the window.
    const distinct: typeof snaps = [];
    for (const s of snaps)
      if (!distinct.some((d) => d.facts.hash === s.facts.hash)) distinct.push(s);
    const chosen =
      distinct.length <= o.maxPlans
        ? distinct
        : Array.from(
            { length: o.maxPlans },
            (_, i) =>
              distinct[
                Math.round((i * (distinct.length - 1)) / (o.maxPlans - 1))
              ] as (typeof snaps)[number],
          );
    // Its own folder per mode, emptied first: a plan left from an earlier analyze isn't reused.
    const planDir = path.join(o.dir, o.wholeFleet ? "plans-whole-fleet" : "plans");
    rmSync(planDir, { recursive: true, force: true });
    mkdirSync(planDir, { recursive: true });
    const plannerArgs = [...o.plannerArgs];
    if (o.wholeFleet) {
      const versions = path.join(planDir, "whole-fleet-versions.json");
      writeFileSync(versions, `${JSON.stringify(WHOLE_FLEET_POLICY, null, 2)}\n`);
      plannerArgs.push("--versions", versions);
    }
    const plans: { label: string; plan: UpgradePlan; file: string }[] = [];
    const failures: string[] = [];
    const make = (labelText: string, lsdb: Lsdb) => {
      const dir = path.join(planDir, labelText);
      const lsdbFile = path.join(dir, "lsdb.json");
      mkdirSync(dir, { recursive: true });
      writeFileSync(lsdbFile, JSON.stringify(lsdb));
      console.log(`  planning ${labelText}...`);
      try {
        const file = runPlanner(lsdbFile, dir, plannerArgs);
        plans.push({ label: labelText, plan: JSON.parse(readFileSync(file, "utf8")), file });
      } catch (error) {
        failures.push(`${labelText}: ${String(error)}`);
      }
    };
    console.log(`Running the planner on ${chosen.length} snapshots and the stable LSDB...`);
    for (const s of chosen) make(`snap-${formatStamp(new Date(s.line.t))}-${s.facts.hash}`, s.lsdb);
    const snapPlans = [...plans];
    make("stable", stableLsdb(snaps.map((s) => s.lsdb)));
    const stable = plans.find((p) => p.label === "stable");
    let reference: { label: string; plan: UpgradePlan } | null = null;
    // A real plan uses the real versions: nothing to compare with in --whole-fleet.
    if (!o.wholeFleet)
      try {
        const ref = resolvePlan(o.referencePlan, FLEET_DATA_DIR);
        reference = {
          label: `reference ${path.basename(ref.path)}`,
          plan: JSON.parse(readFileSync(ref.path, "utf8")),
        };
      } catch (error) {
        failures.push(`reference plan: ${String(error).split("\n")[0]}`);
      }
    for (const f of failures) out(`- **Failed**: ${f}`);
    if (o.wholeFleet) {
      out(
        "- **--whole-fleet**: every device planned as if vulnerable (versions 6.99.0 / 7.99.0, made up), to see the waves a full round would have. These plans are for this report only.",
      );
    }
    if (o.plannerArgs.length) out(`- Planner flags: \`${o.plannerArgs.join(" ")}\``);
    out(
      `- ${distinct.length} distinct topologies; planned ${chosen.length} of them, plus "stable" (only what was up in every snapshot)${reference ? `, and compared the ${reference.label} (LSDB ${reference.plan.lsdbUpdated})` : ""}.`,
    );
    out();

    const rows = [...(reference ? [reference] : []), ...plans];
    out("| Plan | LSDB | canary | automatic | attended | manual | auto waves |");
    out("|---|---|---|---|---|---|---|");
    for (const p of rows) {
      const c = p.plan.counts;
      const auto = p.plan.waves.filter((w) => w.phase === "automatic").length;
      out(
        `| ${p.label} | ${p.plan.lsdbUpdated} | ${c.canary} | ${c.automatic} | ${c.attended} | ${c.manual} | ${auto} |`,
      );
    }
    out();

    // Devices whose rating depends on the moment.
    if (snapPlans.length > 1) {
      const views = snapPlans.map((p) => planView(p.plan));
      const hosts = new Set(views.flatMap((v) => [...v.keys()]));
      const varying: string[] = [];
      for (const host of hosts) {
        const vs = views.map((v) => v.get(host)).filter((v): v is DeviceView => !!v);
        if (vs.every((v) => v.phase === "skip")) continue;
        const phases = [...new Set(vs.map((v) => v.phase))];
        const inst = vs.map((v) => v.installs);
        const nnCounts = vs.map((v) => v.nns.length);
        if (phases.length === 1 && Math.min(...inst) === Math.max(...inst)) continue;
        const d = vs[0] as DeviceView;
        const st = stable ? planView(stable.plan).get(host) : undefined;
        varying.push(
          `| ${label(d)} | ${phases.join(" / ")} | ${Math.min(...inst)}–${Math.max(...inst)} | ${Math.min(...nnCounts)}–${Math.max(...nnCounts)} | ${st ? `${st.phase}, ${st.installs}` : "–"} |`,
        );
      }
      out(`### Devices rated differently by different snapshots (${varying.length})`);
      out();
      if (varying.length) {
        out("| Device | Phases | Installs at risk | NNs cut off | Stable plan |");
        out("|---|---|---|---|---|");
        for (const v of varying.slice(0, 80)) out(v);
        if (varying.length > 80) out(`| … ${varying.length - 80} more | | | | |`);
      }
      out();
    }

    // Each plan's automatic waves, judged at each snapshot.
    out("### Automatic/canary waves with a problem, plan (row) judged at snapshot (column)");
    out();
    out(
      "A plan made at one moment, executed at another. Cells: waves with a problem / waves. The diagonal should be 0.",
    );
    out();
    out(`| Plan | ${snapPlans.map((_, i) => `S${i + 1}`).join(" | ")} |`);
    out(`|---|${snapPlans.map(() => "---").join("|")}|`);
    const examples: string[] = [];
    for (const row of rows) {
      const total = row.plan.waves.filter((w) => w.phase !== "attended").length;
      const cells = snapPlans.map((col) => {
        const issues = checkWavesUnder(row.plan, col.plan);
        if (examples.length < 40) {
          for (const i of issues.slice(0, 3)) {
            if (examples.length >= 40) break;
            examples.push(
              `- ${row.label}, wave ${i.wave}, at ${col.label}: ${i.problems.slice(0, 3).join("; ")}`,
            );
          }
        }
        return `${issues.length}/${total}`;
      });
      out(`| ${row.label} | ${cells.join(" | ")} |`);
    }
    out();
    out(snapPlans.map((p, i) => `S${i + 1} = ${p.label}`).join(", "));
    out();
    if (examples.length) {
      out("Examples:");
      out();
      for (const e of examples) out(e);
      out();
    }
  }

  out("## Notes");
  out();
  out(
    "- Polling only sees the state at each poll; flaps shorter than the interval are missed. Section 3's sequence numbers (with --router) count every re-origination.",
  );
  out(
    "- Wave overlap in section 4 is by NN, coarser than the planner's router-level check, so only overlaps that the plan's own snapshot didn't have are counted.",
  );
  out(
    "- Installs, UISP and the layer-2 model are fetched again for each planner run; a change there between runs would show up as a difference too.",
  );

  const report = path.join(o.dir, o.wholeFleet ? "report-whole-fleet.md" : "report.md");
  writeFileAtomic(report, `${md.join("\n")}\n`);
  return report;
}

/** A dotted-quad IPv4 address (not "2481", which resolves to 0.0.9.177). */
export function isIpv4(value: string): boolean {
  const parts = value.split(".");
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

/**
 * --whole-fleet's version policy: every RouterOS 6 and 7 release counts as vulnerable, with
 * targets that don't exist. Only ever written into the diagnostic's own plans folder, for the
 * planner; a runner given it couldn't download anything (no channel offers 6.99 or 7.99).
 */
export const WHOLE_FLEET_POLICY: VersionPolicy = {
  advisories: [
    "DIAGNOSTIC ONLY (lsdb-churn --whole-fleet): every device counted as vulnerable. Never upgrade from this plan.",
  ],
  v6: { fixed: "6.99.0", target: "6.99.0" },
  v7: { fixed: { "7.99": "7.99.0" }, allFixedFrom: null, target: "7.99.0" },
};

// ── CLI ────────────────────────────────────────────────────────────────────

const HELP = `Usage:
  pnpm diag:lsdb-churn collect [options]            poll the LSDB, then analyze
  pnpm diag:lsdb-churn analyze DIR [options] [-- planner flags]

Read-only: changes nothing on any device. Send back DIR/report.md.

collect:
  --minutes N             how long to collect (default 60)
  --interval N            seconds between API polls (default 30)
  --router IP             also read this router's LSAs over SSH (read-only print): counts every
                          re-origination and shows how far the API lags. A router near you,
                          never a supernode (as for OSPF_LSDB_ROUTERS), e.g. 10.69.24.81 for NN
                          2481. Its host key must already be recorded by the survey
  --router-interval N     seconds between router reads (default 300)
  --ospf-api-prefix URL   default OSPF_API_PREFIX, else the public API
  --out DIR               default data/lsdb-churn-<stamp>
  --no-analyze            only collect

analyze (and collect, afterwards):
  --no-plans              skip the planner runs (section 4)
  --max-plans N           distinct snapshots to plan (default 8; each run fetches MeshDB/UISP)
  --plan PLAN             reference plan to judge too (default the newest under data/)
  --whole-fleet           plan as if every device were vulnerable (made-up versions), to see how a
                          full round's waves hold up; writes report-whole-fleet.md
  -- FLAGS                passed to the planner, e.g. -- --no-uisp --mgmt-nn 227`;

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const dashdash = argv.indexOf("--");
  const own = dashdash === -1 ? argv : argv.slice(0, dashdash);
  const plannerArgs = dashdash === -1 ? [] : argv.slice(dashdash + 1);
  const { values: args, positionals } = parseArgs({
    args: own,
    allowPositionals: true,
    options: {
      minutes: { type: "string" },
      interval: { type: "string" },
      router: { type: "string" },
      "router-interval": { type: "string" },
      "ospf-api-prefix": { type: "string" },
      out: { type: "string" },
      "no-analyze": { type: "boolean", default: false },
      "no-plans": { type: "boolean", default: false },
      "whole-fleet": { type: "boolean", default: false },
      "max-plans": { type: "string" },
      plan: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    } as const,
  });
  const [command, dirArg] = positionals;
  if (args.help || !command || !["collect", "analyze"].includes(command)) {
    console.log(HELP);
    if (!args.help) process.exitCode = 1;
    return;
  }
  try {
    process.loadEnvFile(".env");
  } catch {
    // No .env; rely on the shell environment.
  }
  const num = (v: string | undefined, fallback: number) => {
    if (v === undefined) return fallback;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`Not a positive number: ${v}`);
    return n;
  };
  const analyzeOptions = (dir: string): AnalyzeOptions => ({
    dir,
    planEach: !args["no-plans"],
    wholeFleet: args["whole-fleet"],
    maxPlans: Math.max(2, Math.floor(num(args["max-plans"], 8))),
    referencePlan: args.plan,
    plannerArgs,
  });

  let dir: string;
  if (command === "collect") {
    dir = path.resolve(
      args.out ?? path.join(FLEET_DATA_DIR, `lsdb-churn-${formatStamp(new Date())}`),
    );
    if (args.router !== undefined && !isIpv4(args.router)) {
      const nn = /^\d+$/.test(args.router) ? Number(args.router) : null;
      throw new Error(
        `--router takes the router's IPv4 address, not "${args.router}"${nn !== null && nn < 10000 ? ` (NN ${nn}'s router is normally 10.69.${Math.floor(nn / 100)}.${nn % 100})` : ""}`,
      );
    }
    const prefix = `${(args["ospf-api-prefix"] ?? process.env.OSPF_API_PREFIX ?? DEFAULT_OSPF_API_PREFIX).replace(/\/+$/, "")}/`;
    await collect({
      dir,
      minutes: num(args.minutes, 60),
      intervalSec: num(args.interval, 30),
      router: args.router ?? null,
      routerIntervalSec: num(args["router-interval"], 300),
      apiPrefix: prefix,
    });
    if (args["no-analyze"]) {
      console.log(`Analyze later with: pnpm diag:lsdb-churn analyze ${dir}`);
      return;
    }
  } else {
    if (!dirArg) throw new Error("analyze needs the collect folder");
    dir = path.resolve(dirArg);
  }
  const report = await analyze(analyzeOptions(dir));
  console.log(`\nWrote ${report}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    () => process.exit(process.exitCode ?? 0),
    (error) => {
      console.error(error instanceof Error ? (error.stack ?? error.message) : error);
      process.exit(1);
    },
  );
}
