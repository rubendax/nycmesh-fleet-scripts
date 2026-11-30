import { describe, expect, it } from "vitest";

import { exportFacts, parseAddress, parseExport, ssidNetworkNumber } from "./routeros-export.ts";

const omni = `# nov/08/2026 04:32:49 by RouterOS 6.49.19
/interface bridge add fast-forward=no name=mesh protocol-mode=none
/interface bridge add fast-forward=no name=wds protocol-mode=none
/interface bridge add name=relay
/interface wireless set [ find default-name=wlan1 ] default-forwarding=no mode=ap-bridge \\
    ssid=nycmesh-4402-omni
/interface wireless add master-interface=wlan1 mode=station-bridge name=wlan4 ssid=nycmesh-759-omni
/interface vlan add comment="lbe to 162 data" interface=ether1 name=ether1.2604 vlan-id=2604
/interface vlan add interface=ether2 name=ether2.30 vlan-id=30
/interface vlan add interface=ether3 name=ether3.30 vlan-id=30
/interface bridge filter add action=drop chain=forward disabled=yes in-bridge=mesh
/interface bridge filter add action=drop chain=forward in-bridge=wds
/interface bridge port add bridge=mesh interface=ether1
/interface bridge port add bridge=mesh interface=wlan1
/interface bridge port add bridge=mesh interface=wlan4
/interface bridge port add bridge=wds interface=wlan3
/interface bridge port add bridge=wds interface=dynamic
/interface bridge port add bridge=relay interface=ether2.30
/interface bridge port add bridge=relay interface=ether3.30
/ip address add address=10.69.44.2/16 interface=mesh network=10.69.0.0
/ip address add address=10.70.252.53 comment="wave nano to sn1" interface=ether1.2604 network=10.70.252.52
/routing ospf interface add interface=mesh network-type=ptmp
/routing ospf interface add cost=100 interface=wds network-type=ptmp
/routing ospf interface add comment="lbe to 162" cost=80 interface=ether1.2604 network-type=ptmp use-bfd=yes
`;

describe("parseExport", () => {
  it("joins wrapped lines and reads set [ find ] selectors and quoted values", () => {
    const commands = parseExport(omni);
    const wlan1 = commands.find((command) => command.find["default-name"] === "wlan1");
    expect(wlan1).toMatchObject({
      path: "/interface wireless",
      action: "set",
      props: { mode: "ap-bridge", ssid: "nycmesh-4402-omni", "default-forwarding": "no" },
    });
    const vlan = commands.find((command) => command.props.name === "ether1.2604");
    expect(vlan?.props.comment).toBe("lbe to 162 data");
  });

  it("reads non-terse exports, where the path is on its own line", () => {
    const commands = parseExport(
      "/routing ospf interface-template\nadd area=backbone cost=9 interfaces=vlan121,vlan122 type=ptp\n",
    );
    expect(commands).toEqual([
      {
        path: "/routing ospf interface-template",
        action: "add",
        props: { area: "backbone", cost: "9", interfaces: "vlan121,vlan122", type: "ptp" },
        find: {},
      },
    ]);
  });
});

