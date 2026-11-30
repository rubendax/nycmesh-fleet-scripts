/**
 * Tests only (vitest setupFiles): each test process gets its own known-hosts
 * file, trusting the fake RouterOS's shared host key at 127.0.0.1, so tests
 * connect to fakes the way the tools connect to surveyed devices, and never
 * read or write data/known-hosts.json.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { testHostPublicKey } from "./fake-routeros.ts";
import { hostKeyFingerprint, hostKeyType } from "./known-hosts.ts";

const file = path.join(mkdtempSync(path.join(tmpdir(), "known-hosts-")), "known-hosts.json");
const blob = testHostPublicKey();
writeFileSync(
  file,
  `${JSON.stringify({
    "127.0.0.1": {
      fingerprint: hostKeyFingerprint(blob),
      type: hostKeyType(blob),
      firstSeen: "2026-01-01T00:00:00.000Z",
    },
  })}\n`,
);
process.env.FLEET_KNOWN_HOSTS = file;
