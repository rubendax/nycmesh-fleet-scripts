# NYC Mesh fleet scripts

Tools for surveying NYC Mesh's MikroTik fleet and changing it safely over SSH: RouterOS upgrades, and a few
fleet-wide config fixes.

- Tools that change devices are read-only by default. They change something only when you pass an explicit flag.
- Every run writes what it did to `data/`.
- Each tool can send only a fixed list of commands, all in one file you can read
  ([Device access](#device-access)).
- Tests run against a fake RouterOS (`lib/routeros/fake-routeros.ts`).

| Folder | What it does | Changes devices? |
|---|---|---|
| [`survey/`](survey/README.md) | Inventories every MikroTik reachable through OSPF, and records SSH host keys. Every other tool starts from this. Includes a vulnerability report. | No |
| [`audit/`](audit/README.md) | Looks for signs of compromise: rogue users, exploit log lines, unusual scripts | No |
| [`upgrade/`](upgrade/README.md) | Upgrades RouterOS in planned waves: plan, stage, reboot, check | Only with `--download` / `--cancel` / `--reboot` |
| [`fixes/`](fixes/README.md) | Fixes one config problem each: `meshaddr-accept`, `bridge-filters`, `graphing` | Only with `--apply` |
| `doctor/` | Checks this machine's setup | No |
| `lib/` | Shared code. `lib/routeros/` is the only code that opens SSH connections | — |

## Quick start

You need Node 22.6 or later (it runs the `.ts` files directly, with no build step), pnpm, and a machine on the
mesh. Run every command from the repo root. Every tool takes `--help`.

```bash
pnpm install             # then create .env (below)
pnpm check:setup         # checks Node, .env, mesh access, OSPF source, host keys; changes nothing
pnpm survey:fleet        # run this first on any new machine
```

`.env` is git-ignored. Settings left blank or commented out are optional or have defaults:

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
# FLEET_UPGRADE_VERSIONS=upgrade/versions.json
# FLEET_UPGRADE_PLANNER=upgrade/planner.json
# FLEET_KNOWN_HOSTS=data/known-hosts.json   per person; don't copy someone else's
```

## Commands

| Command | What it does |
|---|---|
| `pnpm check:setup` | Check this machine's setup (`--offline` skips the LSDB check). Same as `pnpm run doctor`, but plain `pnpm doctor` runs pnpm's own command |
| `pnpm survey:fleet` | [Survey the fleet](survey/README.md) |
| `pnpm vuln-report data/<stamp>` | [List vulnerable devices](survey/README.md#vulnerability-report) |
| `pnpm audit:fleet` | [Compromise audit](audit/README.md) |
| `pnpm plan:fleet-upgrade` / `upgrade:fleet` / `check:fleet-upgrade` / `stop:fleet-upgrade` (and `stage:fleet-upgrade` to check or undo a download) | [Upgrade](upgrade/README.md) |
| `pnpm fix:meshaddr-accept` / `fix:bridge-filters` / `fix:graphing` | [Config fixes](fixes/README.md) |
| `pnpm test` / `typecheck` / `lint` | Check the code |

Tools warn when the survey or plan they start from is over 7 days old. They still run, so check that it's the
data you mean to use.

## Where the data comes from

| Source | Used by | Access |
|---|---|---|
| OSPF LSDB | survey, planner | The OSPF API (no login), then `OSPF_LSDB_ROUTERS` over SSH if set. The planner also takes a saved file (`--lsdb FILE`) |
| The devices | everything | SSH |
| MeshDB | survey (to skip supernodes and POPs), planner (active installs) | `MESHDB_API_TOKEN` |
| UISP (optional) | planner (counts routerless nodes under their AP's node; stations and radio links for its layer-2 model) | `UISP_*` |
| RouterOS exports | planner (its layer-2 model: bridges, VLANs, APs) | Saved by `survey:fleet` under `data/` |
| RouterOS releases | stager | Each device downloads from MikroTik with RouterOS's own updater (`/system package update`) |

## Device access

Every command a tool can send is a fixed string in one `*-ssh.ts` file. Nothing read from the network or the
command line is ever put into a command.

| File | What it can send |
|---|---|
| [`lib/routeros/readonly-ssh.ts`](lib/routeros/readonly-ssh.ts) | Prints and exports (survey, LSDB). RouterOS 6 exports use `hide-sensitive` |
| [`audit/audit-ssh.ts`](audit/audit-ssh.ts) | Prints and exports |
| [`upgrade/check-ssh.ts`](upgrade/check-ssh.ts) | Prints, and 3 pings each to 1.1.1.1 and 8.8.8.8 |
| [`upgrade/staging-ssh.ts`](upgrade/staging-ssh.ts) | Prints. Lists, uploads, reads back or deletes RouterOS `.npk` packages |
| [`upgrade/upgrade-ssh.ts`](upgrade/upgrade-ssh.ts) | Prints, pings, `/export`, `/system backup save`, `/system reboot`. **The only module that can reboot** |
| [`fixes/*/*-ssh.ts`](fixes/README.md) | Prints, exports, pings. With `--apply`, that fix's change and its undo |

## SSH host keys

Every tool checks a device's SSH host key **before** it sends any credentials. The keys are stored in your local filesystem in `data/known-hosts.json`.

- **The survey records keys** the first time it reaches a device (trust on first use).
- **Every other tool requires a recorded key.** If a device has no recorded key, the tool skips it as
  `unreachable` ("run `pnpm survey:fleet` first"). If the key has changed, it's an `error` and nothing is
  sent. A changed key is what a replaced or reset device looks like. It is also what an impostor looks like.
- **If a key changed for a good reason**, confirm why first, then accept the new key. The old fingerprint
  is kept under `previous`:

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
