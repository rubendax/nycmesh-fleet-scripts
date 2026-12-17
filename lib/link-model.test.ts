import { describe, expect, it } from "vitest";

import {
  type Attachment,
  type LinkEvidence,
  annotateLinkDependencies,
  buildLinkModel,
  fleetAttachments,
  lsdbStubAddresses,
} from "./link-model.ts";
import { type Lsdb, buildTopology, createOutageCheck } from "./ospf.ts";
import { exportFacts, parseExport } from "./routeros-export.ts";

// exit (NN 1) ── mesh ── hub (NN 2) ── mesh ── A (NN 3)
//                          └────────── mesh ── B (NN 4)
// A ── mesh (cost 10) ── B, and B ── dedicated /31 (cost 50) ── exit.
//
// If the A–B adjacency is real, losing the hub leaves A a way out through B's
// backup link. If it runs through the hub's equipment, A is cut off with it.
function lsdb(): Lsdb {
  return {
    areas: {
      "0.0.0.0": {
        routers: {
          "10.69.0.1": {
            links: {
              external: [{ id: "0.0.0.0/0", metric: 0 }],
              router: [
                { id: "10.69.0.2", metric: 10 },
                { id: "10.69.0.4", metric: 50 },
              ],
              stubnet: [
                { id: "10.69.0.1/32", metric: 0 },
                { id: "10.70.0.0/32", metric: 0 },
              ],
            },
          },
          "10.69.0.2": {
            links: {
              router: [
                { id: "10.69.0.1", metric: 10 },
                { id: "10.69.0.3", metric: 10 },
                { id: "10.69.0.4", metric: 10 },
              ],
            },
          },
          "10.69.0.3": {
            links: {
              router: [
                { id: "10.69.0.2", metric: 10 },
                { id: "10.69.0.4", metric: 10 },
              ],
            },
          },
          "10.69.0.4": {
            links: {
              router: [
                { id: "10.69.0.2", metric: 10 },
                { id: "10.69.0.3", metric: 10 },
                { id: "10.69.0.1", metric: 50 },
              ],
              stubnet: [
                { id: "10.69.0.4/32", metric: 0 },
                { id: "10.70.0.1/32", metric: 0 },
              ],
            },
          },
        },
      },
    },
  };
}

const facts = (text: string) => exportFacts(parseExport(text));

const hubExport = (filterDisabled: boolean) =>
  facts(
    [
      "/interface bridge add name=mesh",
      `/interface bridge filter add action=drop chain=forward${filterDisabled ? " disabled=yes" : ""} in-bridge=mesh`,
      "/interface bridge port add bridge=mesh interface=ether1",
      "/interface bridge port add bridge=mesh interface=ether2",
      "/interface bridge port add bridge=mesh interface=ether3",
      "/ip address add address=10.69.0.2/16 interface=mesh network=10.69.0.0",
      "/routing ospf interface add interface=mesh network-type=ptmp",
    ].join("\n"),
  );

const ROUTERS = ["10.69.0.1", "10.69.0.2", "10.69.0.3", "10.69.0.4"];

/**
 * Evidence as the real fleet gives it: every router has an export with an
 * isolated mesh bridge, unless overridden or listed as missing.
 */
function evidence(
  overrides: Partial<LinkEvidence> = {},
  { missing = [] }: { missing?: string[] } = {},
): LinkEvidence {
  const routerFacts = new Map(ROUTERS.map((routerId) => [routerId, hubExport(false)]));
  for (const [routerId, routerFact] of overrides.routerFacts ?? [])
    routerFacts.set(routerId, routerFact);
  for (const routerId of missing) routerFacts.delete(routerId);
  return {
    deviceFacts: [],
    attachments: [],
    directPairs: new Set(),
    ...overrides,
    routerFacts,
  };
}

