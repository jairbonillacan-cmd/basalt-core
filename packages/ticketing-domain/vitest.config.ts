import { defineConfig } from "vitest/config";

const isInvariantRun = process.argv.includes("--coverage");

export default defineConfig({
  define: {
    __INVARIANT_RUNS__: isInvariantRun ? 10000 : 1000,
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/money.ts", "src/qr-crypto.ts", "src/ids.ts", "src/slugs.ts", "src/schemas/index.ts"],
      thresholds: {
        "src/money.ts": {
          branches: 100,
          functions: 100,
          lines: 100,
          statements: 100,
        },
        "src/qr-crypto.ts": {
          branches: 100,
          functions: 100,
          lines: 100,
          statements: 100,
        },
        "src/ids.ts": {
          branches: 100,
          functions: 100,
          lines: 100,
          statements: 100,
        },
        "src/slugs.ts": {
          branches: 100,
          functions: 100,
          lines: 100,
          statements: 100,
        },
        "src/schemas/index.ts": {
          branches: 100,
          functions: 100,
          lines: 100,
          statements: 100,
        },
      },
    },
  },
});
