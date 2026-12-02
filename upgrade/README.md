# Fleet upgrade

Upgrades the fleet's MikroTiks to a fixed RouterOS version, in waves planned so that as few members as possible
lose internet at once. These tools were built for the September 2026 CVEs and reused for CVE-2026-84411.

| Step | Command | Changes devices? |
|---|---|---|
| Plan the waves | `pnpm plan:fleet-upgrade` | No. It doesn't connect to anything |
| Stage the package | `pnpm stage:fleet-upgrade` | Only with `--upload` / `--unstage`, which add or remove `.npk` files |
| Reboot to install | `pnpm upgrade:fleet` | Only with `--reboot` |
| Check afterwards | `pnpm check:fleet-upgrade` | No. It runs prints, plus a ping from each device |

The plan sorts devices into four **phases**:

- **canary:** a small sample, upgraded first.
- **automatic:** most of the fleet, in parallel waves.
- **attended:** big hubs, one at a time, with a person confirming each one.
- **manual:** devices these tools can't upgrade, so a person has to do them.

You need `.env` set up as described in the [top-level README](../README.md), including `FLEET_MGMT_NN`.

## Before each round

**1. `versions.json`: what counts as fixed.** Edit this for a new advisory. Every tool reads it, including
`survey/vuln-report.py`.

- `v6.fixed`: devices below this version get `v6.target`.
- `v7.fixed`: the lowest fixed version on each release line, e.g. `"7.23": "7.23.8"`. A line that isn't listed
  is vulnerable, unless it's at or above `v7.allFixedFrom`. Betas and RCs always count as vulnerable.
- `v7.target`: what vulnerable v7 devices get. Prefer a long-term release. It must be newer than the device,
  because RouterOS won't install an older package. A device on a newer beta therefore ends up in manual.
- When several advisories are open, take the highest fixed version per line across all of them.
- Put the target's `.npk` files and their `SHA256SUMS` in `routeros-binaries/`. On v7, that means the main
  package **plus every enabled extra package** (`wireless`, `wifi-qcom`, …).
- A plan saves the versions it was made with. If you edit this file mid-round, re-plan to pick up the change.

**2. `planner.json`: NNs that a person decides about.** Each entry needs a reason.

- `attended`: always upgraded one at a time with a prompt, whatever the outage model says. Use this for hubs
  with backup paths, which the model rates as low-risk.
- `exclude`: left out of the plan.
- To change one plan without editing the file, use `--attended-nn` / `--exclude-nn`.

**3. `FLEET_MGMT_NN`: where you run it from.** Rebooting a device on the path between your machine and the
fleet cuts you off, so the plan treats those devices as attended. That means a plan is only valid from the
NN it was made for. The runner refuses `--reboot` if your `FLEET_MGMT_NN` doesn't match the plan's. If someone
else made the plan, re-plan.

## Runbook

Run each command from the repo root. Each one is safe to paste on its own.

### 0. Prepare

```bash
pnpm survey:fleet          # full survey from THIS machine (records host keys; partial runs are ignored)
pnpm audit:fleet           # before any reboot: device logs are in RAM and lost on reboot
pnpm plan:fleet-upgrade    # check planner.json first
```

Read the plan it prints (`data/<stamp>/upgrade-plan-*.md`). Pay particular attention to the canaries,
attended waves and warnings.

Every upgrade command uses the **newest plan** under `data/` unless you pass `--plan`, and prints which plan
it's using (`(newest)` or `(NOT the newest plan)`). To use an older plan, pass any of:

```bash
--plan 20261202-045946                                   # its stamp (or enough of the start to be unique)
--plan data/20261202-044810                              # the survey folder it's in
--plan data/20261202-044810/upgrade-plan-20261202-045946.json
```

If you re-plan mid-round, later commands pick up the new plan, which can move devices between phases,
nights and waves. Read it first, or pass `--plan <old stamp>` to keep going with the plan you reviewed.

### 1. Stage the package

```bash
pnpm stage:fleet-upgrade --phase canary,automatic,attended                          # check only
pnpm stage:fleet-upgrade --phase canary,automatic,attended --upload  # upload
```

Staging can happen any time before the upgrade. A staged device installs the package on its next reboot.
(upload could be replaced with `/system package update download`)

### 2. Dry run

```bash
pnpm upgrade:fleet --phase canary      # preflight, baselines and config backups; no reboots
```

### 3. Canary night (03:00–06:00)

```bash
pnpm upgrade:fleet --phase canary --reboot
```

### 4. Main nights

```bash
pnpm upgrade:fleet --phase automatic --reboot
pnpm upgrade:fleet --phase attended --reboot     # its own night; read "The attended night" first
```

These refuse to run until every canary has an `upgraded` result from a `--reboot` run (the **canary gate**).
`--canary-override "reason"` bypasses the gate, and the reason is recorded in `results.json`.

### 5. Afterwards

