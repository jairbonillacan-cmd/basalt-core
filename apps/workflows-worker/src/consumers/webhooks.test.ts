import { encodeBase64Url, generateQrNonce, generateUuidV7 } from "@eventos/ticketing-domain";
import { describe, expect, it, vi } from "vitest";
import type { OrderFulfillmentParams } from "../workflows/order-fulfillment";
import type { RefundRevokeParams } from "../workflows/refund-revoke";
import {
  createInMemoryWebhookDeduplicationStore,
  handleWebhooksQueueBatch,
  type FulfillmentWorkflowTrigger,
  type RefundWorkflowTrigger,
  type WebhookQueueMessage,
} from "./webhooks";

interface MockQueueMessage {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: unknown;
  readonly attempts: number;
  acked: boolean;
  retried: boolean;
  retryDelaySeconds?: number | undefined;
  ack(): void;
  retry(options?: QueueRetryOptions): void;
}

function createMockMessage(body: unknown, index: number): MockQueueMessage {
  const msg: MockQueueMessage = {
    id: `wh-msg-${index}`,
    timestamp: new Date("2026-12-10T04:00:00Z"),
    body,
    attempts: 1,
    acked: false,
    retried: false,
    ack() {
      msg.acked = true;
    },
    retry(options?: QueueRetryOptions) {
      msg.retried = true;
      msg.retryDelaySeconds = options?.delaySeconds;
    },
  };
  return msg;
}

function createMockBatch(bodies: readonly unknown[]): {
  readonly batch: MessageBatch<unknown>;
  readonly messages: readonly MockQueueMessage[];
} {
  const messages = bodies.map((body, idx) => createMockMessage(body, idx));
  const batch: MessageBatch<unknown> = {
    queue: "webhooks-queue",
    messages,
    metadata: {
      metrics: {
        backlogCount: messages.length,
        backlogBytes: 0,
      },
    },
    ackAll() {
      for (const m of messages) m.ack();
    },
    retryAll(options?: QueueRetryOptions) {
      for (const m of messages) m.retry(options);
    },
  };
  return { batch, messages };
}

function buildValidWebhookMessage(
  overrides: Partial<WebhookQueueMessage> = {},
): WebhookQueueMessage {
  return {
    provider: "stripe",
    externalEventId: `evt_${generateUuidV7().slice(0, 12)}`,
    orderId: generateUuidV7(),
    eventType: "payment_intent.succeeded",
    amountCents: 109_256,
    currency: "MXN",
    externalTxId: "pi_3QxQueue001",
    eventId: generateUuidV7(),
    eventTitle: "Solaris Sessions",
    buyerEmail: "comprador.secreto@example.com",
    buyerName: "Carlos Ruiz",
    items: [
      {
        releaseId: generateUuidV7(),
        tierName: "General Fase 2",
        kind: "general",
        qty: 1,
        unitPriceCents: 95_000,
      },
    ],
    ...overrides,
  };
}

