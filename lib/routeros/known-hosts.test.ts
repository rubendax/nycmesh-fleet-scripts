import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  HostKeyError,
  KnownHosts,
  hostKeyFingerprint,
  hostKeyType,
  hostVerifier,
  knownHostsFile,
} from "./known-hosts.ts";

/** A public key blob as SSH presents it: length-prefixed type, then the key. */
function blob(type: string, key: string): Buffer {
  const t = Buffer.from(type, "latin1");
  const k = Buffer.from(key, "latin1");
  const b = Buffer.alloc(8 + t.length + k.length);
  b.writeUInt32BE(t.length, 0);
  t.copy(b, 4);
  b.writeUInt32BE(k.length, 4 + t.length);
  k.copy(b, 8 + t.length);
  return b;
}

const KEY = blob("ssh-ed25519", "test-key-one");
const OTHER = blob("ssh-ed25519", "test-key-two");

describe("host key fingerprints", () => {
  it("prints the OpenSSH SHA256 form, without padding", () => {
    expect(hostKeyFingerprint(KEY)).toBe("SHA256:1rUUHdos7fVmEJtuQZP5PayqIu6MZ/Dx8TcCxOxnzCY");
    expect(hostKeyFingerprint(KEY)).not.toMatch(/=$/);
  });

  it("reads the key type", () => {
    expect(hostKeyType(KEY)).toBe("ssh-ed25519");
    expect(hostKeyType(blob("ssh-rsa", "x"))).toBe("ssh-rsa");
    expect(hostKeyType(Buffer.alloc(0))).toBe("?");
  });
});

describe("knownHostsFile", () => {
  it("uses FLEET_KNOWN_HOSTS, else data/known-hosts.json", () => {
    expect(knownHostsFile({ FLEET_KNOWN_HOSTS: "/tmp/keys.json" })).toBe("/tmp/keys.json");
    expect(knownHostsFile({})).toMatch(/data\/known-hosts\.json$/);
  });
});

