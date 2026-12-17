/**
 * Upgrade wave planner: which devices to reboot onto fixed RouterOS, in what
 * order, and which ones are safe to reboot at the same time.
 *
 * The first step of the runbook in upgrade/README.md. It's
 * read-only: it reads the fleet survey's inventory and RouterOS exports, the live
 * OSPF LSDB, MeshDB active installs and (optionally) UISP, and connects to no device.
 *
 * Model:
 * - Each device is anchored to an OSPF router: a router to itself, a neighbour
 *   (bridged radio) to the router that saw it. A neighbour's reboot only drops
 *   a link at that router, so modelling it as the router going down is a safe
 *   overestimate.
 * - A device's outage = the routers that lose every path to an exit while its
 *   anchor is down (the anchor included), and the nodes and installs behind them.
 *   Its own NN always counts, even when the NN has another router. The anchor's
 *   transit networks go down with it.
 * - Layer 2 (lib/link-model.ts): an OSPF adjacency between two other nodes can
 *   physically run through the device (an unisolated mesh/wds bridge, two stations
 *   on its AP, a VLAN it relays). Those adjacencies go down with it. The worst case
 *   also takes down the ones the data can't rule out (no fleet export of a router,
 *   or two radios that could meet in its switch). Everything that decides safety
 *   (attended, order, waves, installs per wave) uses the worst case.
 * - PoE: a router's reboot is assumed to cut power to the radios behind it, so
 *   adjacencies riding on them go down too: the MikroTiks the survey saw bridged
 *   behind it, and UISP's radios at its node (any router there may power them).
 * - Ordering: e goes before d when e's anchor is in d's outage. Downstream before
 *   upstream: if d fails, nothing still waiting is stranded behind it. A
 *   neighbour goes before the router it's anchored to.
 * - A wave only takes devices whose outages are disjoint, and whose joint outage
 *   is no bigger than the sum of their outages (no two devices are each other's
 *   backup). It's capped in size and in installs at risk.
 * - Phases: canary (leaves, one per board/architecture class per round), automatic
 *   waves, attended (outage above --attended-above installs, on the runner's
 *   path, or named; one per wave), and manual (not placeable in OSPF,
 *   unreachable, unknown version, or no newer fixed target).
 * - Attended and excluded NNs come from planner.json, each with a reason;
 *   --canary-nn adds a reachable device for one plan; the runner's NN from
 *   FLEET_MGMT_NN. See planner-config.ts.
 * - Evidence for the layer-2 model: the fleet survey's RouterOS exports (the
 *   newest per device under the data dir) and, optionally, UISP's stations and
 *   radio links. --no-link-model plans on the LSDB alone.
 *
 * Usage (from the repo root, with .env present):
 *   pnpm plan:fleet-upgrade                           # newest inventory in data/
 *   pnpm plan:fleet-upgrade --canary-nn 227 --waves-per-night 12
 *   pnpm plan:fleet-upgrade --help
 */

import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";

import { FLEET_DATA_DIR } from "../lib/data-dir.ts";
import { formatStamp, writeFileAtomic } from "../lib/files.ts";
import { type FleetConfigs, loadFleetConfigs } from "../lib/fleet-configs.ts";
import { warnIfStale } from "../lib/freshness.ts";
import { type InventoryDevice, loadInventory } from "../lib/inventory.ts";
import {
  type LinkModelSummary,
  buildLinkModel,
  hostKey,
  nnFromDeviceName,
  routerKey,
  uispKey,
} from "../lib/link-model.ts";
import {
  type LsdbSnapshot,
  checkWindow,
  collectLsdbWindow,
  loadSnapshots,
  saveWindow,
  stableLsdb,
  summarizeWindow,
  topologyFacts,
} from "../lib/lsdb-window.ts";
import { fetchLiveLsdb } from "../lib/lsdb.ts";
import {
  DEFAULT_OSPF_API_PREFIX,
  type Lsdb,
  type OspfTopology,
  attachStationNodes,
  attachSubnetNodes,
  attributeUnnumberedRouters,
  buildTopology,
  computeExitTree,
  findSubnetHosts,
  siteNnMap,
} from "../lib/ospf.ts";
import {
  emptyPlannerConfig,
  loadPlannerConfig,
  plannerConfigFile,
  resolveMgmtNns,
  withCanaryNns,
  withCommandLineNns,
} from "./planner-config.ts";
import {
  type UpgradeNeed,
  type VersionPolicy,
  describeV7Fixed,
  loadVersionPolicy,
  upgradeNeed,
  upgradeTarget,
  versionsFile,
} from "./versions.ts";

const DEFAULT_FLEET_DATA = FLEET_DATA_DIR;
/**
 * How long the planner watches the LSDB, and how often. The OSPF API publishes about once a
 * minute; 15 minutes saw most of the links that flap (2026-12-14 capture, upgrade/lsdb-churn.ts).
 */
const DEFAULT_LSDB_WINDOW_MIN = 15;
const DEFAULT_LSDB_INTERVAL_SEC = 30;

// ── Versions ──────────────────────────────────────────────────────────────
// The thresholds are in versions.json; see versions.ts.

export {
  type RosVersion,
  type UpgradeNeed,
  type VersionPolicy,
  parseRosVersion,
  upgradeNeed,
} from "./versions.ts";

// ── Inputs ────────────────────────────────────────────────────────────────

export interface PlanOptions {
  /** Fixed versions and the v6/v7 targets (versions.json), recorded in the plan. */
  versions: VersionPolicy;
  /** Devices per wave. */
  maxWaveSize: number;
  /** Installs at risk per wave, summed over its devices. */
  maxInstallsPerWave: number;
  /** Devices whose outage cuts off more installs than this are attended, one per wave. */
  attendedAbove: number;
  /** Automatic waves per night (e.g. 03:00–06:00 at ~12 minutes a wave). */
  wavesPerNight: number;
  /** Attended waves per night. */
  attendedPerNight: number;
  /** Automatic canaries to pick, one board/architecture class at a time. */
  canaries: number;
  /** Extra canaries (--canary-nn) on top of the automatic ones, if they're leaves. */
  canaryNns: number[];
  /** NNs whose devices are always attended (e.g. hubs), whatever their outage. */
  attendedNns: number[];
  /**
   * Core NNs: MeshDB Supernodes and POPs. Their devices, and every exit's (from the LSDB), are
   * always attended, whatever the outage model says (backup paths make it rate them low-risk),
   * so they're never automatic and never canaries.
   */
  coreNns?: number[];
  /** NNs left out of the plan altogether. */
  excludeNns: number[];
  /** Why each named NN (attended, exclude, --canary-nn) is there, keyed by NN. */
  nnNotes?: Record<string, string>;
  /** The planner.json the named NNs came from ("none" without one). */
  plannerConfig?: string;
  /**
   * NN(s) the upgrade runner sits at (FLEET_MGMT_NN). Losing the path to it
   * counts as an outage too: a device on the runner's path is attended, and
   * goes after everything it would cut the runner off from. Empty only with
   * --mgmt-nn none.
   */
  mgmtNns: number[];
}

export const DEFAULT_OPTIONS: Omit<PlanOptions, "versions"> = {
  maxWaveSize: 25,
  maxInstallsPerWave: 60,
  attendedAbove: 15,
  wavesPerNight: 15,
  attendedPerNight: 6,
  canaries: 12,
  canaryNns: [],
  attendedNns: [],
  excludeNns: [],
  mgmtNns: [],
};

export interface PlanInput {
  devices: InventoryDevice[];
  /**
   * The mesh to plan on: with an LSDB window, its stable LSDB (only what was up throughout).
   * Which routers can be placed, and whether they reach an exit and the runner, come from it.
   */
  topology: OspfTopology;
  /**
   * The same mesh at the other moments of the LSDB window (one per distinct topology). A
   * device's outage is the worst over these and `topology`: everything it cut off at any
   * moment. It catches what the stable LSDB alone misses: routers that are only there some of
   * the time, but are cut off by the device when they are.
   */
  alsoTopologies?: OspfTopology[];
  /** Active installs per NN. */
  activeByNn: Map<number, number>;
  /** Nodes without a router, keyed by NN, with the NN of the AP their station hangs off. */
  stationParents?: Map<number, number>;
  /**
   * Device keys (lib/link-model.ts) of radios at each NN that the inventory doesn't list
   * (UISP's): a router's reboot is assumed to cut their PoE.
   */
  nodeRadios?: Map<number, string[]>;
  options: PlanOptions;
}

// ── Output ────────────────────────────────────────────────────────────────

export type Phase = "canary" | "automatic" | "attended" | "manual" | "skip";

/**
 * Why a device is attended. "core": at an exit or a Supernode/POP. "management-path": its
 * reboot may cut the runner off from routers (worst case). "outage": it cuts off more than
 * --attended-above installs (worst case). "named": planner.json / --attended-nn.
 */
export type AttendedReason = "core" | "management-path" | "outage" | "named";

/**
 * Whether a person still says go before this device with the runner's --attended-continuous:
 * core nodes and devices on the runner's path. So does every attended device from a plan that
 * didn't record why (made before attendedBecause existed): re-plan to run those continuously.
 */
export function asksEvenWhenContinuous(device: PlannedDevice): boolean {
  if (device.phase !== "attended") return false;
  const because = device.attendedBecause;
  if (!because) return true;
  return because.includes("core") || because.includes("management-path");
}

