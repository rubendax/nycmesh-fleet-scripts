import { describe, expect, it } from "vitest";

import { fetchLiveLsdb, lsdbRouters, lsdbSources, parseLsaDetail, readRouterLsas } from "./lsdb.ts";
import { type Lsdb, lsdbFromRouterOsLsas } from "./ospf.ts";
import type { ReadOnlyCommand, ReadOnlySession } from "./routeros/readonly-ssh.ts";

const routerLsas = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    type: "router",
    area: "backbone",
    originator: `10.69.${Math.floor(i / 100)}.${i % 100}`,
    age: "1",
    body: "type=stub id=10.69.0.1 data=255.255.255.255 metric=0",
  }));
const apiLsdb = (count: number): Lsdb => ({
  updated: 1,
  areas: {
    "0.0.0.0": {
      routers: Object.fromEntries(Array.from({ length: count }, (_, i) => [`10.69.0.${i}`, {}])),
      networks: {},
    },
  },
});

describe("fetchLiveLsdb", () => {
  it("uses the OSPF API first", async () => {
    const live = await fetchLiveLsdb({
      sources: ["api", "router"],
      apiPrefix: "https://example.test/ospf/",
      fetchApi: async (url) => {
        expect(url).toBe("https://example.test/ospf/linkdb");
        return apiLsdb(150);
      },
      readLsas: async () => {
        throw new Error("not called");
      },
    });
    expect(live.source).toBe("OSPF API https://example.test/ospf/linkdb");
    expect(live.failures).toEqual([]);
  });

  it("falls back to routers when the API's LSDB is empty, skipping a cut-off router", async () => {
    const tried: string[] = [];
    const live = await fetchLiveLsdb({
      sources: ["api", "router"],
      routers: ["10.69.24.81", "10.69.14.47"],
      fetchApi: async () => apiLsdb(0),
      readLsas: async (host) => {
        tried.push(host);
        return routerLsas(host === "10.69.24.81" ? 3 : 150);
      },
    });
    expect(tried).toEqual(["10.69.24.81", "10.69.14.47"]);
    expect(live.source).toBe("router 10.69.14.47");
    expect(live.failures[0]).toMatch(/^OSPF API: only 0 routers/);
    expect(live.failures[1]).toMatch(/^router 10\.69\.24\.81: only 3 routers/);
  });

  it("says what every source said when none works", async () => {
    await expect(
      fetchLiveLsdb({
        sources: ["api", "router"],
        routers: ["10.69.24.81"],
        readLsas: async () => {
          throw new Error("timeout");
        },
        fetchApi: async () => {
          throw new Error("HTTP 502");
        },
      }),
    ).rejects.toThrow(/OSPF API: HTTP 502\n {2}router 10\.69\.24\.81: timeout/);
  });

  it("says to set OSPF_LSDB_ROUTERS when the API fails and none is set", async () => {
    await expect(
      fetchLiveLsdb({
        sources: ["api", "router"],
        routers: [],
        fetchApi: async () => {
          throw new Error("HTTP 502");
        },
      }),
    ).rejects.toThrow(/router: OSPF_LSDB_ROUTERS isn't set/);
  });

  it("reads OSPF_LSDB_ROUTERS and LSDB_SOURCES", () => {
    expect(lsdbRouters({ OSPF_LSDB_ROUTERS: " 10.69.1.1, 10.69.2.2 " })).toEqual([
      "10.69.1.1",
      "10.69.2.2",
    ]);
    expect(lsdbRouters({})).toEqual([]);
    expect(lsdbSources({})).toEqual(["api", "router"]);
    expect(lsdbSources({ LSDB_SOURCES: "router" })).toEqual(["router"]);
    expect(() => lsdbSources({ LSDB_SOURCES: "api,carrier-pigeon" })).toThrow(/carrier-pigeon/);
  });
});

describe("parseLsaDetail", () => {
  // Shaped like `print detail` without a terminal: header wrapped, body last, one item per line.
  // The bodies are the API's (trimmed from NN2481 and NN1447); the layout is a best guess until
  // checked against a real router.
  const v6 = `Flags: X - disabled
 0 instance=default area=backbone type=router id=10.69.0.10 originator=10.69.0.10
   sequence-number=0x80001234 age=100 checksum=0xABCD options="E"
   body=
     flags=
     links (type, id, data, metric)
         Point-To-Point 10.69.19.34 10.70.253.38 1
         Stub 10.70.253.38 255.255.255.254 1
         Transit 10.70.100.1 10.70.100.1 10
         Stub 10.69.0.10 255.255.255.255 0

 1 instance=default area=backbone type=network id=10.70.100.1 originator=10.70.123.1
   sequence-number=0x80000001 age=100 checksum=0x1111 options="E"
   body=
     netmask=255.255.255.0
         routerId=10.70.123.1
         routerId=10.69.0.10

 2 instance=default area=external type=as-external id=0.0.0.0 originator=10.69.0.10
   sequence-number=0x80000002 age=100 checksum=0x2222 options="E"
   body=
     netmask=0.0.0.0
     forwarding-address=0.0.0.0
     route-tag=0x0
     metric=0
     type1
`;
  const v7 = ` 0  instance=default-v2 area=backbone type=router originator=10.69.0.10 id=10.69.0.10
    sequence=0x80001234 age=100 checksum=0xABCD
    body=
      options=E|DC
          type=p2p id=10.69.19.34 data=10.70.253.38 metric=1
          type=stub id=10.70.253.38 data=255.255.255.254 metric=1
          type=network id=10.70.100.1 data=10.70.100.1 metric=10
          type=stub id=10.69.0.10 data=255.255.255.255 metric=0
 1  instance=default-v2 area=backbone type=network originator=10.70.123.1 id=10.70.100.1
    sequence=0x80000001 age=100 checksum=0x1111
    body=
      netmask=255.255.255.0
          router-id=10.70.123.1
          router-id=10.69.0.10
 2  instance=default-v2 type=external originator=10.69.0.10 id=0.0.0.0 sequence=0x2 age=100
    body=
      options=E|DC
      netmask=0.0.0.0
      forwarding-address=0.0.0.0
      metric=0 type-1
      route-tag=0
`;

  it("reads the header fields and the body of each record", () => {
    const records = parseLsaDetail(v6);
    expect(records).toHaveLength(3);
    expect(records[0]).toMatchObject({
      type: "router",
      area: "backbone",
      originator: "10.69.0.10",
      id: "10.69.0.10",
      age: "100",
      options: "E",
    });
    expect(records[0].body).toContain("Point-To-Point 10.69.19.34 10.70.253.38 1");
  });

  // RouterOS 6.49.23 prints LSAs without indexes: each record starts with instance=.
  const v6Unnumbered = v6.replace(/^ \d+ instance=/gm, " instance=");

  it("reads RouterOS 6 records without indexes", () => {
    expect(v6Unnumbered).not.toMatch(/^ \d+ instance=/m);
    expect(parseLsaDetail(v6Unnumbered)).toEqual(parseLsaDetail(v6));
  });

  // Verbatim from RouterOS 6.49.23 (NN2481): no indexes, and the header wraps wherever it falls,
  // so body= can share a line with options=.
  const v6Real = ` instance=default area=backbone type=router id=10.69.0.3 originator=10.69.0.3 
   sequence-number=0x80036491 age=627 checksum=0x9BF5 options="E" 
   body=
     flags=EXTERNAL
     links (type, id, data, metric)
         Stub 10.70.252.53 255.255.255.255 0
         Point-To-Point 10.69.2.27 10.70.252.53 9
         Stub 10.69.0.3 255.255.255.255 0
         Point-To-Point 10.69.2.68 10.69.0.3 10
         Point-To-Point 10.69.2.27 10.69.0.3 10
         Stub 10.68.0.3 255.255.255.255 0

 instance=default area=external type=as-external id=0.0.0.0 
   originator=10.69.0.10 sequence-number=0x8000044E age=1432 checksum=0x2A5 
   options="E" body=
     netmask=0.0.0.0
     forwarding-address=0.0.0.0
     route-tag=0x0
     metric=1
     type1
`;

  it("reads real RouterOS 6.49.23 output", () => {
    const records = parseLsaDetail(v6Real);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({
      type: "as-external",
      originator: "10.69.0.10",
      "sequence-number": "0x8000044E",
      options: "E",
    });
    const lsdb = lsdbFromRouterOsLsas(records, 1);
    expect(lsdb.areas["0.0.0.0"].routers["10.69.0.3"].links?.router).toEqual([
      { id: "10.69.2.27", metric: 9 },
      { id: "10.69.2.68", metric: 10 },
      { id: "10.69.2.27", metric: 10 },
    ]);
    expect(lsdb.areas["0.0.0.0"].routers["10.69.0.10"].links?.external).toEqual([
      { id: "0.0.0.0/0", metric: 1 },
    ]);
  });

  it("gives the same LSDB from RouterOS 6 and 7 output", () => {
    for (const raw of [v6, v6Unnumbered, v7]) {
      const lsdb = lsdbFromRouterOsLsas(parseLsaDetail(raw), 1);
      expect(lsdb.areas["0.0.0.0"].routers["10.69.0.10"].links).toEqual({
        router: [{ id: "10.69.19.34", metric: 1 }],
        stubnet: [
          { id: "10.70.253.38/31", metric: 1 },
          { id: "10.69.0.10/32", metric: 0 },
        ],
        network: [{ id: "10.70.100.0/24", metric: 10 }],
        external: [{ id: "0.0.0.0/0", metric: 0 }],
      });
      expect(lsdb.areas["0.0.0.0"].networks).toEqual({
        "10.70.100.0/24": { dr: "10.70.123.1", routers: ["10.70.123.1", "10.69.0.10"] },
      });
    }
  });
});

describe("readRouterLsas", () => {
  const fakeSession =
    (version: string, sent: ReadOnlyCommand[], hostKeys: unknown[] = []) =>
    async (_host: string, _login: unknown, _timeout: number, hostKey?: unknown) => {
      hostKeys.push(hostKey);
      return {
        run: async (command: ReadOnlyCommand) => {
          sent.push(command);
          if (command === "resource") return `uptime: 1d\nversion: ${version}\n`;
          return " 0 type=router area=backbone originator=10.69.0.1 id=10.69.0.1 age=1\n   body=\n     type=stub id=10.69.0.1 data=255.255.255.255 metric=0\n";
        },
        close: () => {},
      } satisfies ReadOnlySession;
    };

  it("picks the print command by RouterOS version", async () => {
    const login = { username: "u", password: "p" };
    for (const [version, command] of [
      ["6.49.23 (long-term)", "ospfLsaV6"],
      ["7.23.8 (long-term)", "ospfLsaV7"],
    ] as const) {
      const sent: ReadOnlyCommand[] = [];
      const hostKeys: unknown[] = [];
      const records = await readRouterLsas(
        "10.69.0.1",
        login,
        fakeSession(version, sent, hostKeys),
      );
      expect(sent).toEqual(["resource", command]);
      // Only to a router whose host key the survey recorded (lsdb-host-keys.test.ts).
      expect(hostKeys).toEqual([{ policy: "require" }]);
      expect(records[0].originator).toBe("10.69.0.1");
    }
  });
});