function model(input: LinkEvidence, source = lsdb()) {
  const topology = buildTopology(source);
  const result = annotateLinkDependencies(topology, lsdbStubAddresses(source), input);
  const edge = (from: string, to: string) =>
    topology.edges.get(from)?.find((candidate) => candidate.target === to);
  return { topology, ...result, edge };
}

describe("annotateLinkDependencies", () => {
  it("runs sibling adjacencies through a hub bridge without port isolation", () => {
    const { topology, edge, summary, dependencies } = model(
      evidence({ routerFacts: new Map([["10.69.0.2", hubExport(true)]]) }),
    );
    expect(edge("10.69.0.3", "10.69.0.4")?.via).toEqual([2]);
    expect(edge("10.69.0.4", "10.69.0.3")?.via).toEqual([2]);
    expect(summary.unisolatedBridges).toEqual([{ nn: 2, host: "10.69.0.2", bridge: "mesh" }]);
    expect(dependencies).toHaveLength(1);
    expect(dependencies[0]).toMatchObject({ fromNn: 3, toNn: 4, medium: "mesh", via: [2] });

    // Losing the hub cuts A off: its adjacency to B went down with it.
    expect(createOutageCheck(topology)(2)).toEqual(new Set([1, 4]));
  });

  it("trusts the adjacency when the hub's bridge is isolated", () => {
    const { topology, edge, dependencies } = model(
      evidence({ routerFacts: new Map([["10.69.0.2", hubExport(false)]]) }),
    );
    expect(edge("10.69.0.3", "10.69.0.4")?.via).toBeUndefined();
    expect(edge("10.69.0.3", "10.69.0.4")?.maybeVia).toBeUndefined();
    expect(dependencies).toEqual([]);
    expect(createOutageCheck(topology)(2)).toEqual(new Set([1, 3, 4]));
  });

  it("runs the adjacency through an AP both ends are stations of", () => {
    const sameAp = (nn: number): Attachment => ({
      nn,
      apNn: 2,
      apKey: "uisp-ap-1",
      apIsolated: null,
      source: "uisp",
    });
    const { edge, dependencies } = model(
      evidence({
        routerFacts: new Map([["10.69.0.2", hubExport(false)]]),
        attachments: [sameAp(3), sameAp(4)],
      }),
    );
    expect(edge("10.69.0.3", "10.69.0.4")?.via).toEqual([2]);
    expect(dependencies[0].reasons[0]).toMatch(/same AP at NN 2 \(UISP\)/);
  });

  it("only suspects the hub when both ends reach it over different radios", () => {
    const { topology, edge } = model(
      evidence({
        routerFacts: new Map([["10.69.0.2", hubExport(false)]]),
        attachments: [
          { nn: 3, apNn: 2, apKey: "ap-east", apIsolated: null, source: "uisp" },
          { nn: 4, apNn: 2, apKey: "ap-west", apIsolated: null, source: "uisp" },
        ],
      }),
    );
    expect(edge("10.69.0.3", "10.69.0.4")?.via).toBeUndefined();
    expect(edge("10.69.0.3", "10.69.0.4")?.maybeVia).toEqual([2]);
    // Counted in the worst case only.
    expect(createOutageCheck(topology)(2)).toEqual(new Set([1, 3, 4]));
    expect(createOutageCheck(topology, { worstCase: true })(2)).toEqual(new Set([1, 4]));
  });

  it("suspects a neighbour of both ends when its router has no fleet export", () => {
    const { edge, summary } = model(evidence({}, { missing: ["10.69.0.2"] }));
    expect(edge("10.69.0.3", "10.69.0.4")?.maybeVia).toEqual([2]);
    expect(summary.maybeThroughThirdNode).toBe(1);
  });

  it("takes a link MeshDB records between the two nodes as direct", () => {
    const { edge } = model(
      evidence({
        routerFacts: new Map([["10.69.0.2", hubExport(true)]]),
        directPairs: new Set(["3-4"]),
      }),
    );
    expect(edge("10.69.0.3", "10.69.0.4")?.via).toBeUndefined();
    expect(edge("10.69.0.3", "10.69.0.4")?.maybeVia).toBeUndefined();
  });

  it("classifies a /31 shared by two routers as a dedicated link", () => {
    const { summary, edge } = model(evidence());
    expect(summary.byMedium).toEqual({ dedicated: 1, mesh: 4, wds: 0, other: 0 });
    expect(edge("10.69.0.4", "10.69.0.1")?.maybeVia).toBeUndefined();
  });

  it("runs a dedicated link through a node relaying its VLAN at layer 2", () => {
    const bExport = facts(
      [
        "/interface vlan add interface=ether1 name=ether1.50 vlan-id=50",
        "/ip address add address=10.70.0.1/31 interface=ether1.50",
        "/routing ospf interface add cost=50 interface=ether1.50 network-type=ptmp use-bfd=yes",
      ].join("\n"),
    );
    const relay = facts(
      [
        "/interface bridge add name=transit",
        "/interface vlan add interface=ether1 name=ether1.50 vlan-id=50",
        "/interface vlan add interface=ether2 name=ether2.50 vlan-id=50",
        "/interface bridge port add bridge=transit interface=ether1.50",
        "/interface bridge port add bridge=transit interface=ether2.50",
      ].join("\n"),
    );
    const { topology, edge } = model(
      evidence({
        routerFacts: new Map([["10.69.0.4", bExport]]),
        deviceFacts: [{ nn: 5, host: "10.96.0.9", facts: relay }],
        directPairs: new Set(["4-5"]),
      }),
    );
    expect(edge("10.69.0.4", "10.69.0.1")?.via).toEqual([5]);
    // NN 5 has no router, but losing it takes B's backup down.
    expect(createOutageCheck(topology)(5)).toEqual(new Set([1, 2, 3, 4]));
  });
});

