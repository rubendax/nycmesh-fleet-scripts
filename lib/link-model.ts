// Which OSPF adjacencies physically depend on a third node.
//
// The LSDB says which routers are neighbours, not how. NYC Mesh's design keeps
// the two in step: mesh and wds bridges are port-isolated (a forward-drop
// filter), and MikroTik APs don't forward between stations, so routers A and B
// hanging off C's bridge are adjacent to C but not to each other (wiki:
// "10-69 Net Network", "NYC Mesh OSPF Routing Methodology"). Where that breaks
// down, an A–B adjacency runs through C's equipment and fails when C does, so
// an outage simulation that trusts it overstates how many installs reroute.
//
// This module marks those adjacencies on the topology (OspfEdge.via /
// maybeVia), from what the fleet's RouterOS exports and UISP say (not MeshDB: its
// links are kept by hand, and their statuses drift):
//
// - Dedicated links: a /31 or /30 (or RouterOS 6 `address=A network=B`) shared
//   by the two routers. Point-to-point, so they only depend on a third node
//   when a fleet export shows it relaying the link's VLAN at layer 2.
// - Mesh-bridge (cost 10) and WDS-bridge (cost 100) adjacencies:
//   - direct, when UISP sees a radio link between the two nodes or one is a
//     station of the other's AP;
//   - through node H (verified), when H's router has that bridge without
//     port isolation, or both ends are stations on the same AP at H and the AP
//     doesn't isolate them;
//   - maybe through H (worst case only), when H neighbours both ends and the
//     data can't rule it out: H's routers have no fleet export, or both ends
//     reach H over different radios (they could meet in H's switch).
// - Anything else (custom cost, no shared subnet) is taken as direct.

import type { FleetConfigs } from "./fleet-configs.ts";
import type { OspfTopology } from "./ospf.ts";
import {
  type RouterExportFacts,
  ipv4ToNumber,
  numberToIpv4,
  ssidNetworkNumber,
} from "./routeros-export.ts";

export const MESH_COST = 10;
export const WDS_COST = 100;

// Device keys: an edge's `carriers` name the equipment it rides on. A router is router:<id>; a
// device from the fleet exports is host:<address it was reached at>; a UISP device is uisp:<id>.
export const routerKey = (routerId: string) => `router:${routerId}`;
export const hostKey = (ip: string) => `host:${ip}`;
export const uispKey = (id: string) => `uisp:${id}`;

/** A wireless station at `nn` associated with an AP at `apNn`. */
export interface Attachment {
  nn: number;
  apNn: number;
  /** Identifies the AP: a UISP device id, or the SSID for MikroTik APs. */
  apKey: string;
  /** Whether the AP stops its stations talking to each other; null when unknown. */
  apIsolated: boolean | null;
  source: "uisp" | "fleet";
  /** Device keys of the AP (for MikroTik, every fleet device serving the SSID). */
  apDevices?: string[];
}

export interface LinkEvidence {
  /** Fleet exports of OSPF routers, by router ID. */
  routerFacts: Map<string, RouterExportFacts>;
  /** Fleet exports of other devices (radios, switches), with the NN they're at. */
  deviceFacts: { nn: number; host: string; facts: RouterExportFacts }[];
  /** Stations and the APs they associate with (UISP and fleet). */
  attachments: Attachment[];
  /** NN pairs with a live radio link between them (UISP data links). */
  directPairs: Set<string>;
}

export type LinkMedium = "dedicated" | "mesh" | "wds" | "other";

/** An adjacency between two nodes that depends on a third. */
export interface LinkDependency {
  fromNn: number;
  toNn: number;
  fromRouter: string;
  toRouter: string;
  cost: number;
  medium: LinkMedium;
  /** Nodes it runs through (verified). */
  via: number[];
  /** Nodes it may run through (worst case). */
  maybeVia: number[];
  /** The equipment at those nodes it runs through (device keys). */
  viaDevices: string[];
  maybeViaDevices: string[];
  reasons: string[];
}

export interface LinkModelSummary {
  /** Adjacencies between routers at different nodes, each pair counted once per cost. */
  adjacencies: number;
  byMedium: Record<LinkMedium, number>;
  /** Mesh/WDS adjacencies confirmed direct by a live radio link or station-to-AP association. */
  confirmedDirect: number;
  throughThirdNode: number;
  maybeThroughThirdNode: number;
  /** Mesh/WDS bridges with OSPF and more than one port, but no port isolation. */
  unisolatedBridges: { nn: number; host: string; bridge: string }[];
  fleetRouters: number;
  attachments: number;
}

