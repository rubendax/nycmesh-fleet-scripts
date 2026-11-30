/**
 * Read-only device access for the compromise audit (steps 0 and 7 of
 * plans/fleet-upgrade-2026-09-cves.md). Every command is a print or an
 * export (which only prints); callers
 * pass a key, never a command string. Keep this file small enough to review
 * by reading it.
 */

import type { SshLogin } from "../fleet-survey/readonly-ssh.ts";
import { connect, exec } from "./ssh-common.ts";

export const AUDIT_COMMANDS = {
  identity: "/system identity print",
  resource: "/system resource print",
  users: "/user print terse",
  log: "/log print without-paging",
  /** Exports, not `print terse`: print leaves values with spaces unquoted. */
  scheduler: "/system scheduler export",
  scripts: "/system script export",
  /** RouterOS 7 only; v6 answers with an error, which is fine. */
  deviceMode: "/system device-mode print",
  services: "/ip service print terse",
  bandwidthServer: "/tool bandwidth-server print",
} as const;

export type AuditCommand = keyof typeof AUDIT_COMMANDS;

const ALLOWED = new Set<string>(Object.values(AUDIT_COMMANDS));

export interface AuditSession {
  run(command: AuditCommand, timeoutSec: number): Promise<string>;
  close(): void;
}

export async function openAuditSession(
  host: string,
  login: SshLogin,
  connectTimeoutSec: number,
  /** Tests only. */
  port = 22,
): Promise<AuditSession> {
  const conn = await connect(host, login, connectTimeoutSec, port);
  return {
    run: (key, timeoutSec) => {
      const command = AUDIT_COMMANDS[key];
      if (!ALLOWED.has(command)) throw new Error(`Refusing to send ${command}`);
      return exec(conn, command, timeoutSec);
    },
    close: () => conn.client.end(),
  };
}
