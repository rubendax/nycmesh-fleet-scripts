/**
 * Read-only RouterOS access for the fleet survey (and lib/lsdb.ts).
 *
 * Every device on the mesh shares one full-admin login, so "read-only" can't
 * come from RouterOS permissions. It comes from this module instead:
 *
 * 1. The only commands that can ever be sent are the fixed strings in
 *    READ_ONLY_COMMANDS. Callers pass a key, never a command string, and
 *    nothing read from the network or the command line is put into a command.
 * 2. assertReadOnly() checks the exact string again right before it is sent.
 * 3. Commands run through SSH `exec`: one command per channel, no shell, no
 *    terminal, nothing typed afterwards. There is no API fallback.
 *
 * None of the commands change anything: they are all `print` or `export`.
 * The exports never include passwords or keys (RouterOS 7 hides them unless
 * `show-sensitive` is given; RouterOS 6 needs `hide-sensitive`), and none of
 * them use `file=`, so nothing is written on the device.
 *
 * This file is the whole of the survey's device access; keep it small enough
 * to review by reading it.
 */

import { Client, type ClientChannel, type ConnectConfig } from "ssh2";

import { type HostKeyCheck, hostVerifier } from "./known-hosts.ts";

export const READ_ONLY_COMMANDS = {
  identity: "/system identity print",
  resource: "/system resource print",
  routerboard: "/system routerboard print",
  packages: "/system package print terse",
  interfaces: "/interface print terse",
  neighbors: "/ip neighbor print terse",
  /**
   * DHCP leases a device hands out: how the survey finds MikroTiks that take their management
   * address by DHCP and don't announce it by MNDP (omni switches, 60 GHz radios; Dec 2026).
   */
  dhcpLeases: "/ip dhcp-server lease print terse",
  /** RouterOS 7: passwords and keys are hidden unless show-sensitive is given. */
  exportV7: "/export terse",
  /** RouterOS 6: passwords and keys are shown unless hide-sensitive is given. */
  exportV6: "/export terse hide-sensitive",
  /** RouterOS 6 releases too old for `terse`. */
  exportV6Compact: "/export hide-sensitive",
  /** The OSPF LSDB (lib/lsdb.ts's router source), RouterOS 6 and 7 syntax. */
  ospfLsaV6: "/routing ospf lsa print detail",
  ospfLsaV7: "/routing/ospf/lsa/print detail",
} as const;

export type ReadOnlyCommand = keyof typeof READ_ONLY_COMMANDS;

const ALLOWED = new Set<string>(Object.values(READ_ONLY_COMMANDS));

/** Throws unless `command` is exactly one of the allowed strings. */
export function assertReadOnly(command: string): void {
  if (!ALLOWED.has(command)) {
    throw new Error(`Refusing to send a command that isn't on the read-only list: ${command}`);
  }
}

/**
 * Key exchange and cipher lists that work across the fleet:
 * the ones the old MikroTik API client used first (they work on most devices), then newer ones
 * for RouterOS 7 and strong-crypto, and older ones for early RouterOS 6.
 */
export const SSH_ALGORITHMS: ConnectConfig["algorithms"] = {
  kex: [
    "diffie-hellman-group14-sha256",
    "diffie-hellman-group14-sha1",
    "diffie-hellman-group-exchange-sha256",
    "diffie-hellman-group-exchange-sha1",
    "curve25519-sha256",
    "curve25519-sha256@libssh.org",
    "ecdh-sha2-nistp256",
    "ecdh-sha2-nistp384",
    "ecdh-sha2-nistp521",
    "diffie-hellman-group16-sha512",
    "diffie-hellman-group18-sha512",
    "diffie-hellman-group1-sha1",
  ],
  cipher: [
    "aes256-ctr",
    "aes192-ctr",
    "aes128-ctr",
    "aes256-gcm@openssh.com",
    "aes128-gcm@openssh.com",
    "chacha20-poly1305@openssh.com",
    "aes256-cbc",
    "aes128-cbc",
  ],
};

export interface SshLogin {
  username: string;
  password: string;
}

/** How long a closing session gets to disconnect cleanly before its socket is destroyed. */
const CLOSE_GRACE_MS = 2_000;

/** An open SSH connection that can only run the read-only commands. */
export interface ReadOnlySession {
  run(command: ReadOnlyCommand, timeoutSec: number): Promise<string>;
  close(): void;
}

export function openReadOnlySession(
  host: string,
  login: SshLogin,
  connectTimeoutSec: number,
  /**
   * Default: require the key the survey recorded for `host`, so credentials only go to
   * devices it has reached. Only the survey passes { policy: "learn" }, to record the key of
   * a device it reaches for the first time (known-hosts.ts). A changed key is refused either way.
   */
  hostKey: HostKeyCheck = { policy: "require" },
  /** Tests only. */
  port = 22,
): Promise<ReadOnlySession> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    const verifier = hostVerifier(host, hostKey);
    let settled = false;

    client.on("ready", () => {
      settled = true;
      resolve({
        run: (command, timeoutSec) => execOnce(client, host, command, timeoutSec),
        close: () => {
          client.end();
          // A device that stopped answering (e.g. a command timed out) may never
          // send its FIN. client.end() only half-closes, so the socket can sit in
          // FIN_WAIT_2 with its readable side open for good, keeping this process
          // alive after the survey has finished. Give the graceful disconnect a
          // moment, then force the socket shut.
          setTimeout(() => client.destroy(), CLOSE_GRACE_MS).unref();
        },
      });
    });
    client.on("error", (err) => {
      if (!settled) {
        settled = true;
        // A failed handshake can leave a half-open socket behind; release it.
        client.destroy();
        const refused = verifier.refused();
        reject(
          refused
            ? Object.assign(refused, {
                message: `SSH connection to ${host} refused: ${refused.message}`,
              })
            : new Error(`SSH connection to ${host} failed: ${err.message}`),
        );
      }
    });

    client.connect({
      host,
      port,
      username: login.username,
      password: login.password,
      readyTimeout: connectTimeoutSec * 1000,
      algorithms: SSH_ALGORITHMS,
      hostVerifier: verifier.verify,
    });
  });
}

function execOnce(
  client: Client,
  host: string,
  key: ReadOnlyCommand,
  timeoutSec: number,
): Promise<string> {
  const command = READ_ONLY_COMMANDS[key];
  assertReadOnly(command);

  return new Promise((resolve, reject) => {
    const chunks: string[] = [];
    let channel: ClientChannel | null = null;
    const timer = setTimeout(() => {
      channel?.close();
      reject(new Error(`"${command}" on ${host} timed out after ${timeoutSec}s`));
    }, timeoutSec * 1000);

    // No pty option: RouterOS runs the one command and closes the channel.
    client.exec(command, (err, ch) => {
      if (err) {
        clearTimeout(timer);
        reject(new Error(`"${command}" on ${host} failed: ${err.message}`));
        return;
      }
      channel = ch;
      ch.on("data", (data: Buffer) => chunks.push(data.toString("utf-8")));
      ch.stderr.on("data", (data: Buffer) => chunks.push(data.toString("utf-8")));
      ch.on("close", () => {
        clearTimeout(timer);
        resolve(chunks.join("").replace(/\r\n?/g, "\n"));
      });
    });
  });
}
