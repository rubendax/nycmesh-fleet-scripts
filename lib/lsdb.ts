/**
 * Where the tools get the live OSPF LSDB.
 *
 * 1. The OSPF API (OSPF_API_PREFIX, default the public NYC Mesh API): plain
 *    HTTPS, no login. The default.
 * 2. A mesh router over SSH (OSPF_LSDB_ROUTERS, tried in order): one read-only
 *    `print` through fleet-survey/readonly-ssh.ts. Every backbone router holds
 *    the same LSDB. For when the API is down (it served an empty LSDB for most
 *    of 2026-11-13). Keep this off supernode routers.
 *
 * LSDB_SOURCES=api,router (the default) sets the order; "router" alone skips
 * the API. A source with fewer than MIN_ROUTERS routers is treated as broken
 * (an empty collector, or a router cut off from the mesh), and the next is tried.
 */

import { parseKeyValuePrint } from "../fleet-survey/parse.ts";
import {
  type ReadOnlySession,
  type SshLogin,
  openReadOnlySession,
} from "../fleet-survey/readonly-ssh.ts";
import { DEFAULT_OSPF_API_PREFIX, type Lsdb, fetchLsdb, lsdbFromRouterOsLsas } from "./ospf.ts";

/**
 * NN2481's core (LHG 60G, RouterOS 6): where the server that runs these tools
 * joins the mesh. Any router works (RouterOS 6 or 7), but not a supernode's.
 */
export const LSDB_SOURCE_ROUTERS = ["10.69.24.81"];

/** The full mesh has about 840 routers. */
export const MIN_ROUTERS = 100;

const LSA_PRINT_TIMEOUT_SECONDS = 90;
const CONNECT_TIMEOUT_SECONDS = 15;

export type LsdbSource = "api" | "router";

export interface LiveLsdb {
  lsdb: Lsdb;
  /** Where it came from: "OSPF API <url>" or "router 10.69.24.81". */
  source: string;
  /** Sources tried before it, with why each failed. */
  failures: string[];
}

/** OSPF_LSDB_ROUTERS (comma-separated), else LSDB_SOURCE_ROUTERS. */
export function lsdbRouters(env: Record<string, string | undefined> = process.env): string[] {
  const configured = (env.OSPF_LSDB_ROUTERS ?? "")
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean);
  return configured.length > 0 ? configured : LSDB_SOURCE_ROUTERS;
}

/** LSDB_SOURCES (comma-separated "api" / "router"), else api then router. */
export function lsdbSources(env: Record<string, string | undefined> = process.env): LsdbSource[] {
  const raw = (env.LSDB_SOURCES ?? "api,router")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const s of raw) {
    if (s !== "api" && s !== "router") throw new Error(`LSDB_SOURCES: unknown source "${s}"`);
  }
  return raw as LsdbSource[];
}

export interface LiveLsdbOptions {
  /** Order to try (default lsdbSources()). */
  sources?: LsdbSource[];
  /** Routers to try in order (default lsdbRouters()). */
  routers?: string[];
  /** OSPF API base (default OSPF_API_PREFIX, else the public API). */
  apiPrefix?: string;
  /** SSH login for the router source (default MIKROTIK_SSH_USER / MIKROTIK_SSH_PASSWORD). */
  login?: SshLogin;
  signal?: AbortSignal;
  /** Injected for tests. */
  readLsas?: (host: string) => Promise<Record<string, string>[]>;
  fetchApi?: (url: string, signal?: AbortSignal) => Promise<Lsdb>;
}

const routerCount = (lsdb: Lsdb) => Object.keys(lsdb.areas?.["0.0.0.0"]?.routers ?? {}).length;

