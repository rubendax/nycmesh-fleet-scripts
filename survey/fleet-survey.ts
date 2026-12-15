/**
 * Fleet survey: which MikroTik hardware runs where, on which RouterOS version,
 * and how each device is configured (its /export; --no-exports to skip).
 *
 * Targets (comprehensive: exits, Supernodes and POPs included; the survey only reads):
 * - every OSPF router in the live LSDB that has a 10.69 management address;
 * - every MikroTik (RouterOS) device any surveyed device sees as an IP
 *   neighbour (MNDP) on a 10.x address that isn't an OSPF router's own (its
 *   router ID or a /32 it announces): bridged radios, 60 GHz links, switches,
 *   netPowers, CHRs, on member LANs (10.96/11) and 10.70 subnets alike.
 *   Neighbours' neighbours are followed too, keeping the OSPF router they
 *   hang off as `via`. Missed in Dec 2026: 37 vulnerable devices on 10.70 and
 *   at exits.
 *
 * All device access goes through lib/routeros/readonly-ssh.ts, which can only send a fixed
 * list of print/export commands. Devices are de-duplicated by serial number.
 *
 * Output (git-ignored, see lib/data-dir.ts): data/<stamp>/ for a full survey,
 * data/partial-<stamp>/ with --nn, --max or --no-neighbors. The other tools pick
 * the newest full run on their own (lib/inventory.ts), so a partial run never
 * quietly becomes "the fleet"; pass it with --inventory to use it.
 *   inventory.json   one record per device, errors included
 *   inventory.csv    the same, flattened
 *   summary.md       counts by model, RouterOS version and radio stack
 *   exports/<model>/<nn>-<host>.rsc   unless --no-exports
 *
 * Usage (from the repo root, with .env present):
 *   pnpm survey:fleet --targets-only           # list what would be contacted, connect to nothing
 *   pnpm survey:fleet --nn 227,1932            # a few nodes first
 *   pnpm survey:fleet                          # everything
 *   pnpm survey:fleet --no-exports             # inventory only (versions, boards), no configs
 */

import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { FLEET_DATA_DIR } from "../lib/data-dir.ts";
import { formatStamp } from "../lib/files.ts";
import { partialReasons, surveyRunPrefix } from "../lib/inventory.ts";
import { fetchLiveLsdb } from "../lib/lsdb.ts";
import { type Lsdb, buildTopology } from "../lib/ospf.ts";
import { knownHosts } from "../lib/routeros/known-hosts.ts";
import {
  fileSafe,
  looksLikeCommandError,
  nnFromLanAddress,
  parseKeyValuePrint,
  parseTerse,
  radioStacks,
  rosMajorVersion,
} from "../lib/routeros/parse.ts";
import {
  type ReadOnlySession,
  type SshLogin,
  openReadOnlySession,
} from "../lib/routeros/readonly-ssh.ts";
import { isRouterOsBanner, sshBanner } from "../lib/routeros/ssh-common.ts";

const DEFAULT_OUT = FLEET_DATA_DIR;

const CONNECT_TIMEOUT_SEC = 20;
const PRINT_TIMEOUT_SEC = 25;
const EXPORT_TIMEOUT_SEC = 120;
const DEVICE_DEADLINE_MS = 240_000;

/**
 * Devices never contacted, by address: they aren't MikroTik, or are kept unreachable on purpose.
 * By address rather than NN so that other devices at the same node are still surveyed
 * (NN730 has a FS switch on 10.69.7.30, but its CCR2004 on 10.69.7.130 needs surveying).
 */
export const SKIPPED_HOSTS: ReadonlyMap<string, string> = new Map([
  ["10.69.0.11", "NN11 core: Juniper"],
  ["10.69.7.30", "NN730: FS switch"],
  ["10.69.9.99", "NN999 core: unreachable on purpose"],
  ["10.69.19.34", "NN1934 core: Juniper"],
  ["10.69.3.63", "NN363: unreachable on purpose"],
  ["10.69.3.23", "NN323: Cisco switch"],
  ["10.69.3.183", "NN383: pfSense router"],
  // A member's hAP lite ("MeshParent") on NN2282-core's ether4; it announces itself over MNDP.
  ["10.98.58.181", "NN2282: member device (laundry room)"],
]);

// ── Types ─────────────────────────────────────────────────────────────────

export interface Target {
  host: string;
  /** NN the device belongs to: the router's, or its identity's, LAN address's or finder's. */
  nn: number | null;
  kind: "router" | "neighbor";
  /** The OSPF router this neighbour hangs off (found from it, or from its neighbours). */
  via?: string;
  /** The interface the device that saw it saw it on. */
  viaInterface?: string;
  /** The device that saw it, when that wasn't the router itself. */
  seenFrom?: string;
  /**
   * Only log in if its SSH server is RouterOS (ROSSSH banner): an OSPF router with no 10.69
   * address can be a Linux exit or a member's own router. Its NN then comes from its identity.
   */
  routerOsOnly?: boolean;
  /** Found from a DHCP lease: if it isn't RouterOS over SSH, it's not recorded (lease-misses.json). */
  fromLease?: boolean;
}