export interface PlannedDevice {
  host: string;
  nn: number | null;
  kind: "router" | "neighbor";
  via: string | null;
  identity: string;
  boardName: string;
  architecture: string;
  rosVersion: string;
  need: UpgradeNeed;
  phase: Phase;
  /** Why the device is skipped, manual or attended. */
  reason: string;
  /**
   * Attended devices: every reason that applies (`reason` describes the first). The runner's
   * --attended-continuous still asks before "core" and "management-path" devices. Absent in
   * plans from before it was recorded: the runner then asks before every attended device.
   */
  attendedBecause?: AttendedReason[];
  /** OSPF router this device's outage is modelled on; null when it can't be placed. */
  anchorRouter: string | null;
  /** NNs that lose their way out while this device reboots (its own included). */
  outageNns: number[];
  outageInstalls: number;
  /**
   * Worst case: also counting adjacencies that may run through its equipment (layer 2, see
   * the header). Absent in plans from before the layer-2 model: then the same as above.
   */
  outageNnsWorstCase?: number[];
  outageInstallsWorstCase?: number;
  /** Routers the runner can't reach while this device reboots, beyond those cut off from the exits. */
  cutsOffManagement: number;
  cutsOffManagementWorstCase?: number;
  /** Hosts that have to be upgraded before this one. */
  after: string[];
  night: number | null;
  wave: number | null;
}

export interface Wave {
  /** 1-based, across the whole plan. */
  index: number;
  night: number;
  phase: "canary" | "automatic" | "attended";
  hosts: string[];
  /** Summed over its devices, worst case. */
  installsAtRisk: number;
}

/** The LSDB window a plan was made on (lib/lsdb-window.ts). */
export interface PlanLsdbWindow {
  /** How long the LSDB was watched (with --lsdb: from the first snapshot to the last). */
  minutes: number;
  from: string;
  to: string;
  /** Distinct snapshots, and distinct topologies among them. */
  snapshots: number;
  topologies: number;
  sources: string[];
  /** Adjacencies, routers and exits that weren't the same throughout. */
  changedLinks: number;
  changedRouters: number;
  changedExits: number;
  /** The links that changed most, by NN. */
  topLinks: { link: string; changes: number; upShare: number }[];
  /** Snapshots left out (partial LSDBs). */
  dropped: string[];
  /** Where the snapshots were saved (for --lsdb); null when they came from files. */
  saved: string | null;
}

export interface UpgradePlan {
  generatedAt: string;
  inventory: string;
  /** The newest LSDB snapshot's own timestamp. */
  lsdbUpdated: string;
  /** The window of snapshots it was planned on. Absent in plans from before windows. */
  lsdbWindow?: PlanLsdbWindow;
  installsSource: string;
  /**
   * The file beside the plan with what else it was planned on (PlanContext), for the runner to
   * recheck each wave on a fresh LSDB window. Absent in plans from before the recheck.
   */
  context?: string;
  /** The layer-2 model the outages rest on; null when planned on the LSDB alone. */
  linkModel?: {
    note: string;
    summary: LinkModelSummary | null;
  };
  options: PlanOptions;
  counts: Record<Phase, number>;
  waves: Wave[];
  devices: PlannedDevice[];
  warnings: string[];
}

// ── Reachability ──────────────────────────────────────────────────────────

/** What's down while a device reboots. */
export interface RebootOutage {
  /** Routers whose OSPF vertex goes down; transit networks they host go with them. */
  routers: ReadonlySet<string>;
  /** Device keys (lib/link-model.ts): adjacencies riding on any of them go down too. */
  devices?: ReadonlySet<string>;
}

/**
 * Router-level reachability: with `outage` down, which routers still have a path
 * to `targets` (default: the exits). With `direction: "from"`, which routers the
 * targets can still reach instead. An adjacency goes down with a device it rides
 * on (OspfEdge.carriers; with `worstCase`, maybeCarriers too), and a transit
 * network with the router that hosts it (createDeviceOutageCheck in ospf.ts does
 * the same "to the exits" for one device).
 */
export function createRouterReachability(
  topology: OspfTopology,
  targets?: string[],
  direction: "to" | "from" = "to",
  { worstCase = false }: { worstCase?: boolean } = {},
): (outage: RebootOutage) => Set<string> {
  const adjacency = new Map<string, { next: string; carriers: string[] }[]>();
  for (const [source, list] of topology.edges) {
    for (const edge of list) {
      // Walking "to": from the targets backwards along each edge.
      const [from, to] = direction === "to" ? [edge.target, source] : [source, edge.target];
      const carriers = [...(edge.carriers ?? []), ...(worstCase ? (edge.maybeCarriers ?? []) : [])];
      const entries = adjacency.get(from) ?? [];
      entries.push({ next: to, carriers });
      adjacency.set(from, entries);
    }
  }
  const starts =
    targets ?? [...topology.routers.values()].filter((r) => r.isExit).map((r) => r.routerId);

  return ({ routers: downRouters, devices = new Set() }) => {
    const isDown = (vertex: string) => {
      if (downRouters.has(vertex)) return true;
      const host = topology.networkHost.get(vertex);
      return host !== undefined && downRouters.has(host);
    };
    const seen = new Set<string>();
    const stack: string[] = [];
    for (const start of starts) {
      if (isDown(start) || seen.has(start)) continue;
      seen.add(start);
      stack.push(start);
    }
    while (stack.length > 0) {
      const vertex = stack.pop() as string;
      for (const { next, carriers } of adjacency.get(vertex) ?? []) {
        if (seen.has(next) || isDown(next)) continue;
        if (devices.size > 0 && carriers.some((key) => devices.has(key))) continue;
        seen.add(next);
        stack.push(next);
      }
    }
    const routers = new Set<string>();
    for (const vertex of seen) if (topology.routers.has(vertex)) routers.add(vertex);
    return routers;
  };
}

// ── Planning ──────────────────────────────────────────────────────────────

interface Work {
  device: PlannedDevice;
  /** What goes down while it reboots: its anchor router and its device keys. */
  failure: { routers: Set<string>; devices: Set<string> };
  /** Routers cut off, worst case (anchor included). */
  outageRouters: Set<string>;
  /** NNs cut off, worst case. */
  outageNnSet: Set<number>;
  before: Set<Work>;
  /** Devices that have to wait for this one. */
  dependents: Set<Work>;
  height: number;
}

/**
 * Every device's phase, reason and outage (worst over the window), before ordering, canaries
 * and waves. With `only`, just those hosts (the rest of the inventory still counts for PoE).
 */
