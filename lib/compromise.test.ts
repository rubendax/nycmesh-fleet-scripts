import { describe, expect, it } from "vitest";

import { criticalSigns, parseCompromiseInputs } from "./compromise.ts";

describe("compromise signs", () => {
  it("finds the attackers' account, exploit and attacker-address log lines, and Flagged", () => {
    const inputs = parseCompromiseInputs({
      users: ' 0   name=admin group=full address=""\n 1   name=OPS group=full address=""\n',
      log: [
        " 02:59:58 system,info,account user admin logged in from 10.70.0.1 via ssh",
        " 03:00:01 system,error,critical login failure for user -2 from 10.0.0.9 via ssh",
        " 03:00:02 system,info connection from 103.102.31.18",
        "",
      ].join("\n"),
      deviceMode: "    mode: enterprise\n flagged: yes\n",
    });
    expect(inputs.logLines).toBe(3);
    expect(criticalSigns(inputs)).toEqual([
      'user "OPS" (group full): the account the attackers create',
      "log: 03:00:01 system,error,critical login failure for user -2 from 10.0.0.9 via ssh",
      "log: 03:00:02 system,info connection from 103.102.31.18",
      "RouterOS reports the device as Flagged (signs of tampering)",
    ]);
  });

  it("finds nothing on a clean RouterOS 6 device (no device-mode)", () => {
    const inputs = parseCompromiseInputs({
      users: ' 0   name=admin group=full address=""\n',
      log: " 03:00:01 system,info,account user admin logged in from 10.70.0.1 via ssh\n",
      deviceMode: "bad command name device-mode (line 1 column 9)\n",
    });
    expect(inputs.flagged).toBeNull();
    expect(criticalSigns(inputs)).toEqual([]);
  });
});
