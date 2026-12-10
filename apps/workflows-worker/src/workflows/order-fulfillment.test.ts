import {
  encodeBase64Url,
  generateEventSigningKeyPair,
  generateQrNonce,
  generateUuidV7,
  importEd25519PublicKey,
  verifyTicketQr,
} from "@eventos/ticketing-domain";
import { NonRetryableError } from "cloudflare:workflows";
import { describe, expect, it, vi } from "vitest";
import {
  OrderFulfillmentWorkflow,
  createInMemoryFulfillmentStore,
  escapeHtml,
  executeOrderFulfillment,
  renderTicketFulfillmentEmail,
  sendTransactionalEmailWithFailover,
  type CloudflareEmailSendPayload,
  type CloudflareEmailSender,
  type FulfillmentFetchLike,
  type OrderFulfillmentEnv,
  type OrderFulfillmentParams,
  type WorkflowStepRunner,
} from "./order-fulfillment";

/**
 * Harness determinista de WorkflowStep que imita memoización de Cloudflare Workflows
 * (JSON round-trip obligatorio por paso) y permite inyectar crashes en cualquier paso.
 */
function createReplayableStepHarness(options?: {
  readonly crashBeforeCommitStep?: string | undefined;
  readonly failAfterStep?: string | undefined;
}) {
  const checkpointCache = new Map<string, string>();
  const executedSteps: string[] = [];
  let crashTriggered = false;

  const runner: WorkflowStepRunner = {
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
      // Garantiza Rules of Workflows: toda salida de step.do debe ser JSON serializable
      const serialized = JSON.stringify(result);

      if (options?.crashBeforeCommitStep === name && !crashTriggered) {
        crashTriggered = true;
        throw new Error(`SIMULATED_CRASH_BEFORE_CHECKPOINT:${name}`);
      }

      checkpointCache.set(name, serialized);

      if (options?.failAfterStep === name && !crashTriggered) {
        crashTriggered = true;
        throw new Error(`SIMULATED_CRASH_AFTER_STEP:${name}`);
      }

      return JSON.parse(serialized) as T;
    },
  };

  return { runner, executedSteps, checkpointCache };
}

function buildSampleOrderParams(
  overrides: Partial<OrderFulfillmentParams> = {},
): OrderFulfillmentParams {
  return {
    orderId: generateUuidV7(),
    eventId: generateUuidV7(),
    eventTitle: "Solaris Sessions · Vinícola El Marqués",
    venueName: "Vinícola El Marqués, Querétaro",
    eventDateLabel: "Sáb 19 Dic · 4:00 PM",
    orderCode: "EV-2026-9104",
    provider: "stripe_connect",
    externalTxId: "pi_3QxTestFulfill001",
    buyerEmail: "ana.martinez@example.com",
    buyerName: "Ana Martínez",
    buyerPhoneE164: "+525512345678",
    currency: "MXN",
    totalCents: 208_512,
    keyVersion: 1,
    items: [
      {
        releaseId: generateUuidV7(),
        tierName: "Acceso General · Fase 2",
        kind: "general",
        qty: 2,
        unitPriceCents: 95_000,
        seatLabels: ["GA-01", "GA-02"],
      },
    ],
    ...overrides,
  };
}

