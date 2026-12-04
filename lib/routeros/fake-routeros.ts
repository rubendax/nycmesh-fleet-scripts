/**
 * Tests only: a fake RouterOS 6 device over real SSH and SFTP (ssh2's server),
 * for exercising the tools end to end. It records every command
 * and file operation, and can simulate a reboot that installs a staged
 * package.
 */

import type { AddressInfo } from "node:net";

import { type Connection, type SFTPWrapper, Server, type ServerChannel, utils } from "ssh2";

const { OPEN_MODE, STATUS_CODE } = utils.sftp;

export interface FakeOptions {
  identity?: string;
  version?: string;
  arch?: string;
  password?: string;
  /** A different host key (newTestHostKey()); default: the one key every fake shares. */
  hostKey?: string;
}

/**
 * One host key for every fake. ssh2 now and then generates an ed25519 key it
 * then can't parse ("Malformed OpenSSH private key"), so keep trying until one parses.
 */
let cachedHostKey: string | null = null;
function testHostKey(): string {
  cachedHostKey ??= newTestHostKey();
  return cachedHostKey;
}

/** A fresh ed25519 host key, e.g. for a fake that isn't the device the survey saw. */
export function newTestHostKey(): string {
  for (let attempt = 0; attempt < 20; attempt++) {
    const key = utils.generateKeyPairSync("ed25519").private;
    if (!(utils.parseKey(key) instanceof Error)) return key;
  }
  throw new Error("couldn't generate a test host key");
}

/** The public key blob of a host key (default: the shared one), as SSH presents it. */
export function testHostPublicKey(privateKey: string = testHostKey()): Buffer {
  const parsed = utils.parseKey(privateKey);
  if (parsed instanceof Error) throw parsed;
  return (Array.isArray(parsed) ? parsed[0] : parsed).getPublicSSH();
}

export class FakeRouterOs {
  identity: string;
  version: string;
  arch: string;
  password: string;
  bootedAt = Date.now() - 7 * 24 * 3600 * 1000;
  commands: string[] = [];
  /** Login attempts that reached it (a refused host key means none: the password was never sent). */
  authAttempts = 0;
  sftpOps: string[] = [];
  files = new Map<string, Buffer>([["/skins", Buffer.alloc(0)]]);
  dirs = new Set(["/skins"]);
  freeHdd = "14.0MiB";
  freeMemory = "90.0MiB";
  packages =
    " 0   name=routeros-mipsbe version=6.49.18\n 1   name=system version=6.49.18\n 2 X name=ipv6 version=6.49.18\n";
  interfaces =
    " 0  R name=ether1 type=ether\n 1  R name=wlan1 type=wlan\n 2 DR name=wds1 type=wds\n 3 X  name=ether2 type=ether\n";
  ospfNeighbors =
    ' 0 instance=default router-id=10.69.0.1 address=10.70.0.1 interface=wlan1 state="Full" adjacency=3d4h\n';
  /** Registrations as `print terse` lines, without the index. */
  wirelessRegistrations = [
    'interface=wlan1 radio-name="nycmesh-1-sxt" mac-address=AA:00:00:00:00:01 ap=no wds=no bridge=yes uptime=2d1h',
    'interface=wlan1 radio-name="nycmesh-2-sxt" mac-address=AA:00:00:00:00:02 ap=no wds=no bridge=yes uptime=5h3m',
    'interface=wlan1 radio-name="nycmesh-3-sxt" mac-address=AA:00:00:00:00:03 ap=no wds=no bridge=yes uptime=1w2d',
    'interface=wlan1 radio-name="nycmesh-4-sxt" mac-address=AA:00:00:00:00:04 ap=no wds=no bridge=yes uptime=3h',
    'interface=wlan1 radio-name="nycmesh-5-sxt" mac-address=AA:00:00:00:00:05 ap=no wds=no bridge=yes uptime=20h',
    // A member's phone on an AP interface: no radio name, not bridging. Never waited for.
    "interface=wlan2 mac-address=60:30:D4:69:E5:12 ap=no wds=no bridge=no uptime=3h",
  ];
  /**
   * RouterOS's own updater (`/system package update`), as tested on real devices (Dec 2026):
   * a download isn't a file, is held in RAM, upgrades every installed package on the next
   * reboot, and `cancel` removes it.
   */
  updateChannel = "stable";
  /** What each channel offers. Default: 6.49.23 for a v6 device, 7.24.7 for v7. */
  updateOffers: Record<string, string> = {};
  /** The latest release a check for updates found (or a download fetched). */
  updateChecked: string | null = null;
  /** The release downloaded and waiting for the reboot. */
  updateDownloaded: string | null = null;
  /** A download that never finishes: the status says so. */
  downloadFails = false;
  private downloadStarted = false;
  /** RAM a download holds until the reboot (MiB). */
  downloadMiB = 12;
  /** Packages the updater leaves behind (disabled after the reboot): a lost package, for tests. */
  updaterDrops: string[] = [];
  /** `/ip neighbor print terse`, as lines without the index. */
  neighbors: string[] = [];
  /** `/ip address print terse`. Default: a static 10.69.0.<nn>/16, like a node router. */
  addresses: string | (() => string) = "";
  /** Whether pings to the internet get answers (once settled after a reboot). */
  internet: boolean | (() => boolean) = true;
  /** Extra replies, or overrides, by exact command. */
  replies: Record<string, string | (() => string)> = {};
  /** Bytes accepted before an upload fails ("disk full"). */
  breakUploadAfter: number | null = null;

