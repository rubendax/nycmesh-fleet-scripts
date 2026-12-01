# Fleet upgrade

Tools for upgrading the fleet's MikroTiks to a fixed RouterOS version. They were built for the September 2026
vulnerabilities and reused for CVE-2026-84411. Run them from a machine on the mesh, from the repo root, with
`.env` present (see the [top-level README](../README.md)), including `FLEET_MGMT_NN`: the NN where that machine
joins the mesh.

## Overrides: edit `planner.json`

The planner models outages from the survey and OSPF, but two things only a person knows are in
[`planner.json`](planner.json), each with a reason. Check it before each round.

- `attended`: always one at a time, with a `[y/N]` first, whatever the outage model says (e.g. hubs with
  backup paths, which the model rates as low-risk).
- `exclude`: left out of the plan.
- `--attended-nn` and `--exclude-nn` add NNs for one plan. `--planner-config FILE` or
  `FLEET_UPGRADE_PLANNER` uses another file; `--no-planner-config` uses none.
- Canaries are not listed here. The planner picks them from the survey: leaf devices, one
  board/architecture class at a time, least installs first, up to `--canaries` (default 12).
  `--canary-nn` adds one device for a single plan, e.g. one someone can physically reach tonight.
- The plan's `.md` lists every canary with the reason it was picked, and every named attended/excluded NN.

## Where you run it from: `FLEET_MGMT_NN`

A device on the path between the runner and the rest of the fleet is attended: rebooting it cuts the runner
off. So the plan is only right for the NN it was made for. The planner requires `FLEET_MGMT_NN` (or
`--mgmt-nn`), and `pnpm upgrade:fleet --reboot` needs `--plan FILE` and refuses unless `FLEET_MGMT_NN`
matches the plan's.
If someone else made the plan from somewhere else, re-plan. `--mgmt-nn none` makes a plan to read only;
the runner warns about it.

## Versions: edit `versions.json` for a new advisory

Which versions count as fixed, and what v6 and v7 devices get, are in [`versions.json`](versions.json). The
planner, stager, runner, after-upgrade check and `survey/vuln-report.py` all read it (`--versions FILE` or
`FLEET_UPGRADE_VERSIONS=FILE` to use another one).

- `v6.fixed`: anything below it is upgraded to `v6.target`.
- `v7.fixed`: the lowest fixed version on each release line (`"7.23": "7.23.8"`). A line that isn't listed is
  vulnerable, unless it's at or above `v7.allFixedFrom`. Pre-releases always count as vulnerable.
- `v7.target`: what vulnerable v7 devices are upgraded to. `7.24.7` is the current long-term release we carry
  packages for. It must be a fixed v7 release and newer than the device; a vulnerable pre-release newer than
  the target (e.g. `7.26beta5`) can't be upgraded by these tools, because RouterOS won't install an older
  package on reboot.
- With several advisories open, take the highest fixed version per line across all of them. We prefer
  long-term releases for targets wherever the fixed thresholds allow it.
- The plan records the versions it was made with (`options.versions` in the plan JSON), and the stager and
  runner use those, so editing `versions.json` mid-round doesn't change a plan already made. Re-plan to pick
  up a change. Plans from before `versions.json` are refused.
- For a new v6 or v7 target, put its `.npk` files (and SHA256SUMS) in `routeros-binaries/`. On v7 that means
  the main `routeros-<version>-<arch>.npk` plus every enabled extra package (`wireless`, `wifi-qcom`, …).
- `upgrade/versions.ts` has the rules and `versions.test.ts` the tests. The tests use a fixed policy
  (`test-versions.ts`), so they don't change when `versions.json` does.

| Tool | Command | Changes devices? |
|---|---|---|
| Wave planner | `pnpm plan:fleet-upgrade` | no: connects to nothing |
| Stager | `pnpm stage:fleet-upgrade` | only with `--upload` / `--unstage`: adds or removes one `.npk` file |
| Runner | `pnpm upgrade:fleet` | only with `--reboot`: reboots devices |
| After-upgrade check | `pnpm check:fleet-upgrade` | no: prints, and a ping from the device |

