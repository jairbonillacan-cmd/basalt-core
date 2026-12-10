import { env, SELF } from "cloudflare:test";
import { generateUuidV7 } from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";

describe("apps/workflows-worker - Golden Path GP-4 (Workflows + Crons)", () => {
  it(
    "serves /health and executes bound Cloudflare Workflows cleanly",
    async () => {
      const healthRes = await SELF.fetch("https://wf.eventos.now/health");
      expect(healthRes.status).toBe(200);
      const body = (await healthRes.json()) as {
        ok: boolean;
        service: string;
        workflows: string[];
      };
      expect(body.ok).toBe(true);
      expect(body.service).toBe("eventos-workflows-worker");
      expect(body.workflows).toHaveLength(3);

      const eventId = generateUuidV7();
      const closeoutInstance = await env.CASHLESS_CLOSEOUT_WF.create({
        id: `closeout-${eventId}`,
        params: { eventId, initiatedBy: generateUuidV7() },
      });
      let closeoutStatus = await closeoutInstance.status();
      for (
        let i = 0;
        i < 160 && closeoutStatus.status !== "complete" && closeoutStatus.status !== "errored";
        i += 1
      ) {
        await new Promise((r) => setTimeout(r, 50));
        closeoutStatus = await closeoutInstance.status();
      }
      expect(closeoutStatus.status).toBe("complete");
      expect(closeoutStatus.output).toEqual({ eventId, status: "closed_skeleton" });

      const orderId = generateUuidV7();
      const invalidOrderInstance = await env.ORDER_FULFILLMENT_WF.create({
        id: `fulfill-invalid-${orderId}`,
        params: {
          orderId,
          eventId: "not-a-uuid",
          provider: "stripe_connect",
          externalTxId: "pi_test_123",
          buyerEmail: "comprador@eventos.now",
          items: [],
        },
      });
      expect(invalidOrderInstance.id).toBe(`fulfill-invalid-${orderId}`);

      let orderStatus = await invalidOrderInstance.status();
      for (
        let i = 0;
        i < 160 && orderStatus.status !== "complete" && orderStatus.status !== "errored";
        i += 1
      ) {
        await new Promise((r) => setTimeout(r, 50));
        orderStatus = await invalidOrderInstance.status();
      }
      expect(orderStatus.status).toBe("errored");
    },
    15_000,
  );
});
