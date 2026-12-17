// OSPF LSDB helpers: fetch the link-state database, map router IDs to network
// numbers, and work out which way each node's traffic flows toward the internet.
//
// The LSDB is the source of truth for MikroTik routers (see the README's "Data
// sources"). The NN mapping matches Node Watcher's.

export const DEFAULT_OSPF_API_PREFIX = "https://api.andrew.mesh.nycmesh.net/api/v1/ospf/";

interface LsdbLink {
  id: string;
  metric?: number;
  /** External routes: type-2 metric (instead of `metric`). */
  metric2?: number;
  /** External routes: forwarding address, when not 0.0.0.0. */
  via?: string;
}

interface LsdbRouter {
  links?: {
    router?: LsdbLink[];
    network?: LsdbLink[];
    stubnet?: LsdbLink[];
    external?: LsdbLink[];
  };
}

export interface Lsdb {
  updated?: number;
  areas: {
    "0.0.0.0": {
      routers: Record<string, LsdbRouter>;
      networks?: Record<string, { dr?: string; routers?: string[] }>;
    };
  };
}

/**
 * Fetch an LSDB JSON blob, retrying a few times.
 *
 * The OSPF API server sometimes returns truncated or empty bodies under load,
 * so anything without a non-empty router table is treated as a failure. A 404
 * isn't retried: history snapshots past the archive's retention are gone.
 */
