import { type AddressInfo, createServer } from "node:net";

import { describe, expect, it } from "vitest";

import { isRouterOsBanner, sshBanner } from "./ssh-common.ts";

async function server(banner: string): Promise<{ port: number; close: () => void }> {
  const srv = createServer((socket) => socket.end(banner));
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  return { port: (srv.address() as AddressInfo).port, close: () => srv.close() };
}

describe("sshBanner", () => {
  it("reads the identification line, and tells RouterOS from anything else", async () => {
    const ros = await server("SSH-2.0-ROSSSH\r\n");
    const linux = await server("SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13\r\n");
    try {
      const a = await sshBanner("127.0.0.1", 2, ros.port);
      expect(a).toBe("SSH-2.0-ROSSSH");
      expect(isRouterOsBanner(a)).toBe(true);
      const b = await sshBanner("127.0.0.1", 2, linux.port);
      expect(isRouterOsBanner(b)).toBe(false);
    } finally {
      ros.close();
      linux.close();
    }
  });

  it("fails on a closed port", async () => {
    const gone = await server("");
    gone.close();
    await expect(sshBanner("127.0.0.1", 1, gone.port)).rejects.toThrow(/SSH to 127\.0\.0\.1/);
  });
});
