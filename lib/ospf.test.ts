import { describe, expect, it } from "vitest";

import {
  type Lsdb,
  announcedPrefixes,
  attachStationNodes,
  attachSubnetNodes,
  attributeUnnumberedRouters,
  buildAddressIndex,
  buildTopology,
  computeExitTree,
  createOutageCheck,
  findSubnetHosts,
  lsdbFromRouterOsLsas,
  matchAnnouncedPrefix,
  routerIpToNetworkNumber,
  subtreeTotals,
  withSiteNns,
} from "./ospf.ts";

describe("routerIpToNetworkNumber", () => {
  it("maps 10.69.X.YY and 10.69.X.1YY", () => {
    expect(routerIpToNetworkNumber("10.69.2.27")).toBe(227);
    expect(routerIpToNetworkNumber("10.69.2.127")).toBe(227);
    expect(routerIpToNetworkNumber("10.69.0.3")).toBe(3);
  });

  it("rejects addresses outside the NN range", () => {
    expect(routerIpToNetworkNumber("10.70.90.1")).toBeNull();
    expect(routerIpToNetworkNumber("10.69.80.1")).toBeNull();
  });
});

// exit (NN 1) ── hub (NN 2, two routers) ── sector network ── NN 3, NN 4
//                     └── NN 5 ── NN 6
const lsdb: Lsdb = {
  areas: {
    "0.0.0.0": {
      routers: {
        "10.69.0.1": {
          links: {
            external: [{ id: "0.0.0.0/0", metric: 0 }],
            router: [{ id: "10.69.0.2", metric: 1 }],
          },
        },
        "10.69.0.2": {
          links: {
            router: [
              { id: "10.69.0.1", metric: 1 },
              { id: "10.69.0.102", metric: 1 },
              { id: "10.69.0.5", metric: 10 },
            ],
          },
        },
        "10.69.0.102": {
          links: {
            router: [{ id: "10.69.0.2", metric: 1 }],
            network: [{ id: "10.70.90.0/24", metric: 10 }],
          },
        },
        // Router ID outside 10.69/16 that maps to NN 3 through its /32 stub.
        "10.70.90.3": {
          links: {
            network: [{ id: "10.70.90.0/24", metric: 10 }],
            stubnet: [{ id: "10.69.0.3/32", metric: 0 }],
          },
        },
        "10.69.0.4": { links: { network: [{ id: "10.70.90.0/24", metric: 10 }] } },
        "10.69.0.5": {
          links: {
            router: [
              { id: "10.69.0.2", metric: 10 },
              { id: "10.69.0.6", metric: 10 },
            ],
          },
        },
        "10.69.0.6": { links: { router: [{ id: "10.69.0.5", metric: 10 }] } },
      },
      networks: {
        "10.70.90.0/24": { dr: "10.69.0.102", routers: ["10.69.0.102", "10.70.90.3", "10.69.0.4"] },
      },
    },
  },
};

describe("computeExitTree", () => {
  const topology = buildTopology(lsdb);
  const tree = computeExitTree(topology);

  it("finds exits and management IPs", () => {
    expect(topology.routers.get("10.69.0.1")?.isExit).toBe(true);
    expect(topology.routers.get("10.70.90.3")).toMatchObject({ nn: 3, mgmtIp: "10.69.0.3" });
  });

  it("collapses routers into an NN-level tree toward the exit", () => {
    expect(tree.parentNn.get(2)).toBe(1);
    expect(tree.parentNn.get(3)).toBe(2);
    expect(tree.parentNn.get(4)).toBe(2);
    expect(tree.parentNn.get(6)).toBe(5);
    expect(tree.parentNn.has(1)).toBe(false);
    expect(new Set(tree.childrenNn.get(2))).toEqual(new Set([3, 4, 5]));
  });

  it("records the router pair each NN's path crosses into its parent on", () => {
    // NN 3 reaches the hub's second router over the sector network.
    expect(tree.uplinkRouters.get(3)).toEqual({ child: "10.70.90.3", parent: "10.69.0.102" });
    expect(tree.uplinkRouters.get(5)).toEqual({ child: "10.69.0.5", parent: "10.69.0.2" });
    // From the hub's best router, not its second one.
    expect(tree.uplinkRouters.get(2)).toEqual({ child: "10.69.0.2", parent: "10.69.0.1" });
    expect(tree.uplinkRouters.has(1)).toBe(false);
  });

  it("sums installs over subtrees", () => {
    const installs = new Map([
      [1, 0],
      [2, 10],
      [3, 1],
      [4, 2],
      [5, 3],
      [6, 4],
    ]);
    const totals = subtreeTotals(tree, installs);
    expect(totals.get(2)).toBe(20);
    expect(totals.get(5)).toBe(7);
    expect(totals.get(1)).toBe(20);
  });
});