describe("KnownHosts", () => {
  let dir: string;
  let file: string;
  let store: KnownHosts;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "known-hosts-test-"));
    file = path.join(dir, "known-hosts.json");
    store = new KnownHosts(file, () => new Date("2026-02-03T04:05:06.000Z"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("refuses a host with no recorded key under require", () => {
    const error = store.check("10.69.0.2", KEY);
    expect(error).toBeInstanceOf(HostKeyError);
    expect(error?.kind).toBe("unknown");
    expect(error?.message).toMatch(/no recorded host key for 10\.69\.0\.2/);
    expect(error?.message).toMatch(/survey:fleet/);
  });

  it("records a host with no key under learn, and accepts it next time", () => {
    expect(store.check("10.69.0.2", KEY, { policy: "learn" })).toBeNull();
    const entry = store.get("10.69.0.2");
    expect(entry).toEqual({
      fingerprint: hostKeyFingerprint(KEY),
      type: "ssh-ed25519",
      firstSeen: "2026-02-03T04:05:06.000Z",
    });
    // A later process reads it back and accepts the same key.
    const again = new KnownHosts(file);
    expect(again.check("10.69.0.2", KEY)).toBeNull();
  });

  it("refuses a recorded key that changed, under either policy", () => {
    store.check("10.69.0.2", KEY, { policy: "learn" });
    for (const policy of ["require", "learn"] as const) {
      const error = store.check("10.69.0.2", OTHER, { policy });
      expect(error?.kind).toBe("changed");
      expect(error?.message).toMatch(/host key for 10\.69\.0\.2 changed/);
      expect(error?.message).toMatch(/recorded SHA256:/);
      expect(error?.message).toMatch(/now SHA256:/);
      expect(error?.message).toMatch(/--accept-new-host-key 10\.69\.0\.2/);
    }
    expect(store.get("10.69.0.2")?.fingerprint).toBe(hostKeyFingerprint(KEY));
  });

  it("accepts a changed key only for a host asked to, and remembers the old one", () => {
    store.check("10.69.0.2", KEY, { policy: "learn" });
    store.check("10.69.0.3", KEY, { policy: "learn" });
    store.acceptNewKeys(["10.69.0.2"]);
    expect(store.check("10.69.0.2", OTHER, { policy: "learn" })).toBeNull();
    expect(store.get("10.69.0.2")).toEqual({
      fingerprint: hostKeyFingerprint(OTHER),
      type: "ssh-ed25519",
      firstSeen: "2026-02-03T04:05:06.000Z",
      previous: [
        {
          fingerprint: hostKeyFingerprint(KEY),
          type: "ssh-ed25519",
          until: "2026-02-03T04:05:06.000Z",
        },
      ],
    });
    // Another host still refuses its changed key.
    expect(store.check("10.69.0.3", OTHER, { policy: "learn" })?.kind).toBe("changed");
  });

  it("never records an accepted key under require", () => {
    store.check("10.69.0.2", KEY, { policy: "learn" });
    store.acceptNewKeys(["10.69.0.2"]);
    expect(store.check("10.69.0.2", OTHER)?.kind).toBe("changed");
    expect(store.get("10.69.0.2")?.fingerprint).toBe(hostKeyFingerprint(KEY));
  });

  it("checks a device at a new address against the key recorded for its plan address", () => {
    store.check("10.69.0.2", KEY, { policy: "learn" });
    // It moved: same key, so fine, even under require (the upgrade tools' policy).
    expect(store.check("10.101.0.2", KEY, { keyOf: "10.69.0.2" })).toBeNull();
    // A different key at the new address names both addresses.
    const error = store.check("10.101.0.2", OTHER, { keyOf: "10.69.0.2" });
    expect(error?.kind).toBe("changed");
    expect(error?.message).toMatch(/10\.69\.0\.2 \(answering at 10\.101\.0\.2\)/);
  });

  it("refuses a moved device under learn when its plan address has no key", () => {
    const error = store.check("10.101.0.2", KEY, { policy: "learn", keyOf: "10.69.0.2" });
    expect(error?.kind).toBe("unknown");
    expect(store.get("10.101.0.2")).toBeUndefined();
  });

  it("won't accept a new key for a device found at another address", () => {
    store.check("10.69.0.2", KEY, { policy: "learn" });
    store.acceptNewKeys(["10.101.0.2"]);
    expect(store.check("10.101.0.2", OTHER, { policy: "learn", keyOf: "10.69.0.2" })?.kind).toBe(
      "changed",
    );
  });

  it("writes sorted JSON and keeps entries another process recorded meanwhile", () => {
    store.check("10.69.0.9", KEY, { policy: "learn" });
    // Another run records a key between this process reading and writing.
    const onDisk = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(
      file,
      JSON.stringify({
        ...onDisk,
        "10.69.0.2": {
          fingerprint: hostKeyFingerprint(KEY),
          type: "ssh-ed25519",
          firstSeen: "2026-01-01T00:00:00.000Z",
        },
      }),
    );
    store.check("10.69.0.5", KEY, { policy: "learn" });
    const written = JSON.parse(readFileSync(file, "utf8"));
    expect(Object.keys(written)).toEqual(["10.69.0.2", "10.69.0.5", "10.69.0.9"]);
    expect(readFileSync(file, "utf8")).toMatch(/\n$/);
  });

  it("rejects a known-hosts file that isn't a JSON object", () => {
    writeFileSync(file, "[]");
    expect(() => store.check("10.69.0.2", KEY)).toThrow(/isn't a known-hosts file/);
  });
});

describe("hostVerifier", () => {
  it("says why it refused, for the connection's error message", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "known-hosts-test-"));
    try {
      const store = new KnownHosts(path.join(dir, "known-hosts.json"));
      const verifier = hostVerifier("10.69.0.2", {}, store);
      expect(verifier.verify(KEY)).toBe(false);
      expect(verifier.refused()?.kind).toBe("unknown");

      store.check("10.69.0.2", KEY, { policy: "learn" });
      const ok = hostVerifier("10.69.0.2", {}, store);
      expect(ok.verify(KEY)).toBe(true);
      expect(ok.refused()).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
