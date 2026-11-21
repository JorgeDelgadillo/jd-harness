import path from "node:path";
import { defineConfig } from "vitest/config";

// Tests run against TypeScript sources directly; no prebuild required.
export default defineConfig({
  resolve: {
    alias: {
      "@jd/contracts": path.resolve("packages/contracts/src/index.ts"),
      "@jd/storage": path.resolve("packages/storage/src/index.ts"),
      "@jd/providers": path.resolve("packages/providers/src/index.ts"),
      "@jd/opencode": path.resolve("packages/opencode/src/index.ts"),
      "@jd/mcp": path.resolve("packages/mcp/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    include: [
      "packages/*/src/**/*.test.ts",
      "apps/desktop/src/**/*.test.ts",
      "apps/desktop/src/**/*.test.tsx",
    ],
    testTimeout: 20_000,
  },
});
