/**
 * Device access for the after-upgrade check (pnpm check:fleet-upgrade). It
 * can send only the fixed commands in CHECK_COMMANDS, by key: prints, and a
 * ping from the device (three packets each to two public addresses), which
 * changes nothing. Keep this file small enough to review by reading it.
 */

import type { SshLogin } from "../lib/routeros/readonly-ssh.ts";
import { connect, exec } from "../lib/routeros/ssh-common.ts";

export const CHECK_COMMANDS = {
  identity: "/system identity print",
  resource: "/system resource print",
  defaultRoute: "/ip route print terse where dst-address=0.0.0.0/0",
  pingCloudflare: "/ping 1.1.1.1 count=3",
  pingGoogle: "/ping 8.8.8.8 count=3",
} as const;

export type CheckCommand = keyof typeof CHECK_COMMANDS;

const ALLOWED = new Set<string>(Object.values(CHECK_COMMANDS));

export interface CheckSession {
  run(command: CheckCommand, timeoutSec: number): Promise<string>;
  close(): void;
}

export async function openCheckSession(
  host: string,
  login: SshLogin,
  connectTimeoutSec: number,
  /** Tests only. */
  port = 22,
  /** The address whose recorded host key it must present (a device that moved); default `host`. */
  keyOf: string = host,
): Promise<CheckSession> {
  const conn = await connect(host, login, connectTimeoutSec, port, { policy: "require", keyOf });
  return {
    run: (key, timeoutSec) => {
      const command = CHECK_COMMANDS[key];
      if (!ALLOWED.has(command)) throw new Error(`Refusing to send ${command}`);
      return exec(conn, command, timeoutSec);
    },
    close: () => conn.client.end(),
  };
}