Every tool writes its results to `data/` (git-ignored, because the files list devices and configs; `FLEET_DATA_DIR` overrides it). Survey runs made with `--include-core` go to `core-<stamp>/`, and partial ones (`--nn`, `--max`, `--no-neighbors`)
to `partial-<stamp>/`, so the planner never picks them as the newest inventory.

## Runbook

Every command below is one line, safe to copy and paste on its own. Run them from the repo root. The ones
that change devices take `--plan "$PLAN"`, where `PLAN` is the plan you read and reviewed (the planner prints
its path; it is not necessarily the newest if someone re-planned since).

### 0. Before anything changes

Survey the fleet, so the inventory is current. Run the full survey: the other tools use the newest full one,
and ignore partial (`--nn`) runs. The survey also records each device's SSH host key in
`data/known-hosts.json`; every later tool refuses a device whose key isn't recorded, or changed. Run the survey
on the machine you'll run the upgrade from (see [SSH host keys](../README.md#ssh-host-keys)).

```bash
pnpm survey:fleet
```

Audit for signs of compromise ([`audit/`](../audit/README.md)). Do this before any reboot: device logs are held
in RAM and lost on reboot.

```bash
pnpm audit:fleet
```

Check [`planner.json`](planner.json) (are the attended/excluded NNs still right?), then plan the waves:

```bash
pnpm plan:fleet-upgrade
```

Read `data/<newest survey>/upgrade-plan-*.md`, especially its canaries and warnings. The only expected
warning is that NN2827's main router stays in the automatic waves. Then set the plan path the rest of the runbook uses:

```bash
PLAN="data/<stamp>/upgrade-plan-<stamp>.json"   # the path the planner printed
```

### 1. Stage the package

Check only (changes nothing):

```bash
pnpm stage:fleet-upgrade --phase canary,automatic,attended
```

Upload. This can happen any time before the nights: a staged device installs the upgrade on its next reboot,
whatever causes it, and that's accepted.

```bash
pnpm stage:fleet-upgrade --plan "$PLAN" --phase canary,automatic,attended --upload
```

### 2. Dry run of the reboots (changes nothing; saves each config)

```bash
pnpm upgrade:fleet --phase canary
```

### 3. Canary night (between 03:00 and 06:00), then a day or two of watching

```bash
pnpm upgrade:fleet --plan "$PLAN" --phase canary --reboot
```

The automatic and attended nights are gated on these results: `--reboot` refuses until every canary has a
finished `upgraded` result from a `--reboot` run under `data/`. Check them, then go on.

### 4. The main night

```bash
pnpm upgrade:fleet --plan "$PLAN" --phase automatic --reboot
```