describe("attachStationNodes", () => {
  const station = (id: string, apId: string | null, status = "active") => ({
    id,
    name: id,
    model: "LiteBeam 5AC",
    status,
    apId,
  });
  const ap = { id: "ap", name: "nn5-lap", model: "LiteAP 120", status: "active", apId: null };
  const nnByUispId = new Map([
    ["ap", { nn: 5 }],
    ["sta7", { nn: 7 }],
    ["sta8", { nn: 8 }],
    ["sta3", { nn: 3 }],
  ]);

  it("hangs routerless station nodes under their AP's node", () => {
    const topology = buildTopology(lsdb);
    const tree = computeExitTree(topology);
    const attached = attachStationNodes(
      tree,
      topology,
      [ap, station("sta7", "ap"), station("sta8", "ap", "disconnected"), station("sta3", "ap")],
      nnByUispId,
    );
    // NN 8's station is down, and NN 3 has its own router.
    expect(attached).toEqual(new Map([[7, "nn5-lap"]]));
    expect(tree.parentNn.get(7)).toBe(5);
    expect(tree.childrenNn.get(5)).toContain(7);
    expect(tree.parentNn.get(3)).toBe(2);
  });
});

describe("subnet hosts", () => {
  // NN 5 routes a site LAN (stub, like a Juniper) and NN 6 a member LAN (external, like a
  // MikroTik). A 192.168 LAN and a /16 aggregate say nothing about where a device is.
  const withLans: Lsdb = structuredClone(lsdb);
  const routers = withLans.areas["0.0.0.0"].routers;
  routers["10.69.0.5"].links = {
    ...routers["10.69.0.5"].links,
    stubnet: [
      { id: "10.70.188.0/24", metric: 1 },
      { id: "10.70.184.0/22", metric: 1 },
      { id: "10.69.0.5/32", metric: 0 },
    ],
  };
  routers["10.69.0.6"].links = {
    ...routers["10.69.0.6"].links,
    external: [
      { id: "10.96.0.64/26", metric: 20 },
      { id: "192.168.1.0/24", metric: 20 },
      { id: "10.69.0.0/16", metric: 20 },
    ],
  };
  const device = (id: string, ipAddress: string | null, status = "active") => ({
    id,
    status,
    ipAddress,
  });
  const nnByUispId = new Map<string, { nn: number | null }>([
    ["olt", { nn: 8 }],
    ["switch", { nn: 8 }],
    ["lbe", { nn: 9 }],
    ["lbe-default", { nn: 10 }],
    ["split1", { nn: 11 }],
    ["split2", { nn: 11 }],
    ["own", { nn: 6 }],
  ]);

  it("lists 10/8 stubs and externals from /17 to /31, longest first", () => {
    expect(announcedPrefixes(withLans).map((entry) => entry.prefix)).toEqual([
      "10.96.0.64/26",
      "10.70.188.0/24",
      "10.70.184.0/22",
    ]);
  });

  it("matches the longest prefix containing an address", () => {
    const prefixes = announcedPrefixes(withLans);
    expect(matchAnnouncedPrefix(prefixes, "10.70.186.7")?.prefix).toBe("10.70.184.0/22");
    expect(matchAnnouncedPrefix(prefixes, "10.96.0.100")?.prefix).toBe("10.96.0.64/26");
    expect(matchAnnouncedPrefix(prefixes, "10.96.0.10")).toBeNull();
    expect(matchAnnouncedPrefix(prefixes, "not an ip")).toBeNull();
  });

  it("hosts routerless nodes on the node whose router announces their subnet", () => {
    const topology = buildTopology(withLans);
    const hosts = findSubnetHosts(
      topology,
      withLans,
      [
        device("olt", "10.70.188.2"),
        device("switch", "10.70.188.80"),
        device("lbe", "10.96.0.70"),
        // A default-addressed LBE matches nothing.
        device("lbe-default", "192.168.1.20"),
        // Devices pointing at two different nodes: left to the station rule.
        device("split1", "10.70.188.9"),
        device("split2", "10.96.0.71"),
        // NN 6 has its own router.
        device("own", "10.96.0.72"),
      ],
      nnByUispId,
    );
    expect([...hosts.keys()].sort()).toEqual([8, 9]);
    expect(hosts.get(8)).toMatchObject({ hostNn: 5, prefix: "10.70.188.0/24", devices: 2 });
    expect(hosts.get(9)).toMatchObject({ hostNn: 6, prefix: "10.96.0.64/26", devices: 1 });

    const tree = computeExitTree(topology);
    const attached = attachSubnetNodes(tree, topology, hosts);
    expect([...attached.keys()].sort()).toEqual([8, 9]);
    expect(tree.parentNn.get(8)).toBe(5);
    expect(tree.childrenNn.get(5)).toContain(8);
    // The station rule then leaves them alone: NN 8's backhaul station on NN 6's AP.
    const stations = attachStationNodes(
      tree,
      topology,
      [
        { id: "ap6", name: "nn6-ap", model: "LiteAP 120", status: "active", apId: null },
        { id: "olt", name: "nn8-backhaul", model: "Wave Nano", status: "active", apId: "ap6" },
      ],
      new Map([...nnByUispId, ["ap6", { nn: 6 }]]),
    );
    expect(stations.size).toBe(0);
    expect(tree.parentNn.get(8)).toBe(5);
  });

  it("ignores devices that aren't active", () => {
    const hosts = findSubnetHosts(
      buildTopology(withLans),
      withLans,
      [device("olt", "10.70.188.2", "disconnected")],
      nnByUispId,
    );
    expect(hosts.size).toBe(0);
  });

  it("moves a hosted node's devices to the host for link matching", () => {
    const moved = withSiteNns(nnByUispId, new Map([[8, 5]]));
    expect(moved.get("olt")).toEqual({ nn: 5 });
    expect(moved.get("lbe")).toEqual({ nn: 9 });
  });
});