```bash
pnpm check:fleet-upgrade --phase canary,automatic,attended
pnpm audit:fleet
pnpm survey:fleet
pnpm plan:fleet-upgrade        # anything left over is the manual list
```

The check rates each device:

- `ok`: upgraded, with internet. Any patched version counts, not just the target, since RouterOS's own
  updater may have installed another patched release.
- `old`: not upgraded yet (for example, not staged), but with internet.
- `FAIL`: unreachable, the wrong device, no default route, or no internet. Only `FAIL` makes the exit code 3.

**If the runner stops**, it says why. Look at the device, then rerun the same command. Devices that are
already upgraded are skipped.

## The attended night

Attended devices are the ones where a stuck reboot hurts most:

- hubs whose outage would cut off more than `--attended-above` installs;
- devices on your own path to the fleet;
- the NNs listed in `planner.json`.

They go one at a time, smallest outage first.

Before the night:

- Read the plan's attended waves: which hubs go, and which NNs go down with each one.
- Have someone who can reach the bigger hubs available by phone.
- Sit at the terminal. If no one is there to answer, attended waves stop instead of rebooting.

Each prompt shows the device, why it's attended, who loses internet, and what preflight saw. Answer:

- `y` to reboot it.
- `s` to skip it. The next run asks again. If a later device depends on a skipped one, its prompt warns you.
- Anything else (or Enter) to stop the run.

---

# Reference

## Planner

| What | Command |
|---|---|
| More canaries (default 12; `0` for none) | `pnpm plan:fleet-upgrade --canaries 20` |
| Add a canary, e.g. one someone can physically reach | `pnpm plan:fleet-upgrade --canary-nn 227` |
| Bigger waves, fewer of them | `pnpm plan:fleet-upgrade --max-wave-size 75 --waves-per-night 12` |
| No MeshDB or UISP (every node counts as 1 install) | `pnpm plan:fleet-upgrade --no-meshdb --no-uisp` |
| Offline, from a saved LSDB | `pnpm plan:fleet-upgrade --lsdb FILE --no-meshdb --no-uisp` |

How it plans:

- **Inputs:** the survey, the live OSPF LSDB, active installs from MeshDB, and UISP (to count routerless nodes
  under their AP's node).
- **Outage model:** a device's outage is the nodes that lose every route to an exit while it reboots, plus any
  routers your machine can no longer reach. A bridged radio is modelled as its router going down, which is a
  safe overestimate.
- **Order:** downstream before upstream, and radios before their router.
- **Waves:** devices share a wave only if their outages don't overlap and neither is the other's backup. Waves
  are capped by device count and by installs at risk.
- **Canaries:** leaf devices, one per board/architecture class before a second from any class, fewest installs
  first. The plan explains why it picked each one. They are a coverage sample, not a list of devices someone
  can drive to.
- **Manual** devices are ones the planner couldn't reach, couldn't place in OSPF, or has no newer fixed v7
  release for. The runner never touches them. Upgrade them by hand, or fix them and re-survey, then re-plan.
  If an automatic or attended device sits upstream of a manual one, the plan warns you.

## Stager

| What | Command |
|---|---|
| Check only (the default) | `pnpm stage:fleet-upgrade --phase canary` |
| Upload and verify | `pnpm stage:fleet-upgrade --phase canary --upload` |
| Remove our package | `pnpm stage:fleet-upgrade --nn 227 --unstage` |
| Also remove older `routeros-*.npk` uploads | `pnpm stage:fleet-upgrade --nn 369 --unstage --remove-stale` |
| v6 device with extra packages, letting them go | `pnpm stage:fleet-upgrade --host 10.69.73.25 --upload --allow-extra-packages` |
| Without a plan: every vulnerable device in a survey | `pnpm stage:fleet-upgrade --from-survey data/<stamp> --all-vulnerable --upload` |
| Show local package checksums | `pnpm stage:fleet-upgrade --print-checksums` |

Before uploading to a device, the stager checks that:

- the identity matches and the device still needs the upgrade;
- there's a package for its architecture;
- no other `.npk` is waiting to install;
- there's enough space. On RAM-disk devices (most OmniTiks and SXTs), 32 MiB must still be free afterwards
  (`--ram-headroom-mib`). Otherwise the fleet's `low-memory.reboot` script would reboot the device, and install
  the package, between 02:00 and 03:00.

**Extra packages** are packages that aren't part of the main one, such as `gps` or `wireless`:

- If `routeros-binaries/` has a matching `<name>-<target>-<arch>.npk`, it's staged alongside. This is how the
  Cubes keep `gps`.
- On v6, any other extra package (such as `tr069-client`) blocks the device unless you pass
  `--allow-extra-packages`.
- On v7, a missing extra package always blocks the device, because without `wireless` or `wifi-qcom` it would
  lose its radios.

**RouterOS's own updater:** if a device has already downloaded a release through `/system package update`,
that release installs on the next reboot, and it can't be reliably removed. (NN4462 came back on 7.25.1
instead of 7.24.7.) The download doesn't show up as a file, so the stager reads
`/system package update print`:

