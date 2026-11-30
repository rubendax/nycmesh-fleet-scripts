# Compromise audit

`pnpm audit:fleet`: read-only. It looks for signs that a device has been compromised, from prints and exports
only ([`audit-ssh.ts`](audit-ssh.ts) is the whole of its device access). Run it **before** changing or rebooting
devices (RouterOS keeps logs in RAM, so a reboot loses them) and again afterwards.

`pnpm audit:fleet` audits every device in the survey inventory, including ones that are already fixed. To
audit only some, add `--nn` (e.g. `pnpm audit:fleet --nn 227,1934`). Scheduler entries and scripts are read
from `export`, not `print terse`, because `print terse` leaves values with spaces unquoted.

- **critical:**
  - a user named `ops`;
  - the exploit's log lines (`login failure for user -2`, `added by ssh:-2@`);
  - the known attacker IPs;
  - RouterOS 7's Flagged status;
  - a device whose SSH host key changed since the survey (not logged in to; something else may answer there).
- **review:**
  - users other than `--known-users` (default: the SSH login user and `admin`);
  - scheduler entries and scripts that appear on `--rare-threshold` devices or fewer (default 3). Our own come
    from templates and are common; an attacker's aren't.
- **info:** services open to any address, and the bandwidth-test server.

It exits with code 3 if anything is critical. The log is held in RAM, so audit **before** rebooting.

Results go to `data/audit-<stamp>/`. The device list is the newest survey inventory (`--inventory` for another).
The audit needs the survey's host keys: run `pnpm survey:fleet` on this machine first
(see [SSH host keys](../README.md#ssh-host-keys)).
