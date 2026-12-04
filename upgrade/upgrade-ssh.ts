/**
 * Device access for the upgrade runner (run-upgrade.ts; see the runbook in
 * upgrade/README.md). This is the only module in the repo that can reboot a
 * device.
 *
 * What it can send is the fixed list in UPGRADE_COMMANDS, by key:
 * - prints, for the before/after checks, and neighbour prints on nearby
 *   devices, to find one whose DHCP address changed;
 * - the compromise audit's prints of users, the log and device-mode, so the
 *   log is kept (a reboot clears it) and a device showing signs of
 *   compromise isn't rebooted;
 * - `/ping` 1.1.1.1 and 8.8.8.8, three packets each, for the internet check;
 * - `/export terse hide-sensitive`, a config copy kept locally;
 * - `/system backup save` under one fixed name, only when asked for
 *   (--binary-backup), downloaded over SFTP by that same fixed name;
 * - `/system reboot`. If RouterOS asks "Reboot, yes? [y/N]", it answers y.
 *
 * Nothing read from the network or the command line is ever put into a
 * command. Keep this file small enough to review by reading it.
 */

import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";

import type { SshLogin } from "../lib/routeros/readonly-ssh.ts";
import {
  type RemoteFile,
  connect,
  exec,
  listRoot,
  withTimeout,
} from "../lib/routeros/ssh-common.ts";

export const BACKUP_NAME = "pre-fleet-upgrade";

export const UPGRADE_COMMANDS = {
  identity: "/system identity print",
  resource: "/system resource print",
  packages: "/system package print terse",
  /** Whether RouterOS's own updater has a release downloaded (see pending-update.ts). */
  updateStatus: "/system package update print",
  interfaces: "/interface print terse",
  ospfNeighbors: "/routing ospf neighbor print terse",
  /** `stats`: plain `print terse` leaves out uptime. Records wrap over several lines. */
  wirelessRegistrations: "/interface wireless registration-table print stats terse",
  /**
   * Discovery neighbours (MNDP/CDP/LLDP). Sent to a device's neighbours, to find
   * it again when it comes back from a reboot at a different (DHCP) address.
   */
  neighbors: "/ip neighbor print terse",
  /** Whether its management address is dynamic (DHCP), so could move on a reboot. */
  addresses: "/ip address print terse",
  /** Internet check, from the device (or the node's router): three packets, changes nothing. */
  pingCloudflare: "/ping 1.1.1.1 count=3",
  pingGoogle: "/ping 8.8.8.8 count=3",
  exportV6: "/export terse hide-sensitive",
  /** The compromise audit's critical checks (audit/audit-ssh.ts sends the same three prints). */
  users: "/user print terse",
  log: "/log print without-paging",
  /** RouterOS 7 only; v6 answers with an error, which is fine. */
  deviceMode: "/system device-mode print",
  backup: `/system backup save name=${BACKUP_NAME} dont-encrypt=yes`,
  reboot: "/system reboot",
} as const;

export type UpgradeCommand = keyof typeof UPGRADE_COMMANDS;

const ALLOWED = new Set<string>(Object.values(UPGRADE_COMMANDS));

export interface UpgradeSession {
  run(command: Exclude<UpgradeCommand, "reboot">, timeoutSec: number): Promise<string>;
  /**
   * Sends /system reboot. Resolves when the channel closes; may reject when the
   * device goes away mid-command. The caller decides from the uptime whether it rebooted.
   */
  reboot(timeoutSec: number): Promise<void>;
  listRoot(timeoutSec: number): Promise<RemoteFile[]>;
  /** Downloads `${BACKUP_NAME}.backup` to `localPath`. */
  downloadBackup(localPath: string, timeoutSec: number): Promise<void>;
  close(): void;
}

export async function openUpgradeSession(
  host: string,
  login: SshLogin,
  connectTimeoutSec: number,
  /** Tests only. */
  port = 22,
  /** The address whose recorded host key it must present (a device that moved); default `host`. */
  keyOf: string = host,
): Promise<UpgradeSession> {
  const conn = await connect(host, login, connectTimeoutSec, port, { policy: "require", keyOf });
  const send = (key: UpgradeCommand, timeoutSec: number, answer?: Parameters<typeof exec>[3]) => {
    const command = UPGRADE_COMMANDS[key];
    if (!ALLOWED.has(command)) throw new Error(`Refusing to send ${command}`);
    return exec(conn, command, timeoutSec, answer);
  };
  return {
    run: (key, timeoutSec) => send(key, timeoutSec),

    reboot: async (timeoutSec) => {
      await send("reboot", timeoutSec, { prompt: /\[y\/N\]/i, reply: "y\r\n" });
    },

    listRoot: (timeoutSec) => listRoot(conn, timeoutSec),

    downloadBackup: (localPath, timeoutSec) =>
      withTimeout(`downloading the backup from ${host}`, timeoutSec, async (signal) => {
        const sftp = await conn.sftp();
        await pipeline(
          sftp.createReadStream(`/${BACKUP_NAME}.backup`),
          createWriteStream(localPath),
          {
            signal,
          },
        );
      }),

    close: () => conn.client.end(),
  };
}
