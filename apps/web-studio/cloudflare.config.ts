import type { CloudflareConfig } from "@cloudflare/vite-plugin";

export default {
  worker: {
    name: "eventos-web-studio",
    entrypoint: "./src/server.ts",
    compatibilityDate: "2026-03-01",
    compatibilityFlags: ["nodejs_compat"],
    observability: {
      enabled: true,
      logs: { enabled: true, headSamplingRate: 1 },
      traces: { enabled: true, headSamplingRate: 0.1 },
    },
    env: {
      ENVIRONMENT: { type: "text", value: "development" },
      PUBLIC_APP_URL: { type: "text", value: "http://localhost:3001" },
      PUBLIC_STOREFRONT_URL: { type: "text", value: "http://localhost:3000" },
      PUBLIC_API_URL: { type: "text", value: "http://127.0.0.1:8787" },
    },
  },
} satisfies CloudflareConfig;
