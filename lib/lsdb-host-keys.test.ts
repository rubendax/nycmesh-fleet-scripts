// The LSDB router fallback logs in only to routers whose host key the survey recorded. This
// file starts from an empty known-hosts store (not test-known-hosts.ts's, which trusts the fakes).
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const file = path.join(mkdtempSync(path.join(tmpdir(), "known-hosts-")), "known-hosts.json");
writeFileSync(file, "{}\n");
process.env.FLEET_KNOWN_HOSTS = file;

import { afterEach, describe, expect, it } from "vitest";

import { fetchLiveLsdb, readRouterLsas } from "./lsdb.ts";
import { FakeRouterOs } from "./routeros/fake-routeros.ts";
import { HostKeyError } from "./routeros/known-hosts.ts";
import { openReadOnlySession } from "./routeros/readonly-ssh.ts";

const login = { username: "admin", password: "pw" };
let fake: FakeRouterOs | null = null;
afterEach(() => {
  fake?.close();
  fake = null;
});
const started = async () => {
  fake = new FakeRouterOs({ identity: "nycmesh-2481-omni" });
  await fake.listen();
  return fake;
};
/** openReadOnlySession, at the fake's port. */
const atPort =
  (port: number): typeof openReadOnlySession =>
  (host, l, timeout, hostKey) =>
    openReadOnlySession(host, l, timeout, hostKey, port);
const recorded = () => Object.keys(JSON.parse(readFileSync(file, "utf8")));

describe("the LSDB router fallback and host keys", () => {
  it("won't log in to a router the survey hasn't reached, nor record its key", async () => {
    const f = await started();
    const error = await readRouterLsas("127.0.0.1", login, atPort(f.port)).catch((e) => e);
    expect(error).toBeInstanceOf(HostKeyError);
    expect((error as HostKeyError).kind).toBe("unknown");
    expect(f.authAttempts).toBe(0); // no password sent
    expect(f.commands).toEqual([]);
    expect(recorded()).toEqual([]);
  });

  it("fetchLiveLsdb says why the router was refused, and sends it nothing", async () => {
    const f = await started();
    await expect(
      fetchLiveLsdb({
        sources: ["router"],
        routers: ["127.0.0.1"],
        login,
        readLsas: (host) => readRouterLsas(host, login, atPort(f.port)),
      }),
    ).rejects.toThrow(/router 127\.0\.0\.1: .*no recorded host key for 127\.0\.0\.1/);
    expect(f.authAttempts).toBe(0);
  });

  it("a read-only session requires a recorded key unless asked to learn (only the survey does)", async () => {
    const f = await started();
    await expect(openReadOnlySession("127.0.0.1", login, 5, undefined, f.port)).rejects.toThrow(
      /no recorded host key/,
    );
    expect(f.authAttempts).toBe(0);
    const session = await openReadOnlySession("127.0.0.1", login, 5, { policy: "learn" }, f.port);
    session.close();
    expect(recorded()).toEqual(["127.0.0.1"]);
    // Once recorded, the fallback goes ahead.
    const again = await openReadOnlySession("127.0.0.1", login, 5, undefined, f.port);
    again.close();
  });
});