export const pairKey = (a: number, b: number) => (a < b ? `${a}-${b}` : `${b}-${a}`);

/**
 * Set `via` / `maybeVia` on the topology's edges, in place. Returns every
 * adjacency that depends on a third node, and a summary for the report.
 */
export function annotateLinkDependencies(
  topology: OspfTopology,
  lsdbStubs: Map<string, string[]>,
  evidence: LinkEvidence,
): { dependencies: LinkDependency[]; summary: LinkModelSummary } {
  const nnOf = (routerId: string) => topology.routers.get(routerId)?.nn ?? null;

  // ── Who owns which address ──────────────────────────────────────────────
  const ownerOf = new Map<string, string>();
  for (const routerId of topology.routers.keys()) ownerOf.set(routerId, routerId);
  for (const [routerId, stubs] of lsdbStubs) {
    for (const ip of stubs) if (!ownerOf.has(ip)) ownerOf.set(ip, routerId);
  }

  // ── Neighbours ──────────────────────────────────────────────────────────
  const neighbours = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    const set = neighbours.get(a) ?? new Set<string>();
    set.add(b);
    neighbours.set(a, set);
  };
  for (const [source, list] of topology.edges) {
    for (const edge of list) {
      if (!topology.routers.has(edge.target)) continue;
      link(source, edge.target);
      link(edge.target, source);
    }
  }
  const nnNeighbours = new Map<number, Set<number>>();
  for (const [routerId, set] of neighbours) {
    const nn = nnOf(routerId);
    if (nn === null) continue;
    const nns = nnNeighbours.get(nn) ?? new Set<number>();
    for (const other of set) {
      const otherNn = nnOf(other);
      if (otherNn !== null && otherNn !== nn) nns.add(otherNn);
    }
    nnNeighbours.set(nn, nns);
  }

  // ── Point-to-point links ────────────────────────────────────────────────
  // pairKey of router IDs → the subnets between them, with each side's OSPF cost and VLAN when known.
  type PointToPoint = { subnet: string; costs: Map<string, number>; vlanIds: Set<number> };
  const p2p = new Map<string, PointToPoint[]>();
  const routerPair = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const addP2p = (
    a: string,
    b: string,
    subnet: string,
    side?: { router: string; cost: number; vlanId?: number },
  ) => {
    if (a === b) return;
    const key = routerPair(a, b);
    const list = p2p.get(key) ?? [];
    p2p.set(key, list);
    let entry = list.find((item) => item.subnet === subnet);
    if (!entry) {
      entry = { subnet, costs: new Map(), vlanIds: new Set() };
      list.push(entry);
    }
    if (side) {
      entry.costs.set(side.router, side.cost);
      if (side.vlanId !== undefined) entry.vlanIds.add(side.vlanId);
    }
  };
  const subnetOf = (ip: string, prefix: number) => {
    const value = ipv4ToNumber(ip) ?? 0;
    const size = 2 ** (32 - prefix);
    return `${numberToIpv4(Math.floor(value / size) * size)}/${prefix}`;
  };

  // RouterOS 6's `address=A network=B`: name it by the /31 or /30 it falls in, as the LSDB pairing below does.
  const pairSubnet = (a: string, b: string) => {
    const va = ipv4ToNumber(a) ?? 0;
    const vb = ipv4ToNumber(b) ?? 0;
    if ((va ^ 1) === vb) return subnetOf(a, 31);
    if (va >>> 2 === vb >>> 2) return subnetOf(a, 30);
    return [a, b].sort().join("~");
  };

  // From the fleet exports: exact, with each side's cost and VLAN.
  for (const [routerId, facts] of evidence.routerFacts) {
    for (const address of facts.addresses) {
      if (!address.peer || facts.bridges.has(address.interface)) continue;
      const peer = ownerOf.get(address.peer);
      if (!peer) continue;
      const ospf = facts.ospfInterfaces.get(address.interface);
      const subnet =
        address.prefix === 32
          ? pairSubnet(address.ip, address.peer)
          : subnetOf(address.ip, address.prefix);
      addP2p(routerId, peer, subnet, {
        router: routerId,
        cost: ospf?.cost ?? MESH_COST,
        vlanId: facts.vlans.get(address.interface)?.vlanId,
      });
    }
  }
  // From the LSDB: point-to-multipoint interfaces announce a /32 of their own
  // address, so two routers announcing both halves of a /31 share a link.
  const stubOwner = new Map<number, string>();
  for (const [routerId, stubs] of lsdbStubs) {
    for (const ip of stubs) {
      if (ip.startsWith("10.69.") || ip.startsWith("10.68.")) continue;
      const value = ipv4ToNumber(ip);
      if (value !== null) stubOwner.set(value, routerId);
    }
  }
  const inSlash31 = new Set<number>();
  for (const [value, routerId] of stubOwner) {
    const peer = stubOwner.get(value ^ 1);
    if (peer && peer !== routerId) {
      inSlash31.add(value);
      addP2p(routerId, peer, subnetOf(numberToIpv4(value), 31));
    }
  }
  for (const [value, routerId] of stubOwner) {
    if (inSlash31.has(value) || (value & 3) !== 1) continue;
    const peer = stubOwner.get(value + 1);
    if (peer && peer !== routerId && !inSlash31.has(value + 1)) {
      addP2p(routerId, peer, subnetOf(numberToIpv4(value), 30));
    }
  }

  // ── Layer-2 attachments and direct pairs ────────────────────────────────
  const directPairs = new Set(evidence.directPairs);
  const attachmentsByNn = new Map<number, Attachment[]>();
  for (const attachment of evidence.attachments) {
    if (attachment.nn === attachment.apNn) continue;
    directPairs.add(pairKey(attachment.nn, attachment.apNn));
    const list = attachmentsByNn.get(attachment.nn) ?? [];
    list.push(attachment);
    attachmentsByNn.set(attachment.nn, list);
  }

  // VLAN relays by NN: VLAN id → devices relaying it.
  type Relay = { label: string; device: string };
  const relaysByNn = new Map<number, Map<number, Relay[]>>();
  const addRelays = (nn: number, host: string, device: string, facts: RouterExportFacts) => {
    for (const relay of facts.vlanRelays) {
      const byVlan = relaysByNn.get(nn) ?? new Map<number, Relay[]>();
      for (const vlanId of relay.vlanIds) {
        const hosts = byVlan.get(vlanId) ?? [];
        hosts.push({ label: `${host} bridge ${relay.bridge}`, device });
        byVlan.set(vlanId, hosts);
      }
      relaysByNn.set(nn, byVlan);
    }
  };
  for (const [routerId, facts] of evidence.routerFacts) {
    const nn = nnOf(routerId);
    if (nn !== null) addRelays(nn, routerId, routerKey(routerId), facts);
  }
  for (const device of evidence.deviceFacts) {
    addRelays(device.nn, device.host, hostKey(device.host), device.facts);
  }

  const unisolated = (routerId: string, bridge: "mesh" | "wds") => {
    const facts = evidence.routerFacts.get(routerId);
    const found = facts?.bridges.get(bridge);
    return Boolean(
      facts &&
        found &&
        !found.isolated &&
        facts.ospfInterfaces.has(bridge) &&
        found.ports.length > 1,
    );
  };

  // ── Classify every adjacency ────────────────────────────────────────────
  const dependencies = new Map<string, LinkDependency>();
  const counted = new Map<string, LinkMedium>();
  let confirmedDirect = 0;
  const confirmedKeys = new Set<string>();

  for (const [x, list] of topology.edges) {
    const nx = nnOf(x);
    if (nx === null) continue;
    const factsX = evidence.routerFacts.get(x);
    const meshCost = factsX?.ospfInterfaces.get("mesh")?.cost ?? MESH_COST;
    const wdsCost = factsX?.ospfInterfaces.get("wds")?.cost ?? WDS_COST;

    // Group this router's edges by target, to match them against the dedicated links between the pair.
    const byTarget = new Map<string, typeof list>();
    for (const edge of list) {
      const ny = nnOf(edge.target);
      if (ny === null || ny === nx) continue;
      const group = byTarget.get(edge.target) ?? [];
      group.push(edge);
      byTarget.set(edge.target, group);
    }

    for (const [y, group] of byTarget) {
      const ny = nnOf(y) as number;
      const links = p2p.get(routerPair(x, y)) ?? [];
      // Which of x's edges to y are the dedicated links: matched by x's interface cost when the
      // fleet export says it, else the non-bridge costs first.
      const dedicated = new Map<(typeof group)[number], PointToPoint>();
      const unmatched = [...links];
      for (const edge of group) {
        const index = unmatched.findIndex((entry) => entry.costs.get(x) === edge.cost);
        if (index >= 0) dedicated.set(edge, unmatched.splice(index, 1)[0]);
      }
      const rest = unmatched.filter((entry) => !entry.costs.has(x));
      const ordered = [...group].sort(
        (a, b) =>
          Number(a.cost === meshCost || a.cost === wdsCost) -
          Number(b.cost === meshCost || b.cost === wdsCost),
      );
      for (const edge of ordered) {
        if (rest.length === 0) break;
        if (!dedicated.has(edge)) dedicated.set(edge, rest.shift() as PointToPoint);
      }

      for (const edge of group) {
        const medium: LinkMedium = dedicated.has(edge)
          ? "dedicated"
          : edge.cost === meshCost
            ? "mesh"
            : edge.cost === wdsCost
              ? "wds"
              : "other";
        const countKey = `${pairKey(nx, ny)}|${routerPair(x, y)}|${medium}|${edge.cost}`;
        if (!counted.has(countKey)) counted.set(countKey, medium);

        const via = new Map<number, string>();
        const maybe = new Map<number, string>();
        // The equipment behind each via / maybe node.
        const viaDevices = new Map<number, string[]>();
        const maybeDevices = new Map<number, string[]>();

        if (medium === "dedicated") {
          const entry = dedicated.get(edge) as PointToPoint;
          for (const vlanId of entry.vlanIds) {
            for (const [h, byVlan] of relaysByNn) {
              if (h === nx || h === ny) continue;
              const hosts = byVlan.get(vlanId);
              const near =
                nnNeighbours.get(h)?.has(nx) ||
                nnNeighbours.get(h)?.has(ny) ||
                directPairs.has(pairKey(h, nx)) ||
                directPairs.has(pairKey(h, ny));
              if (hosts && near) {
                via.set(h, `VLAN ${vlanId} relayed at layer 2 by ${hosts[0].label}`);
                viaDevices.set(h, [
                  ...new Set([...(viaDevices.get(h) ?? []), ...hosts.map((host) => host.device)]),
                ]);
              }
            }
          }
        } else if (medium === "mesh" || medium === "wds") {
          if (directPairs.has(pairKey(nx, ny))) {
            const key = `${pairKey(nx, ny)}|${medium}`;
            if (!confirmedKeys.has(key)) {
              confirmedKeys.add(key);
              confirmedDirect += 1;
            }
          } else {
            const common = new Map<number, string[]>();
            for (const r of neighbours.get(x) ?? []) {
              if (!neighbours.get(y)?.has(r)) continue;
              const h = nnOf(r);
              if (h === null || h === nx || h === ny) continue;
              const routers = common.get(h) ?? [];
              routers.push(r);
              common.set(h, routers);
            }
            // Stations on APs at the same node.
            const apsAt = (nn: number) => attachmentsByNn.get(nn) ?? [];
            const sharedAps = new Map<
              number,
              { same: Attachment | null; both: boolean; aps: Set<string> }
            >();
            if (medium === "mesh") {
              for (const a of apsAt(nx)) {
                if (a.apNn === ny) continue;
                for (const b of apsAt(ny)) {
                  if (b.apNn !== a.apNn) continue;
                  const current = sharedAps.get(a.apNn) ?? {
                    same: null,
                    both: true,
                    aps: new Set<string>(),
                  };
                  if (a.apKey === b.apKey && a.apIsolated !== true) current.same = a;
                  for (const key of [...apDeviceKeys(a), ...apDeviceKeys(b)]) current.aps.add(key);
                  sharedAps.set(a.apNn, current);
                }
              }
            }
            for (const h of new Set([...common.keys(), ...sharedAps.keys()])) {
              const routers = common.get(h) ?? [];
              const open = routers.find((r) => unisolated(r, medium));
              const shared = sharedAps.get(h);
              if (open) {
                via.set(h, `${medium} bridge on ${open} (NN ${h}) has no port isolation`);
                viaDevices.set(h, [routerKey(open)]);
              } else if (shared?.same) {
                via.set(
                  h,
                  `both are stations of the same AP at NN ${h} (${shared.same.source === "uisp" ? "UISP" : `SSID ${shared.same.apKey}`})`,
                );
                viaDevices.set(h, apDeviceKeys(shared.same));
              } else if (routers.some((r) => !evidence.routerFacts.has(r))) {
                maybe.set(
                  h,
                  `NN ${h} neighbours both; no fleet export of its router to rule out shared layer 2`,
                );
                maybeDevices.set(
                  h,
                  routers.filter((r) => !evidence.routerFacts.has(r)).map(routerKey),
                );
              } else if (shared?.both) {
                maybe.set(h, `both connect to NN ${h} by radio; they may meet in its switch`);
                // The switch isn't a known device: its router stands in for it, with the APs.
                maybeDevices.set(h, [...routers.map(routerKey), ...shared.aps]);
              }
            }
          }
        }

        for (const h of via.keys()) {
          maybe.delete(h);
          maybeDevices.delete(h);
        }
        edge.via = via.size > 0 ? [...via.keys()].sort((a, b) => a - b) : undefined;
        edge.maybeVia = maybe.size > 0 ? [...maybe.keys()].sort((a, b) => a - b) : undefined;
        const edgeViaDevices = [...new Set([...viaDevices.values()].flat())].sort();
        const edgeMaybeDevices = [...new Set([...maybeDevices.values()].flat())]
          .filter((key) => !edgeViaDevices.includes(key))
          .sort();
        addCarriers(edge, edgeViaDevices, edgeMaybeDevices);

        if (via.size > 0 || maybe.size > 0) {
          const [fromRouter, toRouter] = x < y ? [x, y] : [y, x];
          const key = `${fromRouter}|${toRouter}|${medium}|${edge.cost}`;
          const existing = dependencies.get(key);
          const reasons = [...via.values(), ...maybe.values()];
          if (existing) {
            existing.via = [...new Set([...existing.via, ...via.keys()])].sort((a, b) => a - b);
            existing.maybeVia = [...new Set([...existing.maybeVia, ...maybe.keys()])]
              .filter((h) => !existing.via.includes(h))
              .sort((a, b) => a - b);
            existing.viaDevices = [...new Set([...existing.viaDevices, ...edgeViaDevices])].sort();
            existing.maybeViaDevices = [
              ...new Set([...existing.maybeViaDevices, ...edgeMaybeDevices]),
            ]
              .filter((key) => !existing.viaDevices.includes(key))
              .sort();
            existing.reasons = [...new Set([...existing.reasons, ...reasons])];
          } else {
            dependencies.set(key, {
              fromNn: nnOf(fromRouter) as number,
              toNn: nnOf(toRouter) as number,
              fromRouter,
              toRouter,
              cost: edge.cost,
              medium,
              via: [...via.keys()].sort((a, b) => a - b),
              maybeVia: [...maybe.keys()].filter((h) => !via.has(h)).sort((a, b) => a - b),
              viaDevices: edgeViaDevices,
              maybeViaDevices: edgeMaybeDevices,
              reasons,
            });
          }
        }
      }
    }
  }

  const byMedium: Record<LinkMedium, number> = { dedicated: 0, mesh: 0, wds: 0, other: 0 };
  for (const medium of counted.values()) byMedium[medium] += 1;
  const list = [...dependencies.values()];

  const unisolatedBridges: LinkModelSummary["unisolatedBridges"] = [];
  for (const routerId of evidence.routerFacts.keys()) {
    for (const bridge of ["mesh", "wds"] as const) {
      if (unisolated(routerId, bridge)) {
        unisolatedBridges.push({ nn: nnOf(routerId) ?? 0, host: routerId, bridge });
      }
    }
  }
  unisolatedBridges.sort((a, b) => a.nn - b.nn || a.bridge.localeCompare(b.bridge));

  return {
    dependencies: list,
    summary: {
      adjacencies: counted.size,
      byMedium,
      confirmedDirect,
      throughThirdNode: list.filter((dep) => dep.via.length > 0).length,
      maybeThroughThirdNode: list.filter((dep) => dep.via.length === 0 && dep.maybeVia.length > 0)
        .length,
      unisolatedBridges,
      fleetRouters: evidence.routerFacts.size,
      attachments: evidence.attachments.length,
    },
  };
}