export async function fetchLsdb(
  url: string,
  { attempts = 5, signal }: { attempts?: number; signal?: AbortSignal } = {},
): Promise<Lsdb> {
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    signal?.throwIfAborted();
    try {
      const response = await fetch(url, { signal });
      if (response.status === 404) {
        await response.body?.cancel();
        throw new Error("HTTP 404 (not in archive; likely past retention)");
      }
      if (!response.ok) throw new Error(`HTTP ${response.status} for GET ${url}`);
      const data = (await response.json()) as Lsdb;
      const routers = data?.areas?.["0.0.0.0"]?.routers;
      if (!routers || Object.keys(routers).length === 0) {
        throw new Error("router table is empty");
      }
      return data;
    } catch (error) {
      lastError = error;
      if (signal?.aborted || String(error).includes("HTTP 404")) break;
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }

  signal?.throwIfAborted();
  throw new Error(
    `Failed to fetch LSDB from ${url}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

// ── LSDB from a RouterOS router ──────────────────────────────────────────

/** Age at which an LSA is being flushed (RFC 2328 MaxAge). */
const LSA_MAX_AGE = 3600;

/**
 * Build the LSDB (in the OSPF API's JSON shape) from a RouterOS router's
 * `/routing/ospf/lsa/print`. Every router in the backbone area holds the same
 * LSDB, so any of them will do. RouterOS 6 and 7 print LSA bodies differently;
 * both are handled. LSAs at MaxAge (being withdrawn) are left out.
 *
 * - router LSAs → `routers[originator].links`: p2p → router, transit → network
 *   (prefix from the matching network LSA), stub → stubnet
 * - network LSAs → `networks[prefix]` with the DR's router ID and attached routers
 * - external LSAs → `routers[originator].links.external` (type 2 as metric2)
 */
export function lsdbFromRouterOsLsas(
  records: Record<string, string>[],
  updated: number = Math.floor(Date.now() / 1000),
): Lsdb {
  const live = records.filter((record) => Number(record.age ?? 0) < LSA_MAX_AGE);
  const isBackbone = (record: Record<string, string>) =>
    !record.area || record.area === "backbone" || record.area === "0.0.0.0";

  // Network LSAs first: transit links point at them by the DR's interface address.
  const networks: Record<string, { dr?: string; routers?: string[] }> = {};
  const prefixByDrAddress = new Map<string, string>();
  for (const record of live) {
    if (record.type !== "network" || !isBackbone(record)) continue;
    const netmask = /netmask=(\S+)/.exec(record.body ?? "")?.[1];
    const prefix = netmask ? toPrefix(record.id, netmask) : null;
    if (!prefix) continue;
    prefixByDrAddress.set(record.id, prefix);
    networks[prefix] = {
      dr: record.originator,
      routers: [...(record.body ?? "").matchAll(/router-?[iI]d=(\S+)/g)].map((m) => m[1]),
    };
  }

  const routers: Record<string, LsdbRouter> = {};
  const linksOf = (routerId: string) => {
    routers[routerId] ??= { links: {} };
    return routers[routerId].links as NonNullable<LsdbRouter["links"]>;
  };

  for (const record of live) {
    if (record.type !== "router" || !isBackbone(record) || !record.originator) continue;
    const links = linksOf(record.originator);
    for (const link of parseRouterLinks(record.body ?? "")) {
      if (link.type === "p2p") {
        addLink(links, "router", { id: link.id, metric: link.metric });
      } else if (link.type === "stub") {
        const prefix = toPrefix(link.id, link.data);
        if (prefix) addLink(links, "stubnet", { id: prefix, metric: link.metric });
      } else if (link.type === "transit") {
        const prefix = prefixByDrAddress.get(link.id);
        if (prefix) addLink(links, "network", { id: prefix, metric: link.metric });
      }
    }
  }

  for (const record of live) {
    if (record.type !== "external" && record.type !== "as-external") continue;
    if (!record.originator) continue;
    const body = record.body ?? "";
    const netmask = /netmask=(\S+)/.exec(body)?.[1];
    const prefix = netmask ? toPrefix(record.id, netmask) : null;
    const metric = Number(/metric=(\d+)/.exec(body)?.[1]);
    if (!prefix || !Number.isFinite(metric)) continue;
    const type2 = /\btype-?2\b/.test(body);
    const via = /forwarding-address=(\S+)/.exec(body)?.[1];
    addLink(linksOf(record.originator), "external", {
      id: prefix,
      ...(type2 ? { metric2: metric } : { metric }),
      ...(via && via !== "0.0.0.0" ? { via } : {}),
    });
  }

  return { updated, areas: { "0.0.0.0": { routers, networks } } };
}

type RouterLinks = NonNullable<LsdbRouter["links"]>;

function addLink(links: RouterLinks, kind: keyof RouterLinks, link: LsdbLink): void {
  const list = links[kind] ?? [];
  list.push(link);
  links[kind] = list;
}

interface RouterLink {
  type: "p2p" | "transit" | "stub" | "virtual";
  id: string;
  data: string;
  metric: number;
}

const ROS6_LINK_TYPES: Record<string, RouterLink["type"]> = {
  "Point-To-Point": "p2p",
  Transit: "transit",
  Stub: "stub",
  Virtual: "virtual",
};

/**
 * Links in a router LSA body. RouterOS 7: "type=p2p id=… data=… metric=…"
 * (transit links are "type=network");
 * RouterOS 6: "Point-To-Point <id> <data> <metric>" under a header line.
 */
export function parseRouterLinks(body: string): RouterLink[] {
  const links: RouterLink[] = [];
  for (const line of body.split("\n")) {
    const v7 = /type=(\S+)\s+id=(\S+)\s+data=(\S+)\s+metric=(\d+)/.exec(line);
    if (v7) {
      // RouterOS 7 calls transit links (to a broadcast network's DR) "network".
      const type =
        v7[1] === "network" || v7[1] === "transit"
          ? "transit"
          : v7[1] === "p2p" || v7[1] === "stub"
            ? v7[1]
            : "virtual";
      links.push({ type, id: v7[2], data: v7[3], metric: Number(v7[4]) });
      continue;
    }
    const v6 = /^\s*(Point-To-Point|Transit|Stub|Virtual)\s+(\S+)\s+(\S+)\s+(\d+)\s*$/.exec(line);
    if (v6) {
      links.push({ type: ROS6_LINK_TYPES[v6[1]], id: v6[2], data: v6[3], metric: Number(v6[4]) });
    }
  }
  return links;
}

/** "10.70.90.174" + "255.255.255.0" → "10.70.90.0/24"; null if either isn't valid. */
function toPrefix(address: string, netmask: string): string | null {
  const ip = ipv4ToNumber(address);
  const mask = ipv4ToNumber(netmask);
  if (ip === null || mask === null) return null;
  const binary = mask.toString(2).padStart(32, "0");
  if (!/^1*0*$/.test(binary)) return null;
  const bits = binary.indexOf("0") === -1 ? 32 : binary.indexOf("0");
  return `${numberToIpv4(maskIpv4(ip, bits))}/${bits}`;
}

function numberToIpv4(value: number): string {
  return [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join(".");
}

/** NN → OSPF router IDs that represent it (router IDs and 10.69.x.y/32 stubnets). */
export function networkNumbersInLsdb(lsdb: Lsdb): Map<number, string[]> {
  const seen = new Map<number, string[]>();
  const add = (nn: number | null, routerId: string) => {
    if (nn === null) return;
    const ids = seen.get(nn) ?? [];
    if (!ids.includes(routerId)) ids.push(routerId);
    seen.set(nn, ids);
  };

  for (const [routerId, router] of Object.entries(lsdb.areas["0.0.0.0"].routers)) {
    add(routerIpToNetworkNumber(routerId), routerId);
    for (const stub of router.links?.stubnet ?? []) {
      const id = String(stub.id);
      if (id.endsWith("/32")) add(routerIpToNetworkNumber(id.slice(0, -3)), routerId);
    }
  }

  return seen;
}

/**
 * Router ID or /32 stub (10.69.X.YY or 10.69.X.1YY) → NN X*100+YY.
 * Same mapping as Node Watcher's IP_to_NN(), restricted to its ok_to_monitor() range.
 */
export function routerIpToNetworkNumber(ip: string): number | null {
  const m = ip.match(/^10\.69\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;

  const third = Number.parseInt(m[1], 10);
  const fourth = m[2];
  if (third >= 80) return null;

  const last = Number.parseInt(fourth.length === 3 ? fourth.slice(1) : fourth, 10);
  if (last > 99) return null;

  return third * 100 + last;
}

export interface OspfRouter {
  routerId: string;
  /** NN this router belongs to, if any of its addresses map to one. */
  nn: number | null;
  /** 10.69.x.y address to manage this router at (router ID or a /32 stub). */
  mgmtIp: string | null;
  /** Originates a default route (an internet exit). */
  isExit: boolean;
  /**
   * The NN was inferred from where the router sits (see attributeUnnumberedRouters), not
   * read from its addresses. Such a router has no mgmtIp.
   */
  nnInferred?: boolean;
}

export interface OspfEdge {
  target: string;
  cost: number;
  /**
   * NNs, other than the two ends', whose outage also takes this adjacency down:
   * it runs through their equipment at layer 2 (see link-model.ts). Verified.
   */
  via?: number[];
  /** NNs it may run through, without evidence either way: counted only in the worst case. */
  maybeVia?: number[];
  /**
   * Devices (device-model.ts keys) whose failure takes this adjacency down, besides the two
   * routers: the radios that carry it, and third-party equipment it runs through. Verified.
   */
  carriers?: string[];
  /** Devices it may depend on, without evidence either way: counted only in the worst case. */
  maybeCarriers?: string[];
}

export interface OspfTopology {
  routers: Map<string, OspfRouter>;
  /** Directed edges from the LSAs: source → edges. Targets may be "net:<prefix>". */
  edges: Map<string, OspfEdge[]>;
  /**
   * The NN hosting each transit network ("net:<prefix>"), from its designated
   * router: the segment goes down with that node.
   */
  networkNn: Map<string, number>;
  /**
   * The router whose equipment each transit network ("net:<prefix>") hangs off: its only
   * router with a 10.69 address, else its DR. The segment goes down with that router.
   */
  networkHost: Map<string, string>;
}

export function buildTopology(lsdb: Lsdb): OspfTopology {
  const area = lsdb.areas["0.0.0.0"];
  const routers = new Map<string, OspfRouter>();
  const edges = new Map<string, OspfEdge[]>();

  const addEdge = (source: string, target: string, cost: number) => {
    const list = edges.get(source) ?? [];
    list.push({ target, cost });
    edges.set(source, list);
  };

  for (const [routerId, router] of Object.entries(area.routers)) {
    const links = router.links ?? {};
    const addresses = [
      routerId,
      ...(links.stubnet ?? [])
        .map((stub) => String(stub.id))
        .filter((id) => id.endsWith("/32"))
        .map((id) => id.slice(0, -3)),
    ];
    const mgmtIp = addresses.find((ip) => routerIpToNetworkNumber(ip) !== null) ?? null;

    routers.set(routerId, {
      routerId,
      nn: mgmtIp ? routerIpToNetworkNumber(mgmtIp) : null,
      mgmtIp,
      isExit: (links.external ?? []).some((ext) => ext.id === "0.0.0.0/0"),
    });

    for (const link of links.router ?? []) addEdge(routerId, link.id, link.metric ?? 10);
    for (const link of links.network ?? []) addEdge(routerId, `net:${link.id}`, link.metric ?? 10);
  }

  // A transit network reaches each attached router at no extra cost.
  const networkNn = new Map<string, number>();
  const networkHost = new Map<string, string>();
  for (const [prefix, network] of Object.entries(area.networks ?? {})) {
    for (const routerId of network.routers ?? []) addEdge(`net:${prefix}`, routerId, 0);
    const drNn = network.dr ? routers.get(network.dr)?.nn : null;
    if (drNn !== null && drNn !== undefined) networkNn.set(`net:${prefix}`, drNn);
    // A supernode's VM LAN elects a VM as DR, but the segment is the core router's switch.
    const numbered = (network.routers ?? []).filter((id) => routers.get(id)?.nn != null);
    const host = numbered.length === 1 ? numbered[0] : network.dr;
    if (host) networkHost.set(`net:${prefix}`, host);
  }

  return { routers, edges, networkNn, networkHost };
}

/** Highest link cost that counts as "in the same building" when inferring a router's NN. */
const SAME_SITE_MAX_COST = 1;

/**
 * Give an NN to routers whose addresses don't encode one, in place: 10.70.x routers such as
 * a POP's edge router (SN10's exit), VPN servers and the VMs on a supernode's LAN. Without
 * it they belong to no node, so an outage of their node leaves them up (a VPN server
 * keeps relaying between its tunnels), and an exit among them doesn't mark its node.
 *
 * - A transit network whose numbered routers are all at one NN is at that NN; its NN-less
 *   members are too (and the network goes down with the NN even when an NN-less router is
 *   its designated router).
 * - An NN-less router with cost-1 links (in-building cabling, in this mesh) to routers at
 *   exactly one NN is at that NN. Repeated, so chains of such routers resolve.
 *
 * Inferred routers keep mgmtIp null, so tools that log in to routers never pick them.
 * Opt-in: callers that only care about manageable routers don't need it. Returns the IDs of
 * the routers it attributed.
 */
export function attributeUnnumberedRouters(topology: OspfTopology): string[] {
  const attributed: string[] = [];
  const assign = (routerId: string, nn: number) => {
    const router = topology.routers.get(routerId);
    if (!router || router.nn !== null) return false;
    router.nn = nn;
    router.nnInferred = true;
    attributed.push(routerId);
    return true;
  };

  for (const [vertex, list] of topology.edges) {
    if (!vertex.startsWith("net:")) continue;
    const members = list.map((edge) => edge.target);
    const nns = new Set<number>();
    for (const member of members) {
      const nn = topology.routers.get(member)?.nn;
      if (nn !== null && nn !== undefined) nns.add(nn);
    }
    if (nns.size !== 1) continue;
    const [nn] = nns;
    if (!topology.networkNn.has(vertex)) topology.networkNn.set(vertex, nn);
    for (const member of members) assign(member, nn);
  }

  // Cost-1 neighbours, in both directions (an LSA lists the link on each side).
  const sameSite = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    const set = sameSite.get(a) ?? new Set<string>();
    set.add(b);
    sameSite.set(a, set);
  };
  for (const [source, list] of topology.edges) {
    if (source.startsWith("net:")) continue;
    for (const { target, cost } of list) {
      if (cost > SAME_SITE_MAX_COST || target.startsWith("net:")) continue;
      link(source, target);
      link(target, source);
    }
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const router of topology.routers.values()) {
      if (router.nn !== null) continue;
      const nns = new Set<number>();
      for (const neighbour of sameSite.get(router.routerId) ?? []) {
        const nn = topology.routers.get(neighbour)?.nn;
        if (nn !== null && nn !== undefined) nns.add(nn);
      }
      if (nns.size === 1 && assign(router.routerId, [...nns][0])) changed = true;
    }
  }
  return attributed;
}

export interface ExitTree {
  /** Cost from each vertex to its nearest exit. */
  distance: Map<string, number>;
  /** Next hop from each vertex toward its nearest exit (absent for exits). */
  nextHop: Map<string, string>;
  /** NN-level parent: the next NN on the way to an exit (absent for exits/unreachable). */
  parentNn: Map<number, number>;
  childrenNn: Map<number, number[]>;
  /**
   * The router pair each NN's best path out crosses into its parent NN on: the
   * NN's own router and the parent's router. Tells which of a multi-router hub's
   * routers (and so which of their links) carries a child's primary path.
   */
  uplinkRouters: Map<number, { child: string; parent: string }>;
}

/**
 * Shortest-path tree toward the internet exits (routers originating 0.0.0.0/0).
 *
 * Runs Dijkstra backwards from every exit over the LSA edges, so each vertex's
 * next hop is the first step of its own best route out.
 */
export function computeExitTree(topology: OspfTopology): ExitTree {
  const reverse = new Map<string, { source: string; cost: number }[]>();
  for (const [source, list] of topology.edges) {
    for (const { target, cost } of list) {
      const entries = reverse.get(target) ?? [];
      entries.push({ source, cost });
      reverse.set(target, entries);
    }
  }

  const distance = new Map<string, number>();
  const nextHop = new Map<string, string>();
  const done = new Set<string>();
  const queue = new MinQueue();

  for (const router of topology.routers.values()) {
    if (router.isExit) {
      distance.set(router.routerId, 0);
      queue.push(router.routerId, 0);
    }
  }

  while (queue.size > 0) {
    const vertex = queue.pop();
    if (done.has(vertex)) continue;
    done.add(vertex);

    const base = distance.get(vertex) ?? 0;
    for (const { source, cost } of reverse.get(vertex) ?? []) {
      const candidate = base + cost;
      if (candidate < (distance.get(source) ?? Number.POSITIVE_INFINITY)) {
        distance.set(source, candidate);
        nextHop.set(source, vertex);
        queue.push(source, candidate);
      }
    }
  }

  // Collapse to NN level: follow each NN's best router out until we reach a
  // router belonging to a different NN.
  const bestRouterByNn = new Map<number, string>();
  for (const router of topology.routers.values()) {
    if (router.nn === null || !distance.has(router.routerId)) continue;
    const current = bestRouterByNn.get(router.nn);
    const best = current === undefined ? undefined : distance.get(current);
    if (best === undefined || (distance.get(router.routerId) ?? best) < best) {
      bestRouterByNn.set(router.nn, router.routerId);
    }
  }

  const parentNn = new Map<number, number>();
  const uplinkRouters = new Map<number, { child: string; parent: string }>();
  for (const [nn, routerId] of bestRouterByNn) {
    let vertex = nextHop.get(routerId);
    const seen = new Set<string>();
    while (vertex !== undefined && !seen.has(vertex)) {
      seen.add(vertex);
      const hopNn = topology.routers.get(vertex)?.nn ?? null;
      if (hopNn !== null && hopNn !== nn) {
        parentNn.set(nn, hopNn);
        // Distances only fall along the path, so no other router of this NN
        // comes after its best one: the best router is the child end.
        uplinkRouters.set(nn, { child: routerId, parent: vertex });
        break;
      }
      vertex = nextHop.get(vertex);
    }
  }

  // Multi-router NNs can occasionally point at each other; drop the edge that closes a loop.
  for (const nn of [...parentNn.keys()]) {
    const seen = new Set<number>([nn]);
    let current = parentNn.get(nn);
    while (current !== undefined) {
      if (seen.has(current)) {
        parentNn.delete(nn);
        uplinkRouters.delete(nn);
        break;
      }
      seen.add(current);
      current = parentNn.get(current);
    }
  }

  const childrenNn = new Map<number, number[]>();
  for (const [child, parent] of parentNn) {
    const list = childrenNn.get(parent) ?? [];
    list.push(child);
    childrenNn.set(parent, list);
  }

  return { distance, nextHop, parentNn, childrenNn, uplinkRouters };
}

/**
 * Sum a per-NN value over each NN's subtree (the NN itself plus everything
 * that reaches the internet through it).
 */
export function subtreeTotals(tree: ExitTree, valueByNn: Map<number, number>): Map<number, number> {
  const totals = new Map<number, number>();

  const visit = (nn: number, stack: Set<number>): number => {
    const cached = totals.get(nn);
    if (cached !== undefined) return cached;
    if (stack.has(nn)) return 0;
    stack.add(nn);

    let total = valueByNn.get(nn) ?? 0;
    for (const child of tree.childrenNn.get(nn) ?? []) total += visit(child, stack);

    stack.delete(nn);
    totals.set(nn, total);
    return total;
  };

  const allNns = new Set<number>([
    ...valueByNn.keys(),
    ...tree.parentNn.keys(),
    ...tree.childrenNn.keys(),
  ]);
  for (const nn of allNns) visit(nn, new Set());
  return totals;
}

/**
 * Which NNs could still reach an internet exit if every router at one NN went
 * down. Unlike the exit tree, any path counts, not just the best one: a node
 * with a backup link is only cut off when the backup goes through the same NN.
 *
 * "Goes through" includes layer 2: an adjacency whose `via` names the down NN
 * (it runs over that node's AP or switch), and a transit network the down NN
 * hosts, go down with it. With `worstCase`, so do adjacencies whose `maybeVia`
 * names it: links that might share the node's equipment, without evidence
 * either way.
 *
 * Returns a function so the reverse edges are built once and shared by every
 * NN tested. Pass null to see what's reachable with everything up.
 */
export function createOutageCheck(
  topology: OspfTopology,
  { worstCase = false }: { worstCase?: boolean } = {},
): (downNn: number | null) => Set<number> {
  const reverse = new Map<string, { source: string; via: number[] }[]>();
  for (const [source, list] of topology.edges) {
    for (const edge of list) {
      const via = [...(edge.via ?? []), ...(worstCase ? (edge.maybeVia ?? []) : [])];
      const entries = reverse.get(edge.target) ?? [];
      entries.push({ source, via });
      reverse.set(edge.target, entries);
    }
  }
  const exits = [...topology.routers.values()].filter((router) => router.isExit);

  return (downNn) => {
    const isDown = (vertex: string) =>
      downNn !== null &&
      (topology.routers.get(vertex)?.nn === downNn || topology.networkNn.get(vertex) === downNn);
    const seen = new Set<string>();
    const stack: string[] = [];
    for (const exit of exits) {
      if (isDown(exit.routerId)) continue;
      seen.add(exit.routerId);
      stack.push(exit.routerId);
    }
    // Walk backwards from the exits: every vertex found has a path out.
    while (stack.length > 0) {
      const vertex = stack.pop() as string;
      for (const { source, via } of reverse.get(vertex) ?? []) {
        if (seen.has(source) || isDown(source)) continue;
        if (downNn !== null && via.includes(downNn)) continue;
        seen.add(source);
        stack.push(source);
      }
    }

    const reachable = new Set<number>();
    for (const routerId of seen) {
      const nn = topology.routers.get(routerId)?.nn;
      if (nn !== null && nn !== undefined) reachable.add(nn);
    }
    return reachable;
  };
}

/** What fails in a device outage: routers (their OSPF vertices) and/or a device key. */
export interface DeviceFailure {
  /** Router IDs that go down (a router is a device too). */
  routers: ReadonlySet<string>;
  /** The device's key: adjacencies it carries (OspfEdge.carriers) go down with it. */
  device: string;
}

/**
 * Like createOutageCheck, for one device instead of a whole node: which routers and NNs
 * could still reach an exit. A failed router takes down its vertex, and the transit networks
 * it hosts (topology.networkHost); a failed device takes down every adjacency whose
 * `carriers` name it (with `worstCase`, `maybeCarriers` too). A node counts as reachable
 * while any of its routers is.
 */
export function createDeviceOutageCheck(
  topology: OspfTopology,
  { worstCase = false }: { worstCase?: boolean } = {},
): (failure: DeviceFailure | null) => { routers: Set<string>; nns: Set<number> } {
  const reverse = new Map<string, { source: string; carriers: string[] }[]>();
  for (const [source, list] of topology.edges) {
    for (const edge of list) {
      const carriers = [...(edge.carriers ?? []), ...(worstCase ? (edge.maybeCarriers ?? []) : [])];
      const entries = reverse.get(edge.target) ?? [];
      entries.push({ source, carriers });
      reverse.set(edge.target, entries);
    }
  }
  const exits = [...topology.routers.values()].filter((router) => router.isExit);

  return (failure) => {
    const isDown = (vertex: string) => {
      if (!failure) return false;
      if (failure.routers.has(vertex)) return true;
      const host = topology.networkHost.get(vertex);
      return host !== undefined && failure.routers.has(host);
    };
    const seen = new Set<string>();
    const stack: string[] = [];
    for (const exit of exits) {
      if (isDown(exit.routerId)) continue;
      seen.add(exit.routerId);
      stack.push(exit.routerId);
    }
    while (stack.length > 0) {
      const vertex = stack.pop() as string;
      for (const { source, carriers } of reverse.get(vertex) ?? []) {
        if (seen.has(source) || isDown(source)) continue;
        if (failure && carriers.includes(failure.device)) continue;
        seen.add(source);
        stack.push(source);
      }
    }

    const routers = new Set<string>();
    const nns = new Set<number>();
    for (const vertex of seen) {
      const router = topology.routers.get(vertex);
      if (!router) continue;
      routers.add(vertex);
      if (router.nn !== null) nns.add(router.nn);
    }
    return { routers, nns };
  };
}

/** The UISP device fields attachStationNodes reads (a subset of UispDevice). */
/** A subnet a router announces: a stub network, or an external (MikroTik routers redistribute their LANs). */
export interface AnnouncedPrefix {
  prefix: string;
  /** Network address as an unsigned 32-bit integer, and the prefix length. */
  network: number;
  bits: number;
  routerIds: string[];
}

/** Shorter prefixes than this are aggregates (10.69.0.0/16), not one site's LAN. */
const MIN_SITE_PREFIX_BITS = 17;

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

/** Every site-sized 10/8 subnet routers announce (stubs and externals, /17 to /31), longest first. */
export function announcedPrefixes(lsdb: Lsdb): AnnouncedPrefix[] {
  const byPrefix = new Map<string, AnnouncedPrefix>();
  for (const [routerId, router] of Object.entries(lsdb.areas["0.0.0.0"].routers)) {
    const links = router.links ?? {};
    for (const link of [...(links.stubnet ?? []), ...(links.external ?? [])]) {
      const [address, bitsText] = String(link.id).split("/");
      const bits = Number(bitsText);
      const base = ipv4ToInt(address);
      // Mesh space only: a 192.168 LAN behind some router says nothing about a default-addressed LBE.
      if (base === null || !address.startsWith("10.")) continue;
      if (!Number.isInteger(bits) || bits < MIN_SITE_PREFIX_BITS || bits > 31) continue;
      const network = base - (base % 2 ** (32 - bits));
      const prefix = `${address}/${bits}`;
      const entry = byPrefix.get(prefix) ?? { prefix, network, bits, routerIds: [] };
      if (!entry.routerIds.includes(routerId)) entry.routerIds.push(routerId);
      byPrefix.set(prefix, entry);
    }
  }
  return [...byPrefix.values()].sort((a, b) => b.bits - a.bits);
}

/** The longest announced prefix containing `ip`, if any. */
export function matchAnnouncedPrefix(
  prefixes: AnnouncedPrefix[],
  ip: string,
): AnnouncedPrefix | null {
  const value = ipv4ToInt(ip);
  if (value === null) return null;
  return (
    prefixes.find((entry) => value - (value % 2 ** (32 - entry.bits)) === entry.network) ?? null
  );
}

/** Where a routerless node's equipment is routed: the node whose router announces its subnet. */
export interface SubnetHost {
  hostNn: number;
  /** The prefix most of the node's devices are in, and the routers announcing it. */
  prefix: string;
  routerIds: string[];
  /** Devices at the node that matched a prefix at hostNn. */
  devices: number;
}

/**
 * Find, for each node without an OSPF router, the node that routes its equipment: the
 * one whose router announces the subnet its active UISP devices' management IPs are in.
 * A site like Grand St (NN 1934's core routing the OLT and OOB networks that NN 1932,
 * 1933 and 1936's equipment sits on) hangs together this way, where a station-to-AP
 * association would be one of the host's own backhaul radios. Only unanimous answers:
 * a node whose devices point at two different nodes is left to the station rule.
 */
export function findSubnetHosts(
  topology: OspfTopology,
  lsdb: Lsdb,
  uispDevices: { id: string; status: string; ipAddress?: string | null }[],
  nnByUispId: Map<string, { nn: number | null }>,
): Map<number, SubnetHost> {
  const ospfNns = new Set(
    [...topology.routers.values()].flatMap((router) => (router.nn === null ? [] : [router.nn])),
  );
  const prefixes = announcedPrefixes(lsdb);
  const votes = new Map<number, Map<number, Map<string, AnnouncedPrefix>>>();
  const counts = new Map<number, Map<number, number>>();
  for (const device of uispDevices) {
    if (device.status !== "active" || !device.ipAddress) continue;
    const nn = nnByUispId.get(device.id)?.nn ?? null;
    if (nn === null || ospfNns.has(nn)) continue;
    const match = matchAnnouncedPrefix(prefixes, device.ipAddress);
    if (!match) continue;
    const hostNns = new Set(
      match.routerIds.flatMap((id) => {
        const hostNn = topology.routers.get(id)?.nn ?? null;
        return hostNn === null ? [] : [hostNn];
      }),
    );
    if (hostNns.size !== 1) continue;
    const [hostNn] = hostNns;
    const byHost = votes.get(nn) ?? new Map<number, Map<string, AnnouncedPrefix>>();
    const seen = byHost.get(hostNn) ?? new Map<string, AnnouncedPrefix>();
    seen.set(match.prefix, match);
    byHost.set(hostNn, seen);
    votes.set(nn, byHost);
    const countByHost = counts.get(nn) ?? new Map<number, number>();
    countByHost.set(hostNn, (countByHost.get(hostNn) ?? 0) + 1);
    counts.set(nn, countByHost);
  }

  const hosts = new Map<number, SubnetHost>();
  for (const [nn, byHost] of votes) {
    if (byHost.size !== 1) continue;
    const [[hostNn, seen]] = [...byHost];
    // The most specific prefix seen names it (ties: the first, longest-first order).
    const [best] = [...seen.values()].sort((a, b) => b.bits - a.bits);
    hosts.set(nn, {
      hostNn,
      prefix: best.prefix,
      routerIds: best.routerIds,
      devices: counts.get(nn)?.get(hostNn) ?? 0,
    });
  }
  return hosts;
}

/**
 * Hang each routerless node found by findSubnetHosts under its host node in the exit tree, in
 * place, before attachStationNodes (which then skips them). Hosts that can't reach an exit
 * are skipped. Returns the attached nodes.
 */
export function attachSubnetNodes(
  tree: ExitTree,
  topology: OspfTopology,
  hosts: Map<number, SubnetHost>,
): Map<number, SubnetHost> {
  const reachableNns = new Set(
    [...topology.routers.values()].flatMap((router) =>
      router.nn !== null && tree.distance.has(router.routerId) ? [router.nn] : [],
    ),
  );
  const attached = new Map<number, SubnetHost>();
  for (const [nn, host] of hosts) {
    if (tree.parentNn.has(nn) || !reachableNns.has(host.hostNn)) continue;
    tree.parentNn.set(nn, host.hostNn);
    const children = tree.childrenNn.get(host.hostNn) ?? [];
    children.push(nn);
    tree.childrenNn.set(host.hostNn, children);
    attached.set(nn, host);
  }
  return attached;
}

/**
 * NN → the NN its equipment belongs to for link matching: a subnet-attached node's radios
 * are its host router's (NN 1932's GigaBeam to 731 carries NN 1934's adjacency to 731).
 */
export function siteNnMap(hosts: Map<number, SubnetHost>): Map<number, number> {
  return new Map([...hosts].map(([nn, host]) => [nn, host.hostNn]));
}

/** nnByUispId with subnet-attached nodes' devices moved to their host node. */
export function withSiteNns(
  nnByUispId: Map<string, { nn: number | null }>,
  siteNn: Map<number, number>,
): Map<string, { nn: number | null }> {
  if (siteNn.size === 0) return nnByUispId;
  return new Map(
    [...nnByUispId].map(([id, { nn }]) => [
      id,
      { nn: nn === null ? null : (siteNn.get(nn) ?? nn) },
    ]),
  );
}

export interface StationDevice {
  id: string;
  name: string;
  model: string;
  status: string;
  apId: string | null;
}

/**
 * A PTMP station at a node without an OSPF router (e.g. an LBE plugged straight into a
 * member's router) leaves that node out of the exit tree, so its installs count toward
 * nothing upstream. Hang each such node under its AP's node, in place, before subtree
 * totals are summed. Returns the attached NNs and the AP each one hangs off.
 */
export function attachStationNodes(
  tree: ExitTree,
  topology: OspfTopology,
  uispDevices: StationDevice[],
  meshDevicesByUispId: Map<string, { nn: number | null }>,
): Map<number, string> {
  const ospfNns = new Set([...topology.routers.values()].map((router) => router.nn));
  // Station node → the AP (and its node) of each active station there.
  const apsByNn = new Map<number, { apNn: number; apName: string }[]>();
  const uispById = new Map(uispDevices.map((device) => [device.id, device]));

  for (const station of uispDevices) {
    if (!station.apId || station.status !== "active") continue;
    const ap = uispById.get(station.apId);
    const nn = meshDevicesByUispId.get(station.id)?.nn ?? null;
    const apNn = meshDevicesByUispId.get(station.apId)?.nn ?? null;
    if (!ap || nn === null || apNn === null || nn === apNn) continue;
    if (ospfNns.has(nn) || tree.parentNn.has(nn)) continue;
    const list = apsByNn.get(nn) ?? [];
    list.push({ apNn, apName: ap.name || ap.model });
    apsByNn.set(nn, list);
  }

  const attached = new Map<number, string>();
  for (const [nn, aps] of apsByNn) {
    // Stations on APs at different hubs: can't tell which one carries the node.
    if (new Set(aps.map((ap) => ap.apNn)).size > 1) continue;
    const { apNn, apName } = aps[0];
    tree.parentNn.set(nn, apNn);
    const children = tree.childrenNn.get(apNn) ?? [];
    children.push(nn);
    tree.childrenNn.set(apNn, children);
    attached.set(nn, apName);
  }
  return attached;
}

/** Small binary heap keyed by priority. */
class MinQueue {
  private heap: { key: string; priority: number }[] = [];

  get size(): number {
    return this.heap.length;
  }

  push(key: string, priority: number): void {
    const heap = this.heap;
    heap.push({ key, priority });
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heap[parent].priority <= heap[i].priority) break;
      [heap[parent], heap[i]] = [heap[i], heap[parent]];
      i = parent;
    }
  }

  pop(): string {
    const heap = this.heap;
    const top = heap[0];
    const last = heap.pop();
    if (last && heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const left = 2 * i + 1;
        const right = left + 1;
        let smallest = i;
        if (left < heap.length && heap[left].priority < heap[smallest].priority) smallest = left;
        if (right < heap.length && heap[right].priority < heap[smallest].priority) smallest = right;
        if (smallest === i) break;
        [heap[smallest], heap[i]] = [heap[i], heap[smallest]];
        i = smallest;
      }
    }
    return top.key;
  }
}

/** An OSPF router found by one of its addresses (e.g. a traceroute hop). */
export interface RouterAddressMatch {
  routerId: string;
  nn: number | null;
  mgmtIp: string | null;
}

/**
 * Index every address a router announces, so a traceroute hop (which replies
 * from whichever interface it likes: 10.69, 10.68, 10.70…) maps back to its
 * router. Uses router IDs, /32 stubnets, and small link prefixes (/29–/31).
 * Addresses or prefixes announced by more than one router are left out, as
 * they can't say which router replied.
 */
export function buildAddressIndex(topology: OspfTopology, lsdb: Lsdb) {
  const owners = new Map<string, Set<string>>();
  const addOwner = (prefix: string, routerId: string) => {
    const set = owners.get(prefix) ?? new Set<string>();
    set.add(routerId);
    owners.set(prefix, set);
  };

  for (const [routerId, router] of Object.entries(lsdb.areas["0.0.0.0"].routers)) {
    addOwner(`${routerId}/32`, routerId);
    for (const stub of router.links?.stubnet ?? []) {
      const id = String(stub.id);
      const bits = Number.parseInt(id.split("/")[1] ?? "", 10);
      if (bits >= 29 && bits <= 32) addOwner(id, routerId);
    }
  }

  // Keyed by prefix length, longest first, then by network address.
  const byLength = new Map<number, Map<number, string>>();
  for (const [prefix, routerIds] of owners) {
    if (routerIds.size !== 1) continue;
    const [address, bitsText] = prefix.split("/");
    const bits = Number.parseInt(bitsText, 10);
    const value = ipv4ToNumber(address);
    if (value === null) continue;
    const table = byLength.get(bits) ?? new Map<number, string>();
    table.set(maskIpv4(value, bits), [...routerIds][0]);
    byLength.set(bits, table);
  }
  const lengths = [...byLength.keys()].sort((a, b) => b - a);

  return (ip: string): RouterAddressMatch | null => {
    const value = ipv4ToNumber(ip);
    if (value === null) return null;
    for (const bits of lengths) {
      const routerId = byLength.get(bits)?.get(maskIpv4(value, bits));
      if (routerId === undefined) continue;
      const router = topology.routers.get(routerId);
      return { routerId, nn: router?.nn ?? null, mgmtIp: router?.mgmtIp ?? null };
    }
    return null;
  };
}

function ipv4ToNumber(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    const octet = Number.parseInt(part, 10);
    if (!/^\d{1,3}$/.test(part) || octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function maskIpv4(value: number, bits: number): number {
  const size = 2 ** (32 - bits);
  return value - (value % size);
}
