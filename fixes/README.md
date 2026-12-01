# Fleet config fixes

Each tool fixes one specific config problem across the fleet.

| Command | What it fixes | Which devices |
|---|---|---|
| `pnpm fix:meshaddr-accept` | Adds an input rule accepting `src-address-list=meshaddr` directly above the `drop src-address-list=!meshaddr` rule, so mesh management access survives RouterOS 7 upgrades | Devices not on RouterOS 6 |
| `pnpm fix:bridge-filters` | Enables the template's bridge isolation rules (`in-bridge=mesh`, `in-bridge=wds`, `in-interface=wlan2`) where they exist but are disabled | Routers, one at a time (change with `--workers`) |
| `pnpm fix:graphing` | Adds the template's `/tool graphing interface` and `resource` entries where those menus are empty | RouterOS 6 by default (change with `--ros`) |

## How to use them

Check first, then apply to one device, then go wider:

```bash
pnpm fix:graphing --nn 1001,6248          # check only: changes nothing
pnpm fix:graphing --nn 1001 --apply       # fix one device
pnpm fix:graphing --all --apply           # fix all of them (asks you to type the device count)
```

All the fixes take the same flags: `--nn`, `--host`, `--all`, `--apply`, `--keep-going`, `--settle`, `--workers`
and `--inventory`.

## How they stay safe

All the fixes share [`lib/routeros/fix-runner.ts`](../lib/routeros/fix-runner.ts).
[`fix-contract.test.ts`](../fix-contract.test.ts) checks that each one follows these rules:

- **Check by default.** Nothing changes without `--apply`, and `--apply` needs `--nn`, `--host` or `--all`.
- **Only known devices.** Targets come from the newest full survey. A device is changed only if it matches the
  survey's identity **and** its recorded SSH host key.
- **Verify, or undo.** After a change, the tool reads the config back. It then checks that a fresh SSH login
  works, and that OSPF neighbours and internet are still up after `--settle` seconds (default 60). If any of
  that fails, it undoes the change and reports `reverted`. If the undo also fails, it reports `error`.
- **Stop at the first failure.** After a `reverted` or `error`, no new devices are started (use `--keep-going`
  to carry on anyway). Fix the problem, then rerun the same command. Devices that are already fixed are
  skipped.
- **Leave unusual configs alone.** A config that isn't the standard shape is reported as `needs-a-person`.

Results go to `data/<tool>-<stamp>-<check|apply>/`: `results.csv`, `results.json`, and exports from before and
after. The exit code is 3 if any device was `reverted` or had an `error`. Unreachable devices and
`needs-a-person` are listed in the results, but they don't fail the run.

## Writing a new fix

Copy `graphing/`, the simplest fix. You need two files:

- A `*-ssh.ts` with the fixed command list. Include the health commands from `fix-runner.ts` word for word,
  and an `UNDO` for each change.
- A tool that judges the config, then passes its change, read-back and undo to `applyAndVerify`.

`pnpm test` fails until the new fix has all of that.