  /** Reboot simulation. */
  rebootPrompt = false;
  rebootDownMs = 300;
  /** After coming back, how long OSPF and wireless take to return. */
  settleMs = 0;
  /** The reboot "fails" to install the package. */
  failInstall = false;
  /** Ignore /system reboot entirely. */
  ignoreReboot = false;
  /** Don't come back after a reboot. */
  stayDown = false;
  reboots = 0;
  private downUntil = 0;
  private clients = new Set<Connection>();

  server: Server;
  port = 0;

  constructor(options: FakeOptions = {}) {
    this.identity = options.identity ?? "nycmesh-227-omni";
    this.version = options.version ?? "6.49.18 (long-term)";
    this.arch = options.arch ?? "mipsbe";
    this.password = options.password ?? "pw";
    const hostKey = options.hostKey ?? testHostKey();
    this.server = new Server({ hostKeys: [hostKey] }, (client) => {
      client.on("error", () => {});
      if (this.isDown()) {
        client.end();
        return;
      }
      this.clients.add(client);
      client.on("close", () => this.clients.delete(client));
      client.on("authentication", (ctx) => {
        if (ctx.method === "password") this.authAttempts += 1;
        return ctx.method === "password" && ctx.password === this.password
          ? ctx.accept()
          : ctx.reject(["password"]);
      });
      client.on("ready", () => {
        client.on("session", (acceptSession) => {
          const session = acceptSession();
          session.on("exec", (accept, _reject, info) => this.exec(accept(), info.command));
          session.on("sftp", (accept) => this.sftp(accept()));
        });
      });
    });
  }

  listen(): Promise<void> {
    return new Promise((resolve) =>
      this.server.listen(0, "127.0.0.1", () => {
        this.port = (this.server.address() as AddressInfo).port;
        resolve();
      }),
    );
  }

  close(): void {
    for (const client of this.clients) client.end();
    this.server.close();
  }

  private isDown(): boolean {
    return this.stayDown ? this.downUntil > 0 : Date.now() < this.downUntil;
  }

  private settled(): boolean {
    return Date.now() >= this.bootedAt + this.settleMs;
  }

