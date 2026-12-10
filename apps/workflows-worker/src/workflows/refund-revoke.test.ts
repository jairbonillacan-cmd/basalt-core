import {
  generateEventSigningKeyPair,
  generateQrNonce,
  generateUuidV7,
  signTicketQr,
} from "@eventos/ticketing-domain";
import { NonRetryableError } from "cloudflare:workflows";
import { describe, expect, it, vi } from "vitest";
import type { CloudflareEmailSender } from "./order-fulfillment";
import {
  RefundAndRevokeWorkflow,
  createInMemoryRefundRevokeStore,
  executeRefundAndRevoke,
  verifyQrAgainstRevocationRegistry,
  type RefundFetchLike,
  type RefundRevokeEnv,
  type RefundRevokeParams,
  type RefundWorkflowStepRunner,
} from "./refund-revoke";

function createReplayableRefundStepHarness(options?: {
  readonly crashBeforeCommitStep?: string | undefined;
}) {
  const checkpointCache = new Map<string, string>();
  const executedSteps: string[] = [];
  let crashTriggered = false;

  const runner: RefundWorkflowStepRunner = {
    async do<T extends Rpc.Serializable<T>>(
      name: string,
      _config: unknown,
      callback: () => Promise<T>,
    ): Promise<T> {
      const cached = checkpointCache.get(name);
      if (cached !== undefined) {
        return JSON.parse(cached) as T;
      }

      executedSteps.push(name);
      const result = await callback();
      const serialized = JSON.stringify(result);

      if (options?.crashBeforeCommitStep === name && !crashTriggered) {
        crashTriggered = true;
        throw new Error(`SIMULATED_CRASH_BEFORE_CHECKPOINT:${name}`);
      }

      checkpointCache.set(name, serialized);
      return JSON.parse(serialized) as T;
    },
  };

  return { runner, executedSteps, checkpointCache };
}

