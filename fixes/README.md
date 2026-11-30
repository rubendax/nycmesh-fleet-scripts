# Fleet config fixes

Tools that correct one specific config problem across the fleet. They share one pattern, and most of the code
for it ([`lib/routeros/fix-runner.ts`](../lib/routeros/fix-runner.ts)); [`fix-contract.test.ts`](../fix-contract.test.ts)
checks that every fix keeps to it:

- **Check by default.** Nothing changes without `--apply`.
- **Targets from the survey.** Every fix looks at devices in the newest full survey's inventory (`--inventory`
  for another), narrowed with `--nn` / `--host`; a survey over 7 days old gets a warning. A device is only
  changed if it answers with the identity the survey saw *and* the SSH host key the survey recorded; one the
  inventory has no identity for (or a `--host` it doesn't know) is checked but never changed. A device with no recorded host key is `unreachable` (run
  `pnpm survey:fleet` first); one whose key changed is an `error`, so an `--apply` run stops. See
  [SSH host keys](../README.md#ssh-host-keys).
- **No fleet-wide change by accident.** `--apply` needs `--nn` / `--host`, or `--all`, which then asks you to type
  the number of devices. Without a terminal, `--all --apply` doesn't go ahead.
- **One fixed command list per tool** in its `*-ssh.ts`, so you can read exactly what it could send. It includes
  the standard health commands, and an undo (`UNDO`) for every command that changes something.
- **Verify and undo.** After a change, each tool reads the config back, checks that a fresh SSH login still
  works, and that the OSPF neighbours and internet (1.1.1.1, else 8.8.8.8) are still there after `--settle`
  seconds (default 60). If not, or if anything fails part way, it undoes its own change and reports the device
  as `reverted`; if the undo doesn't take, as `error`.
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
| [`meshaddr-accept/`](meshaddr-accept/) | `pnpm fix:meshaddr-accept` | Adds an input rule accepting `src-address-list=meshaddr` directly above the `drop src-address-list=!meshaddr` rule, so mesh management access survives RouterOS 7 upgrades | inventory devices that aren't on RouterOS 6 (including ones the survey didn't reach) |
| [`bridge-filters/`](bridge-filters/) | `pnpm fix:bridge-filters` | Enables the template's bridge isolation rules (`in-bridge=mesh`, `in-bridge=wds`, `in-interface=wlan2`) where they exist but are disabled | inventory routers, one at a time (`--workers` to change) |
| [`graphing/`](graphing/) | `pnpm fix:graphing` | Adds the templates' `/tool graphing interface add` and `resource add` where the menus are empty | every inventory device; RouterOS 6 only by default (`--ros`) |

Every tool takes `--help` and the same flags: `--nn`, `--host`, `--all`, `--apply`, `--keep-going`, `--settle`,
`--workers`, `--inventory`. Start with a check, then `--apply` on one device, before going wider:

```bash
pnpm fix:graphing --nn 1001,6248
pnpm fix:graphing --nn 1001 --apply
pnpm fix:graphing --all --apply
```

## Writing a new fix

Copy the shape of an existing one (`graphing/` is the simplest): a `*-ssh.ts` with the fixed command list
(the health commands from `fix-runner.ts` word for word, and `UNDO`), and a tool that judges the config, then
hands its change, read-back and undo to `applyAndVerify`. `pnpm test` fails until the new fix has all of that.
