import { env, SELF } from "cloudflare:test";
import { generateUuidV7 } from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";

describe("apps/workflows-worker - Golden Path GP-4 (Workflows + Crons)", () => {
  it("serves /health and executes OrderFulfillmentWorkflow to completion", async () => {
    const healthRes = await SELF.fetch("https://wf.eventos.now/health");
    expect(healthRes.status).toBe(200);
    const body = (await healthRes.json()) as { ok: boolean; service: string; workflows: string[] };
    expect(body.ok).toBe(true);
    expect(body.service).toBe("eventos-workflows-worker");
    expect(body.workflows).toHaveLength(3);

    const orderId = generateUuidV7();
    const instance = await env.ORDER_FULFILLMENT_WF.create({
      id: `fulfill-${orderId}`,
      params: { orderId, provider: "stripe_connect", externalTxId: "pi_test_123" },
    });
    expect(instance.id).toBe(`fulfill-${orderId}`);

    let status = await instance.status();
    for (let i = 0; i < 40 && status.status !== "complete" && status.status !== "errored"; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      status = await instance.status();
    }
    expect(status.status).toBe("complete");
    expect(status.output).toEqual({ orderId, status: "fulfilled_skeleton" });
  });
});
