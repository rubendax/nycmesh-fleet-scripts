import { afterEach, describe, expect, it } from "vitest";

import type { InventoryDevice } from "../../lib/inventory.ts";
import { FakeRouterOs } from "../../lib/routeros/fake-routeros.ts";
import { ACCEPT_COMMENT, FIREWALL_COMMANDS } from "./firewall-ssh.ts";
import { addedInPlace, assess, fixDevice, inputRules, mayBeV7 } from "./meshaddr-accept.ts";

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

describe("mayBeV7", () => {
  const device = (rosVersion: string, ok = true): InventoryDevice => ({
    nn: 1,
    host: "10.69.0.1",
    kind: "router",
    ok,
    ...(rosVersion ? { rosVersion } : {}),
  });

  it("takes devices on v7 and ones the survey didn't reach, not v6", () => {
    expect(mayBeV7(device("7.22.1 (stable)"))).toBe(true);
    expect(mayBeV7(device("", false))).toBe(true);
    expect(mayBeV7(device("6.49.18 (long-term)"))).toBe(false);
  });
});

describe("fixDevice against a fake RouterOS", () => {
  let fake: FakeRouterOs;
  afterEach(() => fake.close());
  const login = { username: "admin", password: "pw" };
  const nn527 = { nn: 527, host: "127.0.0.1", identity: "nycmesh-527-core", rosVersion: "" };
  const check = { apply: false, settleSec: 0, sleep: async () => {} };
  const apply = { ...check, apply: true };

  /** A v7 device whose filter export follows our add and remove commands. */
  async function v7(filters: string) {
    fake = new FakeRouterOs({ identity: "nycmesh-527-core", version: "7.22.1 (stable)" });
    const state = { current: filters, added: false, onAdd: () => {} };
    fake.replies[FIREWALL_COMMANDS.filterExport] = () => state.current;
    fake.replies[FIREWALL_COMMANDS.addressListExport] = MESH_LIST;
    fake.replies[FIREWALL_COMMANDS.addAccept] = () => {
      state.added = true;
      const lines = state.current.split("\n");
      lines.splice(lines.indexOf(meshDrop), 0, ours);
      state.current = lines.join("\n");
      state.onAdd();
      return "";
    };
    fake.replies[FIREWALL_COMMANDS.removeAccept] = () => {
      state.current = state.current
        .split("\n")
        .filter((l) => l !== ours)
        .join("\n");
      return "";
    };
    await fake.listen();
    return state;
  }

  const changes = () =>
    fake.commands.filter(
      (c) => c === FIREWALL_COMMANDS.addAccept || c === FIREWALL_COMMANDS.removeAccept,
    );
  const sentOnlyKnown = () =>
    expect(
      fake.commands.filter((c) => !Object.values(FIREWALL_COMMANDS).includes(c as never)),
    ).toEqual([]);

  it("checks without changing anything", async () => {
    const state = await v7(NN527);
    const result = await fixDevice(nn527, login, check, fake.port);
    expect(result).toMatchObject({ outcome: "needs-rule", version: "7.22.1 (stable)" });
    expect(state.added).toBe(false);
    expect(changes()).toEqual([]);
    sentOnlyKnown();
  });

  it("adds the rule above the drop with --apply, and confirms the device kept its neighbours", async () => {
    const state = await v7(NN4462);
    const saved: string[] = [];
    const result = await fixDevice(
      nn527,
      login,
      { ...apply, saveExport: (when) => saved.push(when) },
      fake.port,
    );
    expect(result).toMatchObject({
      outcome: "added",
      dropsAbove: ["drop in-bridge-port=wlan2"],
      ospfBefore: ["10.69.0.1"],
      ospfAfter: ["10.69.0.1"],
    });
    expect(state.added).toBe(true);
    expect(saved).toEqual(["before", "after"]);
    expect(changes()).toEqual([FIREWALL_COMMANDS.addAccept]);
    sentOnlyKnown();
  });

  it("does nothing on a device that's already fine, even with --apply", async () => {
    const state = await v7(NN904);
    const result = await fixDevice(nn527, login, apply, fake.port);
    expect(result.outcome).toBe("ok");
    expect(state.added).toBe(false);
  });

  it("reports an error, with nothing to undo, if RouterOS refuses the add", async () => {
    await v7(NN527);
    fake.replies[FIREWALL_COMMANDS.addAccept] = "failure: item not found";
    const result = await fixDevice(nn527, login, apply, fake.port);
    expect(result).toMatchObject({
      outcome: "error",
      detail: expect.stringMatching(/wasn't added.*failure: item not found.*nothing changed/),
    });
    expect(changes()).toEqual([FIREWALL_COMMANDS.addAccept]);
  });

  it("removes the rule again if it lands in the wrong place", async () => {
    const state = await v7(NN527);
    fake.replies[FIREWALL_COMMANDS.addAccept] = () => {
      state.current = `${state.current}\n${ours}`; // at the bottom, below the drop
      return "";
    };
    const saved: string[] = [];
    const result = await fixDevice(
      nn527,
      login,
      { ...apply, saveExport: (when) => saved.push(when) },
      fake.port,
    );
    expect(result).toMatchObject({
      outcome: "reverted",
      detail: expect.stringMatching(/not directly above.*removed the rule again/),
    });
    expect(state.current).toBe(NN527);
    expect(saved).toEqual(["before", "after", "reverted"]);
  });

  it("removes the rule again if the device loses an OSPF neighbour", async () => {
    const state = await v7(NN527);
    state.onAdd = () => {
      fake.ospfNeighbors = "";
    };
    const result = await fixDevice(nn527, login, apply, fake.port);
    expect(result.outcome).toBe("reverted");
    expect(result.detail).toMatch(/lost OSPF neighbours 10\.69\.0\.1/);
    expect(state.current).toBe(NN527);
    expect(changes()).toEqual([FIREWALL_COMMANDS.addAccept, FIREWALL_COMMANDS.removeAccept]);
    sentOnlyKnown();
  });

  it("removes the rule again if the internet stops answering", async () => {
    const state = await v7(NN527);
    state.onAdd = () => {
      fake.internet = false;
    };
    const result = await fixDevice(nn527, login, apply, fake.port);
    expect(result).toMatchObject({
      outcome: "reverted",
      detail: expect.stringContaining("1.1.1.1 and 8.8.8.8 stopped answering"),
    });
    expect(state.current).toBe(NN527);
  });

  it("doesn't require internet that wasn't there before", async () => {
    await v7(NN527);
    fake.internet = false;
    expect((await fixDevice(nn527, login, apply, fake.port)).outcome).toBe("added");
  });

  it("is an error if the undo doesn't take", async () => {
    const state = await v7(NN527);
    state.onAdd = () => {
      fake.ospfNeighbors = "";
    };
    fake.replies[FIREWALL_COMMANDS.removeAccept] = "failure: no such item";
    const result = await fixDevice(nn527, login, apply, fake.port);
    expect(result).toMatchObject({
      outcome: "error",
      detail: expect.stringContaining("the undo didn't take; look at it by hand"),
    });
  });

  it("leaves a device that already has this tool's rule out of place to a person", async () => {
    const state = await v7(`${NN527}\n${ours}`);
    const result = await fixDevice(nn527, login, apply, fake.port);
    expect(result).toMatchObject({
      outcome: "needs-a-person",
      detail: expect.stringContaining("already there, but not in place"),
    });
    expect(state.added).toBe(false);
    expect(changes()).toEqual([]);
  });

  it("checks, but never changes, a device the inventory has no identity for", async () => {
    const state = await v7(NN527);
    const unknown = { ...nn527, identity: "" };
    expect((await fixDevice(unknown, login, check, fake.port)).outcome).toBe("needs-rule");
    const result = await fixDevice(unknown, login, apply, fake.port);
    expect(result).toMatchObject({
      outcome: "skipped",
      detail: expect.stringMatching(/no identity in the inventory/),
    });
    expect(state.added).toBe(false);
  });

  it("skips a v6 device and a different device at the address", async () => {
    fake = new FakeRouterOs({ identity: "nycmesh-527-core", version: "6.49.18 (long-term)" });
    await fake.listen();
    expect((await fixDevice(nn527, login, apply, fake.port)).outcome).toBe("skipped");
    fake.close();
    fake = new FakeRouterOs({ identity: "nycmesh-999-omni", version: "7.22.1 (stable)" });
    await fake.listen();
    const result = await fixDevice(nn527, login, apply, fake.port);
    expect(result).toMatchObject({ outcome: "skipped", detail: expect.stringContaining("999") });
    expect(fake.commands).not.toContain(FIREWALL_COMMANDS.addAccept);
  });
});

describe("fixDevice on a device that doesn't answer", () => {
  it("reports it as unreachable, not an error", async () => {
    // Nothing listens on port 1: the connection is refused straight away.
    const result = await fixDevice(
      { nn: 527, host: "127.0.0.1", identity: "nycmesh-527-core", rosVersion: "" },
      { username: "admin", password: "pw" },
      { apply: true, settleSec: 0 },
      1,
    );
    expect(result.outcome).toBe("unreachable");
  });
});
