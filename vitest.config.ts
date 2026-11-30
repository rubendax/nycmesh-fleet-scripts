import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/*.test.ts"],
    exclude: ["node_modules/**", "data/**"],
  },
  // Tests never read .env.
  envDir: "/tmp/nonexistent-vite-env",
});
