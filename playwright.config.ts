import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: "http://localhost:3000",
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
      command: "pnpm --filter @eventos/web-storefront exec vite preview --port 3000 --strictPort",
      url: "http://localhost:3000/fees",
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    {
      command: "pnpm --filter @eventos/web-studio exec vite preview --port 3001 --strictPort",
      url: "http://localhost:3001/",
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
  ],
});