export interface NeighborSeen {
  address: string;
  /** MAC of the interface the neighbour announced itself from. */
  macAddress?: string;
  identity: string;
  platform: string;
  board: string;
  version: string;
  interface: string;
}

/** A bound DHCP lease a device hands out. */
export interface LeaseSeen {
  address: string;
  macAddress: string;
  /** What the client sent: RouterOS sends its identity. */
  hostName: string;
}

export interface DeviceRecord extends Target {
  ok: boolean;
  /** Bound DHCP leases it hands out (a DHCP server: node routers, mostly). */
  leases?: LeaseSeen[];
  error?: string;
  identity?: string;
  model?: string;
  boardName?: string;
  serial?: string;
  architecture?: string;
  cpu?: string;
  rosVersion?: string;
  rosMajor?: number | null;
  firmware?: string;
  uptime?: string;
  packages?: { name: string; version: string; disabled: boolean }[];
  interfaces?: {
    name: string;
    type: string;
    disabled: boolean;
    running: boolean;
    macAddress?: string;
    comment?: string;
  }[];
  interfaceTypes?: Record<string, number>;
  radioStacks?: string[];
  neighbors?: NeighborSeen[];
  exportFile?: string;
  exportError?: string;
  durationMs?: number;
}

// ── Device scan ───────────────────────────────────────────────────────────

