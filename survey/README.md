# Fleet survey

(This may soon be deprecated in favour of reading Oxidized config backups.)

`pnpm survey:fleet` is read-only. It builds the inventory every other tool starts from, and records each
device's SSH host key. It sends only `print` and `export` commands
([`readonly-ssh.ts`](../lib/routeros/readonly-ssh.ts)).

Survey everything:

```bash
pnpm survey:fleet
```

Other useful runs:

| What | Command |
|---|---|
| List what it would contact, without connecting | `pnpm survey:fleet --targets-only` |
| A few nodes (a partial run) | `pnpm survey:fleet --nn 227,1932` |
| Re-survey what failed in an interrupted run | `pnpm survey:fleet --retry data/<stamp>` |
| Accept a host key that changed for a known reason | `pnpm survey:fleet --nn 227 --accept-new-host-key 10.69.2.27` |

## Which devices

It surveys everything it can find, including exits, Supernodes and POPs:

- **OSPF routers** in the live LSDB, at their 10.69 address, or at their router ID if they have none.
- **IP neighbours** of surveyed devices on 10.x addresses: bridged radios, 60 GHz links, switches, netPowers.
  The survey also follows neighbours' neighbours.
- **DHCP leases** from surveyed DHCP servers that look like MikroTiks: a `nycmesh-…` host name, or a MikroTik
  MAC address.

Devices without a 10.69 address and devices found through DHCP leases are only logged in to after their SSH
server identifies as RouterOS, so credentials never go to a Linux exit or a member's router. Hosts in
`SKIPPED_HOSTS` ([`fleet-survey.ts`](fleet-survey.ts)) are never contacted.

## Output

Results go in `data/<stamp>/`:

- `inventory.json` and `inventory.csv`;
- `summary.md`;
- `exports/<model>/<nn>-<host>.rsc` (skip these with `--no-exports`).

Host keys go in `data/known-hosts.json` (see [SSH host keys](../README.md#ssh-host-keys)).

Other tools use the **newest full run** on their own. Partial runs (`--nn`, `--max`, `--no-neighbors`) are
saved to `partial-<stamp>/` and are only used if you pass `--inventory DIR`.

## Vulnerability report

```bash
pnpm vuln-report data/<stamp>
```

Lists the surveyed devices that are still on a vulnerable version, according to `upgrade/versions.json`. It
writes `vulnerable-<stamp>.csv` and `.md` next to the survey. To compare against an older survey, add
`--previous data/<older stamp>`.