describe("exportFacts", () => {
  const facts = exportFacts(parseExport(omni));

  it("reads OSPF interface costs", () => {
    expect(facts.ospfInterfaces.get("mesh")).toEqual({ cost: 10, networkType: "ptmp" });
    expect(facts.ospfInterfaces.get("wds")?.cost).toBe(100);
    expect(facts.ospfInterfaces.get("ether1.2604")?.cost).toBe(80);
  });

  it("treats a bridge whose forward-drop filter is disabled as not isolated", () => {
    expect(facts.bridges.get("mesh")?.isolated).toBe(false);
    expect(facts.bridges.get("wds")?.isolated).toBe(true);
  });

  it("treats a forward-drop filter with no match as isolating every bridge", () => {
    const dropAll = exportFacts(
      parseExport(
        [
          "/interface bridge add name=mesh",
          "/interface bridge filter add action=drop chain=forward",
          "/interface bridge port add bridge=mesh interface=ether2",
          "/interface bridge port add bridge=mesh interface=ether3",
        ].join("\n"),
      ),
    );
    expect(dropAll.bridges.get("mesh")?.isolated).toBe(true);
  });

  it("doesn't count a filter limited to one interface as isolating the bridge", () => {
    const narrow = exportFacts(
      parseExport(
        [
          "/interface bridge add name=mesh",
          "/interface bridge filter add action=drop chain=forward in-bridge=mesh in-interface=wlan2",
          "/interface bridge port add bridge=mesh interface=ether2",
          "/interface bridge port add bridge=mesh interface=wlan2",
        ].join("\n"),
      ),
    );
    expect(narrow.bridges.get("mesh")?.isolated).toBe(false);
  });

  it("treats one shared horizon on every port as isolation", () => {
    const horizon = exportFacts(
      parseExport(
        [
          "/interface bridge add name=mesh",
          "/interface bridge port add bridge=mesh horizon=1 interface=ether1",
          "/interface bridge port add bridge=mesh horizon=1 interface=ether2",
        ].join("\n"),
      ),
    );
    expect(horizon.bridges.get("mesh")?.isolated).toBe(true);
  });

  it("finds point-to-point addresses, VLANs and layer-2 VLAN relays", () => {
    expect(facts.addresses).toContainEqual({
      ip: "10.70.252.53",
      prefix: 32,
      peer: "10.70.252.52",
      interface: "ether1.2604",
    });
    expect(facts.vlans.get("ether1.2604")).toEqual({ vlanId: 2604, parent: "ether1" });
    expect(facts.vlanRelays).toEqual([{ bridge: "relay", vlanIds: [30] }]);
  });

  it("reads wireless modes, SSIDs, AP isolation and bridge membership", () => {
    expect(facts.wireless).toEqual([
      {
        name: "wlan1",
        mode: "ap-bridge",
        ssid: "nycmesh-4402-omni",
        isolated: true,
        bridge: "mesh",
      },
      {
        name: "wlan4",
        mode: "station-bridge",
        ssid: "nycmesh-759-omni",
        isolated: null,
        bridge: "mesh",
      },
    ]);
  });

  it("doesn't take a VLAN bridged to a radio for a relay", () => {
    const cap = exportFacts(
      parseExport(
        [
          "/interface bridge add name=wlan1-b protocol-mode=none",
          "/interface vlan add interface=ether1 name=wlan1-v vlan-id=101",
          "/interface bridge port add bridge=wlan1-b interface=wlan1",
          "/interface bridge port add bridge=wlan1-b interface=wlan1-v",
        ].join("\n"),
      ),
    );
    expect(cap.vlanRelays).toEqual([]);
  });

  it("finds VLANs a vlan-filtering switch passes between ports", () => {
    const switchFacts = exportFacts(
      parseExport(
        [
          "/interface bridge add name=bridge vlan-filtering=yes",
          "/interface bridge port add bridge=bridge interface=ether1",
          "/interface bridge port add bridge=bridge interface=ether2",
          "/interface bridge vlan add bridge=bridge tagged=ether1,ether2 vlan-ids=20,30-31",
          "/interface bridge vlan add bridge=bridge tagged=ether1 vlan-ids=40",
        ].join("\n"),
      ),
    );
    expect(switchFacts.vlanRelays).toEqual([{ bridge: "bridge", vlanIds: [20, 30, 31] }]);
  });

  it("reads RouterOS 7 interface templates", () => {
    const ros7 = exportFacts(
      parseExport(
        "/routing ospf interface-template add area=backbone cost=9 interfaces=vlan121,vlan122 type=ptp\n",
      ),
    );
    expect(ros7.ospfInterfaces.get("vlan122")).toEqual({ cost: 9, networkType: "ptp" });
  });
});

describe("parseAddress", () => {
  it("finds the far end of /31, /30 and RouterOS 6 point-to-point addresses", () => {
    expect(parseAddress("10.70.1.2/31", undefined)).toEqual({
      ip: "10.70.1.2",
      prefix: 31,
      peer: "10.70.1.3",
    });
    expect(parseAddress("10.70.1.5/30", undefined)).toEqual({
      ip: "10.70.1.5",
      prefix: 30,
      peer: "10.70.1.6",
    });
    expect(parseAddress("10.70.1.1", "10.70.1.0")).toEqual({
      ip: "10.70.1.1",
      prefix: 32,
      peer: "10.70.1.0",
    });
    expect(parseAddress("10.69.44.2/16", "10.69.0.0")?.peer).toBeNull();
  });
});

describe("ssidNetworkNumber", () => {
  it("reads the AP's NN from a standard SSID", () => {
    expect(ssidNetworkNumber("nycmesh-1934-north2")).toBe(1934);
    expect(ssidNetworkNumber("nycmesh-xxxx-omni")).toBeNull();
    expect(ssidNetworkNumber("-NYC Mesh Community WiFi-")).toBeNull();
  });
});
