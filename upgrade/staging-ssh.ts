/**
 * Device access for staging an upgrade (stage-packages.ts; see the runbook in
 * upgrade/README.md): RouterOS's own updater downloads the release, and the
 * device installs it on its next reboot (pending-update.ts).
 *
 * Every device shares one full-admin login, so what this module can do is
 * limited here, the same way lib/routeros/readonly-ssh.ts does it. It can:
 *
 * 1. run the fixed commands in STAGING_COMMANDS (callers pass a key): prints;
 *    setting the update channel to long-term or stable (never "upgrade",
 *    which moves v6 to v7, nor "testing"/"development"); checking for updates;
 *    downloading; cancelling a download;
 * 2. list the files in the root directory over SFTP;
 * 3. delete a RouterOS package file (left over from the old upload-based
 *    staging), only by a name assertPackageName() accepts.
 *
 * It cannot reboot, install, or change any other configuration. A download
 * installs on the next reboot, which is the point, but rebooting is
 * upgrade-ssh.ts's job.
 *
 * Keep this file small enough to review by reading it.
 */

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
  updateStatus: "/system package update print",
  channelLongTerm: "/system package update set channel=long-term",
  channelStable: "/system package update set channel=stable",
  checkForUpdates: "/system package update check-for-updates",
  /** Waits until the download finishes (or fails), printing progress. */
  download: "/system package update download",
  /** Removes a finished download too (tested on a spare OmniTIK, Dec 2026). */
  cancel: "/system package update cancel",
} as const;

export type StagingCommand = keyof typeof STAGING_COMMANDS;

const ALLOWED_COMMANDS = new Set<string>(Object.values(STAGING_COMMANDS));

/**
 * The main RouterOS package, nothing else: routeros-<arch>-6.x.npk (RouterOS 6,
 * architecture first) or routeros-7.x-<arch>.npk (RouterOS 7, version first).
 */
export const PACKAGE_NAME =
  /^routeros-(?:(mipsbe|mmips|smips|arm|arm64|tile|ppc|x86)-(6\.\d+(?:\.\d+)?)|(7\.\d+(?:\.\d+)?)-(mipsbe|mmips|smips|arm|arm64|tile|ppc|x86))\.npk$/;

/** <name>-<version>-<arch>.npk, a separate package (gps, tr069-client; on v7 also wireless…). */
export const EXTRA_PACKAGE_NAME =
  /^([a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*)-([67]\.\d+(?:\.\d+)?)-(mipsbe|mmips|smips|arm|arm64|tile|ppc|x86)\.npk$/;

/** Throws unless `name` is a plain RouterOS package file name, safe to delete. */
export function assertPackageName(name: string): void {
  const known = PACKAGE_NAME.test(name) || EXTRA_PACKAGE_NAME.test(name);
  if (!known || name.includes(".auto.") || name.includes("/")) {
    throw new Error(`Refusing to touch a file that isn't a plain RouterOS package: ${name}`);
  }
}

/** Whether `name` is a package file remove() would delete. */
export function isPackageFile(name: string): boolean {
  try {
    assertPackageName(name);
    return true;
  } catch {
    return false;
  }
}

export interface StagingSession {
  run(command: StagingCommand, timeoutSec: number): Promise<string>;
  listRoot(timeoutSec: number): Promise<RemoteFile[]>;
  remove(name: string, timeoutSec: number): Promise<void>;
  close(): void;
}

export async function openStagingSession(
  host: string,
  login: SshLogin,
  connectTimeoutSec: number,
  /** Tests only: the fake RouterOS listens elsewhere. */
  port = 22,
  /**
   * The address whose recorded host key it must present, when `host` is where a (DHCP) device
   * moved to (the upgrade runner finds those); default `host`.
   */
  keyOf: string = host,
): Promise<StagingSession> {
  const conn = await connect(host, login, connectTimeoutSec, port, { policy: "require", keyOf });
  return {
    run: (key, timeoutSec) => {
      const command = STAGING_COMMANDS[key];
      if (!ALLOWED_COMMANDS.has(command)) throw new Error(`Refusing to send ${command}`);
      return exec(conn, command, timeoutSec);
    },

    listRoot: (timeoutSec) => listRoot(conn, timeoutSec),

    remove: (name, timeoutSec) => {
      assertPackageName(name);
      return withTimeout(`deleting ${name} on ${host}`, timeoutSec, async () => {
        const sftp = await conn.sftp();
        await new Promise<void>((ok, fail) =>
          sftp.unlink(`/${name}`, (err) => (err ? fail(err) : ok())),
        );
      });
    },

    close: () => conn.client.end(),
  };
}