async function surveyDevice(
  target: Target,
  login: SshLogin,
  options: { exports: boolean; outDir: string },
): Promise<DeviceRecord> {
  const started = Date.now();
  const record: DeviceRecord = { ...target, ok: false };
  let session: ReadOnlySession | null = null;
  try {
    if (target.routerOsOnly) {
      const banner = await sshBanner(target.host, CONNECT_TIMEOUT_SEC);
      if (!isRouterOsBanner(banner)) {
        throw new Error(`not RouterOS (SSH banner "${banner}"): not logged in`);
      }
    }
    // The survey is the one tool that records keys: the first time it reaches a device.
    session = await openReadOnlySession(target.host, login, CONNECT_TIMEOUT_SEC, {
      policy: "learn",
    });
    const s = session;

    record.identity = parseKeyValuePrint(await s.run("identity", PRINT_TIMEOUT_SEC)).name;
    if (record.nn === null && record.identity) record.nn = nnFromIdentity(record.identity);

    const resource = parseKeyValuePrint(await s.run("resource", PRINT_TIMEOUT_SEC));
    // Only RouterOS answers with a version and board name: send nothing more to anything else.
    if (!resource.version || !resource["board-name"]) {
      throw new Error("not RouterOS (no version / board-name in /system resource print)");
    }
    record.boardName = resource["board-name"];
    record.architecture = resource["architecture-name"];
    record.cpu = resource.cpu;
    record.rosVersion = resource.version;
    record.rosMajor = rosMajorVersion(resource.version);
    record.uptime = resource.uptime;

    const routerboard = parseKeyValuePrint(await s.run("routerboard", PRINT_TIMEOUT_SEC));
    record.model = routerboard.model || resource["board-name"];
    record.serial = routerboard["serial-number"];
    record.firmware = routerboard["current-firmware"];

    record.packages = parseTerse(await s.run("packages", PRINT_TIMEOUT_SEC)).map((p) => ({
      name: p.fields.name ?? "",
      version: p.fields.version ?? "",
      disabled: p.flags.includes("X") || p.fields.disabled === "true",
    }));

    record.interfaces = parseTerse(await s.run("interfaces", PRINT_TIMEOUT_SEC)).map((i) => ({
      name: i.fields.name ?? "",
      type: i.fields.type ?? "",
      disabled: i.flags.includes("X") || i.fields.disabled === "true",
      running: i.flags.includes("R") || i.fields.running === "true",
      ...(i.fields["mac-address"] ? { macAddress: i.fields["mac-address"] } : {}),
      ...(i.fields.comment ? { comment: i.fields.comment } : {}),
    }));
    record.interfaceTypes = {};
    for (const { type } of record.interfaces) {
      record.interfaceTypes[type] = (record.interfaceTypes[type] ?? 0) + 1;
    }
    record.radioStacks = radioStacks(Object.keys(record.interfaceTypes));

    // Every device's neighbours, not just routers': they're how the web app's
    // on-site tools work out which devices are cabled together at a building.
    // Only routers' neighbours are followed (see neighborTargets).
    record.neighbors = parseTerse(await s.run("neighbors", PRINT_TIMEOUT_SEC)).map((n) => ({
      address: n.fields.address4 || n.fields.address || "",
      macAddress: n.fields["mac-address"] ?? "",
      identity: n.fields.identity ?? "",
      platform: n.fields.platform ?? "",
      board: n.fields.board ?? "",
      version: n.fields.version ?? "",
      interface: n.fields.interface ?? "",
    }));

    // Bound DHCP leases: MikroTiks that take their address by DHCP don't always announce it by
    // MNDP. A device without a DHCP server prints nothing (or an error): no leases.
    const leases = await s.run("dhcpLeases", PRINT_TIMEOUT_SEC).catch(() => "");
    record.leases = looksLikeCommandError(leases) ? [] : parseLeases(leases);

    record.ok = true;

    if (options.exports) {
      try {
        let config: string;
        if (record.rosMajor === 6) {
          config = await s.run("exportV6", EXPORT_TIMEOUT_SEC);
          if (looksLikeCommandError(config)) {
            config = await s.run("exportV6Compact", EXPORT_TIMEOUT_SEC);
          }
        } else {
          config = await s.run("exportV7", EXPORT_TIMEOUT_SEC);
        }
        if (looksLikeCommandError(config)) throw new Error(config.trim().split("\n")[0]);
        const dir = path.join(
          options.outDir,
          "exports",
          fileSafe(record.boardName ?? record.model ?? "unknown"),
        );
        mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${record.nn ?? "nn-unknown"}-${target.host}.rsc`);
        writeFileSync(file, config);
        // Some RouterOS 7 releases print identity in a form the parser misreads; the export is exact.
        const exported = /^\/system identity set name=("(?:[^"\\]|\\.)*"|\S+)/m.exec(config);
        if (exported) record.identity = exported[1].replace(/^"|"$/g, "");
        record.exportFile = path.relative(options.outDir, file);
      } catch (error) {
        record.exportError = message(error);
      }
    }
  } catch (error) {
    record.error = message(error);
  } finally {
    session?.close();
    record.durationMs = Date.now() - started;
  }
  return record;
}

function withDeadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what}: gave up after ${ms / 1000}s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** "nycmesh-552-omni-switch" → 552; null without one. */
export function nnFromIdentity(identity: string): number | null {
  const m = /^nycmesh-(\d{1,5})(?:-|$)/i.exec(identity.trim());
  return m ? Number(m[1]) : null;
}

const PRIVATE_10 = /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/**
 * MikroTik neighbours of a surveyed device worth surveying on their own: any RouterOS device on
 * a 10.x address, except the OSPF routers' own addresses (`routerAddresses`: router IDs and the
 * /32s they announce), which are surveyed as routers under their own NN. Its NN: from its
 * identity (nycmesh-<nn>-…), else its member-LAN address (10.96/11), else the device that saw it.
 * `via` stays the OSPF router it hangs off, so the planner can place it.
 */
export function neighborTargets(
  device: DeviceRecord,
  routerAddresses: ReadonlySet<string> = new Set(),
): Target[] {
  const via = device.kind === "router" ? device.host : (device.via ?? device.host);
  return (device.neighbors ?? []).flatMap((n): Target[] => {
    const address = n.address.trim();
    if (!/mikrotik/i.test(n.platform) || !PRIVATE_10.test(address)) return [];
    if (routerAddresses.has(address) || address === device.host) return [];
    // SwOS switches (CSS…, version 2.x) announce themselves as MikroTik but have no SSH.
    const major = rosMajorVersion(n.version);
    if (/^CSS/i.test(n.board) || (major !== null && major < 6)) return [];
    const nn = nnFromIdentity(n.identity) ?? nnFromLanAddress(address) ?? device.nn;
    return [
      {
        host: address,
        nn,
        kind: "neighbor",
        via,
        viaInterface: n.interface,
        ...(device.kind === "router" ? {} : { seenFrom: device.host }),
      },
    ];
  });
}

/** `/ip dhcp-server lease print terse`: bound leases with an IPv4 address. */
export function parseLeases(raw: string): LeaseSeen[] {
  return parseTerse(raw)
    .filter((l) => (l.fields.status ?? "") === "bound")
    .map((l) => ({
      address: (l.fields["active-address"] || l.fields.address || "").trim(),
      macAddress: (l.fields["active-mac-address"] || l.fields["mac-address"] || "").toUpperCase(),
      hostName: l.fields["host-name"] ?? "",
    }))
    .filter((l) => PRIVATE_10.test(l.address));
}

/** A lease candidate's failure that means "not a RouterOS device we can survey", not "broken". */
export function isLeaseMiss(error: string): boolean {
  return /not RouterOS|no SSH banner|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|gave up after/.test(
    error,
  );
}

/** A MAC's vendor prefix, with the locally-administered bit cleared (virtual APs set it). */
export function macOui(mac: string): string | null {
  const bytes = mac.trim().toUpperCase().split(/[:-]/);
  if (bytes.length !== 6 || bytes.some((b) => !/^[0-9A-F]{2}$/.test(b))) return null;
  const first = (Number.parseInt(bytes[0], 16) & ~2).toString(16).toUpperCase().padStart(2, "0");
  return `${first}:${bytes[1]}:${bytes[2]}`;
}

/** What we know MikroTiks look like on the wire: MACs they announced, and their vendor prefixes. */
export interface MikrotikMacs {
  macs: ReadonlySet<string>;
  /** Vendor prefixes of surveyed devices' interfaces: learned, not a hard-coded list. */
  ouis: ReadonlySet<string>;
}

/**
 * Leases worth surveying: the client's MAC is one a MikroTik announced in some neighbour table,
 * or has a MikroTik vendor prefix. Not its host name: Ubiquiti radios send nycmesh-… too (991
 * false matches, Dec 2026); a host name only gives the NN. Member routers lease from the same
 * servers (some are MikroTiks), so these are only logged in to if their SSH server is RouterOS.
 */
export function leaseTargets(
  device: DeviceRecord,
  mikrotik: MikrotikMacs,
  routerAddresses: ReadonlySet<string> = new Set(),
): Target[] {
  const via = device.kind === "router" ? device.host : (device.via ?? device.host);
  return (device.leases ?? []).flatMap((l): Target[] => {
    if (routerAddresses.has(l.address) || l.address === device.host) return [];
    const oui = macOui(l.macAddress);
    const ours = mikrotik.macs.has(l.macAddress) || (oui !== null && mikrotik.ouis.has(oui));
    if (!ours) return [];
    return [
      {
        host: l.address,
        nn: nnFromIdentity(l.hostName) ?? nnFromLanAddress(l.address) ?? device.nn,
        kind: "neighbor",
        via,
        routerOsOnly: true,
        fromLease: true,
        ...(device.kind === "router" ? {} : { seenFrom: device.host }),
      },
    ];
  });
}

/** MACs MikroTiks announced in neighbour tables, and surveyed devices' vendor prefixes. */
export function mikrotikMacsSeen(records: DeviceRecord[]): MikrotikMacs {
  const macs = new Set<string>();
  const ouis = new Set<string>();
  for (const r of records) {
    for (const n of r.neighbors ?? []) {
      if (/mikrotik/i.test(n.platform) && n.macAddress) macs.add(n.macAddress.toUpperCase());
    }
    if (!r.ok || !r.boardName || /^CHR\b/i.test(r.boardName)) continue; // VMs have the hypervisor's
    for (const i of r.interfaces ?? []) {
      const oui = i.macAddress ? macOui(i.macAddress) : null;
      if (oui) ouis.add(oui);
    }
  }
  return { macs, ouis };
}

/** Everything the current rules would follow from these records: neighbours and leases. */
export function discoveredTargets(
  records: DeviceRecord[],
  routerAddresses: ReadonlySet<string>,
): Target[] {
  const macs = mikrotikMacsSeen(records);
  const seen = new Set<string>();
  const out: Target[] = [];
  for (const r of records) {
    if (!r.ok) continue;
    for (const t of [
      ...neighborTargets(r, routerAddresses),
      ...leaseTargets(r, macs, routerAddresses),
    ]) {
      if (seen.has(t.host)) continue;
      seen.add(t.host);
      out.push(t);
    }
  }
  return out;
}

/** The addresses OSPF routers own: router IDs and the /32 stubs they announce. */
export function ospfRouterAddresses(lsdb: Lsdb): Set<string> {
  const addresses = new Set<string>();
  for (const [routerId, router] of Object.entries(lsdb.areas["0.0.0.0"]?.routers ?? {})) {
    addresses.add(routerId);
    for (const stub of router.links?.stubnet ?? []) {
      const id = String(stub.id);
      if (id.endsWith("/32")) addresses.add(id.slice(0, -3));
    }
  }
  return addresses;
}

// ── Pool ──────────────────────────────────────────────────────────────────

async function runPool<T>(
  initial: T[],
  workers: number,
  handle: (item: T, enqueue: (item: T) => void) => Promise<void>,
): Promise<void> {
  const queue = [...initial];
  let active = 0;
  await new Promise<void>((resolve, reject) => {
    const next = () => {
      if (queue.length === 0 && active === 0) return resolve();
      while (active < workers && queue.length > 0) {
        const item = queue.shift() as T;
        active += 1;
        handle(item, (extra) => queue.push(extra))
          .then(() => {
            active -= 1;
            next();
          })
          .catch(reject);
      }
    };
    next();
  });
}

// ── Output ────────────────────────────────────────────────────────────────

const CSV_COLUMNS = [
  "nn",
  "host",
  "kind",
  "via",
  "via_interface",
  "ok",
  "identity",
  "model",
  "board_name",
  "architecture",
  "ros_version",
  "firmware",
  "radio_stacks",
  "interface_types",
  "serial",
  "export_file",
  "error",
] as const;

function csvCell(value: unknown): string {
  const text = value === undefined || value === null ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(records: DeviceRecord[]): string {
  const rows = records.map((r) =>
    [
      r.nn,
      r.host,
      r.kind,
      r.via,
      r.viaInterface,
      r.ok,
      r.identity,
      r.model,
      r.boardName,
      r.architecture,
      r.rosVersion,
      r.firmware,
      r.radioStacks?.join(" "),
      Object.entries(r.interfaceTypes ?? {})
        .map(([type, count]) => `${type}:${count}`)
        .join(" "),
      r.serial,
      r.exportFile,
      r.error ?? r.exportError,
    ]
      .map(csvCell)
      .join(","),
  );
  return `${[CSV_COLUMNS.join(","), ...rows].join("\n")}\n`;
}

function countBy<T>(items: T[], key: (item: T) => string): [string, number][] {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function table(title: string, rows: [string, number][]): string {
  return [
    `## ${title}`,
    "",
    "| | Count |",
    "|---|---:|",
    ...rows.map(([k, n]) => `| ${k} | ${n} |`),
    "",
  ].join("\n");
}

function summarize(records: DeviceRecord[], notes: string[]): string {
  const ok = records.filter((r) => r.ok);
  const failed = records.filter((r) => !r.ok);
  const lines = [
    `# Fleet survey ${new Date().toISOString()}`,
    "",
    ...notes.map((note) => `- ${note}`),
    `- Reached ${ok.length} devices (${ok.filter((r) => r.kind === "router").length} routers, ${ok.filter((r) => r.kind === "neighbor").length} neighbours); ${failed.length} unreachable or failed.`,
    `- Exports saved: ${ok.filter((r) => r.exportFile).length}; export errors: ${ok.filter((r) => r.exportError).length}.`,
    "",
    table(
      "Board (board-name; the model string varies with firmware)",
      countBy(ok, (r) => r.boardName ?? r.model ?? "?"),
    ),
    table(
      "RouterOS major version",
      countBy(ok, (r) => `v${r.rosMajor ?? "?"}`),
    ),
    table(
      "Board × RouterOS version",
      countBy(ok, (r) => `${r.boardName ?? r.model ?? "?"} — ${r.rosVersion ?? "?"}`),
    ),
    table(
      "Board × role (router = runs OSPF)",
      countBy(ok, (r) => `${r.boardName ?? r.model ?? "?"} — ${r.kind}`),
    ),
    table(
      "Radio stack",
      countBy(ok, (r) => r.radioStacks?.join("+") || "none"),
    ),
    table(
      "Architecture",
      countBy(ok, (r) => r.architecture ?? "?"),
    ),
    table(
      "Failures",
      countBy(failed, (r) => (r.error ?? "?").replace(/\b\d+\.\d+\.\d+\.\d+\b/g, "<ip>")),
    ),
  ];
  return lines.join("\n");
}

// ── Run state (progress file, retry) ──────────────────────────────────────

/** Options a run was started with, saved so --retry repeats the same selection. */
interface RunOptions {
  nn: number[];
  excludeNn: number[];
  max: number | null;
  exports: boolean;
  noNeighbors: boolean;
  /**
   * Runs from before Dec 2026 only: --include-core (core routers only, in core-<stamp>/). Exits,
   * Supernodes and POPs are now always surveyed.
   */
  includeCore?: boolean;
}

/** Every record of a run, latest per host: inventory.json, or progress.jsonl if the run never finished. */
export function loadRunRecords(dir: string): DeviceRecord[] {
  const inventory = path.join(dir, "inventory.json");
  const progress = path.join(dir, "progress.jsonl");
  const byHost = new Map<string, DeviceRecord>();
  if (existsSync(progress)) {
    for (const line of readFileSync(progress, "utf-8").split("\n")) {
      if (!line.trim()) continue;
      const record = JSON.parse(line) as DeviceRecord;
      byHost.set(record.host, record);
    }
  } else if (existsSync(inventory)) {
    for (const record of JSON.parse(readFileSync(inventory, "utf-8")) as DeviceRecord[]) {
      byHost.set(record.host, record);
    }
  }
  return [...byHost.values()];
}

/** Whether a previous result is worth another try. */
export function needsRetry(record: DeviceRecord, wantExports: boolean): boolean {
  return !record.ok || (wantExports && !record.exportFile);
}

/** Drops records of devices already seen under another address (same serial number). */
export function dedupeBySerial(records: DeviceRecord[]): DeviceRecord[] {
  const seen = new Set<string>();
  return [...records]
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "router" ? -1 : 1))
    .filter((r) => {
      if (!r.serial) return true;
      if (seen.has(r.serial)) return false;
      seen.add(r.serial);
      return true;
    });
}

