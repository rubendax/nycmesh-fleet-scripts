# Fleet upgrade

Upgrades the fleet's MikroTiks to a patched RouterOS release, in planned waves, so that as few members as
possible lose internet at once. The runner stops at the first device that doesn't come back healthy.

## Steps

Run every command from the repo root, with `.env` set up as in the [top-level README](../README.md)
(including `FLEET_MGMT_NN`).

**1. Set the fixed versions** (only for a new advisory): edit [`versions.json`](#versionsjson).

**2. Survey the fleet** from this machine:

```bash
pnpm survey:fleet
```

**3. Plan the waves:**

```bash
pnpm plan:fleet-upgrade
```

It watches the OSPF LSDB for 15 minutes first, because mesh links come and go by the minute (see
[The plan](#the-plan)). Read the plan it writes (`data/<stamp>/upgrade-plan-*.md`), especially the canaries,
attended waves, warnings, and the links that came and went. Leave out anything that shouldn't go with `--exclude-nn` (or [`planner.json`](#plannerjson)) and
plan again.

**4. Dry run** (connects and checks; changes nothing):

```bash
pnpm upgrade:fleet --phase canary,automatic
```

**5. Upgrade the canaries and then the automatic phase.** Start it in `tmux` or `screen` the evening before,
within 12 hours of the window, on a machine that stays up for a day or more:

```bash
pnpm upgrade:fleet --phase canary,automatic --reboot
```

What it does:

1. Watches the OSPF LSDB from the start (each wave is rechecked on it), waits for the 03:00–06:00 window,
   and upgrades the canaries.
2. Waits for them to soak (20 h, then the next window). **This is the time to call off the rest** if a
   canary looks wrong (step 8).
3. Re-checks the canaries, then runs the automatic waves until the window closes.
4. If waves are left when the window closes, it stops. Run the same command again the next evening.

**6. Attended night.** Big hubs, one at a time. Read [Attended prompts](#attended-prompts) first, sit at the
terminal, and have someone who can reach the hubs on the phone:

```bash
pnpm upgrade:fleet --phase attended --reboot --attended-continuous
```

**7. Check the result:**

```bash
pnpm check:fleet-upgrade --phase canary,automatic,attended
```

`ok` is upgraded with internet, `old` is not upgraded yet but online, and `FAIL` means a person needs to look.
Optionally, run the full compromise audit too (`pnpm audit:fleet`). Devices that are left over end up on the
next plan's manual list.

**8. To stop a run**, from any terminal on the same machine:

```bash
pnpm stop:fleet-upgrade --reason "NN227 lost a radio"
```

New runs are blocked until you clear the stop:

```bash
pnpm stop:fleet-upgrade --clear
```

**If a run stops by itself**, it prints why. Look at the device, then rerun the same command. Devices that are
already upgraded are skipped, and nothing the run learned is lost.

To see what a run is doing, read `data/upgrade-status.txt`. Each run also writes `data/upgrade-<stamp>-reboot/`,
which holds `results.json` (saved after every wave), `events.jsonl`, the saved configs and the device logs.

## Phases

| Phase | Which devices | How they go |
|---|---|---|
| canary | A sample of leaf devices covering each board class | First. They prove each release on each board class |
| automatic | Most of the fleet | Parallel waves whose outages don't overlap |
| attended | Big hubs, core nodes (exits, Supernodes, POPs), devices on your own path to the fleet, NNs in `planner.json` | One at a time, with a person present |
| manual | Devices the tools can't upgrade (unreachable, no place in OSPF, no newer fixed v7 release) | By hand. The runner never touches them |

## Safety checks

### Before anything runs

- **Dry run by default.** Without `--reboot`, the runner only connects and checks.
- **Fixed command list.** The runner can only send the commands in [`upgrade-ssh.ts`](upgrade-ssh.ts). It's the
  only module in the repo that can reboot a device.
- **Host keys.** A device is only logged in to if its SSH host key matches the one the survey recorded.
- **Identity.** A device must have the identity the plan expects.
- **Where you run from.** `--reboot` refuses if `FLEET_MGMT_NN` isn't the NN the plan was made for.
- **Stop file.** `--reboot` refuses while a stop is in place.
- **Stale data.** Tools warn when the survey or plan is more than 7 days old.

### The plan

- **No overlapping outages.** Devices share a wave only if their outages don't overlap and neither is the
  other's backup path. Each wave has a cap on devices (25) and on installs at risk (60).
- **Order.** Downstream devices go before upstream ones, and radios before their router.
- **Worst case.** Outages are worked out from the OSPF LSDB plus a layer-2 model of bridges, APs and VLANs.
  Where cabling is uncertain, the larger outage is assumed.
- **Links that come and go.** The planner watches the LSDB for 15 minutes (a snapshot every 30 s) rather than
  using one moment. Only links that stayed up throughout count as backup paths, and each device's outage is
  the worst seen at any moment. A plan from one snapshot can rate a device as cutting off 2 installs when, a
  minute later, it cuts off 80. The window is refused if most polls failed or the LSDB never updated (a stuck
  source looks perfectly stable). Snapshots missing much of the mesh are left out. The snapshots are saved
  next to the plan (`upgrade-plan-<stamp>-lsdb/`), so the plan can be made again with `--lsdb`.
- **Rechecked before each wave.** A plan can run hours or a day after it was made, so the runner keeps
  watching the LSDB while it runs and judges each wave again on the last 15 minutes. It does this after
  preflight (before any prompt or download) and again right before the reboot. A device is **held back**
  (not rebooted, its download cancelled) if, on the fresh LSDB, the planner would now leave it out (manual),
  a canary or automatic device would now be attended, or it no longer fits its wave (overlapping outages,
  backups, too many installs). An attended device that is now a core node or on your path asks first, even
  with `--attended-continuous`, and its downstream check counts the NNs it cuts off now. Held devices are
  listed at the end, and a new plan picks them up. The run stops if the LSDB can't be fetched (no good
  poll for 3 minutes) or the window can't be trusted. A `--reboot` run watches for 15 minutes before its
  first wave, so start it before the window. The windows it judged on are saved in the run's `lsdb/`
  folder; `--lsdb` on one plans on the same window. The plan's context file
  (`upgrade-plan-<stamp>-context.json.gz`) holds the installs and layer-2 evidence it needs, so plans made
  before the recheck need re-planning (or `--no-lsdb-recheck "why"`).
- **Attended.** Outages over 15 installs, core nodes, devices on your path, and NNs in `planner.json` all go
  one at a time.
- **Canaries.** Leaf devices only, covering one board class before taking a second from any class.

### Proof of each release

- **Proof per board class.** Outside the canary phase, a device only gets a release that's proven on its
  board class. Proven means devices of that class came back healthy on the release at least 20 hours ago
  (`--soak-hours`), and the latest re-check of them passed.
- **Fallback to architecture.** If no device of a board has taken the release yet, its architecture (for
  example `mipsbe`) counts instead.
- **Soak wait.** A wave whose release is still soaking waits.
- **Re-check before relying on proof.** Right before the first wave that needs it, up to 5 soaked devices
  are re-checked. Each must still be on the release, not rebooted since, with OSPF and internet as after the
  upgrade. Any failure, including an unreachable device, stops the run.
- **Unproven releases.** Devices whose release isn't proven are left out. A new release from MikroTik
  mid-round goes through canaries first.
- **Where proof comes from.** It's read from every earlier `--reboot` run in the data directory, whatever
  plan the run used.

### Each device, before its reboot (preflight)

- **Still needs it.** The device is still on a vulnerable version.
- **Nothing else waiting to install.** No `.npk` file, and no download of a release we wouldn't install.
- **Compromise check.** The runner saves the log (a reboot clears it), then checks for the attackers' `ops`
  account, exploit or attacker-IP log lines, and RouterOS 7's Flagged status. A device showing any of these
  isn't rebooted. It's listed under `SIGNS OF COMPROMISE` and the run exits with code 3.
- **Room for the download.** On RAM-disk devices, 32 MiB of RAM must stay free after the download, so that
  the fleet's `low-memory.reboot` script won't fire. Elsewhere, 512 KiB of flash must stay free.
- **Backups and baseline.** The runner saves the config export, then records a baseline: OSPF neighbours,
  running interfaces, wireless peers, internet paths and enabled packages.
- **Unreachable devices.** If more than 20% of a wave can't be reached at all, the run stops, because that
  usually points to the path rather than the devices. Devices that answer but aren't ready are left out and
  don't count toward the 20%.

### The download (right before the reboot)

- **Only a patched release.** It must be in `versions.json`, newer than the installed release, and on the
  same major version. It must come from `long-term` or `stable`, never `testing` or `development`.
- **Room checked again.** If the real download leaves too little room, it's cancelled.
- **Our channel only.** A download from another channel is replaced with one from ours.
- **Failed downloads.** If more than 20% of the downloads fail, the run stops.
- **Nothing left downloaded.** Every device that isn't rebooted has its download cancelled. A download
  installs on any reboot, including a power cut or the watchdog. Any download that can't be cancelled is
  listed under `STILL DOWNLOADED, NOT REBOOTED`, with the command to cancel it.

### After the reboot

Each device must pass all of these, or the run stops after this wave:

- **Back on the release.** The device came back on the downloaded release, with its uptime restarted, within
  15 minutes.
- **Stable baseline.** Everything that was up for at least 60 minutes before the reboot comes back: OSPF
  neighbours in Full, the same wired interfaces running, and at least 80% of mesh wireless peers, rounded up
  (with fewer than five, all of them). Members' phones and AP interfaces are ignored.
- **Internet.** Every internet path that worked before works again within 180 s. That means from the device
  itself and, for a bridged radio, from the node's router.
- **Packages.** Every package that was enabled before (wireless, gps, and so on) is enabled again.
- **Moved DHCP devices.** A DHCP device that comes back at a new address is found through its neighbours,
  and only accepted if its identity and host key both match. The move is reported as a warning.

### Attended waves

- **Asking first.** Each device asks first. With `--attended-continuous`, the runner asks once at the start,
  but core nodes and devices on your own path still ask every time.
- **Downstream routers.** After the device is healthy, every router its reboot cut off that answered before
  must answer again within 10 minutes (`--downstream-timeout`).
- **Gap.** The runner waits 60 s between attended waves.

### Stopping

- **Time window.** Waves only start inside 03:00–06:00. The window is checked again after each prompt and
  after the downloads.
- **No fresh OSPF data.** The run stops if a wave can't be rechecked on a fresh LSDB (see
  [The plan](#the-plan)).
- **Safe stops.** Ctrl-C and `pnpm stop:fleet-upgrade` are both safe: a wave that's already rebooting is
  finished and checked first. Press Ctrl-C a second time to quit at once, but the devices in that wave then
  go unchecked.
- **Saved progress.** `results.json` is saved after every wave, so a crash or interruption loses nothing.
- **Exit codes.** The exit code is 2 if the run stopped or left a download behind, and 3 if any device showed
  signs of compromise.

## Attended prompts

When you run without `--attended-continuous`, each device prompt shows why it's attended, who loses internet
with it, and what preflight saw. Answer:

- `y` to reboot it.
- `s` to skip it. The next run asks again.
- Anything else to stop the run.

With `--attended-continuous` there's one go-ahead at the start, there's no skip, and only core nodes and
devices on your own path still ask. If a device shouldn't go, exclude it in the plan. Plans made before this
option existed ask for every device.

The prompts need a terminal. A run started without one (in the background, say) stops at the first prompt
instead of rebooting.

## One data directory per round

The runner keeps its safety state in `data/` (or `FLEET_DATA_DIR`): proof, the stop and status files, host
keys, and DHCP moves. Run a whole round from one data directory. A shared server that everyone logs in to is
the easiest way to do that. To hand a round over, copy the data directory. The next person also needs the same
`FLEET_MGMT_NN`, or a new plan.

## Config files

### `versions.json`

This file defines what counts as fixed. Every tool reads it, including `survey/vuln-report.py`.

- `v6.fixed`: devices below this version get `v6.target`.
- `v7.fixed`: the lowest fixed version on each release line, for example `"7.23": "7.23.8"`. A line that isn't
  listed counts as vulnerable unless it's at or above `v7.allFixedFrom`. Betas and RCs always count as
  vulnerable.
- `v7.target`: the release vulnerable v7 devices get. It must be newer than the device. A device on a newer
  beta ends up in manual.
- With several advisories open, take the highest fixed version on each line.

A device gets whatever patched release its update channel offers. This doesn't have to be the target. A plan
keeps the versions it was made with, so plan again after editing this file.

### `planner.json`

This file lists NNs that a person decides about, each with a reason:

- `attended`: always attended. Use this for hubs with backup paths, which the model rates as low-risk.
- `exclude`: left out of the plan.

For a single plan, you can use `--attended-nn` and `--exclude-nn` instead.

## Troubleshooting downloads

The runner downloads on its own. Use the stager to look at downloads or undo them:

Check, changing nothing:

```bash
pnpm stage:fleet-upgrade --nn 227
```

Cancel a download (and delete any `.npk` files):

```bash
pnpm stage:fleet-upgrade --nn 227 --cancel
```

Downloads use RouterOS's own updater (`/system package update`). This was tested on real devices in Dec 2026:

- A download upgrades every installed package together.
- On RAM-disk devices, the download is held in RAM until the reboot. It doesn't appear as a file.
- A download installs on the next reboot of any kind.

## CLI reference

Every command also takes `--help`.

### Selecting devices

`upgrade:fleet`, `check:fleet-upgrade` and `stage:fleet-upgrade` all select devices from the plan. You must
give at least one filter, and when you give several, a device has to match all of them.

| Flag | Example |
|---|---|
| `--phase` | `--phase canary,automatic,attended` |
| `--night` | `--night 2` |
| `--wave` | `--wave 4,5` |
| `--nn` | `--nn 227,1934` |
| `--host` | `--host 10.69.2.27` |
| `--plan` | A plan file, its `data/<stamp>` folder, or its stamp (`20261202-045946`). Default: the newest plan |

### `pnpm upgrade:fleet`

| Flag | Default | What it does |
|---|---|---|
| `--reboot` | off (dry run) | Actually download and reboot |
| `--channel` | `long-term` | Update channel to download from: `long-term` or `stable` |
| `--window HH:MM-HH:MM` | `03:00-06:00` | Waves only start inside this local-time window. A run started early waits for it (up to 12 h) |
| `--ignore-window` | off | Start waves at any time |
| `--confirm` | off | Ask before every wave |
| `--attended-continuous` | off | Attended devices go without asking, after one go-ahead (core nodes and your own path still ask) |
| `--attended-gap N` | 60 | Seconds between attended waves |
| `--downstream-timeout N` | 600 | Seconds for routers cut off by an attended device to answer again |
| `--soak-hours N` | 20 | How long a release must have been running on a board class before it counts as proven |
| `--allow-unproven-release WHY` | — | Skip the proof check. `WHY` is saved in `results.json` |
| `--download-timeout N` | 600 | Seconds allowed for one device's download |
| `--ram-headroom-mib N` | 32 | Free RAM to keep after the download (RAM-disk devices) |
| `--space-margin-kib N` | 512 | Free flash to keep after the download (other devices) |
| `--binary-backup` | off | Also save a binary backup before rebooting (uses flash) |
| `--reboot-timeout N` | 900 | Seconds for a device to come back |
| `--settle-timeout N` | 600 | Seconds for OSPF, interfaces and wireless to return |
| `--stable-min N` | 60 | Only what was up this many minutes before the reboot must return |
| `--internet-timeout N` | 180 | Seconds for internet to work again |
| `--wireless-ratio R` | 0.8 | Share of stable mesh wireless peers that must return, rounded up |
| `--max-preflight-failed R` | 0.2 | Stop if more than this share of a wave is unreachable, or of its downloads fail |
| `--poll N` | 15 | Seconds between checks |
| `--workers N` | 16 | Devices checked at once |
| `--output-dir DIR` | `data/upgrade-<stamp>-<mode>` | Where results go |
| `--lsdb-window MIN` | 15 | Minutes of the OSPF LSDB to recheck each wave on. A `--reboot` run watches this long before its first wave |
| `--lsdb-interval SEC` | 30 | Seconds between LSDB polls |
| `--max-lsdb-age SEC` | 180 | Stop if the newest LSDB poll that worked is older than this when a wave is rechecked |
| `--ospf-api-prefix URL` | `OSPF_API_PREFIX` | The OSPF API to poll |
| `--no-lsdb-recheck WHY` | — | Trust the plan as made (plans from before the recheck). `WHY` is saved in `results.json` |

### `pnpm plan:fleet-upgrade`

| Flag | Default | What it does |
|---|---|---|
| `--mgmt-nn N` | `FLEET_MGMT_NN` | The NN the upgrade is run from. Use `none` for a plan you only want to read |
| `--exclude-nn 1,2` | — | Leave these NNs out |
| `--attended-nn N` | — | Always attend these NNs |
| `--canary-nn N` | — | Add a canary (it must be a leaf) |
| `--canaries N` | 12 | Number of automatic canaries (`0` for none) |
| `--max-wave-size N` | 25 | Devices per wave |
| `--max-installs-per-wave N` | 60 | Installs at risk per wave |
| `--attended-above N` | 15 | An outage bigger than this many installs is attended |
| `--waves-per-night N` | 15 | Automatic waves per night |
| `--attended-per-night N` | 6 | Attended waves per night |
| `--inventory FILE` | newest survey | The survey's `inventory.json` |
| `--lsdb-window MIN` | 15 | How long to watch the LSDB before planning. `0` takes one snapshot (not for a real round) |
| `--lsdb-interval SEC` | 30 | Seconds between LSDB polls |
| `--lsdb PATH` | live | Plan on saved snapshots: a plan's `upgrade-plan-<stamp>-lsdb/` folder, an LSDB-churn folder, or LSDB JSON files. Repeat for several |
| `--ospf-api-prefix URL` | `OSPF_API_PREFIX` | OSPF API base URL |
| `--no-meshdb` | — | Don't fetch installs (every node counts as 1) |
| `--no-uisp` | — | Don't use UISP |
| `--uisp-verify-tls` | off | Verify UISP's TLS certificate |
| `--fleet-exports DIR` | the data dir | RouterOS exports for the layer-2 model |
| `--no-link-model` | — | Plan on the LSDB alone |
| `--versions FILE` | `versions.json` | Fixed versions and targets |
| `--planner-config FILE` | `planner.json` | Attended and excluded NNs |
| `--no-planner-config` | — | Don't read `planner.json` |
| `--output-dir DIR` | next to the inventory | Where the plan goes |

### `pnpm check:fleet-upgrade`

This takes the device selection flags, plus `--workers N` (default 8). It checks the version, the default
route, and a ping from each device, and changes nothing. The exit code is 3 if any device fails.

### `pnpm stop:fleet-upgrade`

| Flag | What it does |
|---|---|
| `--reason TEXT` | Why you stopped the run (shown to the run and in the status file) |
| `--clear` | Remove the stop, so runs can start again |

### `pnpm stage:fleet-upgrade` (troubleshooting)

This takes the device selection flags, or `--from-survey DIR` with `--all-vulnerable` to work without a plan.

| Flag | Default | What it does |
|---|---|---|
| `--check` | on | Connect and check, changing nothing |
| `--download` | — | Download a patched release (the runner does this by itself) |
| `--cancel` | — | Cancel the download and delete `.npk` files |
| `--remove-uploads` | — | Delete `.npk` files left by the old upload-based staging |
| `--channel` | `long-term` | `long-term` or `stable` |
| `--stop-on-error` | off | Stop after the first device that errors |
| `--versions FILE` | `versions.json` | With `--from-survey`: the fixed versions |
| `--workers N` | 8 | Devices at a time |
| `--ram-headroom-mib N` / `--space-margin-kib N` / `--download-timeout N` | 32 / 512 / 600 | The same as for the runner |
| `--output-dir DIR` | `data/staging-<stamp>-<mode>` | Where results go |

## Tests

```bash
pnpm exec vitest run upgrade
```

These run end to end against [`fake-routeros.ts`](../lib/routeros/fake-routeros.ts), a fake RouterOS over
real SSH.

Not yet confirmed on real hardware:

- whether `/system reboot` over SSH asks `[y/N]` (both cases are handled);
- the host-key check against real devices;
- free space on the 16 MB OmniTiks.
