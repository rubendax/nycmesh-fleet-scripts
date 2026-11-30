# Fleet config fixes

Tools that correct one specific config problem across the fleet. They share a pattern:

- **Check by default.** Nothing changes without `--apply`.
- **One fixed command list per tool** in its `*-ssh.ts`, so you can read exactly what it could send.
- **Verify and undo.** After a change, each tool reads the config back. The bridge-filter and graphing tools also
  check that a fresh SSH login still works and that the OSPF neighbours and internet are still there after
  `--settle` seconds. If not, they undo their own change and report the device as `reverted`.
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
