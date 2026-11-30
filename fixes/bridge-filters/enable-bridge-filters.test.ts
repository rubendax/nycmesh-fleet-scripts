import { afterEach, describe, expect, it } from "vitest";

import { FakeRouterOs } from "../../lib/routeros/fake-routeros.ts";
import { BRIDGE_FILTER_COMMANDS } from "./bridge-filter-ssh.ts";
import { assess, fixDevice } from "./enable-bridge-filters.ts";

const accept = [
  '/interface bridge filter add action=accept chain=forward comment="allow local to antenna mgmt" in-interface=wlan1 out-interface-list=mgmtInterfaces',
  '/interface bridge filter add action=accept chain=forward comment="allow local to antenna mgmt" in-interface-list=mgmtInterfaces out-interface=wlan1',
];
const rule = (match: string, disabled: boolean, comment: string) =>
  `/interface bridge filter add action=drop chain=forward comment="${comment}"${disabled ? " disabled=yes" : ""} ${match}`;

/** The standard omni set, as on NN 206 (all three disabled) or NN 358 (only mesh). */
function filters(off: { mesh?: boolean; wds?: boolean; guest?: boolean }): string {
  return [
    ...accept,
    rule("in-bridge=mesh", Boolean(off.mesh), "mesh bridge filter"),
    rule("in-bridge=wds", Boolean(off.wds), "wds bridge filter"),
    rule("in-interface=wlan2", Boolean(off.guest), "wlan2 interface filter"),
  ].join("\n");
}

describe("assess", () => {
  it("finds the standard rules that are disabled", () => {
    expect(assess(filters({ mesh: true, wds: true, guest: true }))).toMatchObject({
      verdict: "needs-enable",
      toEnable: ["mesh", "wds", "guest"],
    });
    expect(assess(filters({ mesh: true }))).toMatchObject({
      verdict: "needs-enable",
      toEnable: ["mesh"],
      states: { mesh: "off", wds: "on", guest: "on" },
    });
  });

  it("is fine with everything enabled", () => {
    expect(assess(filters({})).verdict).toBe("ok");
  });

  it("leaves routers with a narrower drop rule on the same bridge to a person", () => {
    const narrow = `${filters({ mesh: true })}\n/interface bridge filter add action=drop chain=forward disabled=yes in-bridge=mesh mac-protocol=ipv6`;
    expect(assess(narrow)).toMatchObject({ verdict: "needs-a-person", toEnable: [] });
  });

  it("leaves routers without a mesh rule to a person", () => {
    expect(assess(accept.join("\n")).verdict).toBe("needs-a-person");
  });

  it("only enables what exists, as on NN 7535 (no WDS or guest rule)", () => {
    const hap = [
      rule("in-bridge=mesh", true, "mesh"),
      "/interface bridge filter add action=drop chain=forward comment=server disabled=yes in-bridge=*C",
    ].join("\n");
    expect(assess(hap)).toMatchObject({
      verdict: "needs-enable",
      toEnable: ["mesh"],
      states: { mesh: "off", wds: "absent", guest: "absent" },
    });
  });
});

