# NYC Mesh fleet scripts

Tools for surveying the mesh's MikroTik fleet and changing it safely over SSH: RouterOS upgrades, and a couple of
fleet-wide config fixes. Every tool that changes devices has a check / dry-run mode, writes everything it does to
`data/`, and is tested against a fake RouterOS (`lib/routeros/fake-routeros.ts`).

| Folder | What | Changes devices? |
|---|---|---|
| [`survey/`](survey/README.md) | Inventory of every MikroTik reachable through OSPF: model, RouterOS version, packages, neighbours, `/export`; vulnerability report | no |
| [`audit/`](audit/README.md) | Looks for signs of compromise (rogue users, exploit log lines, unusual scripts) | no |
| [`upgrade/`](upgrade/README.md) | RouterOS upgrades in waves: plan, stage, reboot, check; fixed versions in `versions.json` | stage and reboot only with explicit flags |
| [`fixes/`](fixes/README.md) | One-problem config fixes: `meshaddr-accept`, `bridge-filters`, `graphing` | only with `--apply` |
| [`lib/`](lib/) | Shared code; no tool of its own | `lib/routeros/` is the SSH plumbing the tools use |

## Layout

```
lib/                  shared code: OSPF model, LSDB source, inventory, MeshDB / UISP clients, export parser
  routeros/           device access every tool shares: the read-only gate, SSH plumbing, output parsers,
                      Ctrl-C and exit codes, and the fake RouterOS the tests run against
survey/  audit/  upgrade/  fixes/<tool>/      the tools
```

Three rules, checked by [`layout.test.ts`](layout.test.ts) (and, for the fixes, the shared safety pattern by
[`fix-contract.test.ts`](fix-contract.test.ts)):

1. `lib/` imports only `lib/`.
2. A tool imports only its own folder and `lib/`, never another tool. Any tool can be read, shared or removed
   on its own.
