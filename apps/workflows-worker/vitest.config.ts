import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig({
  test: {
    include: ["src/**/*.test.ts"],
    fileParallelism: false,
    poolOptions: {
      workers: {
        isolatedStorage: false,
        singleWorker: true,
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          workers: [
            {
              name: "eventos-realtime-engine",
              compatibilityDate: "2026-03-01",
              modules: [
                {
                  type: "ESModule",
                  path: "index.mjs",
                  contents: `
                    import { WorkerEntrypoint } from "cloudflare:workers";
                    export default class RealtimeStub extends WorkerEntrypoint {
                      async fetch() {
                        return new Response("Not bound in unit test", { status: 501 });
                      }
                      async cashlessFreezeEventForCloseout() {
                        return { frozen: true, alreadyFrozen: false, frozenAtMs: Date.now(), eligibleWalletsCount: 0, frozenFraudWalletsCount: 0, totalRefundableCents: 0 };
                      }
                      async cashlessExportCloseoutSnapshot() {
                        return { eventFrozen: true, frozenAtMs: Date.now(), totalWallets: 0, eligibleWalletsCount: 0, zeroBalanceWalletsCount: 0, revokedWalletsCount: 0, totalRefundableCents: 0, invariantM4Ok: true, wallets: [] };
                      }
                      async cashlessSettleCloseoutRefund(_eventId, ticketId, refundCents) {
                        return { ok: true, ticketId, refundedCents: refundCents, newBalanceCents: 0, seq: 1, replayed: false };
                      }
                    }
                  `,
                },
              ],
            },
          ],
        },
      },
    },
  },
});