describe("BRIDGE_FILTER_COMMANDS", () => {
  // The fake router below answers any exact command string, so it can't tell a find that matches
  // from one that doesn't. These are the forms checked by hand on RouterOS 6.49.23 (NN 206) and
  // 7.18 (NN 592): names quoted. `in-bridge=mesh` unquoted matched nothing on either.
  it("uses the find forms verified on real RouterOS", () => {
    expect(BRIDGE_FILTER_COMMANDS.enableMesh).toBe(
      '/interface bridge filter enable [find where chain=forward and action=drop and in-bridge="mesh" and disabled]',
    );
    expect(BRIDGE_FILTER_COMMANDS.enableGuest).toBe(
      '/interface bridge filter enable [find where chain=forward and action=drop and in-interface="wlan2" and disabled]',
    );
    for (const command of Object.values(BRIDGE_FILTER_COMMANDS)) {
      expect(command).not.toMatch(/in-(bridge|interface)=[^"]/);
    }
  });
});

describe("fixDevice against a fake RouterOS", () => {
  let fake: FakeRouterOs;
  afterEach(() => fake.close());
  const login = { username: "admin", password: "pw" };
  const options = { settleSec: 0, sleep: async () => {} };
  const target = (nn: number) => ({
    nn,
    host: "127.0.0.1",
    identity: "nycmesh-206-omni",
    rosVersion: "",
  });

  /** A router whose filter export follows the enable/disable commands. */
  async function router(off: { mesh?: boolean; wds?: boolean; guest?: boolean }) {
    fake = new FakeRouterOs({ identity: "nycmesh-206-omni" });
    const state = { ...off };
    fake.replies[BRIDGE_FILTER_COMMANDS.filterExport] = () => filters(state);
    const set = (kind: "mesh" | "wds" | "guest", disabled: boolean) => () => {
      state[kind] = disabled;
      return "";
    };
    fake.replies[BRIDGE_FILTER_COMMANDS.enableMesh] = set("mesh", false);
    fake.replies[BRIDGE_FILTER_COMMANDS.enableWds] = set("wds", false);
    fake.replies[BRIDGE_FILTER_COMMANDS.enableGuest] = set("guest", false);
    fake.replies[BRIDGE_FILTER_COMMANDS.disableMesh] = set("mesh", true);
    fake.replies[BRIDGE_FILTER_COMMANDS.disableWds] = set("wds", true);
    fake.replies[BRIDGE_FILTER_COMMANDS.disableGuest] = set("guest", true);
    await fake.listen();
    return state;
  }

  const changes = () => fake.commands.filter((c) => /bridge filter (enable|disable)/.test(c));
  const sentOnlyKnown = () =>
    expect(
      fake.commands.filter((c) => !Object.values(BRIDGE_FILTER_COMMANDS).includes(c as never)),
    ).toEqual([]);

  it("checks without changing anything", async () => {
    await router({ mesh: true, wds: true, guest: true });
    const result = await fixDevice(target(206), login, { ...options, apply: false }, fake.port);
    expect(result).toMatchObject({ outcome: "needs-enable", enabled: [] });
    expect(changes()).toEqual([]);
    sentOnlyKnown();
  });

  it("enables the disabled rules and confirms the router kept its neighbours", async () => {
    const state = await router({ mesh: true, wds: true, guest: true });
    const result = await fixDevice(target(206), login, { ...options, apply: true }, fake.port);
    expect(result).toMatchObject({ outcome: "enabled", enabled: ["mesh", "wds", "guest"] });
    expect(result.ospfAfter).toEqual(["10.69.0.1"]);
    expect(state).toEqual({ mesh: false, wds: false, guest: false });
    expect(changes()).toEqual([
      BRIDGE_FILTER_COMMANDS.enableMesh,
      BRIDGE_FILTER_COMMANDS.enableWds,
      BRIDGE_FILTER_COMMANDS.enableGuest,
    ]);
    sentOnlyKnown();
  });

  it("only enables the mesh rule where that's the only one off", async () => {
    await router({ mesh: true });
    const result = await fixDevice(target(358), login, { ...options, apply: true }, fake.port);
    expect(result).toMatchObject({ outcome: "enabled", enabled: ["mesh"] });
    expect(changes()).toEqual([BRIDGE_FILTER_COMMANDS.enableMesh]);
  });

  it("disables them again if the router loses an OSPF neighbour", async () => {
    const state = await router({ mesh: true, wds: true });
    fake.replies[BRIDGE_FILTER_COMMANDS.enableWds] = () => {
      state.wds = false;
      fake.ospfNeighbors = ""; // the neighbour goes away
      return "";
    };
    const result = await fixDevice(target(206), login, { ...options, apply: true }, fake.port);
    expect(result.outcome).toBe("reverted");
    expect(result.detail).toMatch(/lost OSPF neighbours 10\.69\.0\.1/);
    expect(state).toEqual({ mesh: true, wds: true });
    expect(changes()).toEqual([
      BRIDGE_FILTER_COMMANDS.enableMesh,
      BRIDGE_FILTER_COMMANDS.enableWds,
      BRIDGE_FILTER_COMMANDS.disableMesh,
      BRIDGE_FILTER_COMMANDS.disableWds,
    ]);
  });

  it("disables them again if the internet stops answering", async () => {
    const state = await router({ mesh: true });
    fake.replies[BRIDGE_FILTER_COMMANDS.enableMesh] = () => {
      state.mesh = false;
      fake.internet = false;
      return "";
    };
    const result = await fixDevice(target(358), login, { ...options, apply: true }, fake.port);
    expect(result.outcome).toBe("reverted");
    expect(state.mesh).toBe(true);
  });

  it("skips a device that isn't the expected router", async () => {
    await router({ mesh: true });
    fake.identity = "nycmesh-999-omni";
    const result = await fixDevice(target(206), login, { ...options, apply: true }, fake.port);
    expect(result.outcome).toBe("skipped");
    expect(changes()).toEqual([]);
  });

  it("changes nothing on a router with unusual filters", async () => {
    fake = new FakeRouterOs({ identity: "nycmesh-206-omni" });
    fake.replies[BRIDGE_FILTER_COMMANDS.filterExport] =
      `${filters({ mesh: true })}\n/interface bridge filter add action=drop chain=forward disabled=yes in-bridge=mesh src-mac-address=00:11:22:33:44:55/FF:FF:FF:FF:FF:FF`;
    await fake.listen();
    const result = await fixDevice(target(206), login, { ...options, apply: true }, fake.port);
    expect(result.outcome).toBe("needs-a-person");
    expect(changes()).toEqual([]);
  });
});

describe("fixDevice on a device that doesn't answer", () => {
  it("reports it as unreachable, not an error", async () => {
    // Nothing listens on port 1: the connection is refused straight away.
    const result = await fixDevice(
      { nn: 206, host: "127.0.0.1", identity: "nycmesh-206-omni", rosVersion: "" },
      { username: "admin", password: "pw" },
      { apply: true, settleSec: 0 },
      1,
    );
    expect(result.outcome).toBe("unreachable");
    expect(result.enabled).toEqual([]);
  });
});
