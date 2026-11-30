# Fleet survey

`pnpm survey:fleet`: read-only. Builds the inventory the other tools start from.

- **Which devices:** every OSPF router in the live LSDB with a 10.69 management address, plus the MikroTiks those
  routers see as IP neighbours (bridged radios). Exits, Supernodes and POPs are skipped unless `--include-core`;
  `SKIPPED_HOSTS` in [`fleet-survey.ts`](fleet-survey.ts) lists the hosts never contacted on purpose.
- **SSH host keys:** the first time it reaches a device, it records the device's host key in
  `data/known-hosts.json`. The other tools refuse to log in to a device whose key the survey hasn't recorded,
  or whose key changed. If a device was replaced or reset, confirm that, then accept its new key by address
  with `--accept-new-host-key 10.69.X.Y` (one survey, or a `--retry`). See the
  [top-level README](../README.md#ssh-host-keys).
- **What it reads:** identity, resource, routerboard, packages, interfaces, neighbours and `/export`, through
  [`lib/routeros/readonly-ssh.ts`](../lib/routeros/readonly-ssh.ts), which can only send a fixed list of
  `print`/`export` commands (no passwords: RouterOS 6 exports use `hide-sensitive`).
- **Output** (in `data/<stamp>/`, git-ignored): `inventory.json` (one record per device, errors included),
  `inventory.csv`, `summary.md`, and `exports/<model>/<nn>-<host>.rsc` unless `--no-exports`.
  `--include-core` runs go to `core-<stamp>/`, and partial runs (`--nn`, `--max`, `--no-neighbors`) to
  `partial-<stamp>/`. The other tools only pick up the newest full run on their own; pass a partial or core run
  with `--inventory` to use it.

| What | Command |
|---|---|
| List what would be contacted, connect to nothing | `pnpm survey:fleet --targets-only` |
| A few nodes | `pnpm survey:fleet --nn 227,1932` |
| Everything | `pnpm survey:fleet` |
| Finish an interrupted run (re-survey what failed) | `pnpm survey:fleet --retry data/<stamp>` |
| Accept a device's new host key, after finding out why it changed | `pnpm survey:fleet --nn 227 --accept-new-host-key 10.69.2.27` |

## Vulnerability report

`pnpm vuln-report data/<stamp> [data/core-<stamp>] [--previous data/<older stamp>]` lists the surveyed devices
still on a vulnerable RouterOS version, by the same `upgrade/versions.json` the upgrade tools use. Python 3
standard library only; writes `vulnerable-<stamp>.csv` and `.md` next to the first run.

## Later: oxidized

Other tools read the inventory through [`lib/inventory.ts`](../lib/inventory.ts), so a local clone of the
oxidized backups could become a second source there.
