import { afterEach, describe, expect, it } from "vitest";

import type { InventoryDevice } from "../../lib/inventory.ts";
import { FakeRouterOs } from "../../lib/routeros/fake-routeros.ts";
import { ACCEPT_COMMENT, FIREWALL_COMMANDS } from "./firewall-ssh.ts";
import { addedInPlace, assess, fixDevice, inputRules, selectTargets } from "./meshaddr-accept.ts";

const MESH_LIST = [
  "/ip firewall address-list add address=10.0.0.0/8 list=meshaddr",
  "/ip firewall address-list add address=199.170.132.0/24 list=meshaddr",
].join("\n");

const head = [
  "/ip firewall filter add action=accept chain=input protocol=icmp",
  "/ip firewall filter add action=accept chain=input dst-port=53 protocol=udp src-address-list=meshaddr",
  "/ip firewall filter add action=accept chain=input connection-state=established,related",
];
const meshDrop = "/ip firewall filter add action=drop chain=input src-address-list=!meshaddr";
const meshAccept = "/ip firewall filter add action=accept chain=input src-address-list=meshaddr";
const wifiDrop = "/ip firewall filter add action=drop chain=input in-bridge-port=wlan2";
const forward =
  "/ip firewall filter add action=fasttrack-connection chain=forward connection-state=established,related";
const ours = `/ip firewall filter add action=accept chain=input comment="${ACCEPT_COMMENT}" src-address-list=meshaddr`;

// From the Nov 5 survey exports.
const NN527 = [...head, meshDrop, forward].join("\n");
const NN4462 = [...head, wifiDrop, meshDrop].join("\n");
const NN904 = [...head, wifiDrop, meshAccept, meshDrop].join("\n");
const NN5151 = [
  ...head,
  '/ip firewall filter add action=accept chain=input comment="heat computer accept all" dst-address=199.170.132.84',
  meshAccept,
  meshDrop,
].join("\n");
const NN2299 = [
  '/ip firewall filter add action=accept chain=input comment="allow-all for debugging. Leave disabled or delete" disabled=yes',
  "/ip firewall filter add action=accept chain=input protocol=icmp",
  '/ip firewall filter add action=drop chain=input comment="james 10.17.24 - drop dns requests from the internet" \\\n    dst-address=199.170.132.105 dst-port=53 protocol=udp',
  "/ip firewall filter add action=accept chain=input dst-port=53 protocol=udp",
  meshAccept,
  meshDrop,
  '/ip firewall filter add action=drop chain=input comment="Drop connections to the 2303 front desk public IP directly to this router" dst-address=199.170.132.105',
].join("\n");

describe("assess", () => {
  it("passes a device that accepts meshaddr above the drop", () => {
    expect(assess(NN5151, MESH_LIST).verdict).toBe("ok");
    expect(assess(NN2299, MESH_LIST)).toMatchObject({
      verdict: "ok",
      dropsAbove: ["drop dst-address=199.170.132.105 dst-port=53 protocol=udp"],
    });
  });

  it("counts a targeted drop above the accept as fine (WiFi isolation stays first)", () => {
    expect(assess(NN904, MESH_LIST)).toMatchObject({
      verdict: "ok",
      dropsAbove: ["drop in-bridge-port=wlan2"],
    });
  });

  it("wants the rule where only the drop is there", () => {
    expect(assess(NN527, MESH_LIST).verdict).toBe("needs-rule");
    expect(assess(NN4462, MESH_LIST)).toMatchObject({
      verdict: "needs-rule",
      dropsAbove: ["drop in-bridge-port=wlan2"],
    });
  });

  it("doesn't count a conditional, disabled or lower accept", () => {
    const conditional = [...head, meshDrop].join("\n"); // only the DNS accept uses meshaddr
    expect(assess(conditional, MESH_LIST).verdict).toBe("needs-rule");
    const disabled = [`${meshAccept} disabled=yes`, meshDrop].join("\n");
    expect(assess(disabled, MESH_LIST)).toMatchObject({
      verdict: "needs-rule",
      detail: expect.stringContaining("disabled or below"),
    });
    expect(assess([meshDrop, meshAccept].join("\n"), MESH_LIST).verdict).toBe("needs-rule");
  });

  it("leaves a device with no input firewall alone", () => {
    expect(assess(forward, "").verdict).toBe("no-firewall");
    expect(assess("", "").verdict).toBe("no-firewall");
  });

  it("leaves anything unusual for a person", () => {
    expect(assess([meshDrop, meshDrop].join("\n"), MESH_LIST).verdict).toBe("needs-a-person");
    expect(assess(NN527, "").verdict).toBe("needs-a-person"); // no meshaddr list
    // A second drop mentioning meshaddr would make the add command's find ambiguous.
    const another = [
      "/ip firewall filter add action=drop chain=input dst-port=8291 protocol=tcp src-address-list=!meshaddr",
      meshDrop,
    ].join("\n");
    expect(assess(another, MESH_LIST)).toMatchObject({
      verdict: "needs-a-person",
      detail: expect.stringContaining("2 input drop rules mention meshaddr"),
    });
    expect(assess(wifiDrop, MESH_LIST).verdict).toBe("needs-a-person"); // drops, none on !meshaddr
    expect(assess("bad command name export (line 1 column 21)", MESH_LIST).verdict).toBe(
      "needs-a-person",
    );
  });

  it("reads wrapped export lines and keeps only the input chain", () => {
    expect(inputRules(NN2299).map((r) => r.action)).toEqual([
      "accept",
      "accept",
      "drop",
      "accept",
      "accept",
      "drop",
      "drop",
    ]);
    expect(inputRules(NN527)).toHaveLength(4);
  });

  it("confirms our rule sits directly above the drop", () => {
    expect(addedInPlace([...head, ours, meshDrop].join("\n"))).toBe(true);
    expect(addedInPlace([...head, meshDrop, ours].join("\n"))).toBe(false);
    expect(addedInPlace([...head, meshAccept, meshDrop].join("\n"))).toBe(false); // not ours
  });
});