/** An attachment's AP as device keys: the UISP device, or the fleet devices serving the SSID. */
function apDeviceKeys(attachment: Attachment): string[] {
  if (attachment.apDevices) return attachment.apDevices;
  return attachment.source === "uisp" ? [uispKey(attachment.apKey)] : [];
}

/** Add device keys to an edge's carriers (verified) and maybe-carriers, without duplicates. */
export function addCarriers(
  edge: { carriers?: string[]; maybeCarriers?: string[] },
  carriers: string[],
  maybeCarriers: string[] = [],
): void {
  if (carriers.length > 0) {
    edge.carriers = [...new Set([...(edge.carriers ?? []), ...carriers])];
  }
  const maybe = maybeCarriers.filter((key) => !edge.carriers?.includes(key));
  if (maybe.length > 0) {
    edge.maybeCarriers = [...new Set([...(edge.maybeCarriers ?? []), ...maybe])];
  }
  if (edge.maybeCarriers && edge.carriers) {
    const verified = edge.carriers;
    edge.maybeCarriers = edge.maybeCarriers.filter((key) => !verified.includes(key));
    if (edge.maybeCarriers.length === 0) edge.maybeCarriers = undefined;
  }
}

/** Each router's /32 stub addresses from the LSDB (the router ID's NN mapping uses these too). */
export function lsdbStubAddresses(lsdb: {
  areas: { "0.0.0.0": { routers: Record<string, { links?: { stubnet?: { id: string }[] } }> } };
}): Map<string, string[]> {
  const stubs = new Map<string, string[]>();
  for (const [routerId, router] of Object.entries(lsdb.areas["0.0.0.0"].routers)) {
    stubs.set(
      routerId,
      (router.links?.stubnet ?? [])
        .map((stub) => String(stub.id))
        .filter((id) => id.endsWith("/32"))
        .map((id) => id.slice(0, -3)),
    );
  }
  return stubs;
}