Then the attended devices, on their own night(s). See [The attended night](#the-attended-night) first.

```bash
pnpm upgrade:fleet --plan "$PLAN" --phase attended --reboot
```

### 5. Afterwards

Check that every upgraded device has a default route and reaches the internet (version, OSPF default route,
3 pings to 1.1.1.1 or 8.8.8.8 from the device):

```bash
pnpm check:fleet-upgrade --phase canary,automatic,attended
```

Each device is `ok`, `old` or `FAIL`:
- `ok`: upgraded, with internet.
- `old`: not upgraded yet, but with internet. The runner skipped it, e.g. because it isn't staged. It's listed
  at the end so you can stage it, but it isn't a failure.
- `FAIL`: unreachable, the wrong device, no default route, or no internet. Only `FAIL` sets exit code 3.

```bash
pnpm audit:fleet
```

```bash
pnpm survey:fleet
```

Then plan again (step 0's plan command): everything left is the manual list.

If the runner stops, it says why. Look at the device, then run the same command again. Devices that are
already upgraded are skipped, so it carries on from where it stopped.

## Wave planner

| What | Command |
|---|---|
| The plan, with `planner.json`'s attended/excluded NNs | `pnpm plan:fleet-upgrade` |
| More automatic canaries (default 12) | `pnpm plan:fleet-upgrade --canaries 20` |
| One more canary, e.g. one someone can reach | `pnpm plan:fleet-upgrade --canary-nn 227` |
| Bigger waves, fewer of them | `pnpm plan:fleet-upgrade --max-wave-size 75 --waves-per-night 12` |
| Without MeshDB (every node counts as 1 install) | `pnpm plan:fleet-upgrade --no-meshdb` |
| All options | `pnpm plan:fleet-upgrade --help` |

- **Inputs:** the survey inventory, the live OSPF LSDB, MeshDB active installs, and UISP, so nodes without a
  router count under their AP's node.
- **Who needs it:** v6 below `v6.fixed` gets `v6.target`; vulnerable v7 (or a pre-release) gets `v7.target`
  (both from `versions.json`). They go in the same waves. Manual is only for devices the survey didn't reach,
  devices the planner can't place in OSPF, or a vulnerable v7 newer than `v7.target` (nothing newer to install).
- **Outage:** the nodes that lose every route to an exit while a device reboots, and the routers the runner
  (`FLEET_MGMT_NN`, or `--mgmt-nn`) can no longer reach. A bridged radio is modelled as the router it was seen from
  going down, which is a safe overestimate.
- **Order:** downstream before upstream: a device goes after every device inside its outage, and a radio goes
  before its router.
- **Waves:** devices share a wave only if their outages don't overlap and they aren't each other's backup.
  Waves are capped by device count and by installs at risk.
- **Phases:** canary (automatic leaf sample, plus `--canary-nn`), automatic, attended (outages above
  `--attended-above` installs, on the runner's path, or named; one per wave), and manual.
- **Canaries** are chosen automatically: leaf devices that need the upgrade, nothing waits on them and they
  wait on nothing. The planner takes one per board/architecture class before a second from any class, least
  installs first, up to `--canaries` (default 12; `0` disables them). `--canary-nn` adds a device for one plan.
  The plan's `Canaries` section says why each was picked. This is a coverage sample, not a list of devices
  someone can drive to.
- **Named attended** (`planner.json`'s `attended`): those NNs' devices are always attended, one per wave,
  whatever their outage.
- **Manual is not attended.** A manual device is outside this automated run: the planner can't place it in
  OSPF, reach it, read its version, or find a fixed v7 release newer than what it runs. Attended devices are
  still staged and rebooted by the runner; manual ones are not. Upgrade them by hand (or fix and re-survey),
  then re-plan. When an automatic or attended device sits upstream of a manual one, the plan warns: upgrade
  the manual device first, or accept that it is stranded behind the upstream one if that reboot doesn't come
  back.

## Stager

| What | Command |
|---|---|
| Show the local packages' SHA-256 | `pnpm stage:fleet-upgrade --print-checksums` |
| Check only (the default; changes nothing) | `pnpm stage:fleet-upgrade --phase canary` |
| Upload and verify | `pnpm stage:fleet-upgrade --plan "$PLAN" --phase canary --upload` |
| Remove our package again | `pnpm stage:fleet-upgrade --nn 227 --unstage` |
| Remove ours and older main `routeros-*.npk` uploads (v6 and v7) | `pnpm stage:fleet-upgrade --nn 369 --unstage --remove-stale` |
| Upload to one v6 device with extra packages, letting them go | `pnpm stage:fleet-upgrade --plan "$PLAN" --host 10.69.73.25 --upload --allow-extra-packages` |
| Stage `gps` on the Cubes that need the upgrade (alongside the main package) | `pnpm stage:fleet-upgrade --plan "$PLAN" --host 10.97.105.249,10.97.105.229,10.97.105.195,10.69.2.45,10.96.250.184 --upload` |
| All options | `pnpm stage:fleet-upgrade --help` |

- **`--upload` needs `--plan FILE`** (or `--from-survey DIR`, below): it never guesses which plan to upload
  for. The other modes default to the newest plan, and warn if it's over 7 days old.
- **Packages:** they come from `routeros-binaries/` (`.npk` files are git-ignored). They must match
  `routeros-binaries/SHA256SUMS`. The v6 packages were checked against download.mikrotik.com on 2026-11-06
  (`gps-6.49.23-arm.npk` from `all_packages-arm-6.49.23.zip`, 2026-11-07); the 7.24.7 v7 main and enabled
  extra packages were downloaded from `download.mikrotik.com/routeros/7.24.7/` on 2026-11-30.
- **Checks per device:**
  - the identity matches the plan, and the device still needs the upgrade;
  - there's a package for its architecture;
  - extra packages (ones the combined package doesn't include): if `routeros-binaries/` has the matching
    `<name>-<target>-<arch>.npk`, it's staged alongside so the device keeps the package. That's how the
    Cubes keep `gps`: their GPS receivers work. Any other extra package, such as `tr069-client`, would be
    left on the old version and most likely disabled, so it blocks the device unless
    `--allow-extra-packages`. On v7 that exception does not apply: a missing `wireless`/`wifi-qcom` package
    would leave the device without its radios, so it always blocks;
  - no other `.npk` is waiting to install;
  - there's enough space: free-hdd-space, or free RAM if the root is a RAM disk (`flash/` exists).
    Most OmniTiks and SXTs have a `flash/` directory, so the package sits in RAM until the reboot.
- **RouterOS's own updater** (`/system package update print`): a release it downloaded isn't in the file
  listing, but installs on the next reboot all the same. NN4462 came back on 7.25.1 instead of the 7.24.7
  we staged (Dec 2026). Such a download can't be reliably unstaged, so the device is `update-pending`:
  nothing is uploaded, it isn't counted as blocked, and it installs that release on its next reboot. If
  the updater's state can't be read at all, the device is blocked.
- **Upload:** the packages go to the root directory, separate ones (gps) first and the main package last.
  Each one's size is checked, and it's read back for a SHA-256 comparison. If anything fails, everything
  this run uploaded to that device is deleted; files staged before are left.
- **Running it again** skips what's already staged (checked by name and size; `--readback` also re-reads
  those, which is slow over the mesh). On a device where only `gps` is missing, only `gps` is uploaded.
- `*.auto.npk` names can't be used: RouterOS would install and reboot as soon as one was uploaded.
- **RAM headroom and `low-memory.reboot`:** about 750 devices run the `low-memory.reboot` script, which reboots
  a device between 02:00 and 03:00 when free memory is below 32 MiB. A reboot installs a staged package. So on
  RAM-disk devices, the stager only uploads if at least 32 MiB will still be free afterwards
  (`--ram-headroom-mib`). A device that drifts below that by 02:00 upgrades itself in that hour. That's
  accepted, the same as any other unplanned reboot.
- **`--remove-stale`** (with `--unstage`) also deletes older main `routeros-*.npk` uploads, both naming
  schemes (`routeros-mipsbe-6.49.19.npk`, `routeros-7.20-arm.npk`), left by earlier manual upgrades.
  Separate packages such as `wireless-*.npk` are left for a person to deal with.

### Staging from a survey, RouterOS 7 included

Without a plan, `--from-survey <run dir>` takes every device that survey reached that is still on a
vulnerable version (`--all-vulnerable`, or narrow with `--nn` / `--host`), v6 and v7 alike. The targets come
from `versions.json`: v6 devices get `v6.target`, v7 devices get `v7.target`. On RouterOS 7, wireless,
wifi-qcom and every other enabled package is separate from `routeros-7.x-<arch>.npk`. Each one has to be in
`routeros-binaries/` at the target version, or the device is blocked: `--allow-extra-packages` doesn't apply
to v7, because a device left without its radio package loses its links. A device on a version at or above the
target (e.g. a 7.26 beta) is blocked too, because RouterOS doesn't install an older package on reboot.
`--stop-on-error` with `--workers 1` goes one device at a time and stops at the first connection or
upload error. Blocked devices are left untouched and don't stop the run.

## Runner

| What | Command |
|---|---|
| Dry run (preflight and baselines only) | `pnpm upgrade:fleet --phase canary` |
| Reboot the canaries | `pnpm upgrade:fleet --plan "$PLAN" --phase canary --reboot` |
| Start early, wait for the window, keep the Mac awake | `caffeinate -i pnpm upgrade:fleet --plan "$PLAN" --phase canary --reboot --wait-for-window` |
| One wave, asking first | `pnpm upgrade:fleet --plan "$PLAN" --wave 12 --reboot --confirm` |
| Reboot past a failed canary gate | `pnpm upgrade:fleet --plan "$PLAN" --phase automatic --reboot --canary-override "why"` |
| All options | `pnpm upgrade:fleet --help` |

**`--reboot` needs `--plan FILE`**: it never guesses which plan to reboot from, so a re-plan made as an
experiment can't change which devices a night touches. The dry run defaults to the newest plan, and warns if
it's over 7 days old.

**The canary gate:** a `--reboot` run that would reboot automatic or attended devices refuses unless every
canary in the plan has a completed `upgraded` result from an earlier `--reboot` run under `data/`. A dry run,
a failed or skipped canary, or a missing result closes it. The error lists each canary and its last state.
`--canary-override "why"` proceeds anyway; the reason is printed and saved in `results.json`.

For each wave:

1. **Preflight:** checks identity, that the device still needs the upgrade, that exactly our package is
   staged at the right size (plus the matching separate packages, such as `gps`, for the extra packages it
   has enabled), and that no other package is. Saves the config export (`--binary-backup`
   also saves a binary backup, which uses flash) and records a baseline: OSPF neighbours in Full (with
   how long each adjacency has been up), running interfaces, and wireless registrations (MAC, uptime,
   WDS or not, mesh radio or client). The preflight line shows how much of it counts as stable, e.g.
   `baseline: OSPF 3/4 stable, wireless peers 2/5 stable (2 clients ignored)`.
   It also notes the MikroTiks the device sees in its neighbour table (its AP, the node's router), to ask
   later if it comes back at a different address.
   - A device that fails preflight is left out of the wave.
   - If more than `--max-preflight-failed` (20%) of a wave fails, the run stops.
   - A device whose own updater (`/system package update`) has a release downloaded is `update-pending`:
     left alone, not rebooted, and not a failure, so it never stops the run. That download installs on its
     next reboot and can't be reliably unstaged (NN4462, Dec 2026). The run's summary lists these devices.
     If the updater's state can't be read, that's a preflight failure.
2. **Reboot:** every device that passed is rebooted at once. A `[y/N]` prompt is answered.
3. **Back:** waits for the uptime to restart and the version to read 6.49.23 (`--reboot-timeout`, 900 s).
   A device that can't be reached to send the reboot (3 tries) is `not-rebooted`: still on its old version,
   not a failure, and the next run picks it up.
   - **Moved address:** a device whose management IP comes from DHCP can come back somewhere else. An
     SXT bridges a member's router and the hub, and takes a lease from whichever answers first (NN536 and
     NN769, 2026-11-08). Only a DHCP address (dynamic in `/ip address`) is looked for elsewhere. A static
     router address isn't: omnis are often reachable at their 10.68 WDS address a minute or two before
     their 10.69 address, and the runner just waits for the 10.69 one. If a DHCP device isn't answering 2 minutes after the reboot, the runner asks the
     MikroTiks it noted in preflight (plus the plan's `via`) for it in their neighbour tables, about once
     a minute. If one sees it at a new address and it answers there under its own name *and its recorded host
     key*, the runner checks it there. The result line reads `back after 200s at 10.101.148.57`.
     Something at the new address with a different host key never gets the login: the device fails, and a
     person looks. A device that comes back at its old address with a different key fails the same way.
   - A move is a warning at the end, not a failure: update meshdb/monitoring. Later runs and
     `pnpm check:fleet-upgrade` read the new address from this run's `results.json`.
   The login itself is only sent to a device presenting the host key the survey recorded. A device with no
   recorded key is `unreachable` with "run `pnpm survey:fleet` first"; one whose key changed fails (see
   [SSH host keys](../README.md#ssh-host-keys)).
4. **Settled:** waits for the **stable** part of the baseline to return (`--settle-timeout`, 600 s).
   Stable means up for at least `--stable-min` (60) minutes before the reboot:
   - those OSPF neighbours in Full;
   - the same non-wireless interfaces running;
   - at least 80% of those wireless peers, matched by MAC (`--wireless-ratio`).

   Left out, because at night they fail healthy devices (the canary run, 2026-11-07):
   - wireless clients that aren't mesh radios: members' phones, laptops and gadgets. A mesh radio sends a
     radio name, or its link is to an AP or station-bridge. NN443's wave-3 "failure" (2026-11-08) was an
     iPhone and a Nest that hadn't reconnected yet;
   - WDS registrations, which are checked through their OSPF adjacency instead. NN146's WDS link to NN163
     took about 6 minutes to come back;
   - whether wireless interfaces count as running: an AP only does while a client is connected (NN274's
     community Wi-Fi and NN7535's home 5 GHz network).
5. **Internet:** the most important check, whether the member still has internet.
   - **In preflight:** pings 1.1.1.1 (falling back to 8.8.8.8) from the device. For a bridged device (a
     member SXT), it also pings from the node's router it serves, because the member's traffic goes through
     that router, not the SXT's own address.
   - **After settling:** every path that worked before must work again within `--internet-timeout`
     (180 s), or the device fails and the run stops.
   - A path that already had no internet before the reboot is noted, not required.
   - The preflight and result lines show it, e.g. `internet before: device ok (1.1.1.1 3/3 4ms), node router 10.69.5.36 ok (…)`.
   - A dry run pings too, so it previews this check.
6. **Kept packages:** checks that the packages staged alongside (`gps`) came back enabled on 6.49.23. If
   not, that's a warning at the end, not a failure.
7. **Stop on failure:** any device that fails stops the run after its wave.

Other behaviour:

- **Time window:** `--reboot` only starts a wave inside `--window` (default 03:00–06:00, after the low-memory.reboot hour) unless
  `--ignore-window`. With `--wait-for-window`, a run started early waits for the window to open (before
  the first wave only, and at most 12 hours). A later wave that would start after the window closes
  stops the run as usual. `caffeinate -i` in front keeps a Mac from sleeping while it waits.
- **Confirmation:** attended waves always ask first (see [The attended night](#the-attended-night));
  `--confirm` asks for every wave, where `s` skips the whole wave.
- **Ctrl-C (the safe stop):** press once. If the wave is already rebooting, it is finished and checked,
  then the run stops. If pressed during a wave's preflight, that wave isn't rebooted. (Under pnpm one press
  arrives twice in the same millisecond, so a second SIGINT within 1.5 s counts as the same press; see
  `lib/routeros/cli.ts`.) Pressing again, later, quits
  at once: devices already rebooted still upgrade, but nothing checks them, so run
  `pnpm check:fleet-upgrade` afterwards.

## The attended night

Attended devices are the ones where one stuck reboot hurts most: hubs whose outage cuts off more than
`--attended-above` installs, devices on the runner's own path to the fleet, and the NNs in `planner.json`'s
`attended`. They go one at a time, smallest outage first, and the runner asks before each one.

Before the night:

- Read the plan's attended waves (`upgrade-plan-*.md`): which hubs, and which NNs go down with each.
- Have someone who can get to the bigger hubs reachable by phone, and know who to tell if one doesn't come back.
- Run it from a terminal you're sitting at. Without one, attended waves stop instead of rebooting.

At each prompt you see the device, why it's attended, the installs and NNs that lose internet while it
reboots, whether the runner loses access to other routers, and what preflight saw (OSPF, wireless peers,
internet). Then:

- `y`: reboot it.
- `s`: skip it and carry on with the next one. It stays on its old version, and the next run asks again.
  If a later device should have gone after it, that device's prompt warns you: if the later one doesn't come
  back, the skipped one is cut off behind it, not upgraded.
- Anything else (or Enter): stop the run here.

The window is checked again after you answer, so a prompt left waiting won't reboot anything after it closes.

## Device access

The upgrade's device modules are `staging-ssh.ts`, `upgrade-ssh.ts` and `check-ssh.ts`; what each can send is
in the [top-level README](../README.md#device-access).

## Tests

```bash
pnpm exec vitest run upgrade
```

These include end-to-end runs against `lib/routeros/fake-routeros.ts`, a fake RouterOS over real SSH and SFTP that can
simulate reboots, failed installs, devices that never come back, and slow OSPF.

**Not yet tested on real hardware:**

- whether `/system reboot` over SSH exec asks `[y/N]` (both cases are handled);
- the RouterOS SFTP paths (the uploads have since worked);
- that a staged `gps-6.49.23-arm.npk` installs with the main package (the runner warns if not);
- the host-key check against real devices: the tests run it against the fake RouterOS over real SSH, and the
  first survey on a machine records the keys;
- free space on the 16 MB OmniTiks.

The `--check` and dry runs will show all three before anything is rebooted.
