#!/usr/bin/env python3
"""Which surveyed MikroTiks still run a vulnerable RouterOS version.

Reads one or more fleet-survey run dirs (inventory.json), de-duplicates by
serial (later dirs win, so list the main run first and core-<stamp> after),
and classifies every device against the fixed versions in
../fleet-upgrade/versions.json (the same file the upgrade tools use; or
--versions FILE / FLEET_UPGRADE_VERSIONS). Release candidates / betas are never
counted as fixed.

Devices the survey couldn't reach are listed as "unknown", with the version
an older run saw (--previous) when there is one.

Usage (from the repo root):
  python3 fleet-survey/vuln_report.py \
      data/<stamp> [data/core-<stamp>] \
      [--previous data/20261112-000313] [--versions FILE]

Writes vulnerable-<stamp>.csv and vulnerable-<stamp>.md next to the first run.
"""

import argparse
import collections
import csv
import json
import os
import re
from pathlib import Path


def parse_version(s):
    """'7.24.2 (stable)' -> ((7, 24, 2), False); '7.24rc3 (testing)' -> ((7, 24, 0), True)."""
    if not s:
        return None, False
    v = s.split()[0]
    prerelease = bool(re.search(r"(rc|beta|alpha)", v))
    nums = [int(x) for x in re.findall(r"\d+", re.split(r"(rc|beta|alpha)", v)[0])]
    while len(nums) < 3:
        nums.append(0)
    return tuple(nums[:3]), prerelease


DEFAULT_VERSIONS = Path(__file__).resolve().parent.parent / "fleet-upgrade" / "versions.json"


def load_policy(path=None):
    """versions.json: see its _help and fleet-upgrade/versions.ts (the rules match upgradeNeed)."""
    path = Path(path or os.environ.get("FLEET_UPGRADE_VERSIONS") or DEFAULT_VERSIONS)
    policy = json.loads(path.read_text())
    policy["_source"] = str(path)
    return policy


def classify(version, policy):
    """Return (status, note). status is fixed | vulnerable | unknown."""
    nums, pre = parse_version(version)
    if nums is None:
        return "unknown", "not reached"
    major, minor, patch = nums
    if pre:
        return "vulnerable", "release candidate / beta, not fixed"
    if major == 6:
        fixed, _ = parse_version(policy["v6"]["fixed"])
        if nums >= fixed:
            return "fixed", ""
        return "vulnerable", f"v6 below {policy['v6']['fixed']} → {policy['v6']['target']}"
    if major == 7:
        v7 = policy["v7"]
        if v7.get("allFixedFrom") and nums >= parse_version(v7["allFixedFrom"])[0]:
            return "fixed", ""
        line_fix = v7["fixed"].get(f"{major}.{minor}")
        if line_fix and nums >= parse_version(line_fix)[0]:
            return "fixed", ""
        if line_fix:
            return "vulnerable", f"7.{minor}.x below {line_fix} → {line_fix}+"
        return "vulnerable", f"7.{minor} → {describe_v7(policy)}"
    return "unknown", f"unexpected version {version}"


def describe_v7(policy):
    parts = sorted(policy["v7"]["fixed"].values(), key=lambda v: parse_version(v)[0])
    if policy["v7"].get("allFixedFrom"):
        parts.append(policy["v7"]["allFixedFrom"])
    return " / ".join(f"{v}+" for v in parts)


def skipped_hosts():
    """SKIPPED_HOSTS from fleet_survey.ts: devices the survey never contacts on purpose."""
    ts = (Path(__file__).parent / "fleet_survey.ts").read_text()
    block = re.search(r"SKIPPED_HOSTS[^=]*= new Map\(\[(.*?)\]\);", ts, re.S)
    return dict(re.findall(r'\["([\d.]+)",\s*"([^"]*)"\]', block.group(1))) if block else {}


def load(run_dir):
    return json.load(open(Path(run_dir) / "inventory.json"))