/** Stations and their APs from the fleet exports: a station's SSID names its AP's node. */
export function fleetAttachments(
  devices: { nn: number; host?: string; facts: RouterExportFacts }[],
): Attachment[] {
  const apIsolation = new Map<string, boolean | null>();
  const apHosts = new Map<string, Set<string>>();
  for (const device of devices) {
    for (const iface of device.facts.wireless) {
      if (iface.mode.startsWith("ap") || iface.mode === "bridge") {
        if (device.host) {
          const hosts = apHosts.get(iface.ssid) ?? new Set<string>();
          hosts.add(hostKey(device.host));
          apHosts.set(iface.ssid, hosts);
        }
        const known = apIsolation.get(iface.ssid);
        // Several APs share an SSID: isolated only if every one is.
        apIsolation.set(
          iface.ssid,
          known === undefined ? iface.isolated : known === true && iface.isolated === true,
        );
      }
    }
  }
  const attachments: Attachment[] = [];
  for (const device of devices) {
    for (const iface of device.facts.wireless) {
      if (!iface.mode.includes("station")) continue;
      const apNn = ssidNetworkNumber(iface.ssid);
      if (apNn === null || apNn === device.nn) continue;
      attachments.push({
        nn: device.nn,
        apNn,
        apKey: iface.ssid,
        apIsolated: apIsolation.get(iface.ssid) ?? null,
        source: "fleet",
        apDevices: [...(apHosts.get(iface.ssid) ?? [])],
      });
    }
  }
  return attachments;
}