function classify(input: PlanInput, only?: ReadonlySet<string>) {
  const { topology, activeByNn, options } = input;
  const stationParents = input.stationParents ?? new Map<number, number>();
  const warnings: string[] = [];
  const excluded = new Set(options.excludeNns);
  const attendedNns = new Set(options.attendedNns ?? []);
  const coreNns = new Set(options.coreNns ?? []);
  const exitNns = new Set<number>();
  // An exit at any moment of the window counts: one whose default route came and went isn't
  // in the stable topology, but is still core.
  for (const router of [topology, ...(input.alsoTopologies ?? [])].flatMap((t) => [
    ...t.routers.values(),
  ])) {
    if (router.isExit && router.nn !== null) exitNns.add(router.nn);
  }
  const note = (nn: number, fallback: string) => options.nnNotes?.[String(nn)] ?? fallback;

  const mgmtNns = new Set(options.mgmtNns);
  // One view per moment of the LSDB window: the primary (stable) topology first.
  const makeView = (t: OspfTopology) => {
    const toExit = createRouterReachability(t);
    const toExitWorst = createRouterReachability(t, undefined, "to", { worstCase: true });
    const mgmtRouters = [...t.routers.values()]
      .filter((r) => r.nn !== null && mgmtNns.has(r.nn))
      .map((r) => r.routerId);
    const mgmtReach = (worstCase: boolean) =>
      mgmtRouters.length
        ? {
            to: createRouterReachability(t, mgmtRouters, "to", { worstCase }),
            from: createRouterReachability(t, mgmtRouters, "from", { worstCase }),
          }
        : null;
    const mgmt = { verified: mgmtReach(false), worst: mgmtReach(true) };
    /** Routers the runner can manage: both directions between it and them work. */
    const manageable = (outage: RebootOutage, worstCase = false) => {
      const reach = worstCase ? mgmt.worst : mgmt.verified;
      if (!reach) return null;
      const there = reach.to(outage);
      const back = reach.from(outage);
      return new Set([...there].filter((id) => back.has(id)));
    };
    const nnsOf = (routers: Iterable<string>) => {
      const nns = new Set<number>();
      for (const id of routers) {
        const nn = t.routers.get(id)?.nn;
        if (nn != null) nns.add(nn);
      }
      return nns;
    };
    const nothingDown: RebootOutage = { routers: new Set() };
    const connected = toExit(nothingDown);
    const managedNow = manageable(nothingDown);
    const connectedNns = nnsOf(connected);
    /**
     * At this moment, while `outage` is down: the routers that lose their way out (the down
     * routers included), the routers only the runner loses, and the NNs that lose their way out.
     */
    const lose = (outage: RebootOutage, worstCase: boolean) => {
      const still = (worstCase ? toExitWorst : toExit)(outage);
      const cutOff = new Set<string>(outage.routers);
      for (const id of connected) if (!still.has(id)) cutOff.add(id);
      // Routers only the runner loses: still on the internet at this moment, but unreachable.
      const mgmtLost = new Set<string>();
      const managedStill = managedNow ? manageable(outage, worstCase) : null;
      if (managedNow && managedStill) {
        for (const id of managedNow) if (!managedStill.has(id) && !cutOff.has(id)) mgmtLost.add(id);
      }
      const stillNns = nnsOf(still);
      const nns = new Set<number>();
      for (const nn of connectedNns) if (!stillNns.has(nn)) nns.add(nn);
      return { cutOff, mgmtLost, nns };
    };
    return { topology: t, mgmtRouters, connected, managedNow, lose };
  };
  const views = [topology, ...(input.alsoTopologies ?? [])].map(makeView);
  const primary = views[0] as ReturnType<typeof makeView>;
  if (mgmtNns.size > 0 && primary.mgmtRouters.length === 0) {
    warnings.push(
      `runner NN ${options.mgmtNns.join(",")} (FLEET_MGMT_NN / --mgmt-nn): no such router in the LSDB; ignored`,
    );
  }
  const connected = primary.connected;
  const managedNow = primary.managedNow;
  const routerByIp = new Map<string, string>();
  for (const router of topology.routers.values()) {
    routerByIp.set(router.routerId, router.routerId);
    if (router.mgmtIp) routerByIp.set(router.mgmtIp, router.routerId);
  }
  /** Routers (by router ID or address) the window saw only some of the time. */
  const windowed = views.length > 1;
  const seenSometimes = new Set<string>();
  for (const view of views.slice(1)) {
    for (const r of view.topology.routers.values()) {
      if (routerByIp.has(r.routerId)) continue;
      seenSometimes.add(r.routerId);
      if (r.mgmtIp) seenSometimes.add(r.mgmtIp);
    }
  }
  // What a router's reboot powers down with it (PoE): the radios the survey saw bridged behind
  // it, and the node's other radios. Not for 10.70.x routers placed at a node (VMs, VPN servers).
  const poweredBy = new Map<string, string[]>();
  for (const device of input.devices) {
    if (device.kind !== "neighbor" || !device.via) continue;
    const router = routerByIp.get(device.via);
    if (!router) continue;
    poweredBy.set(router, [...(poweredBy.get(router) ?? []), hostKey(device.host)]);
  }
  const routerDevices = (routerId: string) => {
    const router = topology.routers.get(routerId);
    const radios =
      router && router.nn !== null && !router.nnInferred
        ? (input.nodeRadios?.get(router.nn) ?? [])
        : [];
    return [routerKey(routerId), ...(poweredBy.get(routerId) ?? []), ...radios];
  };
  const withStations = (nns: Set<number>) => {
    for (let changed = true; changed; ) {
      changed = false;
      for (const [nn, apNn] of stationParents) {
        if (!nns.has(nn) && nns.has(apNn)) {
          nns.add(nn);
          changed = true;
        }
      }
    }
    return nns;
  };
  const installsIn = (nns: Iterable<number>) => {
    let total = 0;
    for (const nn of nns) total += activeByNn.get(nn) ?? 0;
    return total;
  };

  /**
   * While `outage` is down, at any moment of the window: the routers that lose their way out
   * or that the runner can't reach (the down routers included), the NNs that lose their way
   * out (members' outage), and how many routers only the runner loses (at some moment, while
   * they still had their way out).
   */
  const outageOf = (outage: RebootOutage, worstCase = false) => {
    const routers = new Set<string>();
    const mgmtLost = new Set<string>();
    const nns = new Set<number>();
    for (const view of views) {
      const lost = view.lose(outage, worstCase);
      for (const id of lost.cutOff) routers.add(id);
      for (const id of lost.mgmtLost) mgmtLost.add(id);
      for (const nn of lost.nns) nns.add(nn);
    }
    // Judged per moment: a router the runner loses while it's still on the internet counts,
    // even if it's cut off altogether at some other moment.
    for (const id of mgmtLost) routers.add(id);
    return { routers, nns, mgmtOnly: mgmtLost.size };
  };

  // ── Classify every device ──────────────────────────────────────────────

  const seenHosts = new Set<string>();
  const planned: PlannedDevice[] = [];
  const work: Work[] = [];
  for (const device of input.devices) {
    if (seenHosts.has(device.host)) continue;
    seenHosts.add(device.host);
    if (only && !only.has(device.host)) continue;
    const need = device.ok ? upgradeNeed(device.rosVersion, options.versions) : "unknown";
    const item: PlannedDevice = {
      host: device.host,
      nn: device.nn,
      kind: device.kind,
      via: device.via ?? null,
      identity: device.identity ?? "",
      boardName: device.boardName ?? device.model ?? "",
      architecture: device.architecture ?? "",
      rosVersion: device.rosVersion ?? "",
      need,
      phase: "skip",
      reason: "",
      anchorRouter: null,
      outageNns: [],
      outageInstalls: 0,
      cutsOffManagement: 0,
      after: [],
      night: null,
      wave: null,
    };
    planned.push(item);

    if (device.nn !== null && excluded.has(device.nn)) {
      item.reason = `excluded: ${note(device.nn, "--exclude-nn")}`;
      continue;
    }
    if (need === "fixed") {
      item.reason = "already on a fixed version";
      continue;
    }
    if (need === "unknown") {
      item.phase = "manual";
      item.reason = device.ok
        ? `can't read version "${device.rosVersion ?? ""}"`
        : `not reached by the survey${device.error ? `: ${device.error}` : ""}`;
      continue;
    }

    const anchorIp = device.kind === "router" ? device.host : device.via;
    const anchor = anchorIp ? (routerByIp.get(anchorIp) ?? null) : null;
    item.anchorRouter = anchor;
    if (anchor) {
      // The anchor router (a neighbour is modelled as its router going down), and the
      // equipment layer-2 links can ride on: the router, the radios it powers, and the
      // device's own export.
      const failure = {
        routers: new Set([anchor]),
        devices: new Set([...routerDevices(anchor), hostKey(device.host)]),
      };
      const anchorNn = topology.routers.get(anchor)?.nn;
      const placed = (worstCase: boolean) => {
        const outage = outageOf(failure, worstCase);
        if (device.nn !== null) outage.nns.add(device.nn);
        if (anchorNn != null) outage.nns.add(anchorNn);
        withStations(outage.nns);
        return outage;
      };
      const outage = placed(false);
      const worst = placed(true);
      item.outageNns = [...outage.nns].sort((a, b) => a - b);
      item.outageInstalls = installsIn(outage.nns);
      item.cutsOffManagement = outage.mgmtOnly;
      item.outageNnsWorstCase = [...worst.nns].sort((a, b) => a - b);
      item.outageInstallsWorstCase = installsIn(worst.nns);
      item.cutsOffManagementWorstCase = worst.mgmtOnly;
      work.push({
        device: item,
        failure,
        outageRouters: worst.routers,
        outageNnSet: worst.nns,
        before: new Set(),
        dependents: new Set(),
        height: 0,
      });
    }

    if (need === "upgrade-v7" && !upgradeTarget(device.rosVersion, options.versions)) {
      item.phase = "manual";
      item.reason = `on ${device.rosVersion || "an unreadable version"}: no newer fixed v7 target than ${options.versions.v7.target}`;
    } else if (!anchor) {
      item.phase = "manual";
      item.reason =
        device.kind === "router"
          ? seenSometimes.has(device.host)
            ? "router not in the OSPF LSDB throughout the planning window (it came and went)"
            : "router not in the OSPF LSDB"
          : `can't place the router it was seen from (${device.via ?? "none"})`;
    } else if (!connected.has(anchor)) {
      item.phase = "manual";
      item.reason = windowed
        ? "no route to an exit that held up throughout the planning window"
        : "no route to an exit right now";
    } else if (managedNow && !managedNow.has(anchor)) {
      item.phase = "manual";
      item.reason = windowed
        ? "no route from the management host that held up throughout the planning window"
        : "no route from the management host right now";
    } else if (device.nn !== null && (exitNns.has(device.nn) || coreNns.has(device.nn))) {
      item.phase = "attended";
      item.reason = `core node (${exitNns.has(device.nn) ? "exit" : "Supernode/POP"}): always attended${item.outageInstalls ? `; ${item.outageInstalls} installs cut off while it reboots` : ""}`;
    } else if ((item.cutsOffManagementWorstCase ?? 0) > 0) {
      item.phase = "attended";
      item.reason =
        item.cutsOffManagement > 0
          ? `on the management host's path: the runner loses ${item.cutsOffManagement} more routers while it reboots`
          : `may be on the management host's path: the runner could lose ${item.cutsOffManagementWorstCase} more routers while it reboots (links that may run through its equipment)`;
    } else if ((item.outageInstallsWorstCase ?? 0) > options.attendedAbove) {
      item.phase = "attended";
      item.reason =
        item.outageInstallsWorstCase === item.outageInstalls
          ? `${item.outageInstalls} installs cut off while it reboots`
          : `${item.outageInstalls} installs cut off while it reboots, up to ${item.outageInstallsWorstCase} counting links that may run through its equipment`;
    } else if (device.nn !== null && attendedNns.has(device.nn)) {
      item.phase = "attended";
      item.reason = `named attended: ${note(device.nn, "--attended-nn")}`;
    } else {
      item.phase = "automatic";
    }
    if (item.phase === "attended") {
      // Every reason that applies, not just the first: the runner decides from these whether a
      // person still has to say go with --attended-continuous.
      const because: AttendedReason[] = [];
      if (device.nn !== null && (exitNns.has(device.nn) || coreNns.has(device.nn)))
        because.push("core");
      if ((item.cutsOffManagementWorstCase ?? 0) > 0) because.push("management-path");
      if ((item.outageInstallsWorstCase ?? 0) > options.attendedAbove) because.push("outage");
      if (device.nn !== null && attendedNns.has(device.nn)) because.push("named");
      item.attendedBecause = because;
    }
  }

  return { planned, work, outageOf, warnings, note };
}

