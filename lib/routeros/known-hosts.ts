/**
 * SSH host keys: which key each device presented when the survey first
 * reached it, so no tool sends the fleet password to something else
 * answering at a device's address (or advertising itself in a neighbour
 * table as a device that moved).
 *
 * The check runs during the SSH handshake, before the login, so a device that
 * fails it never sees the password.
 *
 * - The fleet survey (and the LSDB read) "learn": a device with no recorded
 *   key has it recorded (trust on first use). A recorded key that changed is
 *   refused, unless the survey is told to accept it for that host
 *   (--accept-new-host-key), after someone has found out why it changed (the
 *   device was replaced, reset, or re-keyed).
 * - Every other tool "requires" a recorded key: it only logs in to devices
 *   the survey has reached, presenting the same key.
 * - A device found at a new address (DHCP) must present the key recorded for
 *   its original address (`keyOf`).
 *
 * The keys are in FLEET_KNOWN_HOSTS, else data/known-hosts.json (per person,
 * git-ignored like the rest of data/), as host → SHA-256 fingerprint.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { FLEET_DATA_DIR } from "../data-dir.ts";
import { writeFileAtomic } from "../files.ts";

export type HostKeyPolicy = "require" | "learn";

export interface HostKeyCheck {
  /** "learn" records a key for a host that has none; "require" refuses it. Default "require". */
  policy?: HostKeyPolicy;
  /** Check against this host's recorded key instead (a device that moved address). */
  keyOf?: string;
}

/** A refused host key. "unknown": nothing recorded. "changed": a different key is recorded. */
export class HostKeyError extends Error {
  readonly kind: "unknown" | "changed";
  constructor(message: string, kind: "unknown" | "changed") {
    super(message);
    this.name = "HostKeyError";
    this.kind = kind;
  }
}

export interface KnownHost {
  /** "SHA256:<base64>", as `ssh-keygen -l` prints it. */
  fingerprint: string;
  /** "ssh-rsa", "ssh-ed25519", … */
  type: string;
  firstSeen: string;
  /** Keys accepted before this one (--accept-new-host-key), oldest first. */
  previous?: { fingerprint: string; type: string; until: string }[];
}

/** OpenSSH-style fingerprint of a public key blob. */
export function hostKeyFingerprint(blob: Buffer): string {
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

/** The key type at the start of a public key blob ("ssh-ed25519"). */
export function hostKeyType(blob: Buffer): string {
  if (blob.length < 4) return "?";
  const length = blob.readUInt32BE(0);
  return blob.subarray(4, 4 + length).toString("latin1") || "?";
}

export function knownHostsFile(env: Record<string, string | undefined> = process.env): string {
  return env.FLEET_KNOWN_HOSTS
    ? path.resolve(env.FLEET_KNOWN_HOSTS)
    : path.join(FLEET_DATA_DIR, "known-hosts.json");
}

export class KnownHosts {
  private entries: Record<string, KnownHost> | null = null;
  private accepting = new Set<string>();

  readonly file: string;
  private readonly now: () => Date;

  constructor(file: string, now: () => Date = () => new Date()) {
    this.file = file;
    this.now = now;
  }

  /** Hosts whose changed key the next connection may accept (survey --accept-new-host-key). */
  acceptNewKeys(hosts: string[]): void {
    for (const host of hosts) this.accepting.add(host);
  }

  get(host: string): KnownHost | undefined {
    return this.load()[host];
  }

  /**
   * Whether to go ahead with the host presenting this key: null to go ahead,
   * else why not. Under "learn", records a key for a host that has none.
   */
  check(host: string, blob: Buffer, check: HostKeyCheck = {}): HostKeyError | null {
    const policy = check.policy ?? "require";
    const keyHost = check.keyOf ?? host;
    const fingerprint = hostKeyFingerprint(blob);
    const type = hostKeyType(blob);
    const recorded = this.load()[keyHost];
    const where = keyHost === host ? keyHost : `${keyHost} (answering at ${host})`;

    if (recorded?.fingerprint === fingerprint) return null;

    if (recorded) {
      if (policy === "learn" && keyHost === host && this.accepting.has(host)) {
        this.save(host, {
          fingerprint,
          type,
          firstSeen: this.now().toISOString(),
          previous: [
            ...(recorded.previous ?? []),
            {
              fingerprint: recorded.fingerprint,
              type: recorded.type,
              until: this.now().toISOString(),
            },
          ],
        });
        console.warn(
          `Accepted a new host key for ${host} (--accept-new-host-key): ${recorded.fingerprint} → ${fingerprint}`,
        );
        return null;
      }
      return new HostKeyError(
        `host key for ${where} changed: recorded ${recorded.fingerprint} (${recorded.type}), now ${fingerprint} (${type}). Not logging in, so the fleet password isn't sent to it. If the device was replaced or reset, confirm that, then accept the new key with: pnpm survey:fleet --nn <its NN> --accept-new-host-key ${keyHost}`,
        "changed",
      );
    }

    if (policy === "learn" && keyHost === host) {
      this.save(host, { fingerprint, type, firstSeen: this.now().toISOString() });
      return null;
    }
    return new HostKeyError(
      `no recorded host key for ${where}: this tool only logs in to devices the survey has reached. Run pnpm survey:fleet (it records each device's key) first.`,
      "unknown",
    );
  }

  private load(): Record<string, KnownHost> {
    this.entries ??= readEntries(this.file);
    return this.entries;
  }

  /** Re-reads the file before writing, so keys another run recorded meanwhile are kept. */
  private save(host: string, entry: KnownHost): void {
    const merged = { ...readEntries(this.file), [host]: entry };
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileAtomic(this.file, `${JSON.stringify(sortKeys(merged), null, 2)}\n`);
    this.entries = merged;
  }
}

function readEntries(file: string): Record<string, KnownHost> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return {};
  }
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(`${file} isn't a known-hosts file (expected a JSON object)`);
  return parsed as Record<string, KnownHost>;
}

const sortKeys = (o: Record<string, KnownHost>) =>
  Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));

let shared: KnownHosts | null = null;

/** The known hosts every connection in this process checks against. */
export function knownHosts(): KnownHosts {
  shared ??= new KnownHosts(knownHostsFile());
  return shared;
}

/**
 * ssh2's hostVerifier for `host`, and the reason it refused, if it did (ssh2
 * itself only says "Host denied").
 */
export function hostVerifier(
  host: string,
  check: HostKeyCheck,
  store: KnownHosts = knownHosts(),
): { verify: (key: Buffer) => boolean; refused: () => HostKeyError | null } {
  let refusal: HostKeyError | null = null;
  return {
    verify: (key: Buffer) => {
      refusal = store.check(host, key, check);
      return refusal === null;
    },
    refused: () => refusal,
  };
}
