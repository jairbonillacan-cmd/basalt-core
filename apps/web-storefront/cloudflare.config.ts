import type { CloudflareConfig } from "@cloudflare/vite-plugin";

export default {
  worker: {
    name: "eventos-web-storefront",
    entrypoint: "./src/server.ts",
    compatibilityDate: "2026-03-01",
    compatibilityFlags: ["nodejs_compat"],
    observability: {
      enabled: true,
      logs: { enabled: true, headSamplingRate: 1 },
      traces: { enabled: true, headSamplingRate: 0.05 },
    },
    env: {
      ENVIRONMENT: { type: "text", value: "development" },
      PUBLIC_APP_URL: { type: "text", value: "http://localhost:3000" },
      PUBLIC_API_URL: { type: "text", value: "http://127.0.0.1:8787" },
      PUBLIC_RT_URL: { type: "text", value: "ws://127.0.0.1:8788" },
      PUBLIC_TURNSTILE_SITE_KEY: { type: "text", value: "1x00000000000000000000AA" },
    },
  },
} satisfies CloudflareConfig;
