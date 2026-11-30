/**
 * Device access for the meshaddr accept-rule tool (pnpm fix:meshaddr-accept),
 * which prepares RouterOS 7 devices for their upgrade. It can send only the
 * fixed commands in FIREWALL_COMMANDS, by key:
 * - the standard read-only commands every fix holds (lib/routeros/fix-runner.ts
 *   HEALTH_COMMANDS: identity, resource, OSPF neighbours, a 3-packet ping to
 *   1.1.1.1 and to 8.8.8.8), which change nothing;
 * - the firewall and address-list exports, which change nothing;
 * - `addAccept`, only with --apply: adds one input rule accepting
 *   src-address-list=meshaddr, placed directly above the enabled
 *   `drop src-address-list=!meshaddr` input rule. An accept rule can't cut
 *   anyone off. In the find, `!disabled`, not `disabled=no`: RouterOS 7
 *   matches nothing with `disabled=no` (checked on NN677, 7.22.1), and the add
 *   then fails with "no such item" and changes nothing. The caller only sends
 *   it after checking that the !meshaddr drop is the only enabled input drop
 *   rule mentioning meshaddr, so the find picks exactly that rule.
 * - `removeAccept`, only to undo an add this run just made, when the checks
 *   after it fail: removes input accept rules carrying this tool's comment.
 *   The caller never adds when such a rule is already there, so the only one
 *   it can match is the one just added.
 *
 * Nothing read from the network or the command line is ever put into a
 * command. Keep this file small enough to review by reading it.
 */

import type { SshLogin } from "../../lib/routeros/readonly-ssh.ts";
import { connect, exec } from "../../lib/routeros/ssh-common.ts";

/** Marks the rule this tool adds, so a second run recognises it. */
export const ACCEPT_COMMENT = "accept meshaddr (added before the v7 upgrade)";

export const FIREWALL_COMMANDS = {
  identity: "/system identity print",
  identityExport: "/system identity export terse",
  resource: "/system resource print",
  /** Exports, not `print terse`: print leaves values with spaces unquoted. Static rules, in order. */
  filterExport: "/ip firewall filter export terse",
  addressListExport: "/ip firewall address-list export terse",
  ospfNeighbors: "/routing ospf neighbor print terse",
  ping: "/ping 1.1.1.1 count=3",
  pingFallback: "/ping 8.8.8.8 count=3",
  addAccept: `/ip firewall filter add chain=input action=accept src-address-list=meshaddr comment="${ACCEPT_COMMENT}" place-before=[find where chain=input action=drop src-address-list="!meshaddr" !disabled dynamic=no]`,
  removeAccept: `/ip firewall filter remove [find where chain=input action=accept src-address-list=meshaddr comment="${ACCEPT_COMMENT}"]`,
} as const;

export type FirewallCommand = keyof typeof FIREWALL_COMMANDS;

/** Every command that changes the device, and the one that undoes it (fix-contract.test.ts checks). */
export const UNDO = { addAccept: "removeAccept" } as const satisfies Partial<
  Record<FirewallCommand, FirewallCommand>
>;

export { FIREWALL_COMMANDS as COMMANDS };

const ALLOWED = new Set<string>(Object.values(FIREWALL_COMMANDS));

export interface FirewallSession {
  run(command: FirewallCommand, timeoutSec: number): Promise<string>;
  close(): void;
}

export async function openFirewallSession(
  host: string,
  login: SshLogin,
  connectTimeoutSec: number,
  /** Tests only. */
  port = 22,
): Promise<FirewallSession> {
  const conn = await connect(host, login, connectTimeoutSec, port);
  return {
    run: (key, timeoutSec) => {
      const command = FIREWALL_COMMANDS[key];
      if (!ALLOWED.has(command)) throw new Error(`Refusing to send ${command}`);
      return exec(conn, command, timeoutSec);
    },
    close: () => conn.client.end(),
  };
}