3. Only `lib/routeros/` opens SSH connections. Each tool that touches devices has one `*-ssh.ts` holding the
   fixed list of commands it can send (see [Device access](#device-access)).

Files are kebab-case. Tests sit next to the code (`*.test.ts`).

## Setup

Node 22.6 or later (it runs the `.ts` files directly; no build step) and pnpm.

```bash
pnpm install
pnpm test
pnpm check:setup        # or: pnpm run doctor
```

`pnpm check:setup` checks this machine: the Node version, `.env` and its required settings, whether it looks
like it's on the mesh, the OSPF LSDB source, your `FLEET_MGMT_NN`, the latest survey and the SSH host keys.
`--offline` skips the LSDB check. It changes nothing, and exits 1 if something must be fixed. (Use
`pnpm run doctor`; `pnpm doctor` is pnpm's own command.)

Create `.env` in the repo root (git-ignored). The tools read it from the current directory:

```bash
# The fleet's admin login: every tool that connects to a device.
MIKROTIK_SSH_USER=
MIKROTIK_SSH_PASSWORD=

# Where the machine you run the upgrade from joins the mesh (required by the planner, and checked by the
# runner before it reboots anything). Yours, not someone else's: the plan depends on it.
FLEET_MGMT_NN=

# MeshDB (read-only): the survey (to skip supernodes/POPs) and the planner (active installs).
MESHDB_API_TOKEN=
# MESHDB_BASE_URL=https://db.nycmesh.net

# UISP (optional): the planner counts routerless nodes under their AP's node.
# UISP_BASE_URL=
# UISP_API_TOKEN=

# OSPF LSDB: the OSPF API first, then a router over SSH if OSPF_LSDB_ROUTERS is set.
# LSDB_SOURCES=api,router
# OSPF_API_PREFIX=https://api.andrew.mesh.nycmesh.net/api/v1/ospf/
# OSPF_LSDB_ROUTERS=10.69.X.Y      (a router near where you join the mesh; never a supernode)

# Where results go (default: data/ in the repo).
# FLEET_DATA_DIR=

# Fixed RouterOS versions (default: upgrade/versions.json).
# FLEET_UPGRADE_VERSIONS=

# Named canary / attended / excluded NNs for the planner (default: upgrade/planner.json).
# FLEET_UPGRADE_PLANNER=

# SSH host keys the survey recorded (default: data/known-hosts.json). Per person, like data/:
# don't share one person's file with another.
# FLEET_KNOWN_HOSTS=
```

Run the tools from a machine on the mesh, from the repo root (every tool takes `--help`):

| Command | Tool |
|---|---|
| `pnpm check:setup` (`pnpm run doctor`) | this machine's setup |
| `pnpm survey:fleet` | [survey](survey/README.md) |
| `pnpm vuln-report data/<stamp>` | [vulnerability report](survey/README.md#vulnerability-report) |
| `pnpm audit:fleet` | [compromise audit](audit/README.md) |
| `pnpm plan:fleet-upgrade`, `stage:fleet-upgrade`, `upgrade:fleet`, `check:fleet-upgrade` | [upgrade](upgrade/README.md) |
| `pnpm fix:meshaddr-accept`, `fix:bridge-filters`, `fix:graphing` | [fixes](fixes/README.md) |

`pnpm test`, `pnpm typecheck` and `pnpm lint` check the code.

## Where the data comes from

| Source | Used by | Access |
|---|---|---|
| OSPF LSDB | survey (what to contact), planner (outage model) | the OSPF API (no login), else `/routing ospf lsa print detail` on `OSPF_LSDB_ROUTERS` over SSH, if set |
| The devices | everything | SSH with the fleet login |
| MeshDB | survey, planner | `MESHDB_API_TOKEN`; skip with `--no-meshdb` |
| UISP | planner (optional) | `UISP_*`; skip with `--no-uisp` |
| RouterOS packages | stager, runner | download into `upgrade/routeros-binaries/` and check against `SHA256SUMS` |

The planner also takes a saved LSDB (`--lsdb FILE`), so with `--no-meshdb --no-uisp` it needs no network at all.

Tools warn when the survey or plan they start from is over 7 days old. They still run: check it's the data you
mean before a change.

## Dependencies

- Runtime: [`ssh2`](https://github.com/mscdex/ssh2) and Node built-ins. MeshDB and the OSPF API use plain `fetch`, UISP Node's `https`.
- Dev: vitest, TypeScript (type checking only), Biome. `survey/vuln-report.py` uses only the Python 3 standard library.

## NYC Mesh assumptions

These are built in. Other networks, or running from somewhere else, need them changed:

- Addressing: routers on 10.69.X.Y ↔ NN (`routerIpToNetworkNumber` in `lib/ospf.ts`), WDS on 10.68, LANs in 10.96/11.
- Per person, in `.env`: `FLEET_MGMT_NN` (where you run the upgrade from) and `OSPF_LSDB_ROUTERS`.
- The named canary, attended and excluded NNs in [`upgrade/planner.json`](upgrade/planner.json).
- `SKIPPED_HOSTS` in `survey/fleet-survey.ts`.
- The fleet's `low-memory.reboot` script threshold (32 MiB, the stager's `--ram-headroom-mib`), and the 03:00–06:00
  upgrade window (runner `--window`).

## Device access

Every command a tool can send is a fixed string in one file. Nothing read from the network or the command line is
put into a command, and each module checks the exact string again before sending it.

| File | What it can send |
|---|---|
| [`lib/routeros/readonly-ssh.ts`](lib/routeros/readonly-ssh.ts) | prints and exports only (survey, LSDB read). RouterOS 6 exports use `hide-sensitive` |
| [`audit/audit-ssh.ts`](audit/audit-ssh.ts) | prints and exports only (users, log, scheduler, scripts, services) |
| [`upgrade/check-ssh.ts`](upgrade/check-ssh.ts) | prints; `/ping` 1.1.1.1 and 8.8.8.8, 3 packets each |
| [`upgrade/staging-ssh.ts`](upgrade/staging-ssh.ts) | prints; list, upload, read back or delete `routeros-<arch>-<version>.npk` or a separate `<name>-<version>-<arch>.npk` (never a bundled one such as `wireless-…`) |
| [`upgrade/upgrade-ssh.ts`](upgrade/upgrade-ssh.ts) | prints (including `/ip neighbor print` on a device's neighbours), pings, `/export`, `/system backup save` (one fixed name), `/system reboot`. The only module that can reboot |
| [`fixes/meshaddr-accept/firewall-ssh.ts`](fixes/meshaddr-accept/firewall-ssh.ts) | prints, exports, pings; with `--apply`, one `/ip firewall filter add` of the meshaddr accept rule (and, to undo, its removal by its comment) |
| [`fixes/bridge-filters/bridge-filter-ssh.ts`](fixes/bridge-filters/bridge-filter-ssh.ts) | prints, exports, pings; with `--apply`, enable (and, to undo, disable) the three standard bridge filter rules |
| [`fixes/graphing/graphing-ssh.ts`](fixes/graphing/graphing-ssh.ts) | prints, exports, pings; with `--apply`, the two bare `/tool graphing … add`s (and, to undo, their removal) |

[`lib/routeros/ssh-common.ts`](lib/routeros/ssh-common.ts) is the shared connection code; it decides nothing
about what is sent.

## SSH host keys

Every tool checks the device's SSH host key during the handshake, **before** the fleet password is sent. The
keys are in `data/known-hosts.json` (git-ignored, per person; `FLEET_KNOWN_HOSTS` for another file), as
address → SHA-256 fingerprint ([`lib/routeros/known-hosts.ts`](lib/routeros/known-hosts.ts)).

- **The survey learns.** The first time it reaches a device, it records the key (trust on first use). It also
  records keys while reading the LSDB from a router.
- **Everything else requires.** The audit, stager, runner, checks and fixes only log in to a device that
  presents the key the survey recorded.
  - **No recorded key:** refused, and reported as unreachable with "run `pnpm survey:fleet` first". Survey
    before using a new machine, or after adding `FLEET_KNOWN_HOSTS` from somewhere else.
  - **A different key:** refused, and reported as an `error` (so a run with `--apply` stops). Nothing was sent
    to it. This is what a replaced or reset device looks like, and also what something else answering at that
    address looks like.
- **A device at a new address** (DHCP, after a reboot) must present the key recorded for its plan address, not
  whatever answers at the new one.
- **If the key changed for a good reason** (the device was replaced or reset), find out why first, then accept
  the new key for that address:

  ```bash
  pnpm survey:fleet --nn 227 --accept-new-host-key 10.69.2.27
  ```

  That records the new key and keeps the old fingerprint under `previous` in the file. Deleting the file, or
  copying someone else's over it, skips this check: don't use that to get past a warning.

## Not in git

`data/` (device lists and configs), `.env`, and the RouterOS `.npk` files. Don't commit any of them.