/** What the planner makes of some devices on a (fresh) LSDB window: see assessDevices. */
export interface DeviceAssessment {
  /** Phase and reason as a fresh plan would give them ("automatic" before canaries are picked). */
  device: PlannedDevice;
  /** Routers cut off, worst case over the window (its anchor included); empty if not placed. */
  outageRouters: ReadonlySet<string>;
  /** NNs cut off, worst case over the window. */
  outageNns: ReadonlySet<number>;
}

/**
 * The planner's verdict on a few devices, without ordering or waves: what the runner checks a
 * wave against right before rebooting it (wave-recheck.ts). `jointOutage` is the routers cut
 * off, worst case, while all the given hosts are down at once (the planner's backup check).
 */
export function assessDevices(
  input: PlanInput,
  hosts: Iterable<string>,
): {
  assessments: Map<string, DeviceAssessment>;
  jointOutage: (hosts: string[]) => Set<string>;
} {
  const { planned, work, outageOf } = classify(input, new Set(hosts));
  const byHost = new Map(work.map((w) => [w.device.host, w]));
  const assessments = new Map<string, DeviceAssessment>();
  for (const device of planned) {
    const w = byHost.get(device.host);
    assessments.set(device.host, {
      device,
      outageRouters: w?.outageRouters ?? new Set(),
      outageNns: w?.outageNnSet ?? new Set(),
    });
  }
  const jointOutage = (hosts: string[]) => {
    const down = { routers: new Set<string>(), devices: new Set<string>() };
    for (const host of hosts) {
      const w = byHost.get(host);
      if (!w) continue;
      for (const r of w.failure.routers) down.routers.add(r);
      for (const key of w.failure.devices) down.devices.add(key);
    }
    return outageOf(down, true).routers;
  };
  return { assessments, jointOutage };
}

export function planUpgrade(
  input: PlanInput,
): Omit<UpgradePlan, "inventory" | "lsdbUpdated" | "installsSource" | "generatedAt"> {
  const { options } = input;
  const { planned, work, outageOf, warnings, note } = classify(input);

  // ── Ordering: downstream before upstream ───────────────────────────────

  const byAnchor = new Map<string, Work[]>();
  for (const w of work) {
    const list = byAnchor.get(w.device.anchorRouter as string) ?? [];
    list.push(w);
    byAnchor.set(w.device.anchorRouter as string, list);
  }
  for (const d of work) {
    for (const routerId of d.outageRouters) {
      for (const e of byAnchor.get(routerId) ?? []) {
        if (e === d) continue;
        if (routerId === d.device.anchorRouter) {
          // Same anchor: only a neighbour goes before its router.
          if (!(e.device.kind === "neighbor" && d.device.kind === "router")) continue;
        }
        d.before.add(e);
        e.dependents.add(d);
      }
    }
  }
  for (const w of work) {
    w.device.after = [...w.before].map((e) => e.device.host).sort();
  }

  // ── Canaries: leaves, sampled across board/architecture classes ────────

  const isLeaf = (w: Work) =>
    w.device.phase === "automatic" && w.before.size === 0 && w.dependents.size === 0;

  // --canary-nn: the device a person can reach tonight, if it's a leaf.
  const canaryNns = new Set(options.canaryNns);
  for (const w of work) {
    if (w.device.nn !== null && canaryNns.has(w.device.nn) && w.device.phase === "automatic") {
      if (isLeaf(w)) {
        w.device.phase = "canary";
        w.device.reason = `named canary: ${note(w.device.nn, "--canary-nn")}`;
      } else {
        warnings.push(
          `named canary NN ${w.device.nn}: ${w.device.host} isn't a leaf (others depend on it or it waits on others); left in the automatic waves`,
        );
      }
    }
  }
  for (const nn of canaryNns) {
    if (planned.some((d) => d.nn === nn && d.phase === "canary")) continue;
    const here = planned.filter((d) => d.nn === nn);
    const why = here.length
      ? here.map((d) => `${d.host} is ${d.phase}${d.reason ? ` (${d.reason})` : ""}`).join("; ")
      : "no devices there in the inventory";
    warnings.push(`named canary NN ${nn}: no canary there: ${why}`);
  }

  // The rest are automatic: one per board/architecture class before a second
  // from any class, then another round, until --canaries.
  const canaryClass = (w: Work) =>
    `${w.device.boardName || "unknown board"} (${w.device.architecture || "unknown arch"})`;
  const byClass = new Map<string, Work[]>();
  for (const w of work) {
    if (!isLeaf(w)) continue;
    const key = canaryClass(w);
    const list = byClass.get(key) ?? [];
    list.push(w);
    byClass.set(key, list);
  }
  for (const list of byClass.values()) {
    // Some installs (so members would notice a problem), but as few as possible.
    list.sort(
      (a, b) =>
        Number(a.device.outageInstalls === 0) - Number(b.device.outageInstalls === 0) ||
        a.device.outageInstalls - b.device.outageInstalls ||
        (a.device.nn ?? 0) - (b.device.nn ?? 0) ||
        a.device.host.localeCompare(b.device.host),
    );
  }
  // Bigger classes first, so a cap still samples the common hardware.
  const classes = [...byClass.keys()].sort(
    (a, b) =>
      (byClass.get(b) as Work[]).length - (byClass.get(a) as Work[]).length || a.localeCompare(b),
  );
  const chosenCanaries = new Set<Work>();
  const canaryAnchors = new Set<string>();
  const takeCanary = (list: Work[], key: string): boolean => {
    // Spread across upstream routers too, when the class has the choice.
    const next =
      list.find((w) => !chosenCanaries.has(w) && !canaryAnchors.has(w.device.anchorRouter ?? "")) ??
      list.find((w) => !chosenCanaries.has(w));
    if (!next) return false;
    chosenCanaries.add(next);
    canaryAnchors.add(next.device.anchorRouter ?? "");
    next.device.phase = "canary";
    const installs = next.device.outageInstalls;
    next.device.reason = `auto canary: ${key}, ${installs} install${installs === 1 ? "" : "s"} at risk`;
    return true;
  };
  let autoCanaries = 0;
  while (autoCanaries < options.canaries) {
    let picked = false;
    for (const key of classes) {
      if (autoCanaries >= options.canaries) break;
      if (takeCanary(byClass.get(key) as Work[], key)) {
        autoCanaries += 1;
        picked = true;
      }
    }
    if (!picked) break;
  }
  if (options.canaries > 0 && byClass.size === 0) {
    if (planned.some((d) => d.phase === "automatic" || d.phase === "attended"))
      warnings.push(
        "no automatic canaries: no leaf device needs the upgrade (everything is attended, manual or skipped)",
      );
  } else if (autoCanaries < options.canaries) {
    warnings.push(
      `automatic canaries: ${autoCanaries} of ${options.canaries}: no more leaf devices to pick`,
    );
  }

  // ── Waves ──────────────────────────────────────────────────────────────

  const waves: Wave[] = [];
  const done = new Set<Work>();
  let night = 1;
  let wavesTonight = 0;

  const startNight = () => {
    if (wavesTonight > 0) {
      night += 1;
      wavesTonight = 0;
    }
  };

  const atRisk = (w: Work) => w.device.outageInstallsWorstCase ?? w.device.outageInstalls;

  const pushWave = (phase: Wave["phase"], members: Work[], perNight: number) => {
    if (wavesTonight >= perNight) startNight();
    wavesTonight += 1;
    const index = waves.length + 1;
    let installsAtRisk = 0;
    for (const w of members) {
      w.device.night = night;
      w.device.wave = index;
      installsAtRisk += atRisk(w);
      done.add(w);
    }
    waves.push({ index, night, phase, hosts: members.map((w) => w.device.host), installsAtRisk });
  };

  /** Pack `pool` into waves, respecting order and outages. Devices waiting on anything outside `done` ∪ `pool` are only warned about. */
  const schedule = (phase: Wave["phase"], pool: Work[], perNight: number, solo: boolean) => {
    const remaining = new Set(pool);
    const inPool = (e: Work) => remaining.has(e);
    // Longest chain of pool devices waiting on each one: start the long chains first.
    const heightMemo = new Map<Work, number>();
    const visiting = new Set<Work>();
    const height = (w: Work): number => {
      const known = heightMemo.get(w);
      if (known !== undefined) return known;
      if (visiting.has(w)) return 0;
      visiting.add(w);
      let best = 0;
      for (const d of w.dependents) if (remaining.has(d)) best = Math.max(best, height(d));
      visiting.delete(w);
      heightMemo.set(w, best + 1);
      return best + 1;
    };
    for (const w of pool) w.height = height(w);
    for (const w of pool) {
      for (const e of w.before) {
        if (!done.has(e) && !remaining.has(e) && e.device.phase !== "skip") {
          const laterPhase =
            e.device.phase === "manual"
              ? `outside this automated run${e.device.reason ? ` (${e.device.reason})` : ""}`
              : `in the ${e.device.phase} phase`;
          warnings.push(
            `${w.device.host} (NN ${w.device.nn}, ${phase}) should go after ${e.device.host} (NN ${e.device.nn}), which is ${laterPhase}; if ${w.device.host} doesn't come back, ${e.device.host} is stranded behind it, not upgraded yet`,
          );
        }
      }
    }
    while (remaining.size > 0) {
      let ready = [...remaining].filter((w) => ![...w.before].some(inPool));
      if (ready.length === 0) {
        // Can't happen for distinct routers (see the model above), but never loop forever.
        const pick = [...remaining].sort((a, b) => b.height - a.height)[0];
        warnings.push(`ordering cycle around ${pick.device.host}; scheduling it anyway`);
        ready = [pick];
      }
      // Solo (attended) waves: smallest outage first, so the night starts with the easy ones.
      // Shared waves: long chains first, so upstream devices are unblocked sooner.
      ready.sort(
        (a, b) =>
          (solo ? atRisk(a) - atRisk(b) : 0) ||
          b.height - a.height ||
          atRisk(a) - atRisk(b) ||
          (a.device.nn ?? 0) - (b.device.nn ?? 0) ||
          a.device.host.localeCompare(b.device.host),
      );

      const members: Work[] = [];
      const takenRouters = new Set<string>();
      const takenNns = new Set<number>();
      const down = { routers: new Set<string>(), devices: new Set<string>() };
      let installs = 0;
      for (const w of ready) {
        if (members.length >= (solo ? 1 : options.maxWaveSize)) break;
        if (members.length > 0 && installs + atRisk(w) > options.maxInstallsPerWave) continue;
        if ([...w.outageRouters].some((r) => takenRouters.has(r))) continue;
        if ([...w.outageNnSet].some((nn) => takenNns.has(nn))) continue;
        if (members.length > 0) {
          // Two devices that back each other up: together they'd cut off more than each alone.
          const joint = outageOf(
            {
              routers: new Set([...down.routers, ...w.failure.routers]),
              devices: new Set([...down.devices, ...w.failure.devices]),
            },
            true,
          );
          const expected = new Set([...takenRouters, ...w.outageRouters]);
          if ([...joint.routers].some((r) => !expected.has(r))) continue;
        }
        members.push(w);
        installs += atRisk(w);
        for (const r of w.failure.routers) down.routers.add(r);
        for (const key of w.failure.devices) down.devices.add(key);
        for (const r of w.outageRouters) takenRouters.add(r);
        for (const nn of w.outageNnSet) takenNns.add(nn);
      }
      for (const w of members) remaining.delete(w);
      pushWave(phase, members, perNight);
    }
  };

  const inPhase = (phase: Phase) => work.filter((w) => w.device.phase === phase);
  schedule("canary", inPhase("canary"), options.wavesPerNight, false);
  startNight();
  schedule("automatic", inPhase("automatic"), options.wavesPerNight, false);
  startNight();
  schedule("attended", inPhase("attended"), options.attendedPerNight, true);

  const counts: Record<Phase, number> = {
    canary: 0,
    automatic: 0,
    attended: 0,
    manual: 0,
    skip: 0,
  };
  for (const device of planned) counts[device.phase] += 1;

  return { options, counts, waves, devices: planned, warnings };
}

