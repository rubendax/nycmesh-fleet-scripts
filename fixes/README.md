# Fleet config fixes

Tools that correct one specific config problem across the fleet. They share a pattern:

- **Check by default.** Nothing changes without `--apply`.
- **One fixed command list per tool** in its `*-ssh.ts`, so you can read exactly what it could send.
- **Verify and undo.** After a change, each tool reads the config back, checks that a fresh SSH login still
  works, and that the OSPF neighbours and internet are still there after `--settle` seconds (default 60). If
  not, it undoes its own change and reports the device as `reverted`.
- **Stop at the first failure.** With `--apply`, once a device is `reverted` or has an `error`, no more devices
  are started (the ones in progress finish). Look at it, then run the same command again: devices already
  fixed are left alone. `--keep-going` carries on past failures instead. Unreachable devices and
  `needs-a-person` don't stop a run.
- **Leave the unusual alone.** Configs that aren't the standard shape are reported as `needs-a-person`.
- **Exit code** (`lib/routeros/cli.ts`): 3 if anything was reverted or errored on a device that answered;
  unreachable devices and `needs-a-person` are listed but don't fail the run.
- Results go to `data/<tool>-<stamp>-<check|apply>/` (`results.csv`, `results.json`, exports before and after).

| Tool | Command | Fixes | Targets |
|---|---|---|---|
| [`meshaddr-accept/`](meshaddr-accept/) | `pnpm fix:meshaddr-accept` | Adds an input rule accepting `src-address-list=meshaddr` directly above the `drop src-address-list=!meshaddr` rule, so mesh management access survives RouterOS 7 upgrades | devices in the newest survey inventory that aren't on RouterOS 6 (`--inventory`, `--nn`, `--host`) |
| [`bridge-filters/`](bridge-filters/) | `pnpm fix:bridge-filters` | Enables the template's bridge isolation rules (`in-bridge=mesh`, `in-bridge=wds`, `in-interface=wlan2`) where they exist but are disabled | the routers you name with `--host` (required); their NN and identity come from the newest saved exports |
| [`graphing/`](graphing/) | `pnpm fix:graphing` | Adds the templates' `/tool graphing interface add` and `resource add` where the menus are empty | every device in the newest saved exports (`--nn`, `--host` to narrow); RouterOS 6 only by default (`--ros`) |

Every tool takes `--help`. Start with a check on a couple of hosts, then `--apply` on one, before going wider.