describe("@rf06-fulfillment — OrderFulfillmentWorkflow, Ed25519 QR (<3ms), CF Email -> Resend Failover & WhatsApp Utility", () => {
  it("@rf06-fulfillment preserves identical ticketIds and qrNonces across crash/retry replays after step 2 and step 3 without duplicate tickets or emails", async () => {
    const keyPair = await generateEventSigningKeyPair();
    const stateStore = createInMemoryFulfillmentStore();
    const params = buildSampleOrderParams();

    let emailCalls = 0;
    let waCalls = 0;
    const cfEmailSender: CloudflareEmailSender = {
      async send() {
        emailCalls += 1;
        return { messageId: `cf-msg-${emailCalls}` };
      },
    };
    const fetchImpl: FulfillmentFetchLike = async () => {
      waCalls += 1;
      return Response.json({ messages: [{ id: `wamid.ok.${waCalls}` }] }, { status: 200 });
    };

    const testEnv: OrderFulfillmentEnv = {
      ENVIRONMENT: "production",
      WHATSAPP_PHONE_NUMBER_ID: "100200300400",
      WHATSAPP_ACCESS_TOKEN: "wa-test-secret-token-never-log",
    };

    // 1. Crash simulado justo ANTES de commitear el checkpoint del paso 2 (tickets ya persistidos en stateStore)
    const harnessStep2Crash = createReplayableStepHarness({
      crashBeforeCommitStep: "issue-ed25519-tickets",
    });

    await expect(
      executeOrderFulfillment(params, testEnv, harnessStep2Crash.runner, {
        stateStore,
        signingKeyPair: keyPair,
        cfEmailSender,
        fetchImpl,
      }),
    ).rejects.toThrow("SIMULATED_CRASH_BEFORE_CHECKPOINT:issue-ed25519-tickets");

    const persistedAfterCrash2 = stateStore.getIssuedTickets(`fulfill:${params.orderId}`);
    expect(persistedAfterCrash2).not.toBeNull();
    expect(persistedAfterCrash2?.tickets).toHaveLength(2);
    expect(emailCalls).toBe(0);

    // 2. Replay del workflow tras crash en paso 2 -> paso 2 re-ejecuta y REUTILIZA los mismos ticketIds/qrNonces sin duplicar
    const firstComplete = await executeOrderFulfillment(
      params,
      testEnv,
      harnessStep2Crash.runner,
      {
        stateStore,
        signingKeyPair: keyPair,
        cfEmailSender,
        fetchImpl,
      },
    );

    expect(firstComplete.status).toBe("fulfilled");
    expect(firstComplete.tickets).toHaveLength(2);
    expect(firstComplete.tickets.map((t) => t.ticketId)).toEqual(
      persistedAfterCrash2?.tickets.map((t) => t.ticketId),
    );
    expect(firstComplete.tickets.map((t) => t.qrNonceB64Url)).toEqual(
      persistedAfterCrash2?.tickets.map((t) => t.qrNonceB64Url),
    );
    expect(emailCalls).toBe(1);
    expect(waCalls).toBe(1);

    // 3. Simular un replay en frío tras crash post-paso 3 (email ya enviado, step cache vacío) -> CERO doble emisión y CERO doble email/WA
    const coldReplayHarness = createReplayableStepHarness();
    const replayed = await executeOrderFulfillment(params, testEnv, coldReplayHarness.runner, {
      stateStore,
      signingKeyPair: keyPair,
      cfEmailSender,
      fetchImpl,
    });

    expect(replayed.tickets.map((t) => t.ticketId)).toEqual(
      firstComplete.tickets.map((t) => t.ticketId),
    );
    expect(replayed.tickets.map((t) => t.qrNonceB64Url)).toEqual(
      firstComplete.tickets.map((t) => t.qrNonceB64Url),
    );
    expect(replayed.tickets.map((t) => t.qrPayload)).toEqual(
      firstComplete.tickets.map((t) => t.qrPayload),
    );
    expect(replayed.email.deduplicated).toBe(true);
    expect(replayed.whatsapp.deduplicated).toBe(true);
    expect(emailCalls).toBe(1);
    expect(waCalls).toBe(1);
  });

  it("@rf06-fulfillment fails over automatically from Cloudflare Email Service (503 / timeout) to Resend with Idempotency-Key and retries safely when both fail", async () => {
    const keyPair = await generateEventSigningKeyPair();
    const stateStore = createInMemoryFulfillmentStore();
    const params = buildSampleOrderParams({ buyerPhoneE164: undefined });

    let cfAttempts = 0;
    const failingCfSender: CloudflareEmailSender = {
      async send() {
        cfAttempts += 1;
        throw new Error("CF Email Service HTTP 503 Service Unavailable");
      },
    };

    const resendRequests: Array<{
      url: string;
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }> = [];

    let resendShouldFail = true;
    const fetchImpl: FulfillmentFetchLike = async (input, init) => {
      const headersRecord = (init?.headers ?? {}) as Record<string, string>;
      resendRequests.push({
        url: String(input),
        headers: headersRecord,
        body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {},
      });
      if (resendShouldFail) {
        return new Response("Resend Upstream Unavailable", { status: 503 });
      }
      return Response.json({ id: "re_failover_ok_001" }, { status: 200 });
    };

    const envWithResend: OrderFulfillmentEnv = {
      ENVIRONMENT: "production",
      RESEND_API_KEY: "re_test_key_never_expose",
    };

    // A) Si CF Email y Resend fallan ambos -> error retryable (NO NonRetryableError) y los boletos emitidos en paso 2 se conservan
    const harness = createReplayableStepHarness();
    let caughtError: unknown;
    try {
      await executeOrderFulfillment(params, envWithResend, harness.runner, {
        stateStore,
        signingKeyPair: keyPair,
        cfEmailSender: failingCfSender,
        fetchImpl,
      });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(Error);
    expect(caughtError).not.toBeInstanceOf(NonRetryableError);
    expect(cfAttempts).toBe(1);
    expect(resendRequests).toHaveLength(1);

    const ticketsBeforeRetry = stateStore.getIssuedTickets(`fulfill:${params.orderId}`)?.tickets;
    expect(ticketsBeforeRetry).toHaveLength(2);

    // B) Reintento del paso 3 cuando Resend se recupera -> failover exitoso y mismos boletos sin duplicar
    resendShouldFail = false;
    const recovered = await executeOrderFulfillment(params, envWithResend, harness.runner, {
      stateStore,
      signingKeyPair: keyPair,
      cfEmailSender: failingCfSender,
      fetchImpl,
    });

    expect(recovered.email).toEqual({
      delivered: true,
      providerUsed: "resend_fallback",
      idempotencyKey: `email-fulfill-${params.orderId}`,
      messageId: "re_failover_ok_001",
      failoverReason: "cf_email_http_503",
      deduplicated: false,
    });
    expect(recovered.tickets.map((t) => t.ticketId)).toEqual(
      ticketsBeforeRetry?.map((t) => t.ticketId),
    );
    expect(recovered.tickets.map((t) => t.qrNonceB64Url)).toEqual(
      ticketsBeforeRetry?.map((t) => t.qrNonceB64Url),
    );

    const lastResendReq = resendRequests[resendRequests.length - 1];
    expect(lastResendReq?.url).toBe("https://api.resend.com/emails");
    expect(lastResendReq?.headers["Idempotency-Key"]).toBe(`email-fulfill-${params.orderId}`);
    expect(lastResendReq?.headers.Authorization).toBe("Bearer re_test_key_never_expose");
    expect(lastResendReq?.body.from).toBe("tickets@eventos.now");

    // C) Timeout en CF Email -> failover automático a Resend con failoverReason "cf_email_timeout"
    const hangingCfSender: CloudflareEmailSender = {
      async send() {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return { messageId: "never" };
      },
    };
    const timeoutOrderId = generateUuidV7();
    const timeoutResult = await sendTransactionalEmailWithFailover({
      message: {
        orderId: timeoutOrderId,
        idempotencyKey: `email-fulfill-${timeoutOrderId}`,
        to: "buyer@example.com",
        subject: "Tus boletos",
        html: "<p>Boletos</p>",
        text: "Boletos",
      },
      env: envWithResend,
      cfEmailSender: hangingCfSender,
      fetchImpl: async () => Response.json({ id: "re_after_timeout" }, { status: 200 }),
      timeoutMs: 60,
    });

    expect(timeoutResult.providerUsed).toBe("resend_fallback");
    expect(timeoutResult.failoverReason).toBe("cf_email_timeout");
    expect(timeoutResult.messageId).toBe("re_after_timeout");
  });

  it("@rf06-fulfillment issues Ed25519 QR verified in <3ms, rejects 1-bit tampered signatures/payloads, and fails closed in production without signing key", async () => {
    const keyPair = await generateEventSigningKeyPair();
    const privateKeyB64Url = encodeBase64Url(keyPair.privateKeyPkcs8Bytes);
    const params = buildSampleOrderParams({
      buyerPhoneE164: undefined,
      items: [
        {
          releaseId: generateUuidV7(),
          tierName: "VIP Mesa",
          kind: "table",
          qty: 5,
          unitPriceCents: 250_000,
        },
      ],
    });

    // 1. Fail-closed en production cuando falta llave privada Ed25519
    const failClosedHarness = createReplayableStepHarness();
    await expect(
      executeOrderFulfillment(
        params,
        { ENVIRONMENT: "production" },
        failClosedHarness.runner,
        { stateStore: createInMemoryFulfillmentStore() },
      ),
    ).rejects.toBeInstanceOf(NonRetryableError);

    // También fail-closed cuando ENVIRONMENT está ausente
    const missingEnvHarness = createReplayableStepHarness();
    await expect(
      executeOrderFulfillment(params, {}, missingEnvHarness.runner, {
        stateStore: createInMemoryFulfillmentStore(),
      }),
    ).rejects.toBeInstanceOf(NonRetryableError);

    // 2. Producción CON ED25519_SIGNING_PRIVATE_KEY_B64URL configurada -> deriva llave pública, emite y verifica <3ms
    const sentEmails: CloudflareEmailSendPayload[] = [];
    const prodHarness = createReplayableStepHarness();
    const result = await executeOrderFulfillment(
      params,
      {
        ENVIRONMENT: "production",
        ED25519_SIGNING_PRIVATE_KEY_B64URL: privateKeyB64Url,
      },
      prodHarness.runner,
      {
        stateStore: createInMemoryFulfillmentStore(),
        cfEmailSender: {
          async send(payload) {
            sentEmails.push(payload);
            return { messageId: "cf-ed25519-ok" };
          },
        },
      },
    );

    expect(result.tickets).toHaveLength(5);
    expect(result.publicKeySpkiB64Url).toBe(keyPair.publicKeySpkiB64Url);

    const importedPub = await importEd25519PublicKey(result.publicKeySpkiB64Url);
    const keyMap = new Map<number, CryptoKey>([[result.keyVersion, importedPub]]);

    let totalVerifyMs = 0;
    const seenTicketIds = new Set<string>();
    const seenNonces = new Set<string>();

    for (const ticket of result.tickets) {
      expect(seenTicketIds.has(ticket.ticketId)).toBe(false);
      expect(seenNonces.has(ticket.qrNonceB64Url)).toBe(false);
      seenTicketIds.add(ticket.ticketId);
      seenNonces.add(ticket.qrNonceB64Url);

      const samplesMs: number[] = [];
      let verified: Awaited<ReturnType<typeof verifyTicketQr>> | null = null;
      for (let i = 0; i < 5; i += 1) {
        const start = performance.now();
        verified = await verifyTicketQr({
          payload: ticket.qrPayload,
          expectedEventId: params.eventId,
          publicKeysByVersion: keyMap,
        });
        samplesMs.push(performance.now() - start);
      }
      const medianMs = [...samplesMs].sort((a, b) => a - b)[Math.floor(samplesMs.length / 2)]!;
      totalVerifyMs += medianMs;

      expect(verified?.ok).toBe(true);
      if (verified?.ok) {
        expect(verified.ticketId).toBe(ticket.ticketId);
        expect(verified.nonceB64Url).toBe(ticket.qrNonceB64Url);
      }
      expect(medianMs).toBeLessThan(3);
    }

    expect(totalVerifyMs / result.tickets.length).toBeLessThan(3);

    // 3. Alteración de 1 bit en firma y en payload -> rechazo criptográfico estricto
    const samplePayload = result.tickets[0]!.qrPayload;
    const parts = samplePayload.split(".");
    const origSig = parts[5]!;
    const flippedChar = origSig[0] === "A" ? "B" : "A";
    const tamperedSigPayload = `${parts.slice(0, 5).join(".")}.${flippedChar}${origSig.slice(1)}`;
    const tamperedSigRes = await verifyTicketQr({
      payload: tamperedSigPayload,
      expectedEventId: params.eventId,
      publicKeysByVersion: keyMap,
    });
    expect(tamperedSigRes.ok).toBe(false);

    const origNonce = parts[4]!;
    const flippedNonceChar = origNonce[0] === "A" ? "B" : "A";
    const tamperedNoncePayload = `${parts[0]}.${parts[1]}.${parts[2]}.${parts[3]}.${flippedNonceChar}${origNonce.slice(1)}.${parts[5]}`;
    const tamperedNonceRes = await verifyTicketQr({
      payload: tamperedNoncePayload,
      expectedEventId: params.eventId,
      publicKeysByVersion: keyMap,
    });
    expect(tamperedNonceRes.ok).toBe(false);

    // Evento distinto -> wrong_event
    const wrongEventRes = await verifyTicketQr({
      payload: samplePayload,
      expectedEventId: generateUuidV7(),
      publicKeysByVersion: keyMap,
    });
    expect(wrongEventRes).toEqual({ ok: false, reason: "wrong_event" });

    // El correo enviado JAMÁS contiene la llave privada
    expect(sentEmails[0]?.html).not.toContain(privateKeyB64Url);
    expect(sentEmails[0]?.text).not.toContain(privateKeyB64Url);
  });

  it("@rf06-fulfillment degrades WhatsApp gracefully, escapes XSS in email HTML, rejects invalid inputs, and emits zero PII or secrets in JSON logs", async () => {
    const keyPair = await generateEventSigningKeyPair();
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const secretBuyerEmail = "victima.privada+test@example.com";
      const secretBuyerPhone = "+525598765432";
      const secretResendKey = "re_super_secret_token_987654";
      const secretWaToken = "EAAG_super_secret_wa_token_54321";

      const params = buildSampleOrderParams({
        buyerEmail: secretBuyerEmail,
        buyerPhoneE164: secretBuyerPhone,
        buyerName: `<script>alert("xss")</script> & 'Ana'`,
        eventTitle: `Show <img src=x onerror=alert(1)> MX`,
      });

      const capturedEmails: CloudflareEmailSendPayload[] = [];
      const harness = createReplayableStepHarness();
      const result = await executeOrderFulfillment(
        params,
        {
          ENVIRONMENT: "production",
          RESEND_API_KEY: secretResendKey,
          WHATSAPP_PHONE_NUMBER_ID: "999888777",
          WHATSAPP_ACCESS_TOKEN: secretWaToken,
        },
        harness.runner,
        {
          stateStore: createInMemoryFulfillmentStore(),
          signingKeyPair: keyPair,
          cfEmailSender: {
            async send(payload) {
              capturedEmails.push(payload);
              return { messageId: "cf-xss-safe" };
            },
          },
          // WhatsApp retorna 500 -> debe degradar sin abortar los boletos emitidos
          fetchImpl: async () => new Response("WhatsApp 500", { status: 500 }),
        },
      );

      expect(result.status).toBe("fulfilled");
      expect(result.tickets).toHaveLength(2);
      expect(result.whatsapp.status).toBe("degraded_error");
      expect(result.whatsapp.delivered).toBe(false);
      expect(result.whatsapp.warning).toBe("whatsapp_http_500");

      // Verificar escape anti-XSS en HTML del email
      const emailHtml = capturedEmails[0]?.html ?? "";
      expect(emailHtml).not.toContain("<script>");
      expect(emailHtml).not.toContain("<img src=x");
      expect(emailHtml).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
      expect(escapeHtml(`"a" & <b'>`)).toBe("&quot;a&quot; &amp; &lt;b&#39;&gt;");

      const renderedCheck = renderTicketFulfillmentEmail({
        orderCode: "EV-SAFE",
        buyerName: "<b>Malicious</b>",
        eventTitle: "Event & Co",
        venueName: "Foro <Sol>",
        eventDateLabel: "Sáb 19 Dic",
        totalCents: 95_000,
        tickets: result.tickets,
      });
      expect(renderedCheck.html).not.toContain("<b>Malicious</b>");
      expect(renderedCheck.html).toContain("&lt;b&gt;Malicious&lt;/b&gt;");

      // Verificar ZERO PII, ZERO secretos y ZERO nonces en todos los logs JSON
      const allLogs = [
        ...infoSpy.mock.calls.map((args) => String(args[0])),
        ...warnSpy.mock.calls.map((args) => String(args[0])),
      ];
      expect(allLogs.length).toBeGreaterThan(0);
      for (const line of allLogs) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        expect(parsed.service).toBe("eventos-workflows-worker");
        expect(line).not.toContain(secretBuyerEmail);
        expect(line).not.toContain(secretBuyerPhone);
        expect(line).not.toContain(secretResendKey);
        expect(line).not.toContain(secretWaToken);
        for (const ticket of result.tickets) {
          expect(line).not.toContain(ticket.qrNonceB64Url);
          expect(line).not.toContain(ticket.qrPayload);
        }
      }

      // Verificar contrato de clase Cloudflare WorkflowEntrypoint lista para re-export en index.ts
      expect(typeof OrderFulfillmentWorkflow).toBe("function");
      expect(typeof OrderFulfillmentWorkflow.prototype.run).toBe("function");

      // Validaciones estrictas NonRetryableError (float cents, header injection, qty 0)
      const invalidFloatHarness = createReplayableStepHarness();
      await expect(
        executeOrderFulfillment(
          buildSampleOrderParams({
            items: [
              {
                releaseId: generateUuidV7(),
                tierName: "General",
                kind: "general",
                qty: 1,
                unitPriceCents: 100.5,
              },
            ],
          }),
          { ENVIRONMENT: "development" },
          invalidFloatHarness.runner,
          { stateStore: createInMemoryFulfillmentStore(), signingKeyPair: keyPair },
        ),
      ).rejects.toBeInstanceOf(NonRetryableError);

      const headerInjectHarness = createReplayableStepHarness();
      await expect(
        executeOrderFulfillment(
          buildSampleOrderParams({
            buyerEmail: "evil@example.com\r\nBcc: stolen@attacker.com",
          }),
          { ENVIRONMENT: "development" },
          headerInjectHarness.runner,
          { stateStore: createInMemoryFulfillmentStore(), signingKeyPair: keyPair },
        ),
      ).rejects.toBeInstanceOf(NonRetryableError);
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("@rf06-fulfillment AUD1-05/AUD2-03: signs exact pre-allocated (ticketId, qrNonceB64Url) from api-core and rejects count/nonce mismatches", async () => {
    const keyPair = await generateEventSigningKeyPair();
    const ticketId1 = generateUuidV7();
    const ticketId2 = generateUuidV7();
    const nonce1B64Url = encodeBase64Url(generateQrNonce());
    const nonce2B64Url = encodeBase64Url(generateQrNonce());

    const params = buildSampleOrderParams({
      buyerPhoneE164: undefined,
      allocatedTickets: [
        {
          ticketId: ticketId1,
          qrNonceB64Url: nonce1B64Url,
          seatLabel: "VIP-A1",
        },
        {
          ticketId: ticketId2,
          qrNonceB64Url: nonce2B64Url,
          seatLabel: "VIP-A2",
        },
      ],
    });

    const harness = createReplayableStepHarness();
    const result = await executeOrderFulfillment(
      params,
      { ENVIRONMENT: "production" },
      harness.runner,
      {
        stateStore: createInMemoryFulfillmentStore(),
        signingKeyPair: keyPair,
        cfEmailSender: {
          async send() {
            return { messageId: "cf-allocated-ok" };
          },
        },
      },
    );

    expect(result.tickets).toHaveLength(2);
    expect(result.tickets[0]?.ticketId).toBe(ticketId1);
    expect(result.tickets[0]?.qrNonceB64Url).toBe(nonce1B64Url);
    expect(result.tickets[0]?.seatLabel).toBe("VIP-A1");
    expect(result.tickets[1]?.ticketId).toBe(ticketId2);
    expect(result.tickets[1]?.qrNonceB64Url).toBe(nonce2B64Url);
    expect(result.tickets[1]?.seatLabel).toBe("VIP-A2");

    // Verificar criptográficamente que los QR firmados embeben los mismos ticketId y nonce
    const keyMap = new Map<number, CryptoKey>([[result.keyVersion, keyPair.publicKey]]);
    for (const t of result.tickets) {
      const verified = await verifyTicketQr({
        payload: t.qrPayload,
        expectedEventId: params.eventId,
        publicKeysByVersion: keyMap,
      });
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(verified.ticketId).toBe(t.ticketId);
        expect(verified.nonceB64Url).toBe(t.qrNonceB64Url);
      }
    }

    // Cantidad distinta a total qty -> NonRetryableError
    await expect(
      executeOrderFulfillment(
        buildSampleOrderParams({
          allocatedTickets: [{ ticketId: ticketId1, qrNonceB64Url: nonce1B64Url }],
        }),
        { ENVIRONMENT: "production" },
        createReplayableStepHarness().runner,
        { stateStore: createInMemoryFulfillmentStore(), signingKeyPair: keyPair },
      ),
    ).rejects.toThrow(/INVALID_ALLOCATED_TICKETS_COUNT/);

    // Nonce que no decodifica a 8 bytes exactos -> NonRetryableError
    await expect(
      executeOrderFulfillment(
        buildSampleOrderParams({
          allocatedTickets: [
            { ticketId: ticketId1, qrNonceB64Url: "AAAA" },
            { ticketId: ticketId2, qrNonceB64Url: nonce2B64Url },
          ],
        }),
        { ENVIRONMENT: "production" },
        createReplayableStepHarness().runner,
        { stateStore: createInMemoryFulfillmentStore(), signingKeyPair: keyPair },
      ),
    ).rejects.toThrow(/INVALID_ALLOCATED_QR_NONCE/);
  });
});