describe("createOutageCheck", () => {
  it("cuts off everything whose only way out is through the down NN", () => {
    const check = createOutageCheck(buildTopology(lsdb));
    expect(check(null)).toEqual(new Set([1, 2, 3, 4, 5, 6]));
    expect(check(5)).toEqual(new Set([1, 2, 3, 4]));
    // Both of the hub's routers go down together.
    expect(check(2)).toEqual(new Set([1]));
  });

  it("keeps nodes with a backup path around the down NN", () => {
    const withBackup: Lsdb = structuredClone(lsdb);
    const routers = withBackup.areas["0.0.0.0"].routers;
    routers["10.69.0.6"].links?.router?.push({ id: "10.69.0.1", metric: 100 });
    routers["10.69.0.1"].links?.router?.push({ id: "10.69.0.6", metric: 100 });
    const topology = buildTopology(withBackup);

    // NN 6's best path is still through NN 5...
    expect(computeExitTree(topology).parentNn.get(6)).toBe(5);
    // ...but losing NN 5 doesn't cut it off.
    expect(createOutageCheck(topology)(5)).toEqual(new Set([1, 2, 3, 4, 6]));
  });

  it("takes a transit network down with the node of its designated router", () => {
    // NN 4 gets a backup link to the exit; NN 3 only reaches the network.
    const withBackup: Lsdb = structuredClone(lsdb);
    const routers = withBackup.areas["0.0.0.0"].routers;
    routers["10.69.0.4"].links?.router?.push({ id: "10.69.0.1", metric: 100 });
    routers["10.69.0.4"].links = {
      ...routers["10.69.0.4"].links,
      router: [{ id: "10.69.0.1", metric: 100 }],
    };
    routers["10.69.0.1"].links?.router?.push({ id: "10.69.0.4", metric: 100 });
    const topology = buildTopology(withBackup);
    expect(topology.networkNn.get("net:10.70.90.0/24")).toBe(2);
    // The hub hosts the segment: NN 3 can't reach NN 4's backup over it once the hub is down.
    expect(createOutageCheck(topology)(2)).toEqual(new Set([1, 4]));
  });

  it("drops adjacencies whose layer-2 path runs through the down NN", () => {
    const withBackup: Lsdb = structuredClone(lsdb);
    const routers = withBackup.areas["0.0.0.0"].routers;
    routers["10.69.0.6"].links?.router?.push({ id: "10.69.0.1", metric: 100 });
    routers["10.69.0.1"].links?.router?.push({ id: "10.69.0.6", metric: 100 });
    const topology = buildTopology(withBackup);
    // NN 6's backup to the exit is relayed by NN 5's equipment (verified)...
    for (const [from, to] of [
      ["10.69.0.6", "10.69.0.1"],
      ["10.69.0.1", "10.69.0.6"],
    ]) {
      const edge = topology.edges.get(from)?.find((candidate) => candidate.target === to);
      if (edge) edge.via = [5];
    }
    expect(createOutageCheck(topology)(5)).toEqual(new Set([1, 2, 3, 4]));

    // ...or may be (counted only in the worst case).
    for (const list of topology.edges.values()) {
      for (const edge of list) {
        if (edge.via) {
          edge.maybeVia = edge.via;
          edge.via = undefined;
        }
      }
    }
    expect(createOutageCheck(topology)(5)).toEqual(new Set([1, 2, 3, 4, 6]));
    expect(createOutageCheck(topology, { worstCase: true })(5)).toEqual(new Set([1, 2, 3, 4]));
  });

  it("lets the other exits carry the network when one exit is down", () => {
    const twoExits: Lsdb = structuredClone(lsdb);
    const routers = twoExits.areas["0.0.0.0"].routers;
    routers["10.69.0.6"].links = {
      ...routers["10.69.0.6"].links,
      external: [{ id: "0.0.0.0/0", metric: 0 }],
    };
    expect(createOutageCheck(buildTopology(twoExits))(1)).toEqual(new Set([2, 3, 4, 5, 6]));
  });
});

