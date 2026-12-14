import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    restoreMocks: true,
    // CLI integration tests create their own subprocesses; keep file-level work bounded.
    maxWorkers: 1,
    testTimeout: 10_000,
  },
});