// ── Reports ───────────────────────────────────────────────────────────────

// ── Planning on a window (shared with the runner's recheck) ───────────────

/**
 * The topology to plan on (the stable LSDB: what held up throughout) and every other moment's
 * (one per distinct topology), from a window of snapshots, oldest first.
 */
export function windowTopologies(snapshots: LsdbSnapshot[]): {
  lsdb: Lsdb;
  topology: OspfTopology;
  /** 10.70.x routers (POP edge routers, VPN servers, supernode VMs) placed at their node. */
  placed: string[];
  moments: { lsdb: Lsdb; topology: OspfTopology }[];
} {
  if (snapshots.length === 0) throw new Error("no LSDB snapshot to plan on");
  const lsdb =
    snapshots.length > 1
      ? stableLsdb(snapshots.map((s) => s.lsdb))
      : (snapshots[0] as LsdbSnapshot).lsdb;
  const topology = buildTopology(lsdb);
  const placed = attributeUnnumberedRouters(topology);
  const moments: { lsdb: Lsdb; topology: OspfTopology }[] = [];
  const seen = new Set([topologyFacts(lsdb).hash]);
  for (const s of snapshots) {
    const hash = topologyFacts(s.lsdb).hash;
    if (seen.has(hash)) continue;
    seen.add(hash);
    const t = buildTopology(s.lsdb);
    attributeUnnumberedRouters(t);
    moments.push({ lsdb: s.lsdb, topology: t });
  }
  return { lsdb, topology, placed, moments };
}

/** Evidence for the layer-2 model (lib/link-model.ts), besides the LSDB. */
export interface LinkEvidence {
  fleet: FleetConfigs | null;
  uispDevices: { id: string; name: string; status: string; apId: string | null }[];
  nnByUispId: Map<string, { nn: number | null }>;
  uispLinks: { fromId: string; toId: string; wireless: boolean }[];
  /** Routerless nodes → the node whose router announces their subnet (their radios are its). */
  siteNn?: Map<number, number>;
}

/** Marks the layer-2 model on the window's topologies; returns the primary's. */
export function markLinkModel(
  w: ReturnType<typeof windowTopologies>,
  evidence: LinkEvidence,
): ReturnType<typeof buildLinkModel> {
  const model = buildLinkModel({ topology: w.topology, lsdb: w.lsdb, ...evidence });
  // The same evidence marked on every other moment's topology.
  for (const m of w.moments) buildLinkModel({ topology: m.topology, lsdb: m.lsdb, ...evidence });
  return model;
}

/**
 * What a plan was made on besides the LSDB and the inventory, saved beside it
 * (upgrade-plan-<stamp>-context.json.gz): the runner rechecks each wave on a fresh LSDB window
 * with the same installs and layer-2 evidence (wave-recheck.ts). The fleet exports are re-read
 * from their folder, so a newer survey's exports count.
 */
export interface PlanContext {
  format: 1;
  activeByNn: [number, number][];
  stationParents: [number, number][];
  nodeRadios: [number, string[]][];
  /** null: planned without the layer-2 model (--no-link-model). */
  linkModel: {
    fleetExports: string;
    uispDevices: LinkEvidence["uispDevices"];
    nnByUispId: [string, { nn: number | null }][];
    uispLinks: LinkEvidence["uispLinks"];
    /** Absent in plans made before routerless nodes were placed by subnet. */
    siteNn?: [number, number][];
  } | null;
}

/** The context file of a plan file (upgrade-plan-<stamp>.json). */
export function contextFileFor(planPath: string): string {
  return planPath.replace(/\.json$/, "-context.json.gz");
}

export function saveContext(file: string, context: PlanContext): void {
  writeFileAtomic(file, gzipSync(JSON.stringify(context)));
}

export function loadContext(file: string): PlanContext {
  const context = JSON.parse(gunzipSync(readFileSync(file)).toString()) as PlanContext;
  if (context.format !== 1) throw new Error(`${file}: not a plan context this runner can read`);
  return context;
}

const CSV_COLUMNS: [string, (d: PlannedDevice) => unknown][] = [
  ["phase", (d) => d.phase],
  ["night", (d) => d.night],
  ["wave", (d) => d.wave],
  ["nn", (d) => d.nn],
  ["host", (d) => d.host],
  ["kind", (d) => d.kind],
  ["via", (d) => d.via],
  ["identity", (d) => d.identity],
  ["board", (d) => d.boardName],
  ["architecture", (d) => d.architecture],
  ["ros_version", (d) => d.rosVersion],
  ["outage_installs", (d) => d.outageInstalls],
  ["outage_installs_worst_case", (d) => d.outageInstallsWorstCase ?? d.outageInstalls],
  ["outage_nns", (d) => d.outageNns.join(" ")],
  ["outage_nns_worst_case_extra", (d) => worstCaseExtra(d).join(" ")],
  ["cuts_off_management", (d) => d.cutsOffManagement || ""],
  ["cuts_off_management_worst_case", (d) => d.cutsOffManagementWorstCase || ""],
  ["after", (d) => d.after.join(" ")],
  ["reason", (d) => d.reason],
  ["attended_because", (d) => (d.attendedBecause ?? []).join(" ")],
];

/** NNs only the worst case cuts off. */
function worstCaseExtra(d: PlannedDevice): number[] {
  return (d.outageNnsWorstCase ?? []).filter((nn) => !d.outageNns.includes(nn));
}

/** "6", or "6 (up to 9)" when the worst case is bigger. */
export function installsLabel(d: PlannedDevice): string {
  const worst = d.outageInstallsWorstCase ?? d.outageInstalls;
  return worst > d.outageInstalls ? `${d.outageInstalls} (up to ${worst})` : `${d.outageInstalls}`;
}

