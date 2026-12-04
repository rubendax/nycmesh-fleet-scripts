# Compromise audit

`pnpm audit:fleet` is read-only. It looks for signs that a device has been compromised, using only prints and
exports ([`audit-ssh.ts`](audit-ssh.ts)).

You don't need it before an upgrade. Right before each reboot, the upgrade runner saves the device's log (a
reboot clears it) and runs this audit's critical checks ([`lib/compromise.ts`](../lib/compromise.ts)). Before
rebooting devices any other way, run the audit first.

Audit every device in the newest survey:

```bash
pnpm audit:fleet
```

Only some devices: `pnpm audit:fleet --nn 227,1934`.

| Level | What it flags |
|---|---|
| **critical** | A user named `ops`, the exploit's log lines (`login failure for user -2`, `added by ssh:-2@`), known attacker IPs, RouterOS 7's Flagged status, or a changed SSH host key |
| **review** | Users other than `--known-users` (default: the SSH user and `admin`). Scheduler entries or scripts found on `--rare-threshold` or fewer devices (default 3). Ours come from templates and are common, but an attacker's aren't |
| **info** | Services open to any address, and the bandwidth-test server |

- Exits with code 3 if anything is critical.
- Writes results to `data/audit-<stamp>/`. Use `--inventory DIR` to audit a different survey.
- Needs the survey's host keys, so run `pnpm survey:fleet` on this machine first.