describe("fleetAttachments", () => {
  it("links stations to the AP their SSID names, with the AP's isolation", () => {
    const ap = facts(
      "/interface wireless set [ find default-name=wlan1 ] default-forwarding=no mode=ap-bridge ssid=nycmesh-759-omni",
    );
    const station = facts(
      "/interface wireless add master-interface=wlan1 mode=station-bridge name=wlan4 ssid=nycmesh-759-omni",
    );
    expect(
      fleetAttachments([
        { nn: 759, host: "10.69.7.59", facts: ap },
        { nn: 4402, host: "10.69.44.2", facts: station },
      ]),
    ).toEqual([
      {
        nn: 4402,
        apNn: 759,
        apKey: "nycmesh-759-omni",
        apIsolated: true,
        source: "fleet",
        // The AP as a device, for the device-level outage simulation.
        apDevices: ["host:10.69.7.59"],
      },
    ]);
  });
});

describe("buildLinkModel", () => {
  // NN 9 has no router: its equipment is NN 4's (a building on NN 4's core's LAN). Its radio
  // named nycmesh-9-… is a station on NN 3's AP: NN 4's own link to NN 3, so the A–B adjacency
  // is direct, not one that may run through the hub (whose router has no export).
  const uispDevices = [
    { id: "ap3", name: "nycmesh-3-ap", status: "active", apId: null },
    { id: "nano9", name: "nycmesh-9-nano-3", status: "active", apId: "ap3" },
  ];
  const build = (siteNn?: Map<number, number>) => {
    const source = lsdb();
    const topology = buildTopology(source);
    buildLinkModel({
      topology,
      lsdb: source,
      fleet: null,
      uispDevices,
      nnByUispId: new Map(),
      uispLinks: [],
      siteNn,
    });
    return topology.edges.get("10.69.0.3")?.find((edge) => edge.target === "10.69.0.4");
  };

  it("counts a hosted node's radios as its host's, over their names", () => {
    expect(build()?.maybeVia).toEqual([2]);
    const hosted = build(new Map([[9, 4]]));
    expect(hosted?.via ?? []).toEqual([]);
    expect(hosted?.maybeVia ?? []).toEqual([]);
  });
});