function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

// ── Main ──────────────────────────────────────────────────────────────────

const HELP = [
  "pnpm survey:fleet [options]",
  "  --targets-only     list the routers that would be contacted, then stop",
  "  --nn 1,2,3         only these NNs (and the neighbours their routers see)",
  "  --exclude-nn 4,5   never contact these NNs",
  "  --max N            at most N routers",
  "  --workers N        devices surveyed at once (default 8)",
  "  --no-exports       don't save each device's /export (saved by default; the",
  "                     fleet tools read their targets and identities from them)",
  "  --no-neighbors     routers only",
  "                     (--nn, --max and --no-neighbors runs go to partial-<stamp>/,",
  "                     which the other tools ignore unless passed with --inventory)",
  "  Exits, Supernodes and POPs are always surveyed (it only reads).",
  `  --out DIR          output root (default ${DEFAULT_OUT})`,
  "  --retry RUN_DIR    finish an earlier run in place: re-survey what failed (or",
  "                     whose export failed) and anything it never reached, with",
  "                     that run's options. --workers may be changed.",
  "  --accept-new-host-key 10.69.5.27,…",
  "                     a device whose SSH host key changed is refused (and never sees",
  "                     the password) until you find out why (replaced? reset?) and",
  "                     accept its new key here, by address",
].join("\n");