// A POP (NN 10) whose exit is a 10.70.x edge router on a cost-1 link, with a VPN server on
// its LAN (DR the core) that tunnels to NN 20 and NN 30; and a supernode-style LAN (NN 713)
// whose DR is a 10.70.x VM. NN 20 is a second exit; NN 30 only has the VPN tunnel.
const popLsdb: Lsdb = {
  areas: {
    "0.0.0.0": {
      routers: {
        "10.70.102.10": {
          links: {
            external: [{ id: "0.0.0.0/0", metric: 1 }],
            router: [{ id: "10.69.0.10", metric: 1 }],
          },
        },
        "10.69.0.10": {
          links: {
            router: [
              { id: "10.70.102.10", metric: 1 },
              { id: "10.69.0.20", metric: 10 },
            ],
            network: [{ id: "10.70.100.0/24", metric: 10 }],
          },
        },
        "10.70.100.62": {
          links: {
            network: [{ id: "10.70.100.0/24", metric: 10 }],
            router: [
              { id: "10.69.0.20", metric: 50 },
              { id: "10.69.0.30", metric: 50 },
            ],
          },
        },
        "10.69.0.20": {
          links: {
            external: [{ id: "0.0.0.0/0", metric: 1 }],
            router: [
              { id: "10.69.0.10", metric: 10 },
              { id: "10.70.100.62", metric: 50 },
            ],
          },
        },
        "10.69.0.30": { links: { router: [{ id: "10.70.100.62", metric: 50 }] } },
        "10.69.7.13": { links: { network: [{ id: "10.70.90.0/24", metric: 10 }] } },
        "10.70.123.1": { links: { network: [{ id: "10.70.90.0/24", metric: 10 }] } },
        "10.70.90.203": { links: { network: [{ id: "10.70.90.0/24", metric: 10 }] } },
        "10.70.178.38": { links: { router: [{ id: "10.69.0.20", metric: 130 }] } },
      },
      networks: {
        "10.70.100.0/24": { dr: "10.69.0.10", routers: ["10.69.0.10", "10.70.100.62"] },
        "10.70.90.0/24": {
          dr: "10.70.123.1",
          routers: ["10.70.123.1", "10.69.7.13", "10.70.90.203"],
        },
      },
    },
  },
};

