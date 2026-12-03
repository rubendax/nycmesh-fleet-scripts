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

- **Which devices:** everything it can find; exits, Supernodes and POPs included (it only reads):
  - every OSPF router in the live LSDB with a 10.69 address;
  - OSPF routers with no 10.69 address (CHRs, core gear on 10.70), at their router ID, but only after their SSH
    server identifies as RouterOS (`SSH-2.0-ROSSSH`), so SSH credentials never go to a Linux exit or a
    member's own router. Their NN comes from their identity;
  - every RouterOS device any surveyed device sees as an IP neighbour on a 10.x address that isn't an OSPF
    router's own: bridged radios, 60 GHz links, switches, netPowers, on member LANs and 10.70 subnets alike.
    Neighbours' neighbours are followed too. A neighbour's NN is read from its identity (`nycmesh-552-…`),
    else its member-LAN address, else the device that saw it.
  - every device a surveyed DHCP server has a bound lease for that looks like a MikroTik: its host name is
    `nycmesh-…`, its MAC was announced by a MikroTik in some neighbour table, or its MAC has a MikroTik
    vendor prefix (learned from the interfaces of the devices already surveyed). This finds omni switches and
    60 GHz radios that take their address by DHCP and don't announce it by MNDP. Member routers lease from the
    same servers, so these too are only logged in to after a RouterOS banner check. Leases are followed in
    extra passes after the main one, until nothing new turns up.

  It never contacts the hosts listed in `SKIPPED_HOSTS` in [`fleet-survey.ts`](fleet-survey.ts). Until Dec 2026
  it skipped 10.70 neighbours and core nodes, and DHCP-addressed devices, which hid 37 vulnerable devices.
- **What it reads:** identity, resources, routerboard, packages, interfaces, neighbours, DHCP leases and
  `/export`. It
  only sends `print` and `export` commands ([`readonly-ssh.ts`](../lib/routeros/readonly-ssh.ts)).
- **Host keys:** it records them in `data/known-hosts.json`. See
  [SSH host keys](../README.md#ssh-host-keys) for what to do when a key changes.
- **Output** in `data/<stamp>/`: `inventory.json`, `inventory.csv`, `summary.md`, and
  `exports/<model>/<nn>-<host>.rsc` (skip these with `--no-exports`).

Other tools use the **newest full run** automatically. Partial runs (`--nn`, `--max`, `--no-neighbors`) are
saved to `partial-<stamp>/`. Other tools only use those if you pass `--inventory DIR`. (Older `core-<stamp>/`
runs, from the removed `--include-core`, are ignored the same way.)

## Vulnerability report

```bash
pnpm vuln-report data/<stamp> [data/core-<stamp>] [--previous data/<older stamp>]
```

Lists the surveyed devices that are still on a vulnerable RouterOS version, according to
`upgrade/versions.json`. It writes `vulnerable-<stamp>.csv` and `.md` next to the first run. `--previous`
compares against an older survey.
