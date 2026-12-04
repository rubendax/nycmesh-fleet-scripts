# Fleet upgrade

Upgrades the fleet's MikroTiks to a fixed RouterOS version, in waves planned so that as few members as possible
lose internet at once. These tools were built for the September 2026 CVEs and reused for CVE-2026-84411.

| Step | Command | Changes devices? |
|---|---|---|
| Plan the waves | `pnpm plan:fleet-upgrade` | No. It doesn't connect to anything |
| Download and reboot to install | `pnpm upgrade:fleet` | Only with `--reboot` |
| Call off a run, from anywhere | `pnpm stop:fleet-upgrade` | No. Runs stop at their next safe point |
| Check or undo a download (troubleshooting) | `pnpm stage:fleet-upgrade` | Only with `--download` / `--cancel` / `--remove-uploads` |
| Check afterwards | `pnpm check:fleet-upgrade` | No. It runs prints, plus a ping from each device |

The plan sorts devices into four **phases**:

- **canary:** a small sample, upgraded first. They prove each new release on each board class (see
  [Proof](#proof-per-release-and-board-class)).
- **automatic:** most of the fleet, in parallel waves.
- **attended:** big hubs, one at a time, with a person at the terminal (confirming each one, or once
  with `--attended-continuous`).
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
- There are no package files to collect: each device downloads its release from MikroTik with RouterOS's own
  updater (see [Stager](#stager)). `v6.target` / `v7.target` are what the planner reports; a device gets
  whatever patched release its update channel offers.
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

**4. One operator per round.** Each person's results stay on their own machine, in `data/` (or
`FLEET_DATA_DIR`). The runner reads its safety state from there:

- the **proof**: which releases came back healthy, soaked and were re-checked, on which board classes (every
  `upgrade-*-reboot/results.json`);
- the **stop file** and the **status file** (see [Stopping a run](#stopping-a-run-and-its-status));
- where DHCP devices moved to, and the host keys the survey recorded.

Someone else's machine doesn't have any of that. Their runner would find no release proven and start over
with canaries, and a stop written on one machine doesn't reach a run on another. Don't get past missing
proof with `--allow-unproven-release`: that exists for a different situation. So run a round from start to
finish from one data directory: one person's machine, or a shared server that everyone logs in to (the
easiest way to let several volunteers watch and stop a run). To hand a round over, copy the whole data
directory (and `known-hosts.json`, if `FLEET_KNOWN_HOSTS` points elsewhere) to
the next person's `FLEET_DATA_DIR`. They also need the same `FLEET_MGMT_NN`, or a new plan.

## Runbook

Run each command from the repo root. Each one is safe to paste on its own.

### 0. Prepare

```bash
pnpm survey:fleet          # full survey from THIS machine (records host keys; partial runs are ignored)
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

### 1. Dry run

```bash
pnpm upgrade:fleet --phase canary,automatic   # preflight, baselines and config backups; downloads and reboots nothing
```

There's no separate download step. The runner downloads each wave's release right before rebooting that
wave, and cancels the download on any device it then doesn't reboot. So nothing sits downloaded, waiting to
install on some other reboot (a power cut, the watchdog, the `low-memory.reboot` script). See "Runner" below.

### 2. Canaries, then the rest: one command

```bash
pnpm upgrade:fleet --phase canary,automatic --reboot
```

This one command runs for about a day:

1. It waits for the window (03:00–06:00) and reboots the canaries (wave 0).
2. It waits for them to soak: `--soak-hours` (default 20) after they came back, then the next window. That's
   normally the following night. The log and the status file say until when. **This is your time to call
   off the rest:** look at the canaries, and if anything is wrong, `pnpm stop:fleet-upgrade --reason "..."`.
3. In the next window it re-checks the canaries (still on the release, not rebooted since, OSPF and
   internet as after the upgrade), then goes on with the automatic waves. A failed re-check stops the run.
4. The window closes at 06:00: the run stops there ("outside the window"). Rerun the same command the next
   evening. Upgraded devices are skipped, the proof is already there, and it carries on with the waves left.

Run it somewhere that stays up for a day: a shared server, in `tmux` or `screen`, is best. On a Mac:
`caffeinate -i pnpm upgrade:fleet ...`. If it's interrupted (a crash, a closed laptop), rerun the same
command: `results.json` is written after every wave, so nothing it did is lost. If the canaries' soak is
already over, it re-checks them and carries on.

### 3. The attended night

```bash
pnpm upgrade:fleet --phase attended --reboot     # read "The attended night" first
pnpm upgrade:fleet --phase attended --reboot --attended-continuous   # the same, asking once
```

Attended devices also need their release proven on their board class. By now it normally is, through the
canaries and automatic waves.

### 4. Afterwards

```bash
pnpm check:fleet-upgrade --phase canary,automatic,attended
pnpm audit:fleet               # optional: the full compromise audit (the runner did the critical checks)
pnpm survey:fleet
pnpm plan:fleet-upgrade        # anything left over is the manual list
```

The check rates each device:

- `ok`: upgraded, with internet. Any patched version counts, not just the target, since RouterOS's own
  updater may have installed another patched release.
- `old`: not upgraded yet (for example, left out of its wave), but with internet.
- `FAIL`: unreachable, the wrong device, no default route, or no internet. Only `FAIL` makes the exit code 3.

**If the runner stops**, it says why. Look at the device, then rerun the same command. Devices that are
already upgraded are skipped.

## The attended night

Attended devices are the ones where a stuck reboot hurts most:

- hubs whose outage would cut off more than `--attended-above` installs (worst case: see "Layer 2" below);
- devices on your own path to the fleet;
- the NNs listed in `planner.json`.

They go one at a time, smallest outage first.

Before the night:

- Read the plan's attended waves: which hubs go, and which NNs go down with each one.
- Have someone who can reach the bigger hubs available by phone.
- Sit at the terminal. If no one is there to answer, attended waves stop instead of rebooting.
- Do the dry run (`pnpm upgrade:fleet --phase attended`). For each device it lists the routers its reboot cuts
  off that answer now (see "Downstream check" below).

Each prompt shows the device, why it's attended, who loses internet, and what preflight saw. Answer:

- `y` to reboot it.
- `s` to skip it. The next run asks again. If a later device depends on a skipped one, its prompt warns you.
- Anything else (or Enter) to stop the run.

### `--attended-continuous`: ask once

With `--attended-continuous`, the runner lists the night's attended devices in order and asks once before
the first wave. After that, attended devices go one after another without asking. These still ask first:

- core nodes (exits, Supernodes, POPs);
- devices on the runner's own path to the fleet.

Plans record why each device is attended (`attended_because` in the CSV), and the plan's attended waves
say "asks first" or "goes on its own". A plan made before this option existed doesn't record that, so every
attended device asks. Re-plan to run them continuously.

There's no skip in continuous mode. Read the plan and `--exclude-nn` anything that shouldn't go tonight.
`--confirm` still asks before every wave.

### Downstream check (every attended wave)

The device's own health check only looks at the device. So for attended waves, the runner also checks the
routers its reboot cuts off: every router in the plan at an NN in its outage (worst case), in any phase.

- Just before the reboot, it notes which of them accept a connection on port 22 (no login, two tries).
- Once the device is back healthy, each of those must answer again within `--downstream-timeout`
  (default 600 s). One answer is enough, so a flaky link isn't a failure.
- If one doesn't answer, the device is marked failed and the run stops, even though the device itself
  upgraded.
- Routers that didn't answer before the reboot aren't required. NNs with no router in the plan (routerless
  nodes, non-MikroTik routers) can't be checked. The dry run and the prompt list both.

Then `--attended-gap` (default 60 s) passes before the next wave. That gives what the check can't see
(routerless nodes, members' own routers) time to come back. Ctrl-C during the gap stops the run.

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
| Layer-2 evidence from other exports | `pnpm plan:fleet-upgrade --fleet-exports DIR` |
| On the LSDB alone (no layer-2 model) | `pnpm plan:fleet-upgrade --no-link-model` |

How it plans:

- **Inputs:** the survey (its inventory and RouterOS exports), the live OSPF LSDB, active installs from MeshDB,
  and UISP (to count routerless nodes under their AP's node, and for its stations and radio links).
- **Outage model:** a device's outage is the nodes that lose every route to an exit while it reboots, plus any
  routers your machine can no longer reach. A bridged radio is modelled as its router going down, which is a
  safe overestimate. Broadcast segments the router hosts go down with it. 10.70.x routers (POP edge routers,
  VPN servers, supernode VMs) count at the node they're cabled into.
- **Layer 2:** the LSDB says which routers are OSPF neighbours, not how they're cabled. Mesh and WDS bridges are
  port-isolated and MikroTik APs don't forward between stations, so two routers hanging off a third node's
  bridge are normally adjacent to it, not to each other. Where that breaks down, an A–B adjacency physically
  runs through the third node's equipment and fails when that equipment reboots. Trusting it would make the
  installs behind it look as if they could reroute. The planner marks these adjacencies
  ([`lib/link-model.ts`](../lib/link-model.ts)), from the newest export of each device under the data dir
  and UISP:
  - **runs through** the device, when its mesh/wds bridge has OSPF and no port isolation, both ends are
    stations of its AP (and the AP doesn't isolate them), or it relays a dedicated link's VLAN at layer 2
    (a switch, say);
  - **may run through** it (worst case), when a router neighbouring both ends has no export, or both ends
    reach its node over different radios and could meet in its switch.

  Both go down with the device. The worst case decides everything about safety: attended, order, waves, and
  installs per wave. The plan shows it as "N (up to M)" when it's bigger. Exports are only as fresh as the last
  survey, and the plan notes how many routers have one. Re-survey after re-cabling a hub.
- **Order:** downstream before upstream, and radios before their router.
- **Waves:** devices share a wave only if their outages don't overlap and neither is the other's backup. Waves
  are capped by device count and by installs at risk.
- **Core nodes:** every device at an exit (from the LSDB) or a Supernode/POP (from MeshDB) is attended,
  whatever the outage model says: backup paths make it rate them low-risk. So they're never automatic and
  never canaries.
- **Canaries:** leaf devices, one per board/architecture class before a second from any class, fewest installs
  first. The plan explains why it picked each one. They are a coverage sample, not a list of devices someone
  can drive to.
- **Manual** devices are ones the planner couldn't reach, couldn't place in OSPF, or has no newer fixed v7
  release for. The runner never touches them. Upgrade them by hand, or fix them and re-survey, then re-plan.
  If an automatic or attended device sits upstream of a manual one, the plan warns you.

## Stager

The runner downloads by itself, right before each wave reboots, using the stager's own per-device code:
every check below applies. Use the stager directly to look at devices or undo a download:

| What | Command |
|---|---|
| Check only (the default) | `pnpm stage:fleet-upgrade --phase canary` |
| Download | `pnpm stage:fleet-upgrade --phase canary --download` |
| From the stable channel instead of long-term | `pnpm stage:fleet-upgrade --phase canary --download --channel stable` |
| Undo: cancel the download, delete package files | `pnpm stage:fleet-upgrade --nn 227 --cancel` |
| Delete package files left by the old upload-based staging | `pnpm stage:fleet-upgrade --phase automatic --remove-uploads` |
| Without a plan: every vulnerable device in a survey | `pnpm stage:fleet-upgrade --from-survey data/<stamp> --all-vulnerable --download` |

The stager uses **RouterOS's own updater** (`/system package update`). Tested on real devices in Dec 2026:

- The download upgrades **every installed package** together: `routeros` and all enabled extra packages
  (`wireless`, `wifi-qcom`, `gps`, `tr069-client`…). Shown on v7 (NN168 with `wifi-qcom`, NN4462 with
  `wireless`) and on v6 (a spare OmniTIK with ten extra packages, all back on 6.49.23 and enabled).
- The download isn't a file: `/file print` and SFTP don't show it. On RAM-disk devices (most OmniTiks and SXTs)
  it's held in RAM until the reboot.
- `/system package update cancel` removes a finished download.

`--download`, per device:

1. Checks that the identity matches and the device still needs the upgrade.
2. Checks that nothing else waits to install: no `.npk` file in the root directory (`--remove-uploads` deletes
   old ones), and no other download. A download of a release we wouldn't upgrade to (unpatched, testing, older,
   or v6 → v7) is reported as `update-pending` and left alone; `--cancel` removes it.
3. Checks there's room, using an estimate of the download (main package plus extra packages). On RAM-disk
   devices, 32 MiB must still be free afterwards (`--ram-headroom-mib`). Otherwise the fleet's
   `low-memory.reboot` script would reboot the device, and install the download, between 02:00 and 03:00.
4. Sets the update channel (`--channel`, default `long-term`; never `upgrade`, `testing` or `development`) and
   checks for updates. Only a **patched release** (`versions.json`), **newer** than installed, on the **same
   major version** is downloaded. It needn't be the planner's target: 7.24.6 is fine, since 7.24 is fixed from
   7.24.3.
5. Downloads, and checks the status says `Downloaded`. A download that doesn't finish is cancelled.
6. Measures free RAM (or flash) again. If the real download left too little, it's cancelled.

A device that already has a patched release downloaded from our channel is `already-downloaded`. A patched
download from another channel (someone ran `/system package update download` on `stable`, say) is cancelled
and replaced with one from our channel. The runner does the same right before the reboot: it never reboots
into another channel's download. The summary lists which releases are waiting on how many devices.

## Runner

| What | Command |
|---|---|
| Dry run | `pnpm upgrade:fleet --phase canary,automatic` |
| Canaries, the soak, then the rest | `pnpm upgrade:fleet --phase canary,automatic --reboot` |
| The same, Mac stays awake | `caffeinate -i pnpm upgrade:fleet --phase canary,automatic --reboot` |
| A shorter soak (hours) | `pnpm upgrade:fleet --phase canary,automatic --reboot --soak-hours 6` |
| One wave, asking first | `pnpm upgrade:fleet --wave 12 --reboot --confirm` |

For each wave, the runner:

1. **Runs preflight.** It checks identity, that the device still needs the upgrade, and that no `.npk` file
   is waiting to install. It saves the device's log (`<NN>-<host>.log` in the run's folder), since the reboot
   clears it. It also runs the compromise audit's critical checks: the attackers' `ops` account, exploit or
   attacker-address log lines, RouterOS 7's Flagged status. A device showing any of them is
   `compromise-signs`. It isn't rebooted (an upgrade doesn't remove an account), and the summary lists it
   under `SIGNS OF COMPROMISE`, exit code 3. The rest of the run carries on. If its users or log can't be
   read, preflight fails. With nothing downloaded yet, the stager's check must find room for the download
   (RAM on RAM-disk devices). A patched release already downloaded from our channel (`--channel`, default
   `long-term`) is used, if its release is proven for the device's board class. It saves the config export,
   and `--binary-backup` also saves a binary backup. It then records a baseline: OSPF neighbours, running
   interfaces, wireless peers, internet pings, and every enabled package.
   - A device that fails preflight is left out of the wave. If more than 20% of the wave can't be reached
     at all (no SSH session, or a command timed out; `--max-preflight-failed`), the run stops and names
     them. Devices that answer but aren't ready (no room for the download, wrong identity, a `.npk`
     waiting) are left out without counting towards that.
   - Devices with an `update-pending` download (a release we wouldn't upgrade to) are skipped, and don't count
     as failures.
2. **Downloads**, after any prompt, right before the reboot. The stager's per-device code checks again,
   checks for updates on our channel, and downloads the patched release it offers. Outside the canary phase,
   that release must be proven on the device's board class ([Proof](#proof-per-release-and-board-class)), or
   nothing is downloaded. A device whose download doesn't happen is `not-downloaded`: left out, not a failure. If more than `--max-preflight-failed` of the downloads fail
   outright, the run stops (MikroTik's update server, or the path to it).
3. **Reboots** every device that has its download, all at once.
4. **Waits for each device to come back** on the downloaded release (`--reboot-timeout`, default 900 s).
   - A device that couldn't be sent the reboot is `not-rebooted`. That isn't a failure, and the next run
     picks it up.
   - A device whose management IP comes from DHCP (such as a member SXT) may come back at a new address. The
     runner finds it through its neighbours' tables. It logs in only if the identity **and** host key match,
     then reports the move as a warning, so you can update MeshDB and monitoring.
5. **Waits for the device to settle** (`--settle-timeout`, default 600 s). It waits for the parts of the
   baseline that were stable, meaning up for at least `--stable-min` (60) minutes before the reboot:
   - OSPF neighbours back in Full;
   - the same wired interfaces running;
   - at least 80% of mesh wireless peers (`--wireless-ratio`).

   It ignores members' phones and laptops, WDS registrations (those are checked through OSPF instead), and
   whether AP interfaces are running. All of these fail healthy devices at night.
6. **Checks internet**, the check that matters most. It pings 1.1.1.1 (or 8.8.8.8) from the device and, for a
   bridged radio, from the node's router. Every path that worked before the reboot must work again within
   `--internet-timeout` (180 s).
7. **Checks packages.** Every package enabled before the reboot must be enabled on the new version. A lost
   package (a radio, `gps`, `tr069-client`…) is lost functionality, so it fails the device.
8. **Stops after this wave if any device failed.**
9. **Cancels leftover downloads.** On any device of the wave that has a download but wasn't rebooted into it
   (skipped or refused at the prompt, Ctrl-C, the window closing, a stop, or it couldn't be reached to send
   the reboot), the download is cancelled. If one can't be cancelled, it gets a warning, and the summary
   prints `STILL DOWNLOADED, NOT REBOOTED` with the `pnpm stage:fleet-upgrade --host ... --cancel` command.

Other behaviour:

- **Time window:** waves only start between 03:00 and 06:00 (`--window`; skip it with `--ignore-window`). A
  run started before the window waits for it to open (up to 12 hours), and after a soak it waits for the next
  window. The window is checked again after each prompt and after the downloads, so nothing is rebooted
  after the window closes.
- **Ctrl-C** once is a safe stop (so is `pnpm stop:fleet-upgrade`). A wave that's already rebooting is finished and checked, then the run stops.
  Pressing it again quits immediately. Devices already rebooted still upgrade, but nothing checks them, so run
  `pnpm check:fleet-upgrade` afterwards. Quitting during the downloads can leave downloads behind: cancel
  them with `pnpm stage:fleet-upgrade` (same selection) `--cancel`.

## Proof per release and board class

Outside the canary phase, a device only gets a release that's **proven** on its board class, e.g. "OmniTIK 5
PoE ac (mipsbe)". Proven means: devices of that class came back healthy on that release in a `--reboot` run,
at least `--soak-hours` (default 20) ago, and the latest re-check of them passed. The proof comes from every
earlier `--reboot` run in the data directory, whatever plan it used. So a release proven last week is still
proven: a new plan doesn't need new canaries for it.

- **Soaking:** devices came back on it less than the soak ago. A wave that needs it waits (see the runbook).
- **Re-check:** soaked, not re-checked yet, or the last re-check failed. Right before the first wave that
  needs it, the runner re-checks the oldest few (up to 5): still on the release, not rebooted since (no crash
  or watchdog), an OSPF neighbour in Full if it had one, internet from every path that worked after the
  upgrade. Unreachable is a failure. Any failure stops the run, and the next run re-checks again.
- **Proven:** the latest re-check passed.
- **Nothing yet:** no device of that board has taken the release. Then its architecture ("mipsbe") counts,
  through any board on it. The run notes that ("proven on its architecture"). With nothing on the
  architecture either, the device is left out (`not-downloaded`).

Proof is per release. If MikroTik ships a new release on the channel mid-rollout, devices that would get it
are left out (or the run waits for it to soak, if this run's canaries took it) until it's proven.
`--allow-unproven-release "reason"` lifts the check for a run; the reason is recorded in `results.json`.

The runner prints each class's proof at the start. To make the plan's canaries cover every class, the planner
picks one per board class before a second from any.

## Stopping a run, and its status

```bash
pnpm stop:fleet-upgrade --reason "NN227 lost a radio after the canary night"
pnpm stop:fleet-upgrade --clear      # allow runs again
```

The stop writes `STOP-upgrade.txt` in the data directory. Every runner on that data directory checks for it
before each wave, while it waits (for the soak or the window), and between attended devices, and stops there.
A wave already rebooting is finished and checked first, as with Ctrl-C. The file stays until it's cleared,
so no new `--reboot` run starts either.

A `--reboot` run keeps `upgrade-status.txt` in the data directory up to date: what it's doing or waiting for,
and until when. Its folder's `results.json` is written after every wave.

## Tests

```bash
pnpm exec vitest run upgrade
```

These include end-to-end runs against `lib/routeros/fake-routeros.ts`, a fake RouterOS over real SSH and SFTP.
It can simulate reboots, failed installs, devices that never come back, and slow OSPF.

**Not yet confirmed on real hardware:**

- whether `/system reboot` over SSH asks `[y/N]` (both cases are handled);
- the host-key check against real devices;
- free space on the 16 MB OmniTiks.