def key(r):
    return r.get("serial") or f"host:{r['host']}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("runs", nargs="+")
    ap.add_argument("--previous", action="append", default=[],
                    help="older run(s) to fill in the last-known version of unreachable devices")
    ap.add_argument("--versions", help="fixed versions (default FLEET_UPGRADE_VERSIONS, else ../fleet-upgrade/versions.json)")
    a = ap.parse_args()
    policy = load_policy(a.versions)

    skipped = skipped_hosts()
    devices = {}  # key -> record; reached records win over errors
    unreached = {}  # host -> record
    for run in a.runs:
        tag = Path(run).name
        for r in load(run):
            r = dict(r, _run=tag)
            if r.get("ok"):
                devices[key(r)] = r
                unreached.pop(r["host"], None)
            elif r["host"] not in skipped and r["host"] not in {d["host"] for d in devices.values()}:
                unreached[r["host"]] = r

    previous = {}
    for run in a.previous:
        for r in load(run):
            if r.get("ok"):
                previous[r["host"]] = r

    rows = []
    for r in devices.values():
        status, note = classify(r.get("rosVersion"), policy)
        rows.append(dict(status=status, nn=r.get("nn"), identity=r.get("identity"), host=r["host"],
                         model=r.get("boardName"), arch=r.get("architecture"),
                         version=r.get("rosVersion"), uptime=r.get("uptime"), kind=r.get("kind"),
                         via=r.get("via") or "", note=note, run=r["_run"], error=""))
    for host, r in unreached.items():
        prev = previous.get(host)
        note = "not reached this run"
        if prev:
            pstatus, pnote = classify(prev.get("rosVersion"), policy)
            note += f"; last seen {prev.get('rosVersion')} ({pstatus})"
        rows.append(dict(status="unknown", nn=r.get("nn"), identity=(prev or {}).get("identity", ""),
                         host=host, model=(prev or {}).get("boardName", ""), arch="",
                         version="", uptime="", kind=r.get("kind"), via=r.get("via") or "",
                         note=note, run=r["_run"], error=(r.get("error") or "")[:120]))

    order = {"vulnerable": 0, "unknown": 1, "fixed": 2}
    rows.sort(key=lambda x: (order[x["status"]], x["nn"] if x["nn"] is not None else 1e9, x["host"]))

    out = Path(a.runs[0])
    stamp = out.name
    csv_path = out / f"vulnerable-{stamp}.csv"
    md_path = out / f"vulnerable-{stamp}.md"
    with open(csv_path, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(r for r in rows if r["status"] != "fixed")

    counts = collections.Counter(r["status"] for r in rows)
    vuln = [r for r in rows if r["status"] == "vulnerable"]
    unk = [r for r in rows if r["status"] == "unknown"]
    by_major = collections.Counter(parse_version(r["version"])[0][0] for r in vuln)
    by_model = collections.Counter(r["model"] for r in vuln)

    md = [f"# RouterOS vulnerable versions: remaining devices ({', '.join(Path(x).name for x in a.runs)})", ""]
    md += [f"- Fixed versions: v6 {policy['v6']['fixed']}+, v7 {describe_v7(policy)} ({policy['_source']})"]
    md += [f"- Covers: {x}" for x in policy.get("advisories", [])]
    md += [f"- Devices surveyed: {len(devices)} reached, {len(unk)} not reached",
           f"- Fixed: {counts['fixed']}", f"- **Vulnerable: {counts['vulnerable']}** "
           f"(v6: {by_major.get(6, 0)}, v7: {by_major.get(7, 0)})", f"- Unknown: {counts['unknown']}", ""]
    md += ["## Vulnerable by model", "", "| Model | Count |", "|---|---:|"]
    md += [f"| {m} | {n} |" for m, n in by_model.most_common()]
    md += ["", "## Vulnerable devices", "", "| NN | Identity | Address | Model | Version | Uptime | Action |",
           "|---:|---|---|---|---|---|---|"]
    md += [f"| {r['nn'] or ''} | {r['identity']} | {r['host']} | {r['model']} | {r['version']} | {r['uptime']} | {r['note']} |"
           for r in vuln]
    if unk:
        md += ["", "## Not reached", "", "| NN | Identity | Address | Note | Error |", "|---:|---|---|---|---|"]
        md += [f"| {r['nn'] or ''} | {r['identity']} | {r['host']} | {r['note']} | {r['error']} |" for r in unk]
    core = any(json.load(open(Path(x) / "run.json")).get("includeCore") for x in a.runs
               if (Path(x) / "run.json").exists())
    if skipped:
        md += ["", "Skipped on purpose (SKIPPED_HOSTS in fleet_survey.ts): "
               + ", ".join(f"{h} ({why})" for h, why in skipped.items()) + "."]
    md += ["", "Not covered: devices the survey can't see (non-MikroTik, MikroTiks not announcing via MNDP, "
           "neighbours of neighbours)" + ("." if core else ", and supernodes/POPs (no --include-core run passed in).")]
    md_path.write_text("\n".join(md) + "\n")
    print(f"fixed {counts['fixed']}, vulnerable {counts['vulnerable']}, unknown {counts['unknown']}")
    print(f"Wrote {csv_path}\nWrote {md_path}")


if __name__ == "__main__":
    main()