describe("attributeUnnumberedRouters", () => {
  it("places 10.70.x routers at the node of their LAN or cost-1 neighbour", () => {
    const topology = buildTopology(popLsdb);
    const attributed = attributeUnnumberedRouters(topology);
    const nnOf = (id: string) => topology.routers.get(id)?.nn;
    expect(nnOf("10.70.102.10")).toBe(10);
    expect(nnOf("10.70.100.62")).toBe(10);
    expect(nnOf("10.70.123.1")).toBe(713);
    expect(nnOf("10.70.90.203")).toBe(713);
    // Only a long link: stays at no node.
    expect(nnOf("10.70.178.38")).toBeNull();
    expect(attributed.sort()).toEqual([
      "10.70.100.62",
      "10.70.102.10",
      "10.70.123.1",
      "10.70.90.203",
    ]);
    // Inferred routers are never login targets.
    expect(topology.routers.get("10.70.100.62")).toMatchObject({ mgmtIp: null, nnInferred: true });
    // The LAN with a VM as DR now goes down with its node.
    expect(topology.networkNn.get("net:10.70.90.0/24")).toBe(713);
    // ...and hangs off the core router's switch, not the VM that won the DR election.
    expect(topology.networkHost.get("net:10.70.90.0/24")).toBe("10.69.7.13");
  });

  it("marks the edge router's node an exit and takes its VPN server down with it", () => {
    const before = buildTopology(popLsdb);
    expect([...before.routers.values()].filter((r) => r.isExit).map((r) => r.nn)).toEqual([
      null,
      20,
    ]);
    // The VPN server, at no node, outlived NN 10: NN 30 seemed to reach NN 20's exit through it.
    expect(createOutageCheck(before)(10).has(30)).toBe(true);

    const after = buildTopology(popLsdb);
    attributeUnnumberedRouters(after);
    expect([...after.routers.values()].filter((r) => r.isExit).map((r) => r.nn)).toEqual([10, 20]);
    expect(createOutageCheck(after)(10).has(30)).toBe(false);
    expect(createOutageCheck(after)(10).has(20)).toBe(true);
  });
});

describe("buildAddressIndex", () => {
  const addressLsdb: Lsdb = {
    areas: {
      "0.0.0.0": {
        routers: {
          "10.69.12.34": {
            links: {
              stubnet: [
                { id: "10.69.12.34/32", metric: 0 },
                { id: "10.68.12.34/32", metric: 0 },
                { id: "10.70.251.72/30", metric: 10 },
                { id: "10.70.91.1/32", metric: 0 },
                { id: "10.69.0.0/16", metric: 10 },
              ],
            },
          },
          "10.70.90.7": {
            links: {
              stubnet: [
                { id: "10.69.1.107/32", metric: 0 },
                { id: "10.70.91.1/32", metric: 0 },
              ],
            },
          },
        },
      },
    },
  };
  const lookup = buildAddressIndex(buildTopology(addressLsdb), addressLsdb);

  it("maps any address a router announces to its management IP and NN", () => {
    expect(lookup("10.69.12.34")).toEqual({
      routerId: "10.69.12.34",
      nn: 1234,
      mgmtIp: "10.69.12.34",
    });
    expect(lookup("10.68.12.34")).toMatchObject({ nn: 1234, mgmtIp: "10.69.12.34" });
    expect(lookup("10.70.251.74")).toMatchObject({ nn: 1234 });
    expect(lookup("10.70.90.7")).toMatchObject({ nn: 107, mgmtIp: "10.69.1.107" });
  });

  it("skips shared addresses and broad prefixes", () => {
    expect(lookup("10.70.91.1")).toBeNull();
    expect(lookup("10.69.50.50")).toBeNull();
    expect(lookup("10.10.10.100")).toBeNull();
  });
});