describe("selectTargets", () => {
  const device = (nn: number, host: string, rosVersion: string, ok = true): InventoryDevice => ({
    nn,
    host,
    kind: "router",
    ok,
    identity: `nycmesh-${nn}`,
    ...(rosVersion ? { rosVersion } : {}),
  });
  const devices = [
    device(527, "10.69.5.27", "7.22.1 (stable)"),
    device(4666, "10.69.46.66", "6.49.18 (long-term)"),
    device(254, "10.69.2.154", "", false), // not reached by the survey
    device(820, "10.96.205.57", "6.49.18 (long-term)"),
    device(527, "10.69.5.27", "7.22.1 (stable)"), // listed twice
  ];

  it("takes the devices that may be on v7, once each", () => {
    expect(selectTargets(devices, [], [])).toEqual([
      { nn: 254, host: "10.69.2.154", identity: "nycmesh-254" },
      { nn: 527, host: "10.69.5.27", identity: "nycmesh-527" },
    ]);
    expect(selectTargets(devices, [527], []).map((d) => d.nn)).toEqual([527]);
    expect(selectTargets(devices, [], ["10.69.2.154"]).map((d) => d.nn)).toEqual([254]);
  });
});

describe("fixDevice against a fake RouterOS", () => {
  let fake: FakeRouterOs;
  afterEach(() => fake.close());
  const login = { username: "admin", password: "pw" };
  const nn527 = { nn: 527, host: "127.0.0.1", identity: "nycmesh-527-core" };

  /** A v7 device whose filter export changes when our add command arrives. */
  async function v7(filters: string): Promise<{ added: () => boolean }> {
    fake = new FakeRouterOs({ identity: "nycmesh-527-core", version: "7.22.1 (stable)" });
    let current = filters;
    let added = false;
    fake.replies[FIREWALL_COMMANDS.filterExport] = () => current;
    fake.replies[FIREWALL_COMMANDS.addressListExport] = MESH_LIST;
    fake.replies[FIREWALL_COMMANDS.addAccept] = () => {
      added = true;
      const lines = current.split("\n");
      lines.splice(lines.indexOf(meshDrop), 0, ours);
      current = lines.join("\n");
      return "";
    };
    await fake.listen();
    return { added: () => added };
  }

  const sentOnlyKnown = () =>
    expect(
      fake.commands.filter((c) => !Object.values(FIREWALL_COMMANDS).includes(c as never)),
    ).toEqual([]);

  it("checks without changing anything", async () => {
    const state = await v7(NN527);
    const result = await fixDevice(nn527, login, { apply: false }, fake.port);
    expect(result).toMatchObject({ outcome: "needs-rule", version: "7.22.1 (stable)" });
    expect(state.added()).toBe(false);
    expect(fake.commands).not.toContain(FIREWALL_COMMANDS.addAccept);
    sentOnlyKnown();
  });

  it("adds the rule above the drop with --apply, and confirms it", async () => {
    const state = await v7(NN4462);
    const saved: string[] = [];
    const result = await fixDevice(
      nn527,
      login,
      { apply: true, saveExport: (when) => saved.push(when) },
      fake.port,
    );
    expect(result).toMatchObject({ outcome: "added", dropsAbove: ["drop in-bridge-port=wlan2"] });
    expect(state.added()).toBe(true);
    expect(saved).toEqual(["before", "after"]);
    sentOnlyKnown();
  });

  it("does nothing on a device that's already fine, even with --apply", async () => {
    const state = await v7(NN904);
    const result = await fixDevice(nn527, login, { apply: true }, fake.port);
    expect(result.outcome).toBe("ok");
    expect(state.added()).toBe(false);
  });

  it("reports an error if the rule isn't in place afterwards", async () => {
    await v7(NN527);
    fake.replies[FIREWALL_COMMANDS.addAccept] = "failure: item not found";
    const result = await fixDevice(nn527, login, { apply: true }, fake.port);
    expect(result).toMatchObject({
      outcome: "error",
      detail: expect.stringContaining("failure: item not found"),
    });
  });

  it("skips a v6 device and a different device at the address", async () => {
    fake = new FakeRouterOs({ identity: "nycmesh-527-core", version: "6.49.18 (long-term)" });
    await fake.listen();
    expect((await fixDevice(nn527, login, { apply: true }, fake.port)).outcome).toBe("skipped");
    fake.close();
    fake = new FakeRouterOs({ identity: "nycmesh-999-omni", version: "7.22.1 (stable)" });
    await fake.listen();
    const result = await fixDevice(nn527, login, { apply: true }, fake.port);
    expect(result).toMatchObject({ outcome: "skipped", detail: expect.stringContaining("999") });
    expect(fake.commands).not.toContain(FIREWALL_COMMANDS.addAccept);
  });
});

describe("fixDevice on a device that doesn't answer", () => {
  it("reports it as unreachable, not an error", async () => {
    // Nothing listens on port 1: the connection is refused straight away.
    const result = await fixDevice(
      { nn: 527, host: "127.0.0.1", identity: "nycmesh-527-core" },
      { username: "admin", password: "pw" },
      { apply: true },
      1,
    );
    expect(result.outcome).toBe("unreachable");
  });
});
