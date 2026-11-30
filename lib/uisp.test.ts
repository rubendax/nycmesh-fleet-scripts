import { describe, expect, it } from "vitest";

import { parseUispInterfaces, parseUispSpeed } from "./uisp.ts";

// Trimmed from real /devices/{id}/interfaces responses.
const wave = [
  {
    identification: {
      type: "br",
      name: "br0",
      mac: "d8:b3:70:dc:d6:42",
      connectedMac: null,
      displayName: "Data",
    },
    status: { status: "disconnected", plugged: false, speed: null, currentSpeed: null },
  },
  {
    identification: {
      position: 0,
      type: "eth",
      name: "data",
      description: "Ethernet Port",
      mac: "d8:b3:70:dc:d6:43",
      connectedMac: "b4:fb:e4:b2:fd:12",
      displayName: "Ethernet Port",
    },
    status: { status: "active", plugged: true, speed: "1000-full", currentSpeed: "1000-full" },
    statistics: { rxbytes: 70008429298076, txbytes: 24738393864943, errors: 0 },
  },
  {
    identification: { type: "wlan", name: "main", mac: "d8:b3:70:dc:d6:42", displayName: "60 GHz" },
    status: { status: "connected", plugged: true, speed: null, currentSpeed: null },
  },
];
const lbe = [
  {
    identification: {
      type: "eth",
      name: "eth0",
      description: null,
      mac: "B4:FB:E4:33:E5:3F",
      connectedMac: null,
      displayName: "Eth 0",
    },
    status: { status: "active", plugged: true, speed: "auto", currentSpeed: "100-half" },
    statistics: { rxbytes: 10, txbytes: 5, errors: 4021 },
    speeds: { speed: "auto" },
  },
];
const eps16 = [
  {
    identification: {
      type: "port",
      name: "port12",
      displayName: "Port 12",
      mac: "74:83:c2:6d:24:db",
    },
    status: { status: "disconnected", plugged: false, speed: "auto", currentSpeed: null },
  },
  {
    identification: {
      type: "port",
      name: "port10",
      description: "nycmesh-217-wavenano",
      displayName: "nycmesh-217-wavenano",
      mac: "74:83:c2:6d:24:db",
    },
    status: { status: "active", plugged: true, speed: "auto", currentSpeed: "1000-full" },
  },
  {
    // An SFP+ cage reports a speed even with nothing plugged in.
    identification: {
      type: "port",
      name: "port17",
      displayName: "Port 17",
      mac: "74:83:c2:6d:24:db",
    },
    status: {
      status: "disconnected",
      plugged: false,
      speed: "autodetect",
      currentSpeed: "10000-full",
    },
  },
];

describe("parseUispInterfaces", () => {
  it("keeps only wired ports with a link", () => {
    expect(parseUispInterfaces(wave).map((port) => port.name)).toEqual(["data"]);
    expect(parseUispInterfaces(eps16).map((port) => port.name)).toEqual(["port10"]);
  });

  it("reads speed, duplex, errors and the device at the other end", () => {
    expect(parseUispInterfaces(wave)[0]).toEqual({
      name: "data",
      label: "Ethernet Port",
      description: "Ethernet Port",
      mac: "d8:b3:70:dc:d6:43",
      connectedMac: "b4:fb:e4:b2:fd:12",
      rateMbps: 1000,
      fullDuplex: true,
      configuredSpeed: "1000-full",
      errors: 0,
      totalBytes: 70008429298076 + 24738393864943,
    });
    expect(parseUispInterfaces(lbe)[0]).toMatchObject({
      mac: "b4:fb:e4:33:e5:3f",
      connectedMac: "",
      rateMbps: 100,
      fullDuplex: false,
      configuredSpeed: "auto",
      errors: 4021,
    });
  });

  it("tolerates unexpected payloads", () => {
    expect(parseUispInterfaces(null)).toEqual([]);
    expect(parseUispInterfaces([{}])).toEqual([]);
  });
});

describe("parseUispSpeed", () => {
  it("parses UISP's speed strings", () => {
    expect(parseUispSpeed("1000-full")).toEqual({ mbps: 1000, fullDuplex: true });
    expect(parseUispSpeed("10-half")).toEqual({ mbps: 10, fullDuplex: false });
    expect(parseUispSpeed("2500-full")).toEqual({ mbps: 2500, fullDuplex: true });
    expect(parseUispSpeed("auto")).toBeNull();
    expect(parseUispSpeed(null)).toBeNull();
  });
});