describe("lsdbFromRouterOsLsas", () => {
  // The same LSDB as RouterOS 6 and RouterOS 7 print it (trimmed from NN2481 and NN1447).
  const v6: Record<string, string>[] = [
    {
      type: "router",
      area: "backbone",
      originator: "10.69.0.10",
      id: "10.69.0.10",
      age: "100",
      body: "flags=\nlinks (type, id, data, metric)\n    Point-To-Point 10.69.19.34 10.70.253.38 1\n    Stub 10.70.253.38 255.255.255.254 1\n    Transit 10.70.100.1 10.70.100.1 10\n    Stub 10.69.0.10 255.255.255.255 0\n",
    },
    {
      type: "network",
      area: "backbone",
      originator: "10.70.123.1",
      id: "10.70.100.1",
      age: "100",
      body: "netmask=255.255.255.0\n    routerId=10.70.123.1\n    routerId=10.69.0.10\n",
    },
    {
      type: "as-external",
      area: "external",
      originator: "10.69.0.10",
      id: "0.0.0.0",
      age: "100",
      body: "netmask=0.0.0.0\nforwarding-address=0.0.0.0\nroute-tag=0x0\nmetric=0\ntype1\n",
    },
    {
      type: "as-external",
      area: "external",
      originator: "10.69.0.10",
      id: "10.96.4.0",
      age: "100",
      body: "netmask=255.255.255.192\nforwarding-address=10.70.89.131\nroute-tag=0x0\nmetric=10000\ntype2\n",
    },
    // Being withdrawn: left out.
    {
      type: "router",
      area: "backbone",
      originator: "10.69.9.99",
      id: "10.69.9.99",
      age: "3600",
      body: "links (type, id, data, metric)\n    Stub 10.69.9.99 255.255.255.255 0\n",
    },
  ];
  const v7: Record<string, string>[] = [
    {
      type: "router",
      area: "backbone",
      originator: "10.69.0.10",
      id: "10.69.0.10",
      age: "100",
      body: "options=E|DC\n    type=p2p id=10.69.19.34 data=10.70.253.38 metric=1\n    type=stub id=10.70.253.38 data=255.255.255.254 metric=1\n    type=network id=10.70.100.1 data=10.70.100.1 metric=10\n    type=stub id=10.69.0.10 data=255.255.255.255 metric=0\n",
    },
    {
      type: "network",
      area: "backbone",
      originator: "10.70.123.1",
      id: "10.70.100.1",
      age: "100",
      body: "netmask=255.255.255.0\n    router-id=10.70.123.1\n    router-id=10.69.0.10\n",
    },
    {
      type: "external",
      originator: "10.69.0.10",
      id: "0.0.0.0",
      age: "100",
      body: "options=E|DC\nnetmask=0.0.0.0\nforwarding-address=0.0.0.0\nmetric=0 type-1\nroute-tag=0\n",
    },
    {
      type: "external",
      originator: "10.69.0.10",
      id: "10.96.4.0",
      age: "100",
      body: "options=E\nnetmask=255.255.255.192\nforwarding-address=10.70.89.131\nmetric=10000 type-2\nroute-tag=0\n",
    },
  ];
  const expected = {
    "10.69.0.10": {
      links: {
        router: [{ id: "10.69.19.34", metric: 1 }],
        stubnet: [
          { id: "10.70.253.38/31", metric: 1 },
          { id: "10.69.0.10/32", metric: 0 },
        ],
        network: [{ id: "10.70.100.0/24", metric: 10 }],
        external: [
          { id: "0.0.0.0/0", metric: 0 },
          { id: "10.96.4.0/26", metric2: 10000, via: "10.70.89.131" },
        ],
      },
    },
  };

  it("reads RouterOS 6 and 7 into the same OSPF API shape", () => {
    for (const records of [v6, v7]) {
      const lsdb = lsdbFromRouterOsLsas(records, 1);
      expect(lsdb.updated).toBe(1);
      expect(lsdb.areas["0.0.0.0"].routers).toEqual(expected);
      expect(lsdb.areas["0.0.0.0"].networks).toEqual({
        "10.70.100.0/24": { dr: "10.70.123.1", routers: ["10.70.123.1", "10.69.0.10"] },
      });
    }
  });
});
