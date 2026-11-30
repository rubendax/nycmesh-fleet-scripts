import { afterEach, describe, expect, it } from "vitest";

import { FakeRouterOs } from "../../lib/routeros/fake-routeros.ts";
import { assess, fixDevice, kindState, stableNeighbours } from "./add-graphing.ts";
import { GRAPHING_COMMANDS } from "./graphing-ssh.ts";

describe("kindState / assess", () => {
  // Verbatim from NN 804 (6.49.23) and NN 592 (7.18), by hand on 2026-11-11: an empty menu
  // exports only the header; the bare add exports as exactly `/tool graphing <menu> add`;
  // the add prints nothing; `remove [find]` empties the menu again.
  const header = (version: string) =>
    `# 2026-11-11 18:56:26 by RouterOS ${version}\n# software id = JLP4-7WFD\n#\n# model = RBOmniTikPG-5HacD\n# serial number = HF0097E8KD8\n`;
  it("reads real RouterOS 6 and 7 graphing exports", () => {
    for (const version of ["6.49.23", "7.18"]) {
      expect(kindState("interface", header(version))).toBe("absent");
      expect(kindState("resource", header(version))).toBe("absent");
      expect(kindState("interface", `${header(version)}/tool graphing interface add\n`)).toBe(
        "all",
      );
      expect(kindState("resource", `${header(version)}/tool graphing resource add\n`)).toBe("all");
    }
  });

  it("reads the standard bare adds as covering everything", () => {
    expect(kindState("interface", "/tool graphing interface add\n")).toBe("all");
    expect(kindState("resource", "/tool graphing resource add\n")).toBe("all");
  });

  it("tells empty, specific-interface and disabled menus apart", () => {
    expect(kindState("interface", "# nov/11/2026 by RouterOS 6.49.19\n")).toBe("absent");
    expect(kindState("interface", "/tool graphing interface add interface=wlan4\n")).toBe(
      "specific",
    );
    expect(kindState("resource", "/tool graphing resource add disabled=yes\n")).toBe("disabled");
    expect(kindState("resource", "bad command name export (line 1 column 22)\n")).toBe(
      "unreadable",
    );
  });

  it("adds only what's absent and leaves specific interfaces alone (NN 6248)", () => {
    expect(
      assess({ interface: "/tool graphing interface add interface=wlan4\n", resource: "" }),
    ).toMatchObject({ verdict: "needs-add", toAdd: ["resource"] });
    expect(assess({ interface: "", resource: "" })).toMatchObject({
      verdict: "needs-add",
      toAdd: ["interface", "resource"],
    });
  });

  it("leaves a disabled entry to a person (NN 552)", () => {
    expect(
      assess({
        interface: "/tool graphing interface add\n",
        resource: "/tool graphing resource add disabled=yes\n",
      }),
    ).toMatchObject({ verdict: "needs-a-person", toAdd: [] });
  });
});

describe("stableNeighbours", () => {
  it("leaves out WDS adjacencies but keeps a router that is also a mesh neighbour", () => {
    const ros6 = [
      ' 0 instance=default router-id=10.69.1.15 address=10.69.1.15 interface=mesh state="Full" adjacency=1d',
      ' 1 instance=default router-id=10.69.1.15 address=10.68.1.15 interface=wds state="Full" adjacency=3m',
      ' 2 instance=default router-id=10.69.71.3 address=10.68.71.3 interface=wds state="Full" adjacency=2m',
      ' 3 instance=default router-id=10.69.0.9 address=10.69.0.9 interface=mesh state="Init"',
    ].join("\n");
    expect(stableNeighbours(ros6)).toEqual(["10.69.1.15"]);
  });
});