// ── Gathering the evidence ────────────────────────────────────────────────

/** "nycmesh-731-north", "nycmesh-lbe-141" → 731, 141. */
export function nnFromDeviceName(name: string): number | null {
  const match = name.toLowerCase().match(/^nycmesh-(?:[a-z][a-z0-9]*-)?(\d{1,5})(?:-|$)/);
  return match ? Number(match[1]) : null;
}

export interface LinkModelInput {
  topology: OspfTopology;
  lsdb: Parameters<typeof lsdbStubAddresses>[0];
  /** The fleet survey's RouterOS exports; null without any. */
  fleet: FleetConfigs | null;
  /** UISP devices (Ubiquiti only): stations and the APs they associate with. */
  uispDevices: { id: string; name?: string; status: string; apId: string | null }[];
  /** UISP device id → NN, from MeshDB. A device's own name ("nycmesh-731-north") overrides it. */
  nnByUispId: Map<string, { nn: number | null }>;
  /** UISP's live data links: radio links between two devices. */
  uispLinks: { fromId: string; toId: string; wireless: boolean }[];
  /**
   * NN → the NN whose router its equipment belongs to (ospf.ts findSubnetHosts): a routerless
   * node's radios are its host's backhauls. Applied after the device names, which would
   * otherwise put "nycmesh-1932-gbelr-731" back at NN 1932.
   */
  siteNn?: Map<number, number>;
}

