# NYC Mesh fleet scripts

Tools for surveying NYC Mesh's MikroTik fleet and changing it safely over SSH: RouterOS upgrades, and a few
fleet-wide config fixes.

- **Read-only by default.** Nothing on a device changes unless you pass an explicit flag.
- **Fixed commands.** Each tool can send only a fixed list of commands, all in one file
  ([Device access](#device-access)).
- **Host keys checked.** Credentials go only to devices whose host key the survey recorded
  ([SSH host keys](#ssh-host-keys)).
- **Recorded changes.** Runs that change devices write what they did to `data/`.

| Folder | What it does | Changes devices? |
|---|---|---|
| [`survey/`](survey/README.md) | Inventories every reachable MikroTik and records SSH host keys for other tools | No |
| [`upgrade/`](upgrade/README.md) | Upgrades RouterOS in planned waves | Only with `--reboot` |
| [`audit/`](audit/README.md) | Looks for signs of compromise | No |
| [`fixes/`](fixes/README.md) | Fixes one config problem each | Only with `--apply` |
| `doctor/` | Checks this machine's setup | No |
| `lib/` | Shared code. `lib/routeros/` is the only code that opens SSH connections | — |

## Setup

You need Node 22.6 or later, pnpm, and a machine on the mesh. Run every command from the repo root. Every tool
takes `--help`.

Install the dependencies:

```bash
pnpm install
```

Create `.env` (git-ignored). Settings that are commented out are optional or have defaults:

```bash
MIKROTIK_SSH_USER=
MIKROTIK_SSH_PASSWORD=
FLEET_MGMT_NN=               # the NN where YOUR machine joins the mesh (needed for upgrades)
MESHDB_API_TOKEN=            # read-only; skip with --no-meshdb

# MESHDB_BASE_URL=https://db.nycmesh.net
# UISP_BASE_URL=  UISP_API_TOKEN=           planner only; skip with --no-uisp
# LSDB_SOURCES=api,router                   where the OSPF LSDB comes from, in order
# OSPF_API_PREFIX=https://api.andrew.mesh.nycmesh.net/api/v1/ospf/
# OSPF_LSDB_ROUTERS=10.69.X.Y               fallback: a router near you, never a supernode
# FLEET_DATA_DIR=data/                      where results go
# FLEET_OXIDIZED_BACKUPS=../oxidized-backups
# FLEET_UPGRADE_VERSIONS=upgrade/versions.json
# FLEET_UPGRADE_PLANNER=upgrade/planner.json
# FLEET_KNOWN_HOSTS=data/known-hosts.json   per person; don't copy someone else's
```

Check the setup (changes nothing):

```bash
pnpm check:setup
```

Survey the fleet, so the tools have devices and host keys to work from:

```bash
pnpm survey:fleet
```

## Commands

| Command | What it does |
|---|---|
| `pnpm check:setup` | Checks this machine's setup (`--offline` skips the LSDB check) |
| `pnpm survey:fleet` | [Surveys the fleet](survey/README.md) |
| `pnpm vuln-report data/<stamp>` | [Lists vulnerable devices](survey/README.md#vulnerability-report) |
| `pnpm upgrade:report` | Compares local Oxidized backups with MikroTik's latest releases, without SSH or a survey |
| `pnpm plan:fleet-upgrade` | [Plans the upgrade waves](upgrade/README.md) |
| `pnpm upgrade:fleet` | [Runs the upgrade](upgrade/README.md) |
| `pnpm check:fleet-upgrade` | [Checks devices after the upgrade](upgrade/README.md) |
| `pnpm stop:fleet-upgrade` | [Stops a running upgrade](upgrade/README.md) |
| `pnpm stage:fleet-upgrade` | [Checks or cancels a download (troubleshooting)](upgrade/README.md#troubleshooting-downloads) |
| `pnpm audit:fleet` | [Runs the compromise audit](audit/README.md) |
| `pnpm fix:meshaddr-accept` / `fix:bridge-filters` / `fix:graphing` | [Config fixes](fixes/README.md) |
| `pnpm test` / `typecheck` / `lint` | Checks the code |

Tools warn when the survey or plan they start from is more than 7 days old.

For `pnpm upgrade:report`, set `FLEET_OXIDIZED_BACKUPS` and refresh that checkout before running.
The report counts one record per top-level RouterOS backup, including duplicate devices. It
targets long-term for v6. For v7 it uses the configured update channel or defaults to
stable when the backup omits the setting, regardless of the installed release label.
The report lists exceptions first and prints counts last. It doesn't change the upgrade plan.

## Where the data comes from

| Source | Used by | Access |
|---|---|---|
| OSPF LSDB | survey, planner | The OSPF API (no login), then `OSPF_LSDB_ROUTERS` over SSH if set. The planner also takes a saved file (`--lsdb FILE`) |
| The devices | survey, audit, planner, upgrade runner, stager, checks and fixes | SSH |
| Oxidized checkout and MikroTik release feeds | `upgrade:report` | Local files and four HTTPS requests |
| MeshDB | survey (to skip supernodes and POPs), planner (active installs) | `MESHDB_API_TOKEN` |
| UISP (optional) | planner (counts routerless nodes under their AP's node; stations and radio links for its layer-2 model) | `UISP_*` |
| RouterOS exports | planner (its layer-2 model: bridges, VLANs, APs) | Saved by `survey:fleet` under `data/` |
| RouterOS releases | upgrade runner, stager | Each device downloads from MikroTik with RouterOS's own updater |

## Device access

Every command a tool can send is a fixed string in one `*-ssh.ts` file. Nothing read from the network or the
command line is ever put into a command.

| File | What it can send |
|---|---|
| [`lib/routeros/readonly-ssh.ts`](lib/routeros/readonly-ssh.ts) | Prints and exports (survey, LSDB). RouterOS 6 exports use `hide-sensitive` |
| [`audit/audit-ssh.ts`](audit/audit-ssh.ts) | Prints and exports |
| [`upgrade/check-ssh.ts`](upgrade/check-ssh.ts) | Prints, and 3 pings each to 1.1.1.1 and 8.8.8.8 |
| [`upgrade/staging-ssh.ts`](upgrade/staging-ssh.ts) | Prints. Sets the update channel (`long-term` or `stable`), checks for updates, downloads, cancels. Lists and deletes `.npk` files |
| [`upgrade/upgrade-ssh.ts`](upgrade/upgrade-ssh.ts) | Prints (including users and the log), pings, `/export`, `/system backup save`, `/system reboot`. **The only module that can reboot** |
| [`fixes/*/*-ssh.ts`](fixes/README.md) | Prints, exports, pings. With `--apply`, that fix's change and its undo |

## SSH host keys

Every tool checks a device's SSH host key **before** sending credentials. Keys are kept in
`data/known-hosts.json`.

- **The survey records keys** the first time it reaches a device.
- **Every other tool requires a recorded key.**
  - A device with no recorded key is skipped as `unreachable`.
  - A device whose key has changed is an `error`, and nothing is sent to it. A replaced or reset device
    looks like this, but so does an impostor.
- **If a key changed for a good reason**, confirm the reason, then accept the new key. The old one is kept
  under `previous`:

  ```bash
  pnpm survey:fleet --nn 227 --accept-new-host-key 10.69.2.27
  ```

  Never delete the file or copy someone else's to get past a warning.

## Contributing

- `lib/` imports only `lib/`, and a tool imports only its own folder and `lib/`. That way any tool can be
  read, shared or removed on its own. Only `lib/routeros/` opens SSH connections.
  [`layout.test.ts`](layout.test.ts) enforces this.
- Files are kebab-case, and tests sit next to the code (`*.test.ts`).
- Runtime dependency: [`ssh2`](https://github.com/mscdex/ssh2) only. `survey/vuln-report.py` needs only the
  Python 3 standard library.
- Never commit `data/` (device lists and configs), `.env` or `.npk` files. All of them are git-ignored.
