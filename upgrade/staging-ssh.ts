/**
 * Device access for staging RouterOS packages (stage-packages.ts; see the
 * runbook in upgrade/README.md).
 *
 * Every device shares one full-admin login, so what this module can do is
 * limited here, the same way lib/routeros/readonly-ssh.ts does it. It can:
 *
 * 1. run the fixed print commands in STAGING_COMMANDS (callers pass a key);
 * 2. list the files in the root directory over SFTP;
 * 3. upload a RouterOS package into the root directory, under its own name;
 * 4. read that package back to hash it;
 * 5. delete that package, only by a name assertPackageName() accepts.
 *
 * A package is either the main RouterOS package (v6: routeros-<arch>-<version>.npk,
 * v7: routeros-<version>-<arch>.npk), or a separate one like
 * gps-<version>-<arch>.npk (from MikroTik's all_packages zip), staged next to
 * it so the device keeps that package through the upgrade. On RouterOS 7,
 * wireless, wifi-qcom and the like are separate packages too.
 *
 * It cannot reboot, install, or change any configuration. RouterOS installs an
 * uploaded `.npk` on the next reboot, which is the point, but rebooting is
 * upgrade-ssh.ts's job.
 *
 * Package names must match PACKAGE_NAME exactly. In particular, no name with
 * `.auto.` can pass: RouterOS installs `*.auto.npk` uploads straight away and
 * reboots.
 *
 * Keep this file small enough to review by reading it.
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";

import type { SshLogin } from "../lib/routeros/readonly-ssh.ts";
import {
  type RemoteFile,
  connect,
  exec,
  listRoot,
  withTimeout,
} from "../lib/routeros/ssh-common.ts";

export type { RemoteFile } from "../lib/routeros/ssh-common.ts";

export const STAGING_COMMANDS = {
  identity: "/system identity print",
  resource: "/system resource print",
  packages: "/system package print terse",
  /** Whether RouterOS's own updater has a release downloaded (see pending-update.ts). */
  updateStatus: "/system package update print",
} as const;

export type StagingCommand = keyof typeof STAGING_COMMANDS;

const ALLOWED_COMMANDS = new Set<string>(Object.values(STAGING_COMMANDS));

/**
 * The main RouterOS package, nothing else: routeros-<arch>-6.x.npk (RouterOS 6,
 * architecture first) or routeros-7.x-<arch>.npk (RouterOS 7, version first).
 */
export const PACKAGE_NAME =
  /^routeros-(?:(mipsbe|mmips|smips|arm|arm64|tile|ppc|x86)-(6\.\d+(?:\.\d+)?)|(7\.\d+(?:\.\d+)?)-(mipsbe|mmips|smips|arm|arm64|tile|ppc|x86))\.npk$/;

/** routeros-… file name → its architecture and version; null if it isn't one. */
export function parseMainPackageName(name: string): { arch: string; version: string } | null {
  const match = PACKAGE_NAME.exec(name);
  if (!match) return null;
  return match[1] ? { arch: match[1], version: match[2] } : { arch: match[4], version: match[3] };
}

/** <name>-<version>-<arch>.npk, a separate package (gps, tr069-client; on v7 also wireless…). */
export const EXTRA_PACKAGE_NAME =
  /^([a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*)-(\d+\.\d+(?:\.\d+)?)-(mipsbe|mmips|smips|arm|arm64|tile|ppc|x86)\.npk$/;

/**
 * What the combined RouterOS 6 package contains: these upgrade with it, never separately.
 * RouterOS 7 has no such bundle: everything except routeros itself is a separate package.
 */
export const V6_BUNDLED = new Set([
  "system",
  "wireless",
  "dhcp",
  "security",
  "advanced-tools",
  "hotspot",
  "mpls",
  "routing",
  "ppp",
  "ipv6",
]);

/** A separate package's name, version and architecture; null for anything else. */
export function parseExtraPackageName(
  name: string,
): { extra: string; version: string; arch: string } | null {
  const match = EXTRA_PACKAGE_NAME.exec(name);
  if (!match) return null;
  const [, extra, version, arch] = match;
  if (extra === "routeros" || extra === "system") return null;
  // v6 bundled packages only come inside routeros-*.npk.
  if (version.startsWith("6.") && V6_BUNDLED.has(extra)) return null;
  if (!/^[67]\./.test(version)) return null;
  return { extra, version, arch };
}

const isExtraPackage = (name: string) => parseExtraPackageName(name) !== null;

/** Throws unless `name` is a plain RouterOS package name, safe to upload or delete. */
export function assertPackageName(name: string): void {
  const known = PACKAGE_NAME.test(name) || isExtraPackage(name);
  if (!known || name.includes(".auto.") || name.includes("/")) {
    throw new Error(`Refusing to touch a file that isn't a plain RouterOS package: ${name}`);
  }
}

/** Packages go in the root directory, never in flash/ or hotspot/. */
const remotePath = (name: string) => {
  assertPackageName(name);
  return `/${name}`;
};

export interface StagingSession {
  run(command: StagingCommand, timeoutSec: number): Promise<string>;
  listRoot(timeoutSec: number): Promise<RemoteFile[]>;
  upload(localPath: string, name: string, timeoutSec: number): Promise<void>;
  sha256(name: string, timeoutSec: number): Promise<string>;
  remove(name: string, timeoutSec: number): Promise<void>;
  close(): void;
}

export async function openStagingSession(
  host: string,
  login: SshLogin,
  connectTimeoutSec: number,
  /** Tests only: the fake RouterOS listens elsewhere. */
  port = 22,
): Promise<StagingSession> {
  const conn = await connect(host, login, connectTimeoutSec, port);
  return {
    run: (key, timeoutSec) => {
      const command = STAGING_COMMANDS[key];
      if (!ALLOWED_COMMANDS.has(command)) throw new Error(`Refusing to send ${command}`);
      return exec(conn, command, timeoutSec);
    },

    listRoot: (timeoutSec) => listRoot(conn, timeoutSec),

    upload: (localPath, name, timeoutSec) => {
      const target = remotePath(name);
      return withTimeout(`uploading ${name} to ${host}`, timeoutSec, async (signal) => {
        const sftp = await conn.sftp();
        await pipeline(createReadStream(localPath), sftp.createWriteStream(target), { signal });
      });
    },

    sha256: (name, timeoutSec) => {
      const target = remotePath(name);
      return withTimeout(`reading ${name} back from ${host}`, timeoutSec, async (signal) => {
        const sftp = await conn.sftp();
        const hash = createHash("sha256");
        await pipeline(sftp.createReadStream(target), hash, { signal });
        return hash.digest("hex");
      });
    },

    remove: (name, timeoutSec) => {
      const target = remotePath(name);
      return withTimeout(`deleting ${name} on ${host}`, timeoutSec, async () => {
        const sftp = await conn.sftp();
        await new Promise<void>((ok, fail) =>
          sftp.unlink(target, (err) => (err ? fail(err) : ok())),
        );
      });
    },

    close: () => conn.client.end(),
  };
}
