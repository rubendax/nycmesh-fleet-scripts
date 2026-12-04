# Compromise audit

`pnpm audit:fleet` is read-only. It looks for signs that a device has been compromised, using only prints and
exports ([`audit-ssh.ts`](audit-ssh.ts)).

RouterOS keeps its logs in RAM, so a reboot erases the evidence. The upgrade runner (`pnpm upgrade:fleet`)
takes care of that itself. Right before rebooting each device, it saves the device's log and runs this audit's
critical checks (from [`lib/compromise.ts`](../lib/compromise.ts)). It won't reboot a device that shows any of
them. So you don't need to audit before an upgrade. Run the full audit afterwards, or any time, for the rest
(unknown users, rare scripts and scheduler entries, open services). Before rebooting devices some other way,
run it first.

```bash
pnpm audit:fleet                  # every device in the newest survey
pnpm audit:fleet --nn 227,1934    # only some
```

| Level | What it flags |
|---|---|
| **critical** | A user named `ops`, the exploit's log lines (`login failure for user -2`, `added by ssh:-2@`), known attacker IPs, RouterOS 7's Flagged status, or a changed SSH host key |
| **review** | Users other than `--known-users` (default: the SSH user and `admin`). Scheduler entries or scripts found on `--rare-threshold` or fewer devices (default 3). Ours come from templates and are common, but an attacker's aren't |
| **info** | Services open to any address, and the bandwidth-test server |

- Exits with code 3 if anything is critical.
- Writes results to `data/audit-<stamp>/`. Use `--inventory DIR` to audit a different survey.
- Needs the survey's host keys, so run `pnpm survey:fleet` on this machine first.