  private uptime(): string {
    let s = Math.max(0, Math.floor((Date.now() - this.bootedAt) / 1000));
    const w = Math.floor(s / 604800);
    s %= 604800;
    const d = Math.floor(s / 86400);
    s %= 86400;
    const h = Math.floor(s / 3600);
    s %= 3600;
    const m = Math.floor(s / 60);
    s %= 60;
    return `${w ? `${w}w` : ""}${d ? `${d}d` : ""}${h ? `${h}h` : ""}${m ? `${m}m` : ""}${s}s`;
  }

  private reboot(): void {
    this.reboots += 1;
    this.downUntil = Date.now() + this.rebootDownMs;
    for (const client of this.clients) client.end();
    setTimeout(() => {
      this.bootedAt = Date.now();
      const staged = [...this.files.keys()].find((p) => /^\/routeros-.*\.npk$/.test(p));
      // Separate packages (gps-6.49.23-arm.npk) staged next to it, by package name.
      const extras = new Map<string, string>();
      for (const p of this.files.keys()) {
        const m = /^\/([a-z][a-z0-9-]*?)-(\d+\.\d+(?:\.\d+)?)-[a-z0-9]+\.npk$/.exec(p);
        if (m) extras.set(m[1], p);
      }
      // RouterOS's own updater: its download wins over staged files (NN4462, Dec 2026), and
      // upgrades every installed package together.
      const downloaded = this.updateDownloaded;
      if (downloaded) {
        if (!this.failInstall) {
          const all = new Map<string, string>();
          for (const m of this.packages.matchAll(/name=(\S+)/g)) {
            if (!this.updaterDrops.includes(m[1])) all.set(m[1], "");
          }
          this.version = `${downloaded} (${this.updateChannel})`;
          this.packages = this.installed(downloaded, all);
        }
        this.updateDownloaded = null;
        this.updateChecked = null;
        if (staged) this.files.delete(staged);
        for (const p of extras.values()) this.files.delete(p);
      } else if (staged) {
        if (!this.failInstall) {
          const version = /-(\d+\.\d+(?:\.\d+)?)(?:-[a-z0-9]+)?\.npk$/.exec(staged)?.[1] as string;
          this.version = `${version} (stable)`;
          this.packages = this.installed(version, extras);
        }
        this.files.delete(staged);
        for (const p of extras.values()) this.files.delete(p);
      }
    }, this.rebootDownMs - 50);
  }

  /**
   * Package list after an upgrade to `version`: the bundled ones follow it;
   * a separate package does only if it was staged too, otherwise it's left on
   * its old version, disabled (what RouterOS does with a mismatched package).
   */
  private installed(version: string, extras: Map<string, string>): string {
    const bundled =
      /^(routeros-.*|system|wireless|dhcp|security|advanced-tools|hotspot|mpls|routing|ppp|ipv6)$/;
    return this.packages
      .split("\n")
      .map((line) => {
        const m = /^(\s*\d+)\s+([A-Z]*)\s*name=(\S+) version=(\S+)(.*)$/.exec(line);
        if (!m) return line;
        const [, index, flags, name, , rest] = m;
        if (bundled.test(name) || extras.has(name)) {
          return `${index} ${flags.padEnd(1)} name=${name} version=${version}${rest}`;
        }
        return `${index} X name=${name} version=${m[4]}${rest}`;
      })
      .join("\n");
  }

  private offer(): string {
    return (
      this.updateOffers[this.updateChannel] ??
      (this.version.startsWith("6.") ? "6.49.23" : "7.24.7")
    );
  }

  private setChannel(channel: string): string {
    this.updateChannel = channel;
    this.updateChecked = null;
    this.downloadStarted = false;
    return "";
  }

  private updatePrint(): string {
    const installed = this.version.split(" ")[0];
    const latest = this.updateDownloaded ?? this.updateChecked;
    const status = this.updateDownloaded
      ? "Downloaded, please reboot router to upgrade it"
      : this.downloadFails && this.downloadStarted
        ? "Downloading... (12%)"
        : latest && latest !== installed
          ? "New version is available"
          : latest
            ? "System is already up to date"
            : "";
    return [
      `channel: ${this.updateChannel}`,
      `installed-version: ${installed}`,
      ...(latest ? [`latest-version: ${latest}`] : []),
      ...(status ? [`status: ${status}`] : []),
      "",
    ].join("\n");
  }