/** The live LSDB from the first source that has a plausible one. */
export async function fetchLiveLsdb(options: LiveLsdbOptions = {}): Promise<LiveLsdb> {
  const sources = options.sources ?? lsdbSources();
  const failures: string[] = [];
  const check = (lsdb: Lsdb, what: string) => {
    const count = routerCount(lsdb);
    if (count < MIN_ROUTERS) {
      throw new Error(`only ${count} routers in ${what} (want ${MIN_ROUTERS}+)`);
    }
    return lsdb;
  };

  for (const source of sources) {
    if (source === "api") {
      options.signal?.throwIfAborted();
      const prefix = `${(options.apiPrefix ?? process.env.OSPF_API_PREFIX ?? DEFAULT_OSPF_API_PREFIX).replace(/\/+$/, "")}/`;
      const url = `${prefix}linkdb`;
      const fetchApi =
        options.fetchApi ??
        ((u: string, signal?: AbortSignal) => fetchLsdb(u, { attempts: 2, signal }));
      try {
        const lsdb = check(await fetchApi(url, options.signal), "the API's LSDB");
        return { lsdb, source: `OSPF API ${url}`, failures };
      } catch (error) {
        failures.push(`OSPF API: ${firstLine(error)}`);
      }
      continue;
    }

    const readLsas =
      options.readLsas ?? ((host: string) => readRouterLsas(host, options.login ?? loginFromEnv()));
    for (const host of options.routers ?? lsdbRouters()) {
      options.signal?.throwIfAborted();
      try {
        const lsdb = check(
          lsdbFromRouterOsLsas(await readLsas(host)),
          "its LSDB (cut off from the mesh?)",
        );
        return { lsdb, source: `router ${host}`, failures };
      } catch (error) {
        failures.push(`router ${host}: ${firstLine(error)}`);
      }
    }
  }

  throw new Error(`Couldn't get the OSPF LSDB from any source:\n  ${failures.join("\n  ")}`);
}

function loginFromEnv(): SshLogin {
  const username = process.env.MIKROTIK_SSH_USER;
  const password = process.env.MIKROTIK_SSH_PASSWORD;
  if (!username || !password) {
    throw new Error(
      "MIKROTIK_SSH_USER and MIKROTIK_SSH_PASSWORD are required to read a router's LSDB",
    );
  }
  return { username, password };
}

/** One router's LSAs over SSH: its version first, then the matching `print detail`. */
export async function readRouterLsas(
  host: string,
  login: SshLogin,
  open: typeof openReadOnlySession = openReadOnlySession,
): Promise<Record<string, string>[]> {
  const session: ReadOnlySession = await open(host, login, CONNECT_TIMEOUT_SECONDS);
  try {
    const version = parseKeyValuePrint(await session.run("resource", 30)).version ?? "";
    const v7 = Number.parseInt(version, 10) >= 7;
    const raw = await session.run(v7 ? "ospfLsaV7" : "ospfLsaV6", LSA_PRINT_TIMEOUT_SECONDS);
    const records = parseLsaDetail(raw);
    if (records.length === 0) {
      throw new Error(
        `no LSAs in the output (RouterOS ${version || "?"}): ${raw.trim().slice(0, 120)}`,
      );
    }
    return records;
  } finally {
    session.close();
  }
}

/**
 * `/routing ospf lsa print detail` (RouterOS 6) or `/routing/ospf/lsa/print
 * detail` (7) → the records the RouterOS API gives, which lsdbFromRouterOsLsas
 * reads. Each record starts with its index; the header is `key=value` pairs
 * (wrapped onto several lines without a terminal); `body=` comes last and runs
 * to the next record, one item per line.
 *
 * Not yet checked against real output: lsdbFromRouterOsLsas's MIN_ROUTERS
 * check catches a misparse, and the API is tried first by default.
 */
export function parseLsaDetail(raw: string): Record<string, string>[] {
  const blocks: string[][] = [];
  for (const line of raw.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s*Flags:/.test(line) || /^\s*Columns:/.test(line)) continue;
    if (/^\s{0,3}\d+\s+(?:[A-Z]\s+)*[\w-]+=/.test(line)) blocks.push([line]);
    else if (blocks.length > 0 && line.trim()) blocks[blocks.length - 1].push(line);
  }

  return blocks.map((lines) => {
    const text = lines.join("\n");
    const bodyAt = text.search(/\bbody=/);
    const head = (bodyAt === -1 ? text : text.slice(0, bodyAt)).replace(
      /^\s*\d+\s+(?:[A-Z]\s+)*/,
      "",
    );
    const record: Record<string, string> = {};
    const pair = /([\w-]+)=("(?:[^"\\]|\\.)*"|\S*)/g;
    for (let m = pair.exec(head); m; m = pair.exec(head)) {
      record[m[1]] = m[2].startsWith('"') ? m[2].slice(1, -1).replace(/\\(.)/g, "$1") : m[2];
    }
    if (bodyAt !== -1) {
      record.body = text
        .slice(bodyAt + "body=".length)
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l, i) => (i === 0 ? l : `    ${l}`))
        .join("\n");
    }
    return record;
  });
}

function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0];
}
