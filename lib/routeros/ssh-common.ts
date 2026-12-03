/**
 * SSH plumbing shared by every tool's device module (the *-ssh.ts files:
 * staging, upgrade, check, audit, firewall, bridge-filter, graphing). Nothing
 * here decides *what* is sent: each of those modules has its own fixed command
 * list and checks it before calling exec() here.
 *
 * Every connection checks the device's host key against the ones the survey
 * recorded (known-hosts.ts) before logging in: by default a device with no
 * recorded key, or a different one, is refused and never sees the password.
 */

import { createConnection } from "node:net";

import { Client, type ClientChannel, type SFTPWrapper } from "ssh2";

import { type HostKeyCheck, hostVerifier } from "./known-hosts.ts";
import { SSH_ALGORITHMS, type SshLogin } from "./readonly-ssh.ts";

export interface Connection {
  client: Client;
  host: string;
  sftp(): Promise<SFTPWrapper>;
}

export function connect(
  host: string,
  login: SshLogin,
  connectTimeoutSec: number,
  port = 22,
  /** Default: require the key the survey recorded for `host`. */
  hostKey: HostKeyCheck = { policy: "require" },
): Promise<Connection> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    const verifier = hostVerifier(host, hostKey);
    let settled = false;
    let sftp: Promise<SFTPWrapper> | null = null;

    client.on("ready", () => {
      settled = true;
      resolve({
        client,
        host,
        sftp: () => {
          sftp ??= new Promise((ok, fail) =>
            client.sftp((err, wrapper) =>
              err ? fail(new Error(`SFTP on ${host} failed: ${err.message}`)) : ok(wrapper),
            ),
          );
          return sftp;
        },
      });
    });
    client.on("error", (err) => {
      if (!settled) {
        settled = true;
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
    // A device mid-reboot can drop the connection before the handshake finishes.
    client.on("close", () => {
      if (!settled) {
        settled = true;
        reject(new Error(`SSH connection to ${host} closed before it was ready`));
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

/**
 * Run one command over SSH exec (no shell, no pty) and return its output.
 * `answer`, if given, is sent once when the output matches its prompt
 * (RouterOS's "[y/N]" confirmations).
 */
export function exec(
  conn: Connection,
  command: string,
  timeoutSec: number,
  answer?: { prompt: RegExp; reply: string },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: string[] = [];
    let channel: ClientChannel | null = null;
    let answered = false;
    const timer = setTimeout(() => {
      channel?.close();
      reject(new Error(`"${command}" on ${conn.host} timed out after ${timeoutSec}s`));
    }, timeoutSec * 1000);

    conn.client.exec(command, (err, ch) => {
      if (err) {
        clearTimeout(timer);
        reject(new Error(`"${command}" on ${conn.host} failed: ${err.message}`));
        return;
      }
      channel = ch;
      const onData = (data: Buffer) => {
        chunks.push(data.toString("utf-8"));
        if (answer && !answered && answer.prompt.test(chunks.join(""))) {
          answered = true;
          ch.write(answer.reply);
        }
      };
      ch.on("data", onData);
      ch.stderr.on("data", onData);
      ch.on("close", () => {
        clearTimeout(timer);
        resolve(chunks.join("").replace(/\r\n?/g, "\n"));
      });
    });
  });
}

export async function withTimeout<T>(
  what: string,
  timeoutSec: number,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`${what} timed out after ${timeoutSec}s`));
    }, timeoutSec * 1000);
  });
  try {
    return await Promise.race([task(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export interface RemoteFile {
  name: string;
  size: number;
  isDirectory: boolean;
}

/** The files in RouterOS's root directory, over SFTP. */
export async function listRoot(conn: Connection, timeoutSec: number): Promise<RemoteFile[]> {
  return withTimeout(`listing files on ${conn.host}`, timeoutSec, async () => {
    const wrapper = await conn.sftp();
    const entries = await new Promise<
      { filename: string; attrs: { size?: number; mode?: number } }[]
    >((ok, fail) => wrapper.readdir("/", (err, list) => (err ? fail(err) : ok(list))));
    return entries.map((entry) => ({
      name: entry.filename,
      size: entry.attrs.size ?? 0,
      // S_IFDIR
      isDirectory: ((entry.attrs.mode ?? 0) & 0o170000) === 0o040000,
    }));
  });
}

/**
 * The SSH server's identification line (e.g. "SSH-2.0-ROSSSH"), read before any login, so a
 * tool can decline to send the fleet password to something that isn't RouterOS. Never sends
 * credentials: it closes after the first line.
 */
export function sshBanner(host: string, timeoutSec: number, port = 22): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port });
    let buffer = "";
    const done = (error: Error | null, line?: string) => {
      socket.destroy();
      if (error) reject(error);
      else resolve(line ?? "");
    };
    socket.setTimeout(timeoutSec * 1000, () =>
      done(new Error(`no SSH banner from ${host} within ${timeoutSec}s`)),
    );
    socket.on("error", (error) => done(new Error(`SSH to ${host}: ${error.message}`)));
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      const end = buffer.indexOf("\n");
      if (end >= 0) done(null, buffer.slice(0, end).trim());
      else if (buffer.length > 255) done(null, buffer.slice(0, 255).trim());
    });
    socket.on("end", () => done(null, buffer.trim()));
  });
}

/** RouterOS's SSH server identifies as ROSSSH. */
export const isRouterOsBanner = (banner: string) => /^SSH-2\.0-ROSSSH\b/.test(banner);