  private freeMemoryNow(): string {
    const base = Number.parseFloat(this.freeMemory);
    return `${(base - (this.updateDownloaded ? this.downloadMiB : 0)).toFixed(1)}MiB`;
  }

  /** RouterOS `/ping` output, answered or not. */
  private ping(target: string): string {
    const up =
      this.settled() && (typeof this.internet === "function" ? this.internet() : this.internet);
    return up
      ? `  SEQ HOST                                     SIZE TTL TIME  STATUS\n    0 ${target}                                     56  58 4ms\n    sent=3 received=3 packet-loss=0% min-rtt=3ms avg-rtt=4ms max-rtt=5ms\n`
      : `  SEQ HOST                                     SIZE TTL TIME  STATUS\n    0 ${target}                                               timeout\n    sent=3 received=0 packet-loss=100%\n`;
  }

  private exec(stream: ServerChannel, command: string) {
    this.commands.push(command);
    const finish = (text: string) => {
      stream.write(text);
      stream.exit(0);
      stream.end();
    };
    if (command === "/system reboot") {
      if (this.ignoreReboot) return finish("");
      if (this.rebootPrompt) {
        stream.write("Reboot, yes? [y/N]: ");
        stream.on("data", (data: Buffer) => {
          if (data.toString().trim().toLowerCase() === "y") {
            finish("\nsystem will reboot shortly\n");
            this.reboot();
          } else finish("\naction cancelled\n");
        });
        return;
      }
      finish("system will reboot shortly\n");
      this.reboot();
      return;
    }
    const builtIn: Record<string, () => string> = {
      "/system identity print": () => `  name: ${this.identity}\n`,
      "/system resource print": () =>
        [
          `uptime: ${this.uptime()}`,
          `version: ${this.version}`,
          `free-memory: ${this.freeMemoryNow()}`,
          `free-hdd-space: ${this.freeHdd}`,
          `architecture-name: ${this.arch}`,
          "board-name: OmniTIK 5 PoE ac",
          "",
        ].join("\n"),
      "/system package print terse": () => this.packages,
      "/system package update print": () => this.updatePrint(),
      "/system package update set channel=long-term": () => this.setChannel("long-term"),
      "/system package update set channel=stable": () => this.setChannel("stable"),
      "/system package update check-for-updates": () => {
        this.updateChecked = this.offer();
        return this.updatePrint();
      },
      "/system package update download": () => {
        this.updateChecked = this.offer();
        this.downloadStarted = true;
        if (!this.downloadFails && this.updateChecked) this.updateDownloaded = this.updateChecked;
        return this.updatePrint();
      },
      "/system package update cancel": () => {
        this.updateDownloaded = null;
        this.downloadStarted = false;
        return "";
      },
      "/interface print terse": () => this.interfaces,
      "/routing ospf neighbor print terse": () => (this.settled() ? this.ospfNeighbors : ""),
      "/interface wireless registration-table print stats terse": () =>
        this.settled()
          ? this.wirelessRegistrations.map((line, i) => ` ${i} ${line}\n`).join("")
          : "",
      "/ping 1.1.1.1 count=3": () => this.ping("1.1.1.1"),
      "/ping 8.8.8.8 count=3": () => this.ping("8.8.8.8"),
      "/ip address print terse": () =>
        (typeof this.addresses === "function" ? this.addresses() : this.addresses) ||
        ` 0   address=10.69.0.${/(\d+)/.exec(this.identity)?.[1] ?? 1}/16 network=10.69.0.0 interface=ether1\n`,
      "/ip neighbor print terse": () => this.neighbors.map((line, i) => ` ${i} ${line}\n`).join(""),
      "/user print terse": () => ' 0   name=admin group=full address="" \n',
      "/log print without-paging": () =>
        " 03:00:01 system,info,account user admin logged in from 10.70.0.1 via ssh\n",
      "/export terse hide-sensitive": () =>
        `# fake export of ${this.identity}\n/system identity set name=${this.identity}\n`,
      "/system backup save name=pre-fleet-upgrade dont-encrypt=yes": () => {
        this.files.set("/pre-fleet-upgrade.backup", Buffer.from("backup"));
        return "Configuration backup saved\n";
      },
    };
    const reply = this.replies[command] ?? builtIn[command];
    finish(
      reply === undefined ? "bad command name\n" : typeof reply === "function" ? reply() : reply,
    );
  }

