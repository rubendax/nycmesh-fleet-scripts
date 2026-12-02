import { afterEach, describe, expect, it } from "vitest";

import { FakeRouterOs } from "../lib/routeros/fake-routeros.ts";
import { parsePing } from "../lib/routeros/parse.ts";
import { CHECK_COMMANDS } from "./check-ssh.ts";
import { checkDevice, parseDefaultRoute } from "./post-check.ts";
import { TEST_VERSIONS } from "./test-versions.ts";

describe("parsing", () => {
  it("finds the active default route", () => {
    expect(
      parseDefaultRoute(
        " 0 ADo  dst-address=0.0.0.0/0 gateway=10.68.1.63 gateway-status=10.68.1.63 reachable via  wds distance=110\n",
      ),
    ).toEqual({ gateway: "10.68.1.63", ospf: true });
    expect(
      parseDefaultRoute(" 0  Do  dst-address=0.0.0.0/0 gateway=10.68.1.63 distance=110\n"),
    ).toBeNull();
    expect(parseDefaultRoute("")).toBeNull();
  });

  it("reads the ping summary", () => {
    const out = [
      "  SEQ HOST                                     SIZE TTL TIME  STATUS",
      "    0 1.1.1.1                                    56  57 4ms",
      "    1 1.1.1.1                                               timeout",
      "    2 1.1.1.1                                    56  57 5ms",
      "    sent=3 received=2 packet-loss=33% min-rtt=4ms avg-rtt=4ms max-rtt=5ms",
      "",
    ].join("\n");
    expect(parsePing(out)).toEqual({ sent: 3, received: 2, avgRtt: "4ms" });
    expect(parsePing("bad command name")).toBeNull();
  });
});

describe("checkDevice against a fake RouterOS", () => {
  let fake: FakeRouterOs;
  afterEach(() => fake.close());
  const login = { username: "admin", password: "pw" };
  const route = " 0 ADo  dst-address=0.0.0.0/0 gateway=10.68.1.63 distance=110\n";
  const pingOk = "    sent=3 received=3 packet-loss=0% min-rtt=4ms avg-rtt=4ms max-rtt=5ms\n";
  const pingLost = "    sent=3 received=0 packet-loss=100%\n";

  it("passes an upgraded device with internet, falling back to 8.8.8.8", async () => {
    fake = new FakeRouterOs({ identity: "nycmesh-308-omni", version: "6.49.23 (stable)" });
    fake.replies[CHECK_COMMANDS.defaultRoute] = route;
    fake.replies[CHECK_COMMANDS.pingCloudflare] = pingLost;
    fake.replies[CHECK_COMMANDS.pingGoogle] = pingOk;
    await fake.listen();
    const row = await checkDevice(
      { nn: 308, host: "127.0.0.1", identity: "nycmesh-308-omni" },
      login,
      "6.49.23",
      fake.port,
    );
    expect(row).toMatchObject({
      ok: true,
      upgraded: true,
      gateway: "10.68.1.63 (ospf)",
      internet: "8.8.8.8 3/3 4ms",
    });
    expect(
      fake.commands.filter((c) => !Object.values(CHECK_COMMANDS).includes(c as never)),
    ).toEqual([]);
  });

  it("lists a device the runner skipped as not upgraded, not failed", async () => {
    fake = new FakeRouterOs({ identity: "nycmesh-211-omni" }); // still on 6.49.18
    fake.replies[CHECK_COMMANDS.defaultRoute] = route;
    fake.replies[CHECK_COMMANDS.pingCloudflare] = pingOk;
    await fake.listen();
    const row = await checkDevice(
      { nn: 211, host: "127.0.0.1", identity: "nycmesh-211-omni" },
      login,
      "6.49.23",
      fake.port,
    );
    expect(row).toMatchObject({ ok: true, upgraded: false, version: "6.49.18 (long-term)" });
    expect(row.problems).toEqual([]);
  });

  it("counts another patched version as upgraded, given the policy (RouterOS's own updater)", async () => {
    fake = new FakeRouterOs({ identity: "nycmesh-730-omni", version: "7.24.6 (long-term)" });
    fake.replies[CHECK_COMMANDS.defaultRoute] = route;
    fake.replies[CHECK_COMMANDS.pingCloudflare] = pingOk;
    await fake.listen();
    const device = { nn: 730, host: "127.0.0.1", identity: "nycmesh-730-omni" };
    const exact = await checkDevice(device, login, "7.24.7", fake.port);
    expect(exact.upgraded).toBe(false);
    const row = await checkDevice(device, login, "7.24.7", fake.port, TEST_VERSIONS);
    expect(row).toMatchObject({ ok: true, upgraded: true });
  });

  it("fails without a default route or internet, whatever the version", async () => {
    fake = new FakeRouterOs({ identity: "nycmesh-308-omni" });
    fake.replies[CHECK_COMMANDS.defaultRoute] = "";
    fake.replies[CHECK_COMMANDS.pingCloudflare] = pingLost;
    fake.replies[CHECK_COMMANDS.pingGoogle] = pingLost;
    await fake.listen();
    const row = await checkDevice(
      { nn: 308, host: "127.0.0.1", identity: "nycmesh-308-omni" },
      login,
      "6.49.23",
      fake.port,
    );
    expect(row).toMatchObject({ ok: false, upgraded: false });
    expect(row.problems).toEqual(["no active default route", "no internet: 8.8.8.8 0/3"]);
  });
});
