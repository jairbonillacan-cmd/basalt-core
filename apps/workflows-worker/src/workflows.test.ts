import { createExecutionContext, env, SELF } from "cloudflare:test";
import { generateUuidV7 } from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";
import WorkflowsWorkerEntrypoint from "./index";
import {
  runNightlyReconciliationCron,
  runSpeiExpirationCron,
} from "./crons/pg-crons";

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
        params: {
          eventId,
          initiatedBy: generateUuidV7(),
          skipGraceSleepForTest: true,
        },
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
      expect(closeoutStatus.output).toMatchObject({
        eventId,
        status: "completed",
        totalRefundedCents: 0,
      });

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

      // Verifica binding EXPORT_CONTAINER DO en workerd real
      const exportDoId = env.EXPORT_CONTAINER.idFromName("org-health-check");
      const exportDoStub = env.EXPORT_CONTAINER.get(exportDoId);
      const exportHealth = await exportDoStub.fetch("https://exports.eventos.now/health");
      expect(exportHealth.status).toBe(200);
    },
    15_000,
  );

  it("pre-validates triggerOrderFulfillment / triggerRefundAndRevoke before reserving workflow IDs, retries unknown queues, and handles scheduled crons", async () => {
    const worker = new WorkflowsWorkerEntrypoint(createExecutionContext(), env);
    const orderId = generateUuidV7();
    const actorUserId = generateUuidV7();

    // Llamada inválida a triggerOrderFulfillment DEBE fallar sin envenenar `fulfill-${orderId}`
    await expect(
      worker.triggerOrderFulfillment({
        orderId,
        eventId: "not-a-uuid",
        provider: "stripe_connect",
        externalTxId: "pi_bad",
        buyerEmail: "bad@eventos.now",
        items: [],
      }),
    ).rejects.toThrow(/INVALID_EVENT_ID/);

    // Llamada inválida a triggerRefundAndRevoke DEBE fallar sin envenenar `refund-${orderId}`
    await expect(
      worker.triggerRefundAndRevoke({
        orderId,
        eventId: "not-a-uuid",
        organizationId: generateUuidV7(),
        actorUserId,
        reason: "refund",
        provider: "stripe_connect",
        externalPaymentId: "pi_bad",
        amountCents: 1000,
        originalAmountCents: 1000,
        tickets: [],
      }),
    ).rejects.toThrow(/INVALID_EVENT_ID/);

    // Llamada inválida a triggerCashlessCloseout DEBE fallar sin envenenar `closeout-${eventId}`
    await expect(
      worker.triggerCashlessCloseout({
        eventId: "not-a-uuid",
        initiatedBy: actorUserId,
      }),
    ).rejects.toThrow(/INVALID_EVENT_ID/);

    // Cola desconocida DEBE hacer retryAll() (jamás descartar silenciosamente)
    let retriedAll = false;
    const unknownBatch: MessageBatch<unknown> = {
      queue: "unknown-queue-name",
      messages: [],
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      ackAll() {},
      retryAll() {
        retriedAll = true;
      },
    };
    await worker.queue(unknownBatch);
    expect(retriedAll).toBe(true);

    // Crons oficiales ejecutan sin error en development sin HYPERDRIVE_WRITE
    await worker.scheduled({
      cron: "*/5 * * * *",
      scheduledTime: Date.now(),
      noRetry() {},
    });
    await worker.scheduled({
      cron: "0 10 * * *",
      scheduledTime: Date.now(),
      noRetry() {},
    });

    // Fail-closed: en staging/production sin HYPERDRIVE_WRITE, ambos crons DEBEN rechazar con DB_BINDING_MISSING
    const stagingNoDbEnv: Env = Object.assign({}, env, { ENVIRONMENT: "staging" as const });
    await expect(
      runSpeiExpirationCron({
        env: stagingNoDbEnv,
        scheduledTimeIso: "2027-06-01T12:00:00.000Z",
      }),
    ).rejects.toThrow("DB_BINDING_MISSING");
    await expect(
      runNightlyReconciliationCron({
        env: stagingNoDbEnv,
        scheduledTimeIso: "2027-06-01T10:00:00.000Z",
      }),
    ).rejects.toThrow("DB_BINDING_MISSING");
  });
});