- **A patched release, finished downloading** (`status: Downloaded…`): the device is `staged-by-updater`,
  and nothing is uploaded. It needn't be our target: 7.24.6 from the long-term channel is fine, because 7.24
  is fixed from 7.24.3 (`versions.json`). It must be newer than what's installed, and on the same major
  version (no v6 → v7). The updater upgrades every installed package (`wireless`, `gps`…) together.
- **Anything else** (an unpatched or older release, a v6 → v7 jump, a testing release, or still
  downloading): the device is `update-pending` and left alone. This doesn't count as blocked.
- **Unreadable:** the device is blocked, since a pending download can't be ruled out.

Only the updater's own download is trusted, as RouterOS reports it. Next to it, only our own complete upload
is allowed (in which case either may install); any other `.npk` file blocks the device, whatever its
version.

**Uploads:**

- Every upload is size-checked and read back for a SHA-256 comparison. If anything fails, everything uploaded
  to that device in this run is deleted.
- Reruns skip packages that are already staged.
- `*.auto.npk` names are never used, because RouterOS would install those immediately.

## Runner

| What | Command |
|---|---|
| Dry run | `pnpm upgrade:fleet --phase canary` |
| Reboot a phase | `pnpm upgrade:fleet --phase canary --reboot` |
| Start early and wait for the window (Mac stays awake) | `caffeinate -i pnpm upgrade:fleet --phase canary --reboot --wait-for-window` |
| One wave, asking first | `pnpm upgrade:fleet --wave 12 --reboot --confirm` |

For each wave, the runner:

1. **Runs preflight.** It checks identity, that the device still needs the upgrade, and that exactly our
   package is staged. It saves the config export, and `--binary-backup` also saves a binary backup. It then
   records a baseline: OSPF neighbours, running interfaces, wireless peers and internet pings.
   - A device that fails preflight is left out of the wave. If more than 20% of the wave fails
     (`--max-preflight-failed`), the run stops.
   - A device whose updater has a patched release downloaded counts as staged, with no upload of ours
     needed, and is rebooted with the wave. It's checked like any other afterwards, against the updater's
     version: it must come back on it, back to its baseline, with its extra packages still enabled. If our
     own upload is staged too, ours must be complete, and coming back on either version is fine.
   - Devices with any other `update-pending` download are skipped, and don't count as failures.
2. **Reboots** every device that passed, all at once.
3. **Waits for each device to come back** on the target version (`--reboot-timeout`, default 900 s).
   - A device that couldn't be sent the reboot is `not-rebooted`. That isn't a failure, and the next run
     picks it up.
   - A device whose management IP comes from DHCP (such as a member SXT) may come back at a new address. The
     runner finds it through its neighbours' tables. It logs in only if the identity **and** host key match,
     then reports the move as a warning, so you can update MeshDB and monitoring.
4. **Waits for the device to settle** (`--settle-timeout`, default 600 s). It waits for the parts of the
   baseline that were stable, meaning up for at least `--stable-min` (60) minutes before the reboot:
   - OSPF neighbours back in Full;
   - the same wired interfaces running;
   - at least 80% of mesh wireless peers (`--wireless-ratio`).

   It ignores members' phones and laptops, WDS registrations (those are checked through OSPF instead), and
   whether AP interfaces are running. All of these fail healthy devices at night.
5. **Checks internet**, the check that matters most. It pings 1.1.1.1 (or 8.8.8.8) from the device and, for a
   bridged radio, from the node's router. Every path that worked before the reboot must work again within
   `--internet-timeout` (180 s).
6. **Checks extra packages.** It confirms that packages staged alongside (`gps`) came back enabled. If not,
   that's a warning, not a failure.
7. **Stops after this wave if any device failed.**

Other behaviour:

- **Time window:** waves only start between 03:00 and 06:00 (`--window`; skip it with `--ignore-window`). The
  window is checked again after each prompt, so a prompt left waiting won't reboot anything after the window
  closes.
- **Ctrl-C** once is a safe stop. A wave that's already rebooting is finished and checked, then the run stops.
  Pressing it again quits immediately. Devices already rebooted still upgrade, but nothing checks them, so run
  `pnpm check:fleet-upgrade` afterwards.

## Tests

```bash
pnpm exec vitest run upgrade
```

These include end-to-end runs against `lib/routeros/fake-routeros.ts`, a fake RouterOS over real SSH and SFTP.
It can simulate reboots, failed installs, devices that never come back, and slow OSPF.

**Not yet confirmed on real hardware:**

- whether `/system reboot` over SSH asks `[y/N]` (both cases are handled);
- that a staged `gps` package installs along with the main one (the runner warns if not);
- the host-key check against real devices;
- free space on the 16 MB OmniTiks.
