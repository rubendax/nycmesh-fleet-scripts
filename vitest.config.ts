import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/*.test.ts"],
    exclude: ["node_modules/**", "data/**"],
    // Each test process trusts the fake RouterOS's host key in its own known-hosts file.
    setupFiles: ["lib/routeros/test-known-hosts.ts"],
  },
  // Tests never read .env.
  envDir: "/tmp/nonexistent-vite-env",
});
