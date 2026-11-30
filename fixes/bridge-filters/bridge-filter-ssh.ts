/**
 * Device access for the bridge-filter tool (pnpm fix:bridge-filters). It can
 * send only the fixed commands in BRIDGE_FILTER_COMMANDS, by key:
 * - the standard read-only commands every fix holds (lib/routeros/fix-runner.ts
 *   HEALTH_COMMANDS: identity, resource, OSPF neighbours, a 3-packet ping to
 *   1.1.1.1 and to 8.8.8.8), which change nothing;
 * - an export of the bridge filters, which changes nothing;
 * - `enable*`, only with --apply: enables the standard isolation rule that is
 *   already there but disabled (`drop chain=forward in-bridge=mesh`,
 *   `in-bridge=wds`, or `in-interface=wlan2`). Nothing is added, removed or
 *   moved, so the rule keeps its place;
 * - `disable*`, only to undo an enable this run just made, when the checks
 *   after it fail.
 *
 * The finds match on chain, action and the one bridge or interface (quoted;
 * see FIND). The caller
 * only sends them after checking that every drop rule matching those has no
 * other matchers, so a find can only pick the standard rule. In the finds,
 * `disabled` and `!disabled`, not `disabled=no`: RouterOS 7 matches nothing
 * with `disabled=no` (see ../meshaddr-accept/firewall-ssh.ts).
 *
 * Nothing read from the network or the command line is ever put into a
 * command. Keep this file small enough to review by reading it.
 */

import type { SshLogin } from "../../lib/routeros/readonly-ssh.ts";
import { connect, exec } from "../../lib/routeros/ssh-common.ts";

// The bridge and interface names are quoted on purpose: unquoted (`in-bridge=mesh`), RouterOS
// doesn't take the name as a string and the find matches nothing, on 6.49.23 and on 7.18 (checked
// by hand on NN 206 and NN 592, 2026-11-11, after the first --apply on NN 206 changed nothing).
// Looking the bridge up (`in-bridge=[/interface find name=mesh]`) doesn't match either.
const FIND = {
  mesh: 'chain=forward and action=drop and in-bridge="mesh"',
  wds: 'chain=forward and action=drop and in-bridge="wds"',
  guest: 'chain=forward and action=drop and in-interface="wlan2"',
} as const;

export const BRIDGE_FILTER_COMMANDS = {
  identity: "/system identity print",
  identityExport: "/system identity export terse",
  resource: "/system resource print",
  /** Static rules, in order; values with spaces stay quoted. */
  filterExport: "/interface bridge filter export terse",
  ospfNeighbors: "/routing ospf neighbor print terse",
  ping: "/ping 1.1.1.1 count=3",
  pingFallback: "/ping 8.8.8.8 count=3",
  enableMesh: `/interface bridge filter enable [find where ${FIND.mesh} and disabled]`,
  enableWds: `/interface bridge filter enable [find where ${FIND.wds} and disabled]`,
  enableGuest: `/interface bridge filter enable [find where ${FIND.guest} and disabled]`,
  disableMesh: `/interface bridge filter disable [find where ${FIND.mesh} and !disabled]`,
  disableWds: `/interface bridge filter disable [find where ${FIND.wds} and !disabled]`,
  disableGuest: `/interface bridge filter disable [find where ${FIND.guest} and !disabled]`,
} as const;

export type BridgeFilterCommand = keyof typeof BRIDGE_FILTER_COMMANDS;

/** Every command that changes the device, and the one that undoes it (fix-contract.test.ts checks). */
export const UNDO = {
  enableMesh: "disableMesh",
  enableWds: "disableWds",
  enableGuest: "disableGuest",
} as const satisfies Partial<Record<BridgeFilterCommand, BridgeFilterCommand>>;

export { BRIDGE_FILTER_COMMANDS as COMMANDS };

const ALLOWED = new Set<string>(Object.values(BRIDGE_FILTER_COMMANDS));

export interface BridgeFilterSession {
  run(command: BridgeFilterCommand, timeoutSec: number): Promise<string>;
  close(): void;
}

export async function openBridgeFilterSession(
  host: string,
  login: SshLogin,
  connectTimeoutSec: number,
  /** Tests only. */
  port = 22,
): Promise<BridgeFilterSession> {
  const conn = await connect(host, login, connectTimeoutSec, port);
  return {
    run: (key, timeoutSec) => {
      const command = BRIDGE_FILTER_COMMANDS[key];
      if (!ALLOWED.has(command)) throw new Error(`Refusing to send ${command}`);
      return exec(conn, command, timeoutSec);
    },
    close: () => conn.client.end(),
  };
}