  private sftp(sftp: SFTPWrapper) {
    const handles = new Map<string, { path: string; dirDone?: boolean; written?: number }>();
    let nextHandle = 0;
    const newHandle = (state: { path: string; written?: number }) => {
      const id = String(nextHandle++);
      handles.set(id, state);
      return Buffer.from(id);
    };
    const attrs = (p: string) => ({
      mode: this.dirs.has(p) ? 0o040755 : 0o100644,
      size: this.files.get(p)?.length ?? 0,
      uid: 0,
      gid: 0,
      atime: 0,
      mtime: 0,
    });
    sftp.on("OPENDIR", (id, p) => {
      this.sftpOps.push(`opendir ${p}`);
      sftp.handle(id, newHandle({ path: p }));
    });
    sftp.on("READDIR", (id, handle) => {
      const state = handles.get(handle.toString()) as { path: string; dirDone?: boolean };
      if (state.dirDone) return sftp.status(id, STATUS_CODE.EOF);
      state.dirDone = true;
      sftp.name(
        id,
        [...this.files.keys()].map((p) => ({
          filename: p.slice(1),
          longname: p.slice(1),
          attrs: attrs(p),
        })),
      );
    });
    sftp.on("OPEN", (id, p, flags) => {
      this.sftpOps.push(`open ${p} ${flags & OPEN_MODE.WRITE ? "w" : "r"}`);
      if (flags & OPEN_MODE.WRITE) this.files.set(p, Buffer.alloc(0));
      else if (!this.files.has(p)) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE);
      sftp.handle(id, newHandle({ path: p, written: 0 }));
    });
    sftp.on("WRITE", (id, handle, offset, data) => {
      const state = handles.get(handle.toString()) as { path: string; written: number };
      if (this.breakUploadAfter !== null && state.written + data.length > this.breakUploadAfter) {
        return sftp.status(id, STATUS_CODE.FAILURE, "disk full");
      }
      const current = this.files.get(state.path) as Buffer;
      const next = Buffer.alloc(Math.max(current.length, offset + data.length));
      current.copy(next);
      data.copy(next, offset);
      this.files.set(state.path, next);
      state.written += data.length;
      sftp.status(id, STATUS_CODE.OK);
    });
    sftp.on("READ", (id, handle, offset, length) => {
      const data = this.files.get(handles.get(handle.toString())?.path ?? "") ?? Buffer.alloc(0);
      if (offset >= data.length) return sftp.status(id, STATUS_CODE.EOF);
      sftp.data(id, data.subarray(offset, offset + length));
    });
    sftp.on("FSTAT", (id, handle) =>
      sftp.attrs(id, attrs(handles.get(handle.toString())?.path ?? "")),
    );
    const stat = (id: number, p: string) =>
      this.files.has(p) ? sftp.attrs(id, attrs(p)) : sftp.status(id, STATUS_CODE.NO_SUCH_FILE);
    sftp.on("STAT", stat);
    sftp.on("LSTAT", stat);
    sftp.on("CLOSE", (id, handle) => {
      handles.delete(handle.toString());
      sftp.status(id, STATUS_CODE.OK);
    });
    sftp.on("REMOVE", (id, p) => {
      this.sftpOps.push(`remove ${p}`);
      this.files.delete(p);
      sftp.status(id, STATUS_CODE.OK);
    });
  }
}