describe("@rf06-fulfillment — webhooks-queue Consumer (Stripe & Mercado Pago Deduplication + Idempotent Workflow Dispatch)", () => {
  it("@rf06-fulfillment deduplicates by (provider, externalEventId) and by orderId before invoking ORDER_FULFILLMENT_WF.create", async () => {
    const orderA = generateUuidV7();
    const orderB = generateUuidV7();
    const eventA = generateUuidV7();
    const eventB = generateUuidV7();
    const releaseA = generateUuidV7();
    const releaseB = generateUuidV7();

    const msgA1 = buildValidWebhookMessage({
      provider: "stripe",
      externalEventId: "evt_stripe_001",
      orderId: orderA,
      eventId: eventA,
      items: [{ releaseId: releaseA, tierName: "General", kind: "general", qty: 2, unitPriceCents: 95_000 }],
    });
    // Exact duplicate (same provider + externalEventId)
    const msgA1Dup = { ...msgA1 };
    // Different externalEventId, same orderId -> deduplicated by orderId
    const msgA2SameOrder = buildValidWebhookMessage({
      provider: "stripe",
      externalEventId: "evt_stripe_002",
      orderId: orderA,
      eventId: eventA,
      items: [{ releaseId: releaseA, tierName: "General", kind: "general", qty: 2, unitPriceCents: 95_000 }],
    });
    // Distinct Mercado Pago approved order B
    const msgB = buildValidWebhookMessage({
      provider: "mercadopago",
      externalEventId: "mp_99887766",
      orderId: orderB,
      eventType: "payment.approved",
      eventId: eventB,
      items: [{ releaseId: releaseB, tierName: "VIP", kind: "table", qty: 1, unitPriceCents: 500_000 }],
    });
    // Valid non-fulfillment webhook -> ignored & acked without invoking workflow
    const msgRefund = buildValidWebhookMessage({
      provider: "stripe",
      externalEventId: "evt_refund_009",
      orderId: generateUuidV7(),
      eventType: "charge.refunded",
    });

    const createdCalls: Array<{ readonly id: string; readonly params: OrderFulfillmentParams }> = [];
    const wfBinding: FulfillmentWorkflowTrigger = {
      async create(opts) {
        createdCalls.push(opts);
        return { id: opts.id };
      },
    };

    const dedupStore = createInMemoryWebhookDeduplicationStore();
    const { batch, messages } = createMockBatch([msgA1, msgA1Dup, msgA2SameOrder, msgB, msgRefund]);

    const res = await handleWebhooksQueueBatch(
      batch,
      { ENVIRONMENT: "production", ORDER_FULFILLMENT_WF: wfBinding },
      { deduplicationStore: dedupStore },
    );

    expect(res.triggeredOrderIds).toEqual([orderA, orderB]);
    expect(res.alreadyExistsOrderIds).toEqual([]);
    expect(res.deduplicatedCount).toBe(2);
    expect(res.ignoredCount).toBe(1);
    expect(res.invalidCount).toBe(0);
    expect(res.retriedCount).toBe(0);
    expect(messages.every((m) => m.acked && !m.retried)).toBe(true);

    expect(createdCalls).toHaveLength(2);
    expect(createdCalls[0]?.id).toBe(`fulfill-${orderA}`);
    expect(createdCalls[0]?.params.provider).toBe("stripe");
    expect(createdCalls[1]?.id).toBe(`fulfill-${orderB}`);
    expect(createdCalls[1]?.params.provider).toBe("mercadopago");
  });

  it("@rf06-fulfillment acks cleanly on workflow already_exists and retries transient failures with 15s delay releasing dedup locks", async () => {
    const existingOrderId = generateUuidV7();
    const transientOrderId = generateUuidV7();

    const existingMsg = buildValidWebhookMessage({
      provider: "stripe",
      externalEventId: "evt_existing_1",
      orderId: existingOrderId,
    });
    const transientMsg = buildValidWebhookMessage({
      provider: "mercadopago",
      externalEventId: "mp_transient_1",
      orderId: transientOrderId,
      eventType: "payment.approved",
    });

    let transientAttempts = 0;
    const wfBinding: FulfillmentWorkflowTrigger = {
      async create(opts) {
        if (opts.id === `fulfill-${existingOrderId}`) {
          throw new Error("Workflow instance already_exists for id");
        }
        transientAttempts += 1;
        if (transientAttempts === 1) {
          throw new Error("Cloudflare Workflows API 503 Service Unavailable");
        }
        return { id: opts.id };
      },
    };

    const dedupStore = createInMemoryWebhookDeduplicationStore();
    const { batch: batch1, messages: messages1 } = createMockBatch([existingMsg, transientMsg]);

    const firstRes = await handleWebhooksQueueBatch(
      batch1,
      { ENVIRONMENT: "production", ORDER_FULFILLMENT_WF: wfBinding },
      { deduplicationStore: dedupStore },
    );

    expect(firstRes.alreadyExistsOrderIds).toEqual([existingOrderId]);
    expect(firstRes.triggeredOrderIds).toEqual([]);
    expect(firstRes.retriedCount).toBe(1);
    expect(messages1[0]?.acked).toBe(true);
    expect(messages1[0]?.retried).toBe(false);
    expect(messages1[1]?.acked).toBe(false);
    expect(messages1[1]?.retried).toBe(true);
    expect(messages1[1]?.retryDelaySeconds).toBe(15);

    // Reentrega del mensaje transitorio -> dedup fue liberado al fallar, ahora dispara el workflow y hace ack
    const { batch: batch2, messages: messages2 } = createMockBatch([transientMsg]);
    const retryRes = await handleWebhooksQueueBatch(
      batch2,
      { ENVIRONMENT: "production", ORDER_FULFILLMENT_WF: wfBinding },
      { deduplicationStore: dedupStore },
    );

    expect(retryRes.triggeredOrderIds).toEqual([transientOrderId]);
    expect(retryRes.retriedCount).toBe(0);
    expect(messages2[0]?.acked).toBe(true);
    expect(messages2[0]?.retried).toBe(false);
  });

  it("@rf06-fulfillment acks malformed poison-pill payloads without triggering workflow and logs zero PII, while supporting resolveFulfillmentParams for minimal messages", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    try {
      const createdIds: string[] = [];
      const wfBinding: FulfillmentWorkflowTrigger = {
        async create(opts) {
          createdIds.push(opts.id);
          return { id: opts.id };
        },
      };

      const invalidPayloads: readonly unknown[] = [
        null,
        "raw-string",
        // Proveedor inválido
        {
          provider: "paypal",
          externalEventId: "evt_bad_1",
          orderId: generateUuidV7(),
          eventType: "payment_intent.succeeded",
          amountCents: 1000,
          currency: "MXN",
        },
        // orderId no UUID
        {
          provider: "stripe",
          externalEventId: "evt_bad_2",
          orderId: "not-a-uuid",
          eventType: "payment_intent.succeeded",
          amountCents: 1000,
          currency: "MXN",
        },
        // amountCents decimal (float prohibido)
        {
          provider: "stripe",
          externalEventId: "evt_bad_3",
          orderId: generateUuidV7(),
          eventType: "payment_intent.succeeded",
          amountCents: 999.99,
          currency: "MXN",
        },
        // Moneda distinta a MXN
        {
          provider: "mercadopago",
          externalEventId: "mp_bad_4",
          orderId: generateUuidV7(),
          eventType: "payment.approved",
          amountCents: 50000,
          currency: "USD",
          buyerEmail: "pii.leak.check@example.com",
        },
        // Sin contexto de fulfillment (falta eventId/buyerEmail/items) sin resolver
        {
          provider: "stripe",
          externalEventId: "evt_missing_ctx",
          orderId: generateUuidV7(),
          eventType: "payment_intent.succeeded",
          amountCents: 50000,
          currency: "MXN",
        },
      ];

      const { batch, messages } = createMockBatch(invalidPayloads);
      const res = await handleWebhooksQueueBatch(
        batch,
        { ENVIRONMENT: "production", ORDER_FULFILLMENT_WF: wfBinding },
        { deduplicationStore: createInMemoryWebhookDeduplicationStore() },
      );

      expect(res.invalidCount).toBe(invalidPayloads.length);
      expect(res.triggeredOrderIds).toEqual([]);
      expect(res.retriedCount).toBe(0);
      expect(createdIds).toHaveLength(0);
      expect(messages.every((m) => m.acked && !m.retried)).toBe(true);

      // Cero PII en dead-letter logs
      const allWarnLogs = warnSpy.mock.calls.map((args) => String(args[0]));
      expect(allWarnLogs.length).toBe(invalidPayloads.length);
      for (const line of allWarnLogs) {
        expect(line).not.toContain("pii.leak.check@example.com");
      }

      // Mensaje mínimo de 6 campos con resolver inyectado -> funciona cleanly
      const minimalOrderId = generateUuidV7();
      const minimalEventId = generateUuidV7();
      const minimalReleaseId = generateUuidV7();
      const { batch: minBatch, messages: minMsgs } = createMockBatch([
        {
          provider: "stripe",
          externalEventId: "evt_minimal_ok",
          orderId: minimalOrderId,
          eventType: "payment_intent.succeeded",
          amountCents: 95_000,
          currency: "MXN",
        },
      ]);

      const minRes = await handleWebhooksQueueBatch(
        minBatch,
        { ENVIRONMENT: "production", ORDER_FULFILLMENT_WF: wfBinding },
        {
          deduplicationStore: createInMemoryWebhookDeduplicationStore(),
          resolveFulfillmentParams: async (m) => ({
            orderId: m.orderId,
            eventId: minimalEventId,
            provider: m.provider,
            externalTxId: m.externalEventId,
            buyerEmail: "hydrated@example.com",
            currency: "MXN",
            totalCents: m.amountCents,
            items: [
              {
                releaseId: minimalReleaseId,
                tierName: "General",
                kind: "general",
                qty: 1,
                unitPriceCents: 95_000,
              },
            ],
          }),
        },
      );

      expect(minRes.triggeredOrderIds).toEqual([minimalOrderId]);
      expect(minMsgs[0]?.acked).toBe(true);
      expect(createdIds).toEqual([`fulfill-${minimalOrderId}`]);
    } finally {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it("routes dispute webhooks (charge.dispute.created / payment.charged_back) to REFUND_REVOKE_WF, accepts stripe_connect, and releases eventKey on missing context", async () => {
    const orderId = generateUuidV7();
    const eventId = generateUuidV7();
    const orgId = generateUuidV7();
    const actorUserId = generateUuidV7();
    const ticketId = generateUuidV7();
    const validQrNonceB64Url = encodeBase64Url(generateQrNonce());
    const dedupStore = createInMemoryWebhookDeduplicationStore();

    const fulfillCalls: Array<{ readonly id: string; readonly params: OrderFulfillmentParams }> = [];
    const refundCalls: Array<{ readonly id: string; readonly params: RefundRevokeParams }> = [];
    const fulfillWf: FulfillmentWorkflowTrigger = {
      async create(opts) {
        fulfillCalls.push(opts);
        return { id: opts.id };
      },
    };
    const refundWf: RefundWorkflowTrigger = {
      async create(opts) {
        refundCalls.push(opts);
        return { id: opts.id };
      },
    };

    // 1. stripe_connect payment_intent.succeeded seguida de charge.dispute.created sobre la MISMA orderId
    const paidMsg = buildValidWebhookMessage({
      provider: "stripe_connect",
      externalEventId: "evt_sc_paid_1",
      orderId,
      eventId,
      eventType: "payment_intent.succeeded",
    });
    const disputeMsg: WebhookQueueMessage = {
      provider: "stripe_connect",
      externalEventId: "evt_sc_dispute_1",
      orderId,
      eventId,
      organizationId: orgId,
      actorUserId,
      externalTxId: "pi_3QxDispute01",
      eventType: "charge.dispute.created",
      amountCents: 109_256,
      currency: "MXN",
      tickets: [{ ticketId, qrNonceB64Url: validQrNonceB64Url }],
    };

    const { batch, messages } = createMockBatch([paidMsg, disputeMsg]);
    const res = await handleWebhooksQueueBatch(
      batch,
      { ENVIRONMENT: "production", ORDER_FULFILLMENT_WF: fulfillWf, REFUND_REVOKE_WF: refundWf },
      { deduplicationStore: dedupStore },
    );

    expect(res.triggeredOrderIds).toEqual([orderId]);
    expect(res.triggeredDisputeOrderIds).toEqual([orderId]);
    expect(fulfillCalls).toHaveLength(1);
    expect(refundCalls).toHaveLength(1);
    expect(refundCalls[0]?.id).toBe(`refund-${orderId}`);
    expect(refundCalls[0]?.params.reason).toBe("chargeback_dispute");
    expect(refundCalls[0]?.params.provider).toBe("stripe_connect");
    expect(messages.every((m) => m.acked && !m.retried)).toBe(true);

    // 2. Si faltó contexto en primera entrega, liberar eventKey permite reentrega enriquecida del mismo externalEventId
    const orderMissing = generateUuidV7();
    const { batch: missingBatch } = createMockBatch([
      {
        provider: "stripe",
        externalEventId: "evt_retry_after_missing",
        orderId: orderMissing,
        eventType: "payment_intent.succeeded",
        amountCents: 50_000,
        currency: "MXN",
      },
    ]);
    const missRes = await handleWebhooksQueueBatch(
      missingBatch,
      { ENVIRONMENT: "production", ORDER_FULFILLMENT_WF: fulfillWf },
      { deduplicationStore: dedupStore },
    );
    expect(missRes.invalidCount).toBe(1);

    const { batch: fixedBatch } = createMockBatch([
      buildValidWebhookMessage({
        provider: "stripe",
        externalEventId: "evt_retry_after_missing",
        orderId: orderMissing,
      }),
    ]);
    const fixedRes = await handleWebhooksQueueBatch(
      fixedBatch,
      { ENVIRONMENT: "production", ORDER_FULFILLMENT_WF: fulfillWf },
      { deduplicationStore: dedupStore },
    );
    expect(fixedRes.triggeredOrderIds).toEqual([orderMissing]);

    // 3. Pre-validación anti-poisoning: disputa sin externalTxId válido (cae en evt_...) NO reserva `refund-${orderId}`
    const poisonedDisputeOrderId = generateUuidV7();
    const refundCallsBeforePoison = refundCalls.length;
    const { batch: badDisputeBatch, messages: badDisputeMsgs } = createMockBatch([
      {
        provider: "stripe_connect",
        externalEventId: "evt_dispute_no_pi",
        orderId: poisonedDisputeOrderId,
        eventId,
        organizationId: orgId,
        actorUserId,
        // Sin externalTxId `pi_/ch_/py_` -> debe fallar pre-validación antes de create()
        eventType: "charge.dispute.created",
        amountCents: 50_000,
        currency: "MXN",
        tickets: [{ ticketId, qrNonceB64Url: validQrNonceB64Url }],
      },
    ]);
    const badDisputeRes = await handleWebhooksQueueBatch(
      badDisputeBatch,
      { ENVIRONMENT: "production", ORDER_FULFILLMENT_WF: fulfillWf, REFUND_REVOKE_WF: refundWf },
      { deduplicationStore: dedupStore },
    );
    expect(badDisputeRes.invalidCount).toBe(1);
    expect(badDisputeRes.triggeredDisputeOrderIds).toEqual([]);
    expect(refundCalls).toHaveLength(refundCallsBeforePoison);
    expect(badDisputeMsgs[0]?.acked).toBe(true);

    // Reentrega corregida con `externalTxId: "pi_..."` SÍ logra disparar `refund-${poisonedDisputeOrderId}`
    const { batch: healedDisputeBatch } = createMockBatch([
      {
        provider: "stripe_connect",
        externalEventId: "evt_dispute_no_pi",
        orderId: poisonedDisputeOrderId,
        eventId,
        organizationId: orgId,
        actorUserId,
        externalTxId: "pi_healed_dispute_01",
        eventType: "charge.dispute.created",
        amountCents: 50_000,
        currency: "MXN",
        tickets: [{ ticketId, qrNonceB64Url: validQrNonceB64Url }],
      },
    ]);
    const healedDisputeRes = await handleWebhooksQueueBatch(
      healedDisputeBatch,
      { ENVIRONMENT: "production", ORDER_FULFILLMENT_WF: fulfillWf, REFUND_REVOKE_WF: refundWf },
      { deduplicationStore: dedupStore },
    );
    expect(healedDisputeRes.triggeredDisputeOrderIds).toEqual([poisonedDisputeOrderId]);

    // 4. Pre-validación anti-poisoning en fulfillment: resolver con payload inválido NO reserva `fulfill-${orderId}`
    const badFulfillOrderId = generateUuidV7();
    const fulfillCallsBeforeBad = fulfillCalls.length;
    const { batch: badFulfillBatch, messages: badFulfillMsgs } = createMockBatch([
      {
        provider: "stripe",
        externalEventId: "evt_bad_resolver_1",
        orderId: badFulfillOrderId,
        eventType: "payment_intent.succeeded",
        amountCents: 50_000,
        currency: "MXN",
      },
    ]);
    const badFulfillRes = await handleWebhooksQueueBatch(
      badFulfillBatch,
      { ENVIRONMENT: "production", ORDER_FULFILLMENT_WF: fulfillWf },
      {
        deduplicationStore: dedupStore,
        resolveFulfillmentParams: async (m) => ({
          orderId: m.orderId,
          eventId: "not-a-valid-uuid",
          provider: "free",
          externalTxId: "free_bad",
          buyerEmail: "user@eventos.now",
          totalCents: 50_000,
          items: [],
        }),
      },
    );
    expect(badFulfillRes.invalidCount).toBe(1);
    expect(badFulfillRes.triggeredOrderIds).toEqual([]);
    expect(fulfillCalls).toHaveLength(fulfillCallsBeforeBad);
    expect(badFulfillMsgs[0]?.acked).toBe(true);
  });
});
