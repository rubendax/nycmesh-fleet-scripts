/**
 * Device access for the graphing tool (pnpm fix:graphing). It can send only
 * the fixed commands in GRAPHING_COMMANDS, by key:
 * - the standard read-only commands every fix holds (lib/routeros/fix-runner.ts
 *   HEALTH_COMMANDS: identity, resource, OSPF neighbours, a 3-packet ping to
 *   1.1.1.1 and to 8.8.8.8), which change nothing;
 * - exports of /tool graphing interface and resource, which change nothing;
 * - `add*`, only with --apply: the same bare `add` the standard templates in
 *   nycmesh-configs use (graph every interface / CPU, memory and disk, from
 *   any address, stored on disk). Only sent when the menu has no entry at all;
 * - `remove*`, only to undo an add this run just made, when the checks after
 *   it fail. The add only happens on a menu with no entries at all, so
 *   `[find]` there picks just the entry this run added (no find matchers,
 *   so none of the quoting traps in ../bridge-filters/bridge-filter-ssh.ts).
 *
 * Nothing read from the network or the command line is ever put into a
 * command. Keep this file small enough to review by reading it.
 */

import type { SshLogin } from "../../lib/routeros/readonly-ssh.ts";
import { connect, exec } from "../../lib/routeros/ssh-common.ts";

export const GRAPHING_COMMANDS = {
  identity: "/system identity print",
  /** Exact identity: some RouterOS 7 releases (7.24.4) print it in a form parseKeyValuePrint misreads. */
  identityExport: "/system identity export terse",
  resource: "/system resource print",
  interfaceExport: "/tool graphing interface export terse",
  resourceExport: "/tool graphing resource export terse",
  ospfNeighbors: "/routing ospf neighbor print terse",
  ping: "/ping 1.1.1.1 count=3",
  pingFallback: "/ping 8.8.8.8 count=3",
  addInterface: "/tool graphing interface add",
  addResource: "/tool graphing resource add",
  removeInterface: "/tool graphing interface remove [find]",
  removeResource: "/tool graphing resource remove [find]",
} as const;

export type GraphingCommand = keyof typeof GRAPHING_COMMANDS;

/** Every command that changes the device, and the one that undoes it (fix-contract.test.ts checks). */
export const UNDO = {
  addInterface: "removeInterface",
  addResource: "removeResource",
} as const satisfies Partial<Record<GraphingCommand, GraphingCommand>>;

export { GRAPHING_COMMANDS as COMMANDS };

const ALLOWED = new Set<string>(Object.values(GRAPHING_COMMANDS));

export interface GraphingSession {
  run(command: GraphingCommand, timeoutSec: number): Promise<string>;
  close(): void;
}

export async function openGraphingSession(
  host: string,
  login: SshLogin,
  connectTimeoutSec: number,
  /** Tests only. */
  port = 22,
): Promise<GraphingSession> {
  const conn = await connect(host, login, connectTimeoutSec, port);
  return {
    run: (key, timeoutSec) => {
      const command = GRAPHING_COMMANDS[key];
      if (!ALLOWED.has(command)) throw new Error(`Refusing to send ${command}`);
      return exec(conn, command, timeoutSec);
    },
    close: () => conn.client.end(),
  };
}
