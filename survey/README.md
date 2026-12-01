# Fleet survey
(This may soon be deprecated in favor of reading Oxidized config backups)

`pnpm survey:fleet` is read-only. It builds the inventory that every other tool starts from, and it records
each device's SSH host key.

```bash
pnpm survey:fleet --targets-only        # list what it would contact, without connecting
pnpm survey:fleet                       # everything
pnpm survey:fleet --nn 227,1932         # a few nodes (a partial run)
pnpm survey:fleet --retry data/<stamp>  # re-survey what failed in an interrupted run
```

- **Which devices:** every OSPF router in the live LSDB with a 10.69 address, plus the MikroTiks those routers
  see as IP neighbours (bridged radios). It skips exits, supernodes and POPs unless you pass `--include-core`.
  It never contacts the hosts listed in `SKIPPED_HOSTS` in [`fleet-survey.ts`](fleet-survey.ts).
- **What it reads:** identity, resources, routerboard, packages, interfaces, neighbours and `/export`. It
  only sends `print` and `export` commands ([`readonly-ssh.ts`](../lib/routeros/readonly-ssh.ts)).
- **Host keys:** it records them in `data/known-hosts.json`. See
  [SSH host keys](../README.md#ssh-host-keys) for what to do when a key changes.
- **Output** in `data/<stamp>/`: `inventory.json`, `inventory.csv`, `summary.md`, and
  `exports/<model>/<nn>-<host>.rsc` (skip these with `--no-exports`).

Other tools use the **newest full run** automatically. Partial runs (`--nn`, `--max`, `--no-neighbors`) are
saved to `partial-<stamp>/`, and `--include-core` runs to `core-<stamp>/`. Other tools only use those if you
pass `--inventory DIR`.

## Vulnerability report

```bash
pnpm vuln-report data/<stamp> [data/core-<stamp>] [--previous data/<older stamp>]
```

Lists the surveyed devices that are still on a vulnerable RouterOS version, according to
`upgrade/versions.json`. It writes `vulnerable-<stamp>.csv` and `.md` next to the first run. `--previous`
compares against an older survey.
