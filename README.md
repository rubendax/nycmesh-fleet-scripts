# NYC Mesh fleet scripts

Tools for surveying the mesh's MikroTik fleet and changing it safely over SSH: RouterOS upgrades, and a couple of
fleet-wide config fixes. Every tool that changes devices has a check / dry-run mode, writes everything it does to
`data/`, and is tested against a fake RouterOS (`fleet-upgrade/fake-routeros.ts`).

| Folder | What | Changes devices? |
|---|---|---|
| [`fleet-survey/`](fleet-survey/) | Inventory of every MikroTik reachable through OSPF: model, RouterOS version, packages, neighbours, `/export` | no: a fixed list of `print`/`export` commands ([`readonly-ssh.ts`](fleet-survey/readonly-ssh.ts)) |
| [`fleet-upgrade/`](fleet-upgrade/README.md) | RouterOS upgrades in waves: plan, audit, stage, reboot, check | stage and reboot only with explicit flags |
| [`bridge-filters/`](bridge-filters/) | Enables the template's disabled bridge filter rules | only with `--apply` |
| [`graphing/`](graphing/) | Adds the template's interface/queue graphing | only with `--apply` |
| [`lib/`](lib/) | OSPF model, LSDB source, MeshDB and UISP clients, export parser | no |

## Setup

Node 22.6 or later (it runs the `.ts` files directly; no build step) and pnpm.

```bash
pnpm install
pnpm test
```

Create `.env` in the repo root (git-ignored). The tools read it from the current directory:

```bash
# The fleet's admin login: every tool that connects to a device.
MIKROTIK_SSH_USER=
MIKROTIK_SSH_PASSWORD=

# MeshDB (read-only): the survey (to skip supernodes/POPs) and the planner (active installs).
MESHDB_API_TOKEN=
# MESHDB_BASE_URL=https://db.nycmesh.net

# UISP (optional): the planner counts routerless nodes under their AP's node.
# UISP_BASE_URL=
# UISP_API_TOKEN=

# OSPF LSDB: the OSPF API first, then a router over SSH.
# LSDB_SOURCES=api,router
# OSPF_API_PREFIX=https://api.andrew.mesh.nycmesh.net/api/v1/ospf/
# OSPF_LSDB_ROUTERS=10.69.24.81      (where you join the mesh; never a supernode)

# Where results go (default: data/ in the repo).
# FLEET_DATA_DIR=

# Fixed RouterOS versions (default: fleet-upgrade/versions.json).
# FLEET_UPGRADE_VERSIONS=
```

Run the tools from a machine on the mesh, from the repo root: `pnpm survey:fleet`, `pnpm plan:fleet-upgrade`, and so
on (`package.json` lists them all; every tool takes `--help`).

## Where the data comes from

| Source | Used by | Access |
|---|---|---|
| OSPF LSDB | survey (what to contact), planner (outage model) | the OSPF API (no login), else `/routing ospf lsa print detail` on `OSPF_LSDB_ROUTERS` over SSH |
| The devices | everything | SSH with the fleet login |
| MeshDB | survey, planner | `MESHDB_API_TOKEN`; skip with `--no-meshdb` |
| UISP | planner (optional) | `UISP_*`; skip with `--no-uisp` |
| RouterOS packages | stager, runner | download into `fleet-upgrade/routeros-binaries/` and check against `SHA256SUMS` |

The planner also takes a saved LSDB (`--lsdb FILE`), so with `--no-meshdb --no-uisp` it needs no network at all.

## Dependencies

- Runtime: [`ssh2`](https://github.com/mscdex/ssh2) and Node built-ins. MeshDB, UISP and the OSPF API use plain `fetch`.
- Dev: vitest, TypeScript (type checking only), Biome. `fleet-survey/vuln_report.py` uses only the Python 3 standard library.

## NYC Mesh assumptions

These are built in. Other networks, or running from somewhere else, need them changed:

- Addressing: routers on 10.69.X.Y ↔ NN (`routerIpToNetworkNumber` in `lib/ospf.ts`), WDS on 10.68, LANs in 10.96/11.
- `DEFAULT_MGMT_NN = 2481` in `fleet-upgrade/wave_planner.ts` (where the runner joins the mesh; `--mgmt-nn`).
- `LSDB_SOURCE_ROUTERS` in `lib/lsdb.ts` (`OSPF_LSDB_ROUTERS`).
- `SKIPPED_HOSTS` in `fleet-survey/fleet_survey.ts`.
- The fleet's `low-memory.reboot` script threshold (32 MiB, the stager's `--ram-headroom-mib`), and the 03:00–06:00
  upgrade window (runner `--window`).

## Not in git

`data/` (device lists and configs), `.env`, and the RouterOS `.npk` files. Don't commit any of them.