describe("@rf05-refund — RefundAndRevokeWorkflow (immediate QR nonce revocation, Stripe/MP idempotent refunds, disputes & PII-free audit_logs)", () => {
  it("@rf05-refund revokes QR nonces IMMEDIATELY BEFORE calling Stripe so gate verification rejects QR_REVOKED even while Stripe retries", async () => {
    const keyPair = await generateEventSigningKeyPair();
    const publicKeysByVersion = new Map<number, CryptoKey>([[1, keyPair.publicKey]]);
    const stateStore = createInMemoryRefundRevokeStore();

    const orgId = generateUuidV7();
    const eventId = generateUuidV7();
    const orderId = generateUuidV7();
    const actorUserId = generateUuidV7();
    const ticket1Id = generateUuidV7();
    const ticket2Id = generateUuidV7();

    const qr1 = await signTicketQr({
      ticketId: ticket1Id,
      eventId,
      keyVersion: 1,
      privateKey: keyPair.privateKey,
      nonceBytes: generateQrNonce(),
    });
    const qr2 = await signTicketQr({
      ticketId: ticket2Id,
      eventId,
      keyVersion: 1,
      privateKey: keyPair.privateKey,
      nonceBytes: generateQrNonce(),
    });

    // Antes del reembolso, ambos QR pasan verificación offline Ed25519
    const beforeCheck = await verifyQrAgainstRevocationRegistry({
      payload: qr1.payload,
      expectedEventId: eventId,
      publicKeysByVersion,
      stateStore,
    });
    expect(beforeCheck.ok).toBe(true);

    const params: RefundRevokeParams = {
      orderId,
      eventId,
      organizationId: orgId,
      actorUserId,
      reason: "refund",
      provider: "stripe_connect",
      externalPaymentId: "pi_3TestRefundOrder001",
      stripeAccountId: "acct_1TestOrgConnect01",
      refundApplicationFee: true,
      amountCents: 190_000,
      originalAmountCents: 190_000,
      orderCode: "EV-2026-9012",
      eventTitle: "Solaris Sessions · Vinícola El Marqués",
      buyerEmail: "camila.buyer@example.mx",
      buyerName: "Camila Mendoza",
      tickets: [
        { ticketId: ticket1Id, qrNonceB64Url: qr1.nonceB64Url },
        { ticketId: ticket2Id, qrNonceB64Url: qr2.nonceB64Url },
      ],
    };

    const env: RefundRevokeEnv = {
      ENVIRONMENT: "production",
      STRIPE_SECRET_KEY: "test-stripe-secret-never-log",
    };

    let stripeAttempts = 0;
    let revokedWhenStripeCalled = false;
    let capturedStripeUrl = "";
    const capturedStripeHeaders = new Headers();
    let capturedStripeBody = "";

    const fetchImpl: RefundFetchLike = async (input, init) => {
      stripeAttempts += 1;
      // Prueba fuerte: en el instante mismo que Stripe es invocado, los QR YA estaban revocados en Paso 1
      revokedWhenStripeCalled =
        stateStore.getRevokedNonce(eventId, qr1.nonceB64Url) !== null &&
        stateStore.getRevokedNonce(eventId, qr2.nonceB64Url) !== null;

      capturedStripeUrl = String(input);
      const reqHeaders = new Headers(init?.headers);
      reqHeaders.forEach((value, key) => {
        capturedStripeHeaders.set(key, value);
      });
      capturedStripeBody = typeof init?.body === "string" ? init.body : "";

      if (stripeAttempts === 1) {
        return Response.json({ error: { message: "transient_503" } }, { status: 503 });
      }
      return Response.json({ id: "re_test_stripe_001", status: "succeeded" }, { status: 200 });
    };

    let emailCalls = 0;
    const cfEmailSender: CloudflareEmailSender = {
      async send() {
        emailCalls += 1;
        return { messageId: `cf-refund-msg-${emailCalls}` };
      },
    };

    const harness = createReplayableRefundStepHarness();

    // Intento 1: Paso 1 revoca QR, Paso 2 falla transitoriamente con HTTP 503 de Stripe
    await expect(
      executeRefundAndRevoke(params, env, harness.runner, {
        stateStore,
        fetchImpl,
        cfEmailSender,
      }),
    ).rejects.toThrow(/STRIPE_REFUND_RETRYABLE/);

    expect(stripeAttempts).toBe(1);
    expect(revokedWhenStripeCalled).toBe(true);

    // Aunque Stripe falló y está esperando reintento, los 2 boletos YA rechazan escaneo con QR_REVOKED
    const scanDuringRetry1 = await verifyQrAgainstRevocationRegistry({
      payload: qr1.payload,
      expectedEventId: eventId,
      publicKeysByVersion,
      stateStore,
    });
    expect(scanDuringRetry1).toMatchObject({
      ok: false,
      code: "QR_REVOKED",
      revocationReason: "refund",
    });
    const scanDuringRetry2 = await verifyQrAgainstRevocationRegistry({
      payload: qr2.payload,
      expectedEventId: eventId,
      publicKeysByVersion,
      stateStore,
    });
    expect(scanDuringRetry2).toMatchObject({
      ok: false,
      code: "QR_REVOKED",
      revocationReason: "refund",
    });

    // Intento 2 (retry del Paso 2): completa reembolso en Stripe con Idempotency-Key + reverse_transfer=true + Cents enteros
    const completed = await executeRefundAndRevoke(params, env, harness.runner, {
      stateStore,
      fetchImpl,
      cfEmailSender,
    });

    expect(completed.status).toBe("refunded");
    expect(completed.revokedNonces).toHaveLength(2);
    expect(completed.gatewayRefund.gatewayRefundId).toBe("re_test_stripe_001");
    expect(completed.gatewayRefund.reverseTransfer).toBe(true);
    expect(completed.gatewayRefund.refundApplicationFee).toBe(true);
    expect(completed.auditLog.action).toBe("order.refunded_and_revoked");
    expect(completed.notification.delivered).toBe(true);
    expect(capturedStripeUrl).toBe("https://api.stripe.com/v1/refunds");
    expect(capturedStripeHeaders.get("Idempotency-Key")).toBe(`refund-${orderId}`);
    // En Destination Charges (default), Stripe-Account NO debe enviarse junto con reverse_transfer=true
    expect(capturedStripeHeaders.get("Stripe-Account")).toBeNull();

    const parsedBody = new URLSearchParams(capturedStripeBody);
    expect(parsedBody.get("payment_intent")).toBe("pi_3TestRefundOrder001");
    expect(parsedBody.get("amount")).toBe("190000");
    expect(parsedBody.get("reverse_transfer")).toBe("true");
    expect(parsedBody.get("refund_application_fee")).toBe("true");
    expect(emailCalls).toBe(1);
    expect(typeof RefundAndRevokeWorkflow).toBe("function");
  });

  it("@rf05-refund supports Stripe Connect direct charge mode (Stripe-Account header without reverse_transfer) and rejects direct mode without stripeAccountId", async () => {
    const keyPair = await generateEventSigningKeyPair();
    const stateStore = createInMemoryRefundRevokeStore();
    const orgId = generateUuidV7();
    const eventId = generateUuidV7();
    const orderId = generateUuidV7();
    const actorUserId = generateUuidV7();
    const ticketId = generateUuidV7();
    const qr = await signTicketQr({
      ticketId,
      eventId,
      keyVersion: 1,
      privateKey: keyPair.privateKey,
      nonceBytes: generateQrNonce(),
    });

    // Direct charge sin stripeAccountId -> NonRetryableError
    const badHarness = createReplayableRefundStepHarness();
    await expect(
      executeRefundAndRevoke(
        {
          orderId: generateUuidV7(),
          eventId,
          organizationId: orgId,
          actorUserId,
          reason: "refund",
          provider: "stripe_connect",
          chargeMode: "direct",
          externalPaymentId: "pi_3TestDirectMissing01",
          amountCents: 50_000,
          originalAmountCents: 50_000,
          tickets: [{ ticketId, qrNonceB64Url: qr.nonceB64Url }],
        },
        { ENVIRONMENT: "production", STRIPE_SECRET_KEY: "test-stripe-secret-direct" },
        badHarness.runner,
        { stateStore },
      ),
    ).rejects.toThrow(NonRetryableError);

    // Direct charge válido -> envía cabecera Stripe-Account SIN reverse_transfer
    const capturedHeaders = new Headers();
    let capturedBody = "";
    const fetchImpl: RefundFetchLike = async (_input, init) => {
      new Headers(init?.headers).forEach((val, key) => capturedHeaders.set(key, val));
      capturedBody = typeof init?.body === "string" ? init.body : "";
      return Response.json({ id: "re_direct_001", status: "succeeded" }, { status: 200 });
    };

    const directHarness = createReplayableRefundStepHarness();
    const completed = await executeRefundAndRevoke(
      {
        orderId,
        eventId,
        organizationId: orgId,
        actorUserId,
        reason: "refund",
        provider: "stripe_connect",
        chargeMode: "direct",
        externalPaymentId: "pi_3TestDirectValid001",
        stripeAccountId: "acct_1TestDirectOrg99",
        refundApplicationFee: false,
        amountCents: 75_000,
        originalAmountCents: 75_000,
        tickets: [{ ticketId, qrNonceB64Url: qr.nonceB64Url }],
      },
      { ENVIRONMENT: "production", STRIPE_SECRET_KEY: "test-stripe-secret-direct" },
      directHarness.runner,
      { stateStore, fetchImpl },
    );

    expect(completed.status).toBe("refunded");
    expect(completed.gatewayRefund.reverseTransfer).toBe(false);
    expect(capturedHeaders.get("Stripe-Account")).toBe("acct_1TestDirectOrg99");
    expect(capturedHeaders.get("Idempotency-Key")).toBe(`refund-${orderId}`);
    const bodyParams = new URLSearchParams(capturedBody);
    expect(bodyParams.get("reverse_transfer")).toBeNull();
    expect(bodyParams.get("refund_application_fee")).toBe("false");
    expect(bodyParams.get("amount")).toBe("75000");
  });

  it("@rf05-refund never double-refunds or un-revokes QRs across crash/retry replays after step 2 and step 3", async () => {
    const keyPair = await generateEventSigningKeyPair();
    const stateStore = createInMemoryRefundRevokeStore();
    const orgId = generateUuidV7();
    const eventId = generateUuidV7();
    const orderId = generateUuidV7();
    const actorUserId = generateUuidV7();
    const ticketId = generateUuidV7();

    const qr = await signTicketQr({
      ticketId,
      eventId,
      keyVersion: 1,
      privateKey: keyPair.privateKey,
      nonceBytes: generateQrNonce(),
    });

    const params: RefundRevokeParams = {
      orderId,
      eventId,
      organizationId: orgId,
      actorUserId,
      reason: "refund",
      provider: "stripe_connect",
      externalPaymentId: "pi_3TestCrashReplay002",
      amountCents: 95_000,
      originalAmountCents: 95_000,
      buyerEmail: "replay.test@example.mx",
      tickets: [{ ticketId, qrNonceB64Url: qr.nonceB64Url }],
    };

    const env: RefundRevokeEnv = {
      ENVIRONMENT: "production",
      STRIPE_SECRET_KEY: "test-stripe-secret-replay",
    };

    let stripeCalls = 0;
    const fetchImpl: RefundFetchLike = async () => {
      stripeCalls += 1;
      return Response.json({ id: `re_single_${stripeCalls}`, status: "succeeded" }, { status: 200 });
    };

    let emailCalls = 0;
    const cfEmailSender: CloudflareEmailSender = {
      async send() {
        emailCalls += 1;
        return { messageId: `cf-msg-${emailCalls}` };
      },
    };

    // Crash justo ANTES de commitear el checkpoint del paso 2 (Stripe ya devolvió 200 y se persistió en store)
    const crashHarness = createReplayableRefundStepHarness({
      crashBeforeCommitStep: "execute-gateway-refund",
    });

    await expect(
      executeRefundAndRevoke(params, env, crashHarness.runner, {
        stateStore,
        fetchImpl,
        cfEmailSender,
      }),
    ).rejects.toThrow("SIMULATED_CRASH_BEFORE_CHECKPOINT:execute-gateway-refund");

    const originalRevokedAt = stateStore.getRevokedNonce(eventId, qr.nonceB64Url)?.revokedAtIso;
    expect(originalRevokedAt).toBeTruthy();
    expect(stripeCalls).toBe(1);

    // Replay inmediato tras crash en paso 2 -> reutiliza refund persistido, CERO doble llamada a Stripe
    const recovered = await executeRefundAndRevoke(params, env, crashHarness.runner, {
      stateStore,
      fetchImpl,
      cfEmailSender,
    });
    expect(recovered.gatewayRefund.deduplicated).toBe(true);
    expect(recovered.gatewayRefund.gatewayRefundId).toBe("re_single_1");
    expect(stripeCalls).toBe(1);
    expect(emailCalls).toBe(1);

    // Replay en frío completo (caché de steps vacía) -> sigue siendo 100% idempotente
    const coldHarness = createReplayableRefundStepHarness();
    const replayed = await executeRefundAndRevoke(params, env, coldHarness.runner, {
      stateStore,
      fetchImpl,
      cfEmailSender,
    });
    expect(stripeCalls).toBe(1);
    expect(emailCalls).toBe(1);
    expect(replayed.gatewayRefund.deduplicated).toBe(true);
    expect(replayed.notification.deduplicated).toBe(true);
    expect(replayed.revokedNonces[0]?.revokedAtIso).toBe(originalRevokedAt);
    expect(stateStore.listAuditLogsByOrganization(orgId)).toHaveLength(1);
  });

  it("@rf05-refund executes Mercado Pago refund with exact BigInt decimal JSON and X-Idempotency-Key", async () => {
    const keyPair = await generateEventSigningKeyPair();
    const stateStore = createInMemoryRefundRevokeStore();
    const orgId = generateUuidV7();
    const eventId = generateUuidV7();
    const orderId = generateUuidV7();
    const actorUserId = generateUuidV7();
    const ticketId = generateUuidV7();

    const qr = await signTicketQr({
      ticketId,
      eventId,
      keyVersion: 1,
      privateKey: keyPair.privateKey,
      nonceBytes: generateQrNonce(),
    });

    let mpUrl = "";
    let mpBody = "";
    let mpIdemHeader: string | null = null;
    const fetchImpl: RefundFetchLike = async (input, init) => {
      mpUrl = String(input);
      mpBody = typeof init?.body === "string" ? init.body : "";
      mpIdemHeader = new Headers(init?.headers).get("X-Idempotency-Key");
      return Response.json({ id: 55112233, status: "approved" }, { status: 201 });
    };

    const harness = createReplayableRefundStepHarness();
    const result = await executeRefundAndRevoke(
      {
        orderId,
        eventId,
        organizationId: orgId,
        actorUserId,
        reason: "event_cancelled",
        provider: "mercadopago",
        externalPaymentId: "9876543210",
        amountCents: 10_440,
        originalAmountCents: 10_440,
        tickets: [{ ticketId, qrNonceB64Url: qr.nonceB64Url }],
      },
      { ENVIRONMENT: "test", MERCADOPAGO_ACCESS_TOKEN: "test-mp-token-never-log" },
      harness.runner,
      { stateStore, fetchImpl },
    );

    expect(mpUrl).toBe("https://api.mercadopago.com/v1/payments/9876543210/refunds");
    expect(mpIdemHeader).toBe(`refund-${orderId}`);
    expect(mpBody).toBe('{"amount":104.40}');
    expect(result.status).toBe("refunded");
    expect(result.gatewayRefund.gatewayRefundId).toBe("55112233");
    expect(result.auditLog.action).toBe("event.cancelled_order_revoked");
    expect(result.notification.status).toBe("skipped_no_email");
  });

  it("@rf05-refund handles chargeback_dispute by revoking QRs permanently without issuing a second gateway refund", async () => {
    const keyPair = await generateEventSigningKeyPair();
    const publicKeysByVersion = new Map<number, CryptoKey>([[1, keyPair.publicKey]]);
    const stateStore = createInMemoryRefundRevokeStore();
    const orgId = generateUuidV7();
    const eventId = generateUuidV7();
    const orderId = generateUuidV7();
    const actorUserId = generateUuidV7();
    const ticketId = generateUuidV7();

    const qr = await signTicketQr({
      ticketId,
      eventId,
      keyVersion: 1,
      privateKey: keyPair.privateKey,
      nonceBytes: generateQrNonce(),
    });

    let gatewayCalls = 0;
    const fetchImpl: RefundFetchLike = async () => {
      gatewayCalls += 1;
      return Response.json({ id: "should_never_be_called" }, { status: 200 });
    };

    const harness = createReplayableRefundStepHarness();
    const result = await executeRefundAndRevoke(
      {
        orderId,
        eventId,
        organizationId: orgId,
        actorUserId,
        reason: "chargeback_dispute",
        provider: "stripe_connect",
        externalPaymentId: "pi_3TestDispute003",
        amountCents: 900_000,
        originalAmountCents: 900_000,
        buyerEmail: "dispute.buyer@example.mx",
        tickets: [{ ticketId, qrNonceB64Url: qr.nonceB64Url }],
      },
      { ENVIRONMENT: "production", STRIPE_SECRET_KEY: "test-stripe-secret-dispute" },
      harness.runner,
      { stateStore, fetchImpl },
    );

    expect(gatewayCalls).toBe(0);
    expect(result.status).toBe("disputed");
    expect(result.gatewayRefund.gatewayStatus).toBe("disputed_no_second_refund");
    expect(result.gatewayRefund.gatewayRefundId).toBeNull();
    expect(result.auditLog.action).toBe("order.disputed_and_revoked");
    // Sin canal de email configurado degrada limpiamente sin abortar revocación
    expect(result.notification.status).toBe("skipped_unconfigured");

    const scanCheck = await verifyQrAgainstRevocationRegistry({
      payload: qr.payload,
      expectedEventId: eventId,
      publicKeysByVersion,
      stateStore,
    });
    expect(scanCheck).toMatchObject({
      ok: false,
      code: "QR_REVOKED",
      revocationReason: "chargeback_dispute",
    });
  });

  it("@rf05-refund rejects invalid refund amounts (> originalAmountCents) and never leaks PII or secrets in structured logs", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const keyPair = await generateEventSigningKeyPair();
      const stateStore = createInMemoryRefundRevokeStore();
      const eventId = generateUuidV7();
      const ticketId = generateUuidV7();
      const qr = await signTicketQr({
        ticketId,
        eventId,
        keyVersion: 1,
        privateKey: keyPair.privateKey,
        nonceBytes: generateQrNonce(),
      });

      const harnessBad = createReplayableRefundStepHarness();
      await expect(
        executeRefundAndRevoke(
          {
            orderId: generateUuidV7(),
            eventId,
            organizationId: generateUuidV7(),
            actorUserId: generateUuidV7(),
            reason: "refund",
            provider: "stripe_connect",
            externalPaymentId: "pi_3TestOverLimit004",
            amountCents: 200_000,
            originalAmountCents: 150_000,
            tickets: [{ ticketId, qrNonceB64Url: qr.nonceB64Url }],
          },
          { ENVIRONMENT: "test", STRIPE_SECRET_KEY: "test-secret-super-sensitive" },
          harnessBad.runner,
          { stateStore },
        ),
      ).rejects.toThrow(NonRetryableError);

      // Ejecutar caso válido con email sensible y comprobar 0 leaks en logs
      const harnessOk = createReplayableRefundStepHarness();
      await executeRefundAndRevoke(
        {
          orderId: generateUuidV7(),
          eventId,
          organizationId: generateUuidV7(),
          actorUserId: generateUuidV7(),
          reason: "refund",
          provider: "free",
          externalPaymentId: "free-order-01",
          amountCents: 0,
          originalAmountCents: 0,
          buyerEmail: "privado.sensible@cliente.mx",
          buyerName: "Cliente Privado",
          tickets: [{ ticketId, qrNonceB64Url: qr.nonceB64Url }],
        },
        { ENVIRONMENT: "test", STRIPE_SECRET_KEY: "test-secret-super-sensitive" },
        harnessOk.runner,
        { stateStore },
      );

      const allLogs = [
        ...infoSpy.mock.calls.flatMap((c) => c.map(String)),
        ...warnSpy.mock.calls.flatMap((c) => c.map(String)),
      ].join("\n");

      expect(allLogs).not.toContain("privado.sensible@cliente.mx");
      expect(allLogs).not.toContain("Cliente Privado");
      expect(allLogs).not.toContain("test-secret-super-sensitive");
      expect(allLogs).not.toContain(qr.nonceB64Url);
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("rejects HTTP 200 gateway refund bodies with failed/rejected status as NonRetryableError while preserving Step 1 QR revocation", async () => {
    const keyPair = await generateEventSigningKeyPair();
    const stateStore = createInMemoryRefundRevokeStore();
    const orgId = generateUuidV7();
    const eventId = generateUuidV7();
    const orderIdStripe = generateUuidV7();
    const orderIdMp = generateUuidV7();
    const actorUserId = generateUuidV7();
    const ticketId1 = generateUuidV7();
    const ticketId2 = generateUuidV7();

    const qr1 = await signTicketQr({
      ticketId: ticketId1,
      eventId,
      keyVersion: 1,
      privateKey: keyPair.privateKey,
      nonceBytes: generateQrNonce(),
    });
    const qr2 = await signTicketQr({
      ticketId: ticketId2,
      eventId,
      keyVersion: 1,
      privateKey: keyPair.privateKey,
      nonceBytes: generateQrNonce(),
    });

    const stripeFailedHarness = createReplayableRefundStepHarness();
    await expect(
      executeRefundAndRevoke(
        {
          orderId: orderIdStripe,
          eventId,
          organizationId: orgId,
          actorUserId,
          reason: "refund",
          provider: "stripe_connect",
          externalPaymentId: "pi_failed_status_01",
          amountCents: 10_000,
          originalAmountCents: 10_000,
          tickets: [{ ticketId: ticketId1, qrNonceB64Url: qr1.nonceB64Url }],
        },
        { ENVIRONMENT: "test", STRIPE_SECRET_KEY: "test_stripe_key" },
        stripeFailedHarness.runner,
        {
          stateStore,
          fetchImpl: async () => Response.json({ id: "re_failed_01", status: "failed" }, { status: 200 }),
        },
      ),
    ).rejects.toThrow(NonRetryableError);
    // Paso 1 ya revocó el QR de forma inmutable
    expect(stateStore.getRevokedNonce(eventId, qr1.nonceB64Url)).not.toBeNull();

    const mpRejectedHarness = createReplayableRefundStepHarness();
    await expect(
      executeRefundAndRevoke(
        {
          orderId: orderIdMp,
          eventId,
          organizationId: orgId,
          actorUserId,
          reason: "refund",
          provider: "mercadopago",
          externalPaymentId: "1234567890",
          amountCents: 10_000,
          originalAmountCents: 10_000,
          tickets: [{ ticketId: ticketId2, qrNonceB64Url: qr2.nonceB64Url }],
        },
        { ENVIRONMENT: "test", MERCADOPAGO_ACCESS_TOKEN: "test_mp_token" },
        mpRejectedHarness.runner,
        {
          stateStore,
          fetchImpl: async () => Response.json({ id: 9988, status: "rejected" }, { status: 200 }),
        },
      ),
    ).rejects.toThrow(NonRetryableError);
    expect(stateStore.getRevokedNonce(eventId, qr2.nonceB64Url)).not.toBeNull();
  });

  it("Finding #2 Ratchet: accepts reason='oversell_prevented' with tickets=[] and executes gateway refund + audit, while still rejecting tickets=[] for standard refunds", async () => {
    const stateStore = createInMemoryRefundRevokeStore();
    const orgId = generateUuidV7();
    const eventId = generateUuidV7();
    const orderId = generateUuidV7();
    const actorUserId = "00000000-0000-7000-8000-000000000000";

    // Standard refund with empty tickets MUST still fail validation
    const badHarness = createReplayableRefundStepHarness();
    await expect(
      executeRefundAndRevoke(
        {
          orderId: generateUuidV7(),
          eventId,
          organizationId: orgId,
          actorUserId,
          reason: "refund",
          provider: "stripe_connect",
          externalPaymentId: "pi_empty_tickets_reject",
          amountCents: 50_000,
          originalAmountCents: 50_000,
          tickets: [],
        },
        { ENVIRONMENT: "production", STRIPE_SECRET_KEY: "test_stripe_key" },
        badHarness.runner,
        { stateStore },
      ),
    ).rejects.toThrow(NonRetryableError);

    // oversell_prevented with tickets: [] executes full Stripe Connect refund + audit cleanly
    let stripeRefundCalls = 0;
    const oversellHarness = createReplayableRefundStepHarness();
    const result = await executeRefundAndRevoke(
      {
        orderId,
        eventId,
        organizationId: orgId,
        actorUserId,
        reason: "oversell_prevented",
        provider: "stripe_connect",
        externalPaymentId: "pi_oversell_auto_refund_01",
        refundApplicationFee: true,
        amountCents: 125_000,
        originalAmountCents: 125_000,
        idempotencyKey: `refund-${orderId}`,
        tickets: [],
      },
      { ENVIRONMENT: "production", STRIPE_SECRET_KEY: "test_stripe_key" },
      oversellHarness.runner,
      {
        stateStore,
        fetchImpl: async () => {
          stripeRefundCalls += 1;
          return Response.json({ id: "re_oversell_01", status: "succeeded" }, { status: 200 });
        },
      },
    );

    expect(stripeRefundCalls).toBe(1);
    expect(result.status).toBe("refunded");
    expect(result.revokedNonces).toHaveLength(0);
    expect(result.gatewayRefund.gatewayRefundId).toBe("re_oversell_01");
    expect(result.auditLog.action).toBe("order.oversell_auto_refunded");
  });
});