describe("fixDevice against a fake RouterOS", () => {
  let fake: FakeRouterOs;
  afterEach(() => fake.close());
  const login = { username: "admin", password: "pw" };
  const options = {
    settleSec: 0,
    rosVersions: [6],
    minFreeMemoryBytes: 16 * 1024 ** 2,
    expectedIdentity: "nycmesh-1001-omni",
    sleep: async () => {},
  };

  /** A router whose graphing exports follow the add/remove commands. */
  async function router(start: { interface?: string; resource?: string } = {}) {
    fake = new FakeRouterOs({ identity: "nycmesh-1001-omni" });
    const state = { interface: start.interface ?? "", resource: start.resource ?? "" };
    fake.replies[GRAPHING_COMMANDS.interfaceExport] = () => state.interface;
    fake.replies[GRAPHING_COMMANDS.resourceExport] = () => state.resource;
    const set = (kind: "interface" | "resource", text: string) => () => {
      state[kind] = text;
      return "";
    };
    fake.replies[GRAPHING_COMMANDS.addInterface] = set(
      "interface",
      "/tool graphing interface add\n",
    );
    fake.replies[GRAPHING_COMMANDS.addResource] = set("resource", "/tool graphing resource add\n");
    fake.replies[GRAPHING_COMMANDS.removeInterface] = set("interface", "");
    fake.replies[GRAPHING_COMMANDS.removeResource] = set("resource", "");
    await fake.listen();
    return state;
  }

  const changes = () => fake.commands.filter((c) => /graphing \w+ (add|remove)/.test(c));
  const sentOnlyKnown = () =>
    expect(
      fake.commands.filter((c) => !Object.values(GRAPHING_COMMANDS).includes(c as never)),
    ).toEqual([]);

  it("checks without changing anything", async () => {
    await router();
    const result = await fixDevice(
      "127.0.0.1",
      1001,
      login,
      { ...options, apply: false },
      fake.port,
    );
    expect(result).toMatchObject({ outcome: "needs-add", added: [] });
    expect(changes()).toEqual([]);
    sentOnlyKnown();
  });

  it("adds both and confirms the router kept its neighbours", async () => {
    const state = await router();
    const result = await fixDevice(
      "127.0.0.1",
      1001,
      login,
      { ...options, apply: true },
      fake.port,
    );
    expect(result).toMatchObject({ outcome: "added", added: ["interface", "resource"] });
    expect(result.ospfAfter).toEqual(["10.69.0.1"]);
    expect(state.interface).toMatch(/interface add/);
    expect(changes()).toEqual([GRAPHING_COMMANDS.addInterface, GRAPHING_COMMANDS.addResource]);
    sentOnlyKnown();
  });

  it("is ok where both are already there", async () => {
    await router({
      interface: "/tool graphing interface add\n",
      resource: "/tool graphing resource add\n",
    });
    const result = await fixDevice(
      "127.0.0.1",
      1001,
      login,
      { ...options, apply: true },
      fake.port,
    );
    expect(result.outcome).toBe("ok");
    expect(changes()).toEqual([]);
  });

  it("removes what it added if the router loses an OSPF neighbour", async () => {
    const state = await router({ interface: "/tool graphing interface add interface=wlan4\n" });
    fake.replies[GRAPHING_COMMANDS.addResource] = () => {
      state.resource = "/tool graphing resource add\n";
      fake.ospfNeighbors = "";
      return "";
    };
    const result = await fixDevice(
      "127.0.0.1",
      1001,
      login,
      { ...options, apply: true },
      fake.port,
    );
    expect(result.outcome).toBe("reverted");
    expect(result.detail).toMatch(/lost OSPF neighbours 10\.69\.0\.1/);
    expect(state).toEqual({
      interface: "/tool graphing interface add interface=wlan4\n",
      resource: "",
    });
    expect(changes()).toEqual([GRAPHING_COMMANDS.addResource, GRAPHING_COMMANDS.removeResource]);
  });

  it("removes them if the internet stops answering", async () => {
    const state = await router();
    fake.replies[GRAPHING_COMMANDS.addResource] = () => {
      state.resource = "/tool graphing resource add\n";
      fake.internet = false;
      return "";
    };
    const result = await fixDevice(
      "127.0.0.1",
      1001,
      login,
      { ...options, apply: true },
      fake.port,
    );
    expect(result.outcome).toBe("reverted");
    expect(state).toEqual({ interface: "", resource: "" });
  });

  it("skips RouterOS 7 unless asked", async () => {
    await router();
    fake.version = "7.18.2 (stable)";
    const skipped = await fixDevice(
      "127.0.0.1",
      1001,
      login,
      { ...options, apply: true },
      fake.port,
    );
    expect(skipped.outcome).toBe("skipped");
    expect(changes()).toEqual([]);
    const added = await fixDevice(
      "127.0.0.1",
      1001,
      login,
      { ...options, apply: true, rosVersions: [] },
      fake.port,
    );
    expect(added.outcome).toBe("added");
  });

  it("skips a device short on memory", async () => {
    await router();
    fake.freeMemory = "9.5MiB";
    const result = await fixDevice(
      "127.0.0.1",
      1001,
      login,
      { ...options, apply: true },
      fake.port,
    );
    expect(result).toMatchObject({ outcome: "skipped" });
    expect(result.detail).toMatch(/9\.5MiB free memory/);
    expect(changes()).toEqual([]);
  });

  it("skips a device that isn't the expected router", async () => {
    await router();
    fake.identity = "nycmesh-999-omni";
    const result = await fixDevice(
      "127.0.0.1",
      1001,
      login,
      { ...options, apply: true },
      fake.port,
    );
    expect(result.outcome).toBe("skipped");
    expect(changes()).toEqual([]);
  });

  it("doesn't revert when only a WDS neighbour drops", async () => {
    const state = await router();
    const mesh =
      ' 0 instance=default router-id=10.69.0.1 address=10.69.0.1 interface=mesh state="Full" adjacency=3d\n';
    fake.ospfNeighbors = `${mesh} 1 instance=default router-id=10.69.7.7 address=10.68.7.7 interface=wds state="Full" adjacency=4m\n`;
    fake.replies[GRAPHING_COMMANDS.addResource] = () => {
      state.resource = "/tool graphing resource add\n";
      fake.ospfNeighbors = mesh; // the WDS peer flaps away
      return "";
    };
    const result = await fixDevice(
      "127.0.0.1",
      1001,
      login,
      { ...options, apply: true },
      fake.port,
    );
    expect(result.outcome).toBe("added");
    expect(result.ospfBefore).toEqual(["10.69.0.1"]);
  });

  it("takes the identity from the export where print is misread (RouterOS 7.24.4)", async () => {
    await router();
    fake.identity = "n";
    fake.replies[GRAPHING_COMMANDS.identityExport] =
      "# 2026-11-11 by RouterOS 7.24.4\n/system identity set name=nycmesh-1001-omni\n";
    const result = await fixDevice(
      "127.0.0.1",
      1001,
      login,
      { ...options, apply: false },
      fake.port,
    );
    expect(result).toMatchObject({ identity: "nycmesh-1001-omni", outcome: "needs-add" });
  });
});

describe("fixDevice on a device that doesn't answer", () => {
  it("reports it as unreachable, not an error", async () => {
    // Nothing listens on port 1: the connection is refused straight away.
    const result = await fixDevice(
      "127.0.0.1",
      1001,
      { username: "admin", password: "pw" },
      { apply: true, settleSec: 0, rosVersions: [6], minFreeMemoryBytes: 0 },
      1,
    );
    expect(result.outcome).toBe("unreachable");
    expect(result.added).toEqual([]);
  });
});