async function main(): Promise<void> {
  const { values: args } = parseArgs({
    options: {
      nn: { type: "string" },
      "exclude-nn": { type: "string" },
      max: { type: "string" },
      workers: { type: "string" },
      // Exports are the default; --exports is still accepted so older commands keep working.
      exports: { type: "boolean", default: false },
      "no-exports": { type: "boolean", default: false },
      "no-neighbors": { type: "boolean", default: false },
      "targets-only": { type: "boolean", default: false },
      out: { type: "string" },
      retry: { type: "string" },
      "accept-new-host-key": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (args.help) {
    console.log(HELP);
    return;
  }
  const acceptKeys = (args["accept-new-host-key"] ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  if (acceptKeys.length > 0) {
    knownHosts().acceptNewKeys(acceptKeys);
    console.log(`Will accept a new host key from: ${acceptKeys.join(", ")} (${knownHosts().file})`);
  }

  const parseNns = (value?: string) =>
    (value ?? "")
      .split(",")
      .map((v) => Number.parseInt(v.trim(), 10))
      .filter(Number.isFinite);

  // A retry reuses the original run's folder and options.
  const retryDir = args.retry ? path.resolve(args.retry) : null;
  let options: RunOptions;
  if (retryDir) {
    const saved = path.join(retryDir, "run.json");
    if (!existsSync(saved)) throw new Error(`${saved} not found; is ${retryDir} a survey run?`);
    options = JSON.parse(readFileSync(saved, "utf-8")) as RunOptions;
  } else {
    options = {
      nn: parseNns(args.nn),
      excludeNn: parseNns(args["exclude-nn"]),
      max: Number.parseInt(args.max ?? "", 10) || null,
      exports: !args["no-exports"],
      noNeighbors: Boolean(args["no-neighbors"]),
    };
  }
  const workers = Number.parseInt(args.workers ?? "", 10) || 8;

  const outDir = args["targets-only"]
    ? null
    : (retryDir ??
      path.join(
        args.out ? path.resolve(args.out) : DEFAULT_OUT,
        `${surveyRunPrefix(options)}${formatStamp(new Date())}`,
      ));
  if (outDir) mkdirSync(outDir, { recursive: true });
  const logFile = outDir ? path.join(outDir, "survey.log") : null;
  const log = (line: string) => {
    console.log(line);
    if (logFile) appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
  };
  if (retryDir) log(`\n=== Retry of ${retryDir} with options ${JSON.stringify(options)} ===`);
  const partial = partialReasons(options);
  const scopeNote =
    partial.length > 0
      ? `Partial run (${partial.join(", ")}): the other tools won't use it as the fleet inventory unless passed with --inventory.`
      : null;
  if (scopeNote && outDir) log(scopeNote);

  try {
    process.loadEnvFile(".env");
  } catch {
    // No .env; rely on the shell environment.
  }
  const username = process.env.MIKROTIK_SSH_USER;
  const password = process.env.MIKROTIK_SSH_PASSWORD;
  if (!username || !password)
    throw new Error("MIKROTIK_SSH_USER and MIKROTIK_SSH_PASSWORD are required");
  const login: SshLogin = { username, password };
  const { getAllNodes } = await import("../lib/meshdb.ts");

  const onlyNns = new Set(options.nn);
  const excludeNns = new Set(options.excludeNn);

  log("Fetching the OSPF LSDB and MeshDB nodes...");
  const [{ lsdb, source: lsdbSource }, nodes] = await Promise.all([fetchLiveLsdb(), getAllNodes()]);
  log(`OSPF LSDB from ${lsdbSource}`);
  const topology = buildTopology(lsdb);
  // OSPF routers are surveyed as routers: their own addresses aren't followed as neighbours.
  const routerAddresses = ospfRouterAddresses(lsdb);
  // Exits, Supernodes and POPs are surveyed like everything else (reading changes nothing); the
  // planner makes their devices attended.
  const coreNns = new Set<number>();
  for (const node of nodes) {
    if ((node.type === "Supernode" || node.type === "POP") && node.network_number != null) {
      coreNns.add(node.network_number);
    }
  }
  for (const router of topology.routers.values()) {
    if (router.isExit && router.nn !== null) coreNns.add(router.nn);
  }

  const allowed = (nn: number | null) =>
    nn === null
      ? onlyNns.size === 0
      : !excludeNns.has(nn) && (onlyNns.size === 0 || onlyNns.has(nn));

  const routers: Target[] = [
    ...[...topology.routers.values()]
      .filter((r) => r.mgmtIp && r.nn !== null && !SKIPPED_HOSTS.has(r.mgmtIp) && allowed(r.nn))
      .map((r): Target => ({ host: r.mgmtIp as string, nn: r.nn, kind: "router" })),
    // OSPF routers with no 10.69 address (CHRs, core gear on 10.70), at their router ID, only if
    // they're RouterOS. Missed until Dec 2026 (nycmesh-11-chr, nycmesh-713-chr). Their NN comes
    // from their identity, so --nn runs leave them out.
    ...(onlyNns.size > 0
      ? []
      : [...topology.routers.values()]
          .filter((r) => !r.mgmtIp && !SKIPPED_HOSTS.has(r.routerId))
          .map(
            (r): Target => ({ host: r.routerId, nn: null, kind: "router", routerOsOnly: true }),
          )),
  ].slice(0, options.max ?? Number.POSITIVE_INFINITY);

  const notes = [
    `${topology.routers.size} routers in the LSDB; ${routers.length} selected.`,
    `Excluded: ${excludeNns.size} NNs (--exclude-nn). Core NNs (exits, Supernodes, POPs) surveyed too: ${[...coreNns].sort((a, b) => a - b).join(", ") || "none"}.`,
    `Never contacted (SKIPPED_HOSTS): ${[...SKIPPED_HOSTS].map(([host, why]) => `${host} (${why})`).join(", ")}.`,
  ];
  for (const note of notes) log(note);

  if (args["targets-only"] || !outDir) {
    for (const r of routers) console.log(`  NN ${r.nn}\t${r.host}`);
    console.log(`Excluded NNs: ${[...excludeNns].sort((a, b) => a - b).join(", ")}`);
    return;
  }

  // What to survey: everything, or on a retry, what failed plus what was never reached.
  const records: DeviceRecord[] = [];
  let targets: Target[] = routers;
  const queued = new Set<string>();
  if (retryDir) {
    const previous = loadRunRecords(retryDir);
    // Neighbours are retried only if the current rules would still follow them.
    const eligibleNeighbors = new Set(
      previous
        .filter((r) => r.ok)
        .flatMap((r) => neighborTargets(r, routerAddresses).map((t) => t.host)),
    );
    const dropped = previous.filter(
      (r) => !r.ok && r.kind === "neighbor" && !eligibleNeighbors.has(r.host),
    );
    const retry = previous.filter(
      (r) =>
        needsRetry(r, options.exports) &&
        allowed(r.nn) &&
        !SKIPPED_HOSTS.has(r.host) &&
        !dropped.includes(r),
    );
    const kept = previous.filter(
      (r) => !retry.includes(r) && !dropped.includes(r) && !SKIPPED_HOSTS.has(r.host),
    );
    if (dropped.length > 0) {
      log(
        `Dropping ${dropped.length} failed neighbours the survey no longer follows (e.g. SwOS switches).`,
      );
    }
    const previousHosts = new Set(previous.map((r) => r.host));
    // Never reached: routers, and neighbours the current rules would follow (an older run's
    // narrower rules skipped them).
    const unreached = [
      ...routers.filter((r) => !previousHosts.has(r.host)),
      ...discoveredTargets(previous, routerAddresses).filter(
        (t) => !previousHosts.has(t.host) && !SKIPPED_HOSTS.has(t.host) && allowed(t.nn),
      ),
    ];
    records.push(...kept);
    for (const r of previous) queued.add(r.host);
    targets = [
      ...retry.map(
        ({ host, nn, kind, via, viaInterface, seenFrom, routerOsOnly }): Target => ({
          host,
          nn,
          kind,
          ...(via ? { via } : {}),
          ...(viaInterface ? { viaInterface } : {}),
          ...(seenFrom ? { seenFrom } : {}),
          ...(routerOsOnly ? { routerOsOnly } : {}),
        }),
      ),
      ...unreached,
    ];
    if (existsSync(path.join(retryDir, "inventory.json"))) {
      copyFileSync(
        path.join(retryDir, "inventory.json"),
        path.join(retryDir, `inventory.before-retry-${formatStamp(new Date())}.json`),
      );
    }
    log(
      `Keeping ${kept.length} earlier results; retrying ${retry.length} failed and ${unreached.length} never reached.`,
    );
  } else {
    writeFileSync(path.join(outDir, "run.json"), `${JSON.stringify(options, null, 2)}\n`);
  }
  for (const t of targets) queued.add(t.host);

  const progressFile = path.join(outDir, "progress.jsonl");
  log(
    `Surveying ${targets.length} devices with ${workers} workers${options.exports ? ", saving exports" : ""}. Output: ${outDir}`,
  );
  log(`Interrupted or partly failed? Finish it with: pnpm survey:fleet --retry ${outDir}`);

  const start = Date.now();
  const total = () => targets.length + added;
  let added = 0;
  let done = 0;
  let ok = 0;
  let failed = 0;
  let exportsSaved = 0;
  let exportErrors = 0;

  const status = () => {
    const elapsed = Date.now() - start;
    const eta = done > 0 ? formatDuration((elapsed / done) * (total() - done)) : "?";
    return `${done}/${total()} done · ${ok} ok · ${failed} failed${options.exports ? ` · ${exportsSaved} exports (${exportErrors} failed)` : ""} · ${formatDuration(elapsed)} elapsed · ETA ${eta}`;
  };
  const heartbeat = setInterval(() => log(`── ${status()}`), 30_000);
  heartbeat.unref();
  process.once("SIGINT", () => {
    log(`\nInterrupted at ${status()}.\nResume with: pnpm survey:fleet --retry ${outDir}`);
    process.exit(130);
  });

  const leaseMisses: { host: string; nn: number | null; via?: string; error?: string }[] = [];
  const surveyOne = async (target: Target, enqueue: (t: Target) => void) => {
    const record = await withDeadline(
      surveyDevice(target, login, { exports: options.exports, outDir }),
      DEVICE_DEADLINE_MS,
      target.host,
    ).catch((error): DeviceRecord => ({ ...target, ok: false, error: message(error) }));
    // A lease candidate that isn't RouterOS over SSH (SwOS switch, SSH off, not a MikroTik after
    // all): not a fleet device this tool can survey. Listed in lease-misses.json, not the inventory.
    if (!record.ok && target.fromLease && isLeaseMiss(record.error ?? "")) {
      leaseMisses.push({ host: target.host, nn: target.nn, via: target.via, error: record.error });
      done += 1;
      return;
    }
    records.push(record);
    appendFileSync(progressFile, `${JSON.stringify(record)}\n`);

    done += 1;
    if (record.ok) ok += 1;
    else failed += 1;
    if (record.exportFile) exportsSaved += 1;
    if (record.exportError) exportErrors += 1;

    // Every device's neighbours: radios, switches and 60 GHz links hang off each other too.
    if (record.ok && !options.noNeighbors) {
      for (const n of neighborTargets(record, routerAddresses)) {
        if (queued.has(n.host) || SKIPPED_HOSTS.has(n.host) || !allowed(n.nn)) continue;
        queued.add(n.host);
        added += 1;
        enqueue(n);
      }
    }

    const line = record.ok
      ? `${record.model ?? "?"} ${record.rosVersion ?? ""}${record.exportError ? ` (export failed: ${record.exportError})` : ""}`
      : `FAILED: ${record.error}`;
    log(
      `[${done}/${total()}] NN ${record.nn ?? "?"} ${record.host} ${record.kind}: ${line} (${formatDuration(record.durationMs ?? 0)})`,
    );
  };
  await runPool(targets, workers, surveyOne);
  // DHCP leases: matching them against MikroTik MACs needs every neighbour table, so they're
  // followed after each pass, until a pass finds nothing new (their neighbours too, above).
  for (let pass = 1; !options.noNeighbors && pass <= 5; pass++) {
    const more = discoveredTargets(records, routerAddresses).filter(
      (t) => !queued.has(t.host) && !SKIPPED_HOSTS.has(t.host) && allowed(t.nn),
    );
    if (more.length === 0) break;
    for (const t of more) queued.add(t.host);
    added += more.length;
    log(`Pass ${pass + 1}: ${more.length} more devices found from DHCP leases and neighbours`);
    await runPool(more, workers, surveyOne);
  }
  clearInterval(heartbeat);
  log(`── ${status()}`);
  if (leaseMisses.length > 0) {
    writeFileSync(
      path.join(outDir, "lease-misses.json"),
      `${JSON.stringify(leaseMisses, null, 2)}\n`,
    );
    notes.push(
      `${leaseMisses.length} DHCP-lease candidates with a MikroTik MAC aren't RouterOS over SSH (SwOS, SSH off): not surveyed, no password sent; see lease-misses.json.`,
    );
  }

  const unique = dedupeBySerial(records);
  notes.push(
    `Took ${formatDuration(Date.now() - start)}; ${records.length - unique.length} duplicate devices removed by serial number.`,
  );
  unique.sort((a, b) => (a.nn ?? 1e9) - (b.nn ?? 1e9) || a.host.localeCompare(b.host));
  writeFileSync(path.join(outDir, "inventory.json"), `${JSON.stringify(unique, null, 2)}\n`);
  writeFileSync(path.join(outDir, "inventory.csv"), toCsv(unique));
  const summary = summarize(unique, notes);
  writeFileSync(path.join(outDir, "summary.md"), summary);
  log(`\n${summary}\nWrote ${outDir}`);
  if (scopeNote) log(scopeNote);
  const changedKeys = unique.filter((r) => /host key for .* changed/.test(r.error ?? ""));
  if (changedKeys.length > 0) {
    log(
      `\nHOST KEY CHANGED on ${changedKeys.length} device${changedKeys.length === 1 ? "" : "s"}, not logged in to: ${changedKeys.map((r) => `NN ${r.nn ?? "?"} ${r.host}`).join(", ")}.`,
    );
    log(
      "Something else may be answering at those addresses. Find out why each changed (replaced? reset?) before accepting it with --accept-new-host-key.",
    );
  }
  const remaining = unique.filter((r) => needsRetry(r, options.exports)).length;
  if (remaining > 0) {
    log(`${remaining} devices failed. Try them again with: pnpm survey:fleet --retry ${outDir}`);
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Exit when done: a device that hit the per-device deadline can leave a connection open, which
  // would otherwise keep the process waiting after everything is written (Dec 2026).
  main().then(
    () => process.exit(0),
    (error) => {
      console.error(error);
      process.exit(1);
    },
  );
}
