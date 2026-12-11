import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: ["src/**/*.node.test.ts"],
    poolOptions: {
      workers: {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          serviceBindings: {
            WORKFLOWS_SVC: () => new Response("Not bound in unit test", { status: 501 }),
            REALTIME: () => new Response("Not bound in unit test", { status: 501 }),
          },
        },
      },
    },
  },
});