export interface LinkModel {
  dependencies: LinkDependency[];
  summary: LinkModelSummary;
  /** Node pairs with a live radio link between them (UISP). */
  liveLinkPairs: number;
  uispAttachments: number;
  /** Fleet export address → the router ID it belongs to (routers only). */
  routerByHost: Map<string, string>;
}

/**
 * Gather the evidence on how routers are physically connected, and mark on the topology's
 * edges (via / maybeVia, carriers / maybeCarriers) the adjacencies that run through a third
 * node's equipment.
 */
export function buildLinkModel({
  topology,
  lsdb,
  fleet,
  uispDevices,
  nnByUispId,
  uispLinks,
  siteNn,
}: LinkModelInput): LinkModel {
  const stubs = lsdbStubAddresses(lsdb);

  // Fleet exports: routers by router ID (an export is named by the address it was reached at,
  // usually the router ID or another of its /32s); everything else is a device at its NN.
  const routerByAddress = new Map<string, string>();
  for (const [routerId, addresses] of stubs) {
    for (const address of addresses)
      if (!routerByAddress.has(address)) routerByAddress.set(address, routerId);
  }
  for (const routerId of topology.routers.keys()) routerByAddress.set(routerId, routerId);
  const routerFacts = new Map<string, RouterExportFacts>();
  const routerByHost = new Map<string, string>();
  const deviceFacts: { nn: number; host: string; facts: RouterExportFacts }[] = [];
  for (const device of fleet?.devices ?? []) {
    const routerId = routerByAddress.get(device.host);
    if (routerId) {
      routerFacts.set(routerId, device.facts);
      routerByHost.set(device.host, routerId);
    } else deviceFacts.push({ nn: device.nn, host: device.host, facts: device.facts });
  }

  const nnOf = new Map(nnByUispId);
  for (const device of uispDevices) {
    const named = device.name ? nnFromDeviceName(device.name) : null;
    if (named !== null) nnOf.set(device.id, { nn: named });
  }
  for (const [id, { nn }] of nnOf) {
    const host = nn === null ? undefined : siteNn?.get(nn);
    if (host !== undefined) nnOf.set(id, { nn: host });
  }

  // Stations and their APs: UISP for Ubiquiti, SSIDs in the fleet exports for MikroTik.
  const attachments: Attachment[] = fleetAttachments(fleet?.devices ?? []);
  let uispAttachments = 0;
  for (const station of uispDevices) {
    if (!station.apId || station.status !== "active") continue;
    const nn = nnOf.get(station.id)?.nn ?? null;
    const apNn = nnOf.get(station.apId)?.nn ?? null;
    if (nn === null || apNn === null || nn === apNn) continue;
    // airMAX APs pass traffic between their stations unless client isolation is on, which UISP's
    // device list doesn't say: null, treated as not isolated.
    attachments.push({ nn, apNn, apKey: station.apId, apIsolated: null, source: "uisp" });
    uispAttachments += 1;
  }

  // Radio links UISP sees between nodes. Not MeshDB's: kept by hand, their statuses drift.
  const directPairs = new Set<string>();
  for (const link of uispLinks) {
    if (!link.wireless) continue;
    const a = nnOf.get(link.fromId)?.nn ?? null;
    const b = nnOf.get(link.toId)?.nn ?? null;
    if (a !== null && b !== null && a !== b) directPairs.add(pairKey(a, b));
  }

  const { dependencies, summary } = annotateLinkDependencies(topology, stubs, {
    routerFacts,
    deviceFacts,
    attachments,
    directPairs,
  });
  return {
    dependencies,
    summary,
    liveLinkPairs: directPairs.size,
    uispAttachments,
    routerByHost,
  };
}
