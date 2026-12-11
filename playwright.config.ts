import { defineConfig, devices } from "@playwright/test";

const storefrontPort = process.env.E2E_STOREFRONT_PORT ?? "3000";
const studioPort = process.env.E2E_STUDIO_PORT ?? "3001";

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${storefrontPort}`,
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "desktop-chromium",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 } },
    },
  ],
  webServer: [
    {
      command: `pnpm --filter @eventos/web-storefront exec vite preview --port ${storefrontPort} --strictPort`,
      url: `http://localhost:${storefrontPort}/fees`,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    {
      command: `pnpm --filter @eventos/web-studio exec vite preview --port ${studioPort} --strictPort`,
      url: `http://localhost:${studioPort}/`,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
  ],
});