export function toCsv(devices: PlannedDevice[]): string {
  const cell = (value: unknown) => {
    if (value === null || value === undefined) return "";
    const text = String(value);
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const lines = [CSV_COLUMNS.map(([name]) => name).join(",")];
  for (const d of sortForReport(devices))
    lines.push(CSV_COLUMNS.map(([, get]) => cell(get(d))).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

function sortForReport(devices: PlannedDevice[]): PlannedDevice[] {
  const order: Phase[] = ["canary", "automatic", "attended", "manual", "skip"];
  return [...devices].sort(
    (a, b) =>
      order.indexOf(a.phase) - order.indexOf(b.phase) ||
      (a.wave ?? 0) - (b.wave ?? 0) ||
      (a.nn ?? 0) - (b.nn ?? 0) ||
      a.host.localeCompare(b.host),
  );
}

/** One line on the LSDB window a plan was made on. */
export function describeWindow(w: PlanLsdbWindow | undefined): string {
  if (!w) return "a single LSDB snapshot (a plan from before LSDB windows)";
  if (w.snapshots <= 1) {
    return "a single LSDB snapshot: links that come and go weren't seen (--lsdb-window 0, or one --lsdb file)";
  }
  return `${w.snapshots} LSDB snapshots over ${w.minutes} min (${w.from} to ${w.to}), ${w.topologies} different topologies; ${w.changedLinks} links, ${w.changedRouters} routers and ${w.changedExits} exits came and went. Planned on what held up throughout, and each outage is the worst seen${w.saved ? `. Snapshots: ${w.saved}` : ""}`;
}

export function toMarkdown(plan: UpgradePlan): string {
  const byHost = new Map(plan.devices.map((d) => [d.host, d]));
  const label = (d: PlannedDevice) =>
    `${d.nn ?? "?"} | ${d.host} | ${d.identity} | ${d.boardName} | ${d.rosVersion} | ${installsLabel(d)}`;
  const lines: string[] = [
    `# Upgrade plan ${plan.generatedAt}`,
    "",
    "Read-only plan: nothing has been changed on the network.",
    "",
    `- Inventory: ${plan.inventory}`,
    `- LSDB: ${plan.lsdbUpdated}; installs: ${plan.installsSource}`,
    `- OSPF: ${describeWindow(plan.lsdbWindow)}`,
    `- Layer 2: ${plan.linkModel?.note ?? "(not recorded)"}. Installs at risk show the worst case as "(up to N)"; attended, order and waves use it`,
    `- Runner at NN ${plan.options.mgmtNns.join(", ") || "(none: --mgmt-nn none, so devices on the runner's path aren't flagged)"}`,
    `- Named NNs from: ${plan.options.plannerConfig ?? "(not recorded)"}`,
    `- Versions: v6 below ${plan.options.versions.v6.fixed} → ${plan.options.versions.v6.target}; vulnerable v7 → ${plan.options.versions.v7.target} (fixed at ${describeV7Fixed(plan.options.versions)}). Covers: ${plan.options.versions.advisories.join("; ")}`,
    `- Waves: up to ${plan.options.maxWaveSize} devices and ${plan.options.maxInstallsPerWave} installs at risk; attended above ${plan.options.attendedAbove} installs.`,
    "",
    "| Phase | Devices |",
    "|---|---:|",
    ...Object.entries(plan.counts).map(([phase, count]) => `| ${phase} | ${count} |`),
    "",
  ];

  const flapping = plan.lsdbWindow?.topLinks ?? [];
  if (flapping.length) {
    lines.push(
      `## Links that came and went (${plan.lsdbWindow?.changedLinks}${plan.lsdbWindow && plan.lsdbWindow.changedLinks > flapping.length ? `, top ${flapping.length}` : ""})`,
      "",
      "None of these counts as a backup path. Up is the share of snapshots it was up in.",
      "",
      "| Link | Changes | Up |",
      "|---|---:|---:|",
      ...flapping.map((l) => `| ${l.link} | ${l.changes} | ${Math.round(l.upShare * 100)}% |`),
      "",
    );
  }

  const canaries = plan.devices.filter((d) => d.phase === "canary");
  if (canaries.length) {
    lines.push(
      `## Canaries (${canaries.length})`,
      "",
      "First devices through the upgrade. Automatic ones are one per board/architecture class, least installs first; `--canary-nn` adds a device someone can reach.",
      "",
      "| NN | Host | Board | Arch | Installs at risk | Why |",
      "|---|---|---|---|---:|---|",
      ...sortForReport(canaries).map(
        (d) =>
          `| ${d.nn ?? "?"} | ${d.host} | ${d.boardName} | ${d.architecture} | ${installsLabel(d)} | ${d.reason} |`,
      ),
      "",
    );
  }

  const nights = [...new Set(plan.waves.map((w) => w.night))];
  for (const night of nights) {
    const waves = plan.waves.filter((w) => w.night === night);
    const devices = waves.reduce((sum, w) => sum + w.hosts.length, 0);
    lines.push(
      `## Night ${night}: ${waves[0].phase} (${waves.length} waves, ${devices} devices)`,
      "",
    );
    for (const wave of waves) {
      const asks =
        wave.phase !== "attended"
          ? ""
          : wave.hosts.some((host) => asksEvenWhenContinuous(byHost.get(host) as PlannedDevice))
            ? " (asks first, even with --attended-continuous)"
            : " (goes on its own with --attended-continuous)";
      lines.push(
        `### Wave ${wave.index}: ${wave.hosts.length} devices, ${wave.installsAtRisk} installs at risk${asks}`,
        "",
        "| NN | Host | Identity | Board | Version | Installs at risk |",
        "|---|---|---|---|---|---:|",
        ...wave.hosts.map((host) => `| ${label(byHost.get(host) as PlannedDevice)} |`),
        "",
      );
    }
  }

  const named: [string, number[]][] = [
    ["canary", plan.options.canaryNns],
    ["attended", plan.options.attendedNns],
    ["exclude", plan.options.excludeNns],
  ];
  if (named.some(([, nns]) => nns.length > 0)) {
    lines.push("## Named NNs", "", "| List | NN | Why | Devices: phase |", "|---|---|---|---|");
    for (const [list, nns] of named) {
      for (const nn of [...nns].sort((a, b) => a - b)) {
        const here = plan.devices.filter((d) => d.nn === nn);
        const outcome = here.length
          ? here.map((d) => `${d.host}: ${d.phase}`).join(", ")
          : "not in the inventory";
        lines.push(
          `| ${list} | ${nn} | ${plan.options.nnNotes?.[String(nn)] ?? ""} | ${outcome} |`,
        );
      }
    }
    lines.push("");
  }

  const manual = plan.devices.filter((d) => d.phase === "manual");
  if (manual.length) {
    lines.push(
      `## Manual (${manual.length})`,
      "",
      "| NN | Host | Identity | Board | Version | Installs at risk | Why |",
      "|---|---|---|---|---|---:|---|",
      ...sortForReport(manual).map((d) => `| ${label(d)} | ${d.reason} |`),
      "",
    );
  }
  if (plan.warnings.length) {
    lines.push(
      `## Warnings (${plan.warnings.length})`,
      "",
      ...plan.warnings.map((w) => `- ${w}`),
      "",
    );
  }
  return lines.join("\n");
}

// ── CLI ───────────────────────────────────────────────────────────────────

const numberList = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((part) => Number.parseInt(part.trim(), 10))
    .filter((n) => Number.isFinite(n));

const HELP = `Usage: pnpm plan:fleet-upgrade [options]

Read-only: plans which devices to upgrade and in what order. Connects to no device.

  --inventory FILE          fleet survey inventory.json (default: newest in data)
  --lsdb-window MIN         watch the OSPF LSDB this long before planning (default ${DEFAULT_LSDB_WINDOW_MIN}):
                            only links up throughout count as backup paths, and each device's
                            outage is the worst seen. 0: one snapshot (not for a real round)
  --lsdb-interval SEC       seconds between LSDB polls in the window (default ${DEFAULT_LSDB_INTERVAL_SEC})
  --lsdb PATH               plan on saved snapshots instead of watching: a plan's
                            upgrade-plan-<stamp>-lsdb folder, an LSDB-churn folder, or LSDB JSON
                            files (repeat --lsdb for several)
  --ospf-api-prefix URL     OSPF API base (default OSPF_API_PREFIX, else the public LSDB API)
  --no-meshdb               don't fetch installs (every node then counts as 1 install)
  --no-uisp                 don't use UISP (routerless nodes under their AP's node, and its
                            stations and radio links in the layer-2 model)
  --fleet-exports DIR       RouterOS exports for the layer-2 model: the newest per device under DIR
                            (default: the data dir)
  --no-link-model           plan on the LSDB alone: every adjacency is taken as a direct link
  --uisp-verify-tls         verify UISP's TLS certificate
  --versions FILE           fixed versions and v6/v7 targets (default FLEET_UPGRADE_VERSIONS, else
                            versions.json next to this script)
  --max-wave-size N         devices per wave (default ${DEFAULT_OPTIONS.maxWaveSize})
  --max-installs-per-wave N installs at risk per wave (default ${DEFAULT_OPTIONS.maxInstallsPerWave})
  --attended-above N        outages above N installs are attended, one per wave (default ${DEFAULT_OPTIONS.attendedAbove})
  --waves-per-night N       automatic waves per night (default ${DEFAULT_OPTIONS.wavesPerNight})
  --attended-per-night N    attended waves per night (default ${DEFAULT_OPTIONS.attendedPerNight})
  --planner-config FILE     named canary / attended / exclude NNs (default FLEET_UPGRADE_PLANNER, else
                            planner.json next to this script)
  --no-planner-config       don't read one
  --canaries N              automatic leaf canaries, one board/architecture class at a time
                            (default ${DEFAULT_OPTIONS.canaries}; 0 disables them)
  --canary-nn 227,1934      add a canary for this plan (only if it's a leaf)
  --attended-nn 2282        add NNs whose devices are always attended (e.g. hubs)
  --exclude-nn 1,2          add NNs to leave out
  --mgmt-nn N               NN the upgrade is run from (default FLEET_MGMT_NN; required; "none" to plan
                            without, for a plan you only want to read)
  --output-dir DIR          where to write (default: next to the inventory)`;

async function main(): Promise<void> {
  const { values: args } = parseArgs({
    options: {
      inventory: { type: "string" },
      lsdb: { type: "string", multiple: true },
      "lsdb-window": { type: "string" },
      "lsdb-interval": { type: "string" },
      "ospf-api-prefix": { type: "string" },
      "no-meshdb": { type: "boolean", default: false },
      "no-uisp": { type: "boolean", default: false },
      "fleet-exports": { type: "string" },
      "no-link-model": { type: "boolean", default: false },
      "uisp-verify-tls": { type: "boolean", default: false },
      versions: { type: "string" },
      "max-wave-size": { type: "string" },
      "max-installs-per-wave": { type: "string" },
      "attended-above": { type: "string" },
      "waves-per-night": { type: "string" },
      "attended-per-night": { type: "string" },
      canaries: { type: "string" },
      "canary-nn": { type: "string" },
      "attended-nn": { type: "string" },
      "exclude-nn": { type: "string" },
      "mgmt-nn": { type: "string" },
      "planner-config": { type: "string" },
      "no-planner-config": { type: "boolean", default: false },
      "output-dir": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    } as const,
  });
  if (args.help) {
    console.log(HELP);
    return;
  }
  try {
    process.loadEnvFile(".env");
  } catch {
    // No .env; rely on the shell environment.
  }

  const int = (value: string | undefined, fallback: number) => {
    if (value === undefined) return fallback;
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n) || n < 0) throw new Error(`Not a number: ${value}`);
    return n;
  };
  const config = withCommandLineNns(
    args["no-planner-config"]
      ? emptyPlannerConfig()
      : loadPlannerConfig(plannerConfigFile(args["planner-config"])),
    {
      attended: numberList(args["attended-nn"]),
      exclude: numberList(args["exclude-nn"]),
    },
  );
  const canaries = withCanaryNns(config, numberList(args["canary-nn"]));
  const nnNotes: Record<string, string> = {};
  for (const list of [canaries, config.attended, config.exclude])
    for (const [nn, why] of list) nnNotes[String(nn)] = why;
  const options: PlanOptions = {
    versions: loadVersionPolicy(versionsFile(args.versions)),
    maxWaveSize: Math.max(1, int(args["max-wave-size"], DEFAULT_OPTIONS.maxWaveSize)),
    maxInstallsPerWave: int(args["max-installs-per-wave"], DEFAULT_OPTIONS.maxInstallsPerWave),
    attendedAbove: int(args["attended-above"], DEFAULT_OPTIONS.attendedAbove),
    wavesPerNight: Math.max(1, int(args["waves-per-night"], DEFAULT_OPTIONS.wavesPerNight)),
    attendedPerNight: Math.max(
      1,
      int(args["attended-per-night"], DEFAULT_OPTIONS.attendedPerNight),
    ),
    canaries: int(args.canaries, DEFAULT_OPTIONS.canaries),
    canaryNns: [...canaries.keys()],
    attendedNns: [...config.attended.keys()],
    excludeNns: [...config.exclude.keys()],
    nnNotes,
    plannerConfig: config.file,
    mgmtNns: resolveMgmtNns(args["mgmt-nn"]),
  };
  console.log(
    `Named NNs: ${canaries.size} canaries (--canary-nn), ${config.attended.size} attended, ${config.exclude.size} excluded (${config.file})`,
  );
  console.log(
    `Runner at NN ${options.mgmtNns.join(",") || "none (--mgmt-nn none): devices on its path aren't flagged"}`,
  );

  const { file: inventoryPath, devices } = loadInventory(args.inventory, DEFAULT_FLEET_DATA);
  console.log(`Inventory: ${inventoryPath} (${devices.length} devices)`);
  warnIfStale("the survey", inventoryPath, "re-run pnpm survey:fleet");

  // ── OSPF: a window of LSDB snapshots (lib/lsdb-window.ts) ──────────────
  const windowMinutes = int(args["lsdb-window"], DEFAULT_LSDB_WINDOW_MIN);
  const intervalSec = Math.max(5, int(args["lsdb-interval"], DEFAULT_LSDB_INTERVAL_SEC));
  const prefix = `${(args["ospf-api-prefix"] ?? process.env.OSPF_API_PREFIX ?? DEFAULT_OSPF_API_PREFIX).replace(/\/+$/, "")}/`;
  const windowWarnings: string[] = [];
  let snapshots: LsdbSnapshot[];
  let dropped: string[] = [];
  let collected = false;
  /** How long the LSDB was watched (ms since the epoch); from the snapshots when loaded. */
  let watched: { from: number; to: number } | null = null;
  if (args.lsdb?.length) {
    const check = checkWindow(
      { snapshots: loadSnapshots(args.lsdb), polls: 0, failures: [], updated: [] },
      0,
    );
    if (check.errors.length) throw new Error(`--lsdb: ${check.errors.join("; ")}`);
    snapshots = check.snapshots;
    dropped = check.dropped;
    console.log(`OSPF LSDB: ${snapshots.length} snapshot(s) from ${args.lsdb.join(", ")}`);
    const newest = snapshots.at(-1) as LsdbSnapshot;
    if (Date.now() - newest.at > 24 * 3600_000) {
      windowWarnings.push(
        `the newest LSDB snapshot is from ${new Date(newest.at).toISOString()}: links may have changed since`,
      );
    }
  } else if (windowMinutes === 0) {
    const live = await fetchLiveLsdb({ apiPrefix: prefix });
    snapshots = [{ at: Date.now(), source: live.source, lsdb: live.lsdb }];
    console.log(`OSPF LSDB from ${live.source} (one snapshot: --lsdb-window 0)`);
  } else {
    console.log(
      `Watching the OSPF LSDB for ${windowMinutes} min (every ${intervalSec} s), to see which links hold up (--lsdb-window sets how long)...`,
    );
    let lastReport = Date.now();
    const window = await collectLsdbWindow({
      minutes: windowMinutes,
      intervalSec,
      fetch: async (signal) => {
        const live = await fetchLiveLsdb({ apiPrefix: prefix, signal });
        return { lsdb: live.lsdb, source: live.source };
      },
      onPoll: (p) => {
        if (Date.now() - lastReport < 60_000 && p.leftMs > 0) return;
        lastReport = Date.now();
        console.log(
          `  ${p.polls} polls, ${p.snapshots} different LSDBs${p.failures ? `, ${p.failures} failed` : ""}; ${Math.ceil(p.leftMs / 60_000)} min left`,
        );
      },
    });
    const check = checkWindow(window, windowMinutes);
    if (check.errors.length) {
      throw new Error(
        `Can't plan on this LSDB window:\n  ${check.errors.join("\n  ")}\nTry again later, or plan from saved snapshots with --lsdb.`,
      );
    }
    snapshots = check.snapshots;
    dropped = check.dropped;
    windowWarnings.push(...check.warnings);
    collected = true;
    watched = { from: window.from, to: window.to };
  }
  for (const d of dropped) windowWarnings.push(`LSDB snapshot left out: ${d}`);
  if (snapshots.length === 1) {
    windowWarnings.push(
      "planned on a single LSDB snapshot: links that come and go weren't seen, so a backup path that happened to be up counts as one",
    );
  }
  // Plan on what held up throughout; every other moment's topology is checked too.
  const win = windowTopologies(snapshots);
  const { topology, placed, moments } = win;
  const summary = summarizeWindow(snapshots);
  console.log(
    `LSDB: ${topology.routers.size} routers${snapshots.length > 1 ? " up throughout" : ""} (${placed.length} without a 10.69 address placed at a node)${snapshots.length > 1 ? `; ${snapshots.length} snapshots, ${moments.length} other topologies; ${summary.changedLinks} links, ${summary.changedRouters} routers and ${summary.changedExits} exits came and went` : ""}`,
  );

  const activeByNn = new Map<number, number>();
  const stationParents = new Map<number, number>();
  const uispEvidence: {
    devices: LinkEvidence["uispDevices"];
    links: { fromId: string; toId: string; wireless: boolean }[];
    nnByUispId: Map<string, { nn: number | null }>;
    siteNn: Map<number, number>;
    note: string;
  } = { devices: [], links: [], nnByUispId: new Map(), siteNn: new Map(), note: "no UISP" };
  let installsSource = "none (--no-meshdb): every node counts as 1 install";
  if (args["no-meshdb"]) {
    for (const router of topology.routers.values())
      if (router.nn !== null) activeByNn.set(router.nn, 1);
  } else {
    // meshdb.server.ts reads the environment at import time.
    const { getAllInstalls, getAllDevices, getAllNodes } = await import("../lib/meshdb.ts");
    const [installs, meshDevices, nodes] = await Promise.all([
      getAllInstalls({ status: "Active" }),
      args["no-uisp"] ? Promise.resolve([]) : getAllDevices(),
      getAllNodes(),
    ]);
    options.coreNns = nodes
      .filter((n) => (n.type === "Supernode" || n.type === "POP") && n.network_number != null)
      .map((n) => n.network_number as number)
      .sort((a, b) => a - b);
    console.log(
      `Core NNs (Supernodes, POPs; always attended): ${options.coreNns.join(", ") || "none"}`,
    );
    for (const install of installs) {
      const nn = install.node?.network_number;
      if (install.status !== "Active" || nn == null) continue;
      activeByNn.set(nn, (activeByNn.get(nn) ?? 0) + 1);
    }
    installsSource = `MeshDB, ${installs.length} active installs`;

    const uispBaseUrl = process.env.UISP_NMS_BASE_URL || process.env.UISP_BASE_URL;
    const uispToken = process.env.UISP_NMS_API_TOKEN || process.env.UISP_API_TOKEN;
    if (!args["no-uisp"] && uispBaseUrl && uispToken) {
      try {
        const { getUispDataLinks, getUispDevices, isMikrotikDevice } = await import(
          "../lib/uisp.ts"
        );
        const verifyTls = args["uisp-verify-tls"];
        const uisp = (await getUispDevices(uispBaseUrl, uispToken, { verifyTls })).filter(
          (device) => !isMikrotikDevice(device),
        );
        const nnByUispId = new Map<string, { nn: number | null }>();
        for (const device of meshDevices) {
          if (device.uisp_id)
            nnByUispId.set(device.uisp_id, { nn: device.node?.network_number ?? null });
        }
        const tree = computeExitTree(topology);
        // Routerless nodes: first under the node whose router announces the subnet their
        // equipment is on (a multi-building site on its core's LANs, whose roof radios are the
        // core's backhauls), then under their PTMP station's AP.
        const subnetHosts = findSubnetHosts(topology, win.lsdb, uisp, nnByUispId);
        const bySubnet = attachSubnetNodes(tree, topology, subnetHosts);
        const byStation = attachStationNodes(tree, topology, uisp, nnByUispId);
        for (const nn of [...bySubnet.keys(), ...byStation.keys()]) {
          const parentNn = tree.parentNn.get(nn);
          if (parentNn !== undefined) stationParents.set(nn, parentNn);
        }
        installsSource += `; ${stationParents.size} routerless nodes counted under another node (UISP: ${bySubnet.size} by the subnet their equipment is on, ${byStation.size} by their PTMP station's AP)`;
        uispEvidence.devices = uisp.map(({ id, name, status, apId }) => ({
          id,
          name,
          status,
          apId,
        }));
        uispEvidence.nnByUispId = nnByUispId;
        // For the layer-2 model, a subnet-hosted node's radios are its host's.
        uispEvidence.siteNn = siteNnMap(subnetHosts);
        try {
          uispEvidence.links = await getUispDataLinks(uispBaseUrl, uispToken, { verifyTls });
          uispEvidence.note = `UISP: ${uisp.length} stations/APs, ${uispEvidence.links.length} data links`;
        } catch (error) {
          uispEvidence.note = `UISP: ${uisp.length} stations/APs; data links FAILED`;
          console.warn(
            `WARNING: UISP data links failed; the layer-2 model can't confirm direct radio links: ${(error as Error).message}`,
          );
        }
      } catch (error) {
        console.warn(
          `WARNING: UISP lookup failed; routerless nodes won't count: ${(error as Error).message}`,
        );
      }
    }
  }

  // ── Layer 2: adjacencies that run through a third node's equipment ─────
  let linkModel: UpgradePlan["linkModel"];
  const exportsDir = path.resolve(args["fleet-exports"] ?? DEFAULT_FLEET_DATA);
  if (args["no-link-model"]) {
    linkModel = {
      note: "off (--no-link-model): every adjacency taken as a direct link",
      summary: null,
    };
  } else {
    const fleet = loadFleetConfigs(exportsDir);
    const model = markLinkModel(win, {
      fleet,
      uispDevices: uispEvidence.devices,
      nnByUispId: uispEvidence.nnByUispId,
      uispLinks: uispEvidence.links,
      siteNn: uispEvidence.siteNn,
    });
    const s = model.summary;
    const fleetNote = fleet
      ? `${fleet.devices.length} RouterOS exports (${model.routerByHost.size} of ${topology.routers.size} OSPF routers) from ${fleet.oldestStamp} to ${fleet.newestStamp} under ${exportsDir}`
      : `no RouterOS exports under ${exportsDir}: links around every router count in the worst case only`;
    linkModel = {
      note: `${fleetNote}; ${uispEvidence.note}. ${s.throughThirdNode} adjacencies run through a third node, ${s.maybeThroughThirdNode} may`,
      summary: s,
    };
    console.log(`Layer-2 model: ${linkModel.note}`);
    if (s.unisolatedBridges.length > 0) {
      console.log(
        `  ${s.unisolatedBridges.length} OSPF bridges without port isolation: ${s.unisolatedBridges.map((b) => `NN ${b.nn} ${b.bridge}`).join(", ")}`,
      );
    }
  }

  // UISP's radios by node, for PoE (see the header): the NN in the name, else MeshDB's.
  const nodeRadios = new Map<number, string[]>();
  for (const device of uispEvidence.devices) {
    const nn = nnFromDeviceName(device.name) ?? uispEvidence.nnByUispId.get(device.id)?.nn ?? null;
    if (nn === null) continue;
    nodeRadios.set(nn, [...(nodeRadios.get(nn) ?? []), uispKey(device.id)]);
  }

  const core = planUpgrade({
    devices,
    topology,
    alsoTopologies: moments.map((m) => m.topology),
    activeByNn,
    stationParents,
    nodeRadios,
    options,
  });
  core.warnings.unshift(...windowWarnings);
  const now = new Date();
  const outDir = path.resolve(args["output-dir"] ?? path.dirname(inventoryPath));
  mkdirSync(outDir, { recursive: true });
  const base = path.join(outDir, `upgrade-plan-${formatStamp(now)}`);
  // The snapshots go next to the plan (not a plan file: the runner only looks for
  // upgrade-plan-*.json), so it can be made again with --lsdb.
  const saved = collected ? `${base}-lsdb` : null;
  if (saved) saveWindow(saved, snapshots);
  // For the runner's recheck on a fresh LSDB window (wave-recheck.ts).
  const contextFile = contextFileFor(`${base}.json`);
  saveContext(contextFile, {
    format: 1,
    activeByNn: [...activeByNn],
    stationParents: [...stationParents],
    nodeRadios: [...nodeRadios],
    linkModel: args["no-link-model"]
      ? null
      : {
          fleetExports: exportsDir,
          uispDevices: uispEvidence.devices,
          nnByUispId: [...uispEvidence.nnByUispId],
          uispLinks: uispEvidence.links,
          siteNn: [...uispEvidence.siteNn],
        },
  });
  // Router ID → "NN 123", for the links in the report.
  const nnLabel = new Map<string, string>();
  for (const t of [topology, ...moments.map((m) => m.topology)]) {
    for (const r of t.routers.values())
      if (r.nn !== null && !nnLabel.has(r.routerId)) nnLabel.set(r.routerId, `NN ${r.nn}`);
  }
  const named = (id: string) => (nnLabel.has(id) ? `${nnLabel.get(id)} (${id})` : id);
  const lastUpdated = (snapshots.at(-1) as LsdbSnapshot).lsdb.updated;
  const span = watched ?? {
    from: (snapshots[0] as LsdbSnapshot).at,
    to: (snapshots.at(-1) as LsdbSnapshot).at,
  };
  const plan: UpgradePlan = {
    generatedAt: now.toISOString(),
    inventory: inventoryPath,
    lsdbUpdated: lastUpdated ? new Date(lastUpdated * 1000).toISOString() : "unknown",
    lsdbWindow: {
      minutes: Math.round((span.to - span.from) / 60_000),
      from: new Date(span.from).toISOString(),
      to: new Date(span.to).toISOString(),
      snapshots: summary.snapshots,
      topologies: summary.topologies,
      sources: summary.sources,
      changedLinks: summary.changedLinks,
      changedRouters: summary.changedRouters,
      changedExits: summary.changedExits,
      topLinks: summary.topLinks.map((l) => {
        const [kind, a, b] = l.key.split(" ") as [string, string, string];
        return {
          link: kind === "p2p" ? `${named(a)} ↔ ${named(b)}` : `${named(b)} on ${a}`,
          changes: l.changes,
          upShare: Math.round(l.upShare * 100) / 100,
        };
      }),
      dropped,
      saved,
    },
    installsSource,
    context: path.basename(contextFile),
    linkModel,
    ...core,
  };

  writeFileAtomic(`${base}.csv`, toCsv(plan.devices));
  writeFileAtomic(`${base}.md`, toMarkdown(plan));
  writeFileAtomic(`${base}.json`, `${JSON.stringify(plan, null, 2)}\n`);

  console.log("");
  for (const [phase, count] of Object.entries(plan.counts))
    console.log(`  ${phase.padEnd(10)} ${count}`);
  const nights = new Map<
    number,
    { phase: string; waves: number; devices: number; installs: number }
  >();
  for (const wave of plan.waves) {
    const entry = nights.get(wave.night) ?? {
      phase: wave.phase,
      waves: 0,
      devices: 0,
      installs: 0,
    };
    entry.waves += 1;
    entry.devices += wave.hosts.length;
    entry.installs = Math.max(entry.installs, wave.installsAtRisk);
    nights.set(wave.night, entry);
  }
  console.log("\n  night  phase      waves  devices  max installs at risk in one wave");
  for (const [night, e] of nights) {
    console.log(
      `  ${String(night).padStart(5)}  ${e.phase.padEnd(9)} ${String(e.waves).padStart(6)} ${String(e.devices).padStart(8)} ${String(e.installs).padStart(8)}`,
    );
  }
  if (plan.warnings.length) console.log(`\n${plan.warnings.length} warnings (see the .md)`);
  console.log(
    `\nWrote ${base}.md\nWrote ${base}.csv\nWrote ${base}.json\nWrote ${contextFile} (for the runner's recheck)`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    () => process.exit(0),
    (error) => {
      console.error(error instanceof Error ? (error.stack ?? error.message) : error);
      process.exit(1);
    },
  );
}
