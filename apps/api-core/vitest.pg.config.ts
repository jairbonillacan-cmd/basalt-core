import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    {
      name: "stub-cloudflare-workers-for-node-pg-tests",
      resolveId(id) {
        if (id === "cloudflare:workers") {
          return "\0cloudflare:workers";
        }
        return null;
      },
      load(id) {
        if (id === "\0cloudflare:workers") {
          return "export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
        }
        return null;
      },
    },
  ],
  test: {
    environment: "node",
    include: ["src/**/*.node.test.ts"],
  },
});
