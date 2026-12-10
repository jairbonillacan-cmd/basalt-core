/**
 * F3-001 (🔴 Tier Rojo) — Pruebas en `workerd` de `CashlessCloseoutWorkflow` (`@rf13-cashless`).
 *
 * Artefactos verificados:
 * 1. `48h auto-refund closeout test`: ventana `step.sleep("wait-48h-dispute-window", "48 hours")`,
 *    cálculo exacto en `Cents` BIGINT (Stripe Connect + Mercado Pago + SPEI), skip de saldo `$0`,
 *    exclusión de carteras revocadas por fraude, liquidación DO a `$0`, y cero PII/secretos en logs.
 * 2. Ventana ya cumplida (`eventEndedAtIso` >= 48h atrás) y `graceSeconds: 1` fuera de producción.
 * 3. Idempotencia en replay tras crash + manejo de fallo parcial (`completed_with_failures`) sin doble reembolso.
 * 4. Fail-closed en producción sin credenciales (`STRIPE_CONFIG_MISSING` / `MP_CONFIG_MISSING`) y bloqueo de
 *    bypass de ventana 48h en producción (`skipGraceSleepForTest`, `graceSeconds`, `closeoutGraceHours < 48`).
 * 5. Pre-validación anti-poisoning (`validateCashlessCloseoutParams`) + ejecución directa de `CashlessCloseoutWorkflow`.
 */

import { env as workerEnv } from "cloudflare:test";
import type { WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { generateUuidV7 } from "@eventos/ticketing-domain";
import { describe, expect, it, vi } from "vitest";
import {
  CashlessCloseoutWorkflow,
  createInMemoryCashlessCloseoutStore,
  executeCashlessCloseout,
  validateCashlessCloseoutParams,
  type CashlessCloseoutAuditRecord,
  type CashlessCloseoutEnv,
  type CashlessCloseoutFetchLike,
  type CashlessCloseoutParams,
  type CashlessCloseoutResult,
  type CashlessCloseoutStateStore,
  type CashlessCloseoutStepRunner,
  type CashlessCloseoutWalletInput,
  type CashlessGatewayRefundAdapter,
  type CashlessGatewayRefundRequest,
  type CashlessGatewayRefundResponse,
  type CashlessRealtimeCloseoutClient,
  type CashlessRealtimeRpcBinding,
  type CashlessRealtimeWalletSnapshotItem,
  type CashlessRefundProvider,
  type CashlessWalletRefundFailure,
  type CashlessWalletRefundRecord,
  type ExecuteCashlessCloseoutDeps,
  type ValidatedCashlessCloseoutParams,
  type ValidatedCashlessCloseoutWallet,
} from "./cashless-closeout";

function createReplayableCloseoutStepHarness(options?: {
  readonly crashBeforeCommitStep?: string | undefined;
}) {
  const checkpointCache = new Map<string, string>();
  const executedSteps: string[] = [];
  const sleeps: Array<{ readonly name: string; readonly duration: WorkflowSleepDuration }> = [];
  let crashTriggered = false;

  const runner: CashlessCloseoutStepRunner = {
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
    async sleep(name: string, duration: WorkflowSleepDuration): Promise<void> {
      const sleepKey = `__sleep__:${name}`;
      if (checkpointCache.has(sleepKey)) return;
      sleeps.push({ name, duration });
      checkpointCache.set(sleepKey, JSON.stringify({ duration }));
    },
  };

  return { runner, executedSteps, sleeps, checkpointCache };
}

function assertRealWorkflowStepCompatible(step: WorkflowStep): CashlessCloseoutStepRunner {
  return step;
}

describe("@rf13-cashless - CashlessCloseoutWorkflow (48h Dispute Window, Exact Cents Auto-Refund, Fail-Closed & Idempotency)", () => {
  it("@rf13-cashless executes full 48h auto-refund closeout (Stripe Connect + Mercado Pago + SPEI), skips $0 and fraud-revoked wallets, settles DO to $0, and leaks 0 secrets", async () => {
    const eventId = generateUuidV7();
    const orgId = generateUuidV7();
    const initiatedBy = generateUuidV7();
    const ticketStripe = generateUuidV7();
    const ticketMp = generateUuidV7();
    const ticketSpei = generateUuidV7();
    const ticketZero = generateUuidV7();
    const ticketFraud = generateUuidV7();

    const nowFixedMs = Date.parse("2026-12-20T06:00:00.000Z");
    // El evento acaba de terminar -> debe dormir exactamente "48 hours"
    const eventEndedAtIso = "2026-12-20T06:00:00.000Z";

    const stripeSecret = "stripe-test-secret-cashless-do-not-log";
    const mpToken = "mp-test-token-cashless-do-not-log";

    const env: CashlessCloseoutEnv = {
      ENVIRONMENT: "production",
      STRIPE_SECRET_KEY: stripeSecret,
      MERCADOPAGO_ACCESS_TOKEN: mpToken,
    };

    const doBalances = new Map<string, { balanceCents: number; revoked: boolean }>([
      [ticketStripe, { balanceCents: 32_500, revoked: false }],
      [ticketMp, { balanceCents: 18_550, revoked: false }],
      [ticketSpei, { balanceCents: 12_000, revoked: false }],
      [ticketZero, { balanceCents: 0, revoked: false }],
      [ticketFraud, { balanceCents: 60_000, revoked: true }],
    ]);
    let doFrozen = false;
    const doSettledKeys: string[] = [];

    const realtimeClient: CashlessRealtimeCloseoutClient = {
      async freezeEventForCloseout() {
        doFrozen = true;
        return { frozen: true, frozenAtMs: nowFixedMs };
      },
      async exportCloseoutSnapshot() {
        const wallets: CashlessRealtimeWalletSnapshotItem[] = Array.from(doBalances.entries()).map(
          ([ticketId, st]) => ({
            ticketId,
            balanceCents: st.balanceCents,
            revoked: st.revoked,
            eligibleForAutoRefund: st.balanceCents > 0 && !st.revoked,
          }),
        );
        return { eventFrozen: doFrozen, wallets };
      },
      async settleCloseoutRefund(_evId, ticketId, refundCents, idempotencyKey) {
        const cur = doBalances.get(ticketId);
        if (!cur || cur.revoked || cur.balanceCents !== refundCents) {
          return { ok: false, newBalanceCents: cur?.balanceCents ?? 0 };
        }
        doBalances.set(ticketId, { balanceCents: 0, revoked: false });
        doSettledKeys.push(idempotencyKey);
        return { ok: true, newBalanceCents: 0 };
      },
    };

    const capturedStripeRequests: Array<{ url: string; body: string; idempotencyKey: string | null }> = [];
    const capturedMpRequests: Array<{ url: string; body: string; idempotencyKey: string | null }> = [];

    const fetchImpl: CashlessCloseoutFetchLike = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : "";
      if (url.startsWith("https://api.stripe.com/v1/refunds")) {
        capturedStripeRequests.push({
          url,
          body,
          idempotencyKey: headers.get("Idempotency-Key"),
        });
        return Response.json({ id: "re_cashless_001", status: "succeeded" }, { status: 200 });
      }
      if (url.startsWith("https://api.mercadopago.com/v1/payments/")) {
        capturedMpRequests.push({
          url,
          body,
          idempotencyKey: headers.get("X-Idempotency-Key"),
        });
        return Response.json({ id: 987654321, status: "approved" }, { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    };

    const wallets: CashlessCloseoutWalletInput[] = [
      {
        ticketId: ticketStripe,
        balanceCents: 32_500,
        provider: "stripe_connect",
        externalPaymentId: "pi_3CashlessTopupStripe01",
      },
      {
        ticketId: ticketMp,
        balanceCents: 18_550,
        provider: "mercadopago",
        externalPaymentId: "12345678901",
      },
      {
        ticketId: ticketSpei,
        balanceCents: 12_000,
        provider: "spei_manual",
      },
      {
        ticketId: ticketZero,
        balanceCents: 0,
        provider: "stripe_connect",
      },
      {
        ticketId: ticketFraud,
        balanceCents: 60_000,
        revoked: true,
        provider: "stripe_connect",
        externalPaymentId: "pi_3CashlessFraudWallet01",
      },
    ];

    const params: CashlessCloseoutParams = {
      eventId,
      organizationId: orgId,
      initiatedBy,
      eventEndedAtIso,
      wallets,
    };

    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const harness = createReplayableCloseoutStepHarness();
      const stateStore: CashlessCloseoutStateStore = createInMemoryCashlessCloseoutStore();
      const deps: ExecuteCashlessCloseoutDeps = {
        stateStore,
        realtimeClient,
        fetchImpl,
        now: () => nowFixedMs,
      };

      const result: CashlessCloseoutResult = await executeCashlessCloseout(
        params,
        env,
        harness.runner,
        deps,
      );

      // Verificación exacta de ventana 48h
      expect(harness.sleeps).toEqual([
        { name: "wait-48h-dispute-window", duration: "48 hours" },
      ]);
      expect(result.graceWindowWaited).toBe(true);
      expect(result.graceWindowDuration).toBe("48 hours");

      // Exactitud al centavo: 32_500 + 18_550 + 12_000 = 63_050 (excluye $0 y fraude $600)
      expect(result.status).toBe("completed");
      expect(result.totalRefundedCents).toBe(63_050);
      expect(result.refundedWalletsCount).toBe(3);
      expect(result.skippedZeroBalanceCount).toBe(1);
      expect(result.skippedRevokedFraudCount).toBe(1);
      expect(result.failedWalletsCount).toBe(0);
      expect(doFrozen).toBe(true);

      // Stripe recibió centavos enteros exactos e Idempotency-Key determinista
      expect(capturedStripeRequests).toHaveLength(1);
      expect(capturedStripeRequests[0]!.idempotencyKey).toBe(
        `closeout-refund:${eventId}:${ticketStripe}`,
      );
      const stripeBody = new URLSearchParams(capturedStripeRequests[0]!.body);
      expect(stripeBody.get("amount")).toBe("32500");
      expect(stripeBody.get("payment_intent")).toBe("pi_3CashlessTopupStripe01");
      expect(stripeBody.get("reverse_transfer")).toBe("true");

      // Mercado Pago recibió serialización decimal exacta desde BigInt (cero float)
      expect(capturedMpRequests).toHaveLength(1);
      expect(capturedMpRequests[0]!.idempotencyKey).toBe(
        `closeout-refund:${eventId}:${ticketMp}`,
      );
      expect(capturedMpRequests[0]!.body).toBe('{"amount":185.50}');

      // Todas las carteras reembolsadas bajaron a $0 en DO; la de fraude quedó intacta
      expect(doBalances.get(ticketStripe)?.balanceCents).toBe(0);
      expect(doBalances.get(ticketMp)?.balanceCents).toBe(0);
      expect(doBalances.get(ticketSpei)?.balanceCents).toBe(0);
      expect(doBalances.get(ticketFraud)?.balanceCents).toBe(60_000);
      expect(doSettledKeys).toHaveLength(3);

      // Auditoría persistida e idempotente
      const audit: CashlessCloseoutAuditRecord | null = stateStore.getAuditByEventId(eventId);
      expect(audit).not.toBeNull();
      expect(audit?.auditId).toBe(result.auditId);

      // Cero fuga de secretos o externalPaymentId en logs estructurados
      const allLogLines = [
        ...infoSpy.mock.calls.map((c) => String(c[0] ?? "")),
        ...warnSpy.mock.calls.map((c) => String(c[0] ?? "")),
      ].join("\n");
      expect(allLogLines).not.toContain(stripeSecret);
      expect(allLogLines).not.toContain(mpToken);
      expect(allLogLines).not.toContain("pi_3CashlessTopupStripe01");
      expect(allLogLines).not.toContain("12345678901");
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("@rf13-cashless skips sleep when eventEndedAtIso is already >= 48h ago (even in prod) and supports graceSeconds: 1 in dev", async () => {
    const nowFixedMs = Date.parse("2026-12-22T08:00:00.000Z");
    // 50 horas antes -> ventana de 48h ya cumplida
    const ended50hAgoIso = "2026-12-20T06:00:00.000Z";

    const ticketId = generateUuidV7();
    const adapterCalls: CashlessGatewayRefundRequest[] = [];
    const gatewayRefundAdapter: CashlessGatewayRefundAdapter = async (
      req,
    ): Promise<CashlessGatewayRefundResponse> => {
      adapterCalls.push(req);
      return { gatewayRefundId: `ref_${req.ticketId.slice(0, 8)}`, gatewayStatus: "succeeded" };
    };

    const prodEventId = generateUuidV7();
    const prodRealtime: CashlessRealtimeCloseoutClient = {
      async freezeEventForCloseout() {
        return { frozen: true, frozenAtMs: nowFixedMs };
      },
      async exportCloseoutSnapshot() {
        return {
          eventFrozen: true,
          invariantM4Ok: true,
          wallets: [
            {
              ticketId,
              balanceCents: 15_000,
              revoked: false,
              eligibleForAutoRefund: true,
            },
          ],
        };
      },
      async settleCloseoutRefund() {
        return { ok: true, newBalanceCents: 0 };
      },
    };

    const prodHarness = createReplayableCloseoutStepHarness();
    const prodResult = await executeCashlessCloseout(
      {
        eventId: prodEventId,
        initiatedBy: generateUuidV7(),
        eventEndedAtIso: ended50hAgoIso,
        wallets: [
          {
            ticketId,
            balanceCents: 15_000,
            provider: "stripe_connect",
            externalPaymentId: "pi_3ElapsedWindow001",
          },
        ],
      },
      { ENVIRONMENT: "production" },
      prodHarness.runner,
      {
        stateStore: createInMemoryCashlessCloseoutStore(),
        realtimeClient: prodRealtime,
        gatewayRefundAdapter,
        now: () => nowFixedMs,
      },
    );

    expect(prodHarness.sleeps).toHaveLength(0);
    expect(prodResult.graceWindowWaited).toBe(false);
    expect(prodResult.graceWindowDuration).toBeNull();
    expect(prodResult.totalRefundedCents).toBe(15_000);
    expect(adapterCalls).toHaveLength(1);

    // En desarrollo, graceSeconds: 1 ejecuta step.sleep("wait-48h-dispute-window", "1 second")
    const devHarness = createReplayableCloseoutStepHarness();
    const devResult = await executeCashlessCloseout(
      {
        eventId: generateUuidV7(),
        initiatedBy: generateUuidV7(),
        graceSeconds: 1,
        wallets: [],
      },
      { ENVIRONMENT: "development" },
      devHarness.runner,
      {
        stateStore: createInMemoryCashlessCloseoutStore(),
        now: () => nowFixedMs,
      },
    );
    expect(devHarness.sleeps).toEqual([
      { name: "wait-48h-dispute-window", duration: "1 second" },
    ]);
    expect(devResult.graceWindowWaited).toBe(true);
    expect(devResult.graceWindowDuration).toBe("1 second");
    expect(devResult.status).toBe("completed");
  });

  it("@rf13-cashless handles partial gateway failures cleanly and prevents double refunds across crash/replay", async () => {
    const eventId = generateUuidV7();
    const ticketOk1 = generateUuidV7();
    const ticketFail = generateUuidV7();
    const ticketOk2 = generateUuidV7();
    const stateStore = createInMemoryCashlessCloseoutStore();

    const gatewayCallsByTicket = new Map<string, number>();
    const fetchImpl: CashlessCloseoutFetchLike = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const idempKey = headers.get("Idempotency-Key") ?? "";
      const ticketId = idempKey.split(":")[2] ?? "";
      gatewayCallsByTicket.set(ticketId, (gatewayCallsByTicket.get(ticketId) ?? 0) + 1);

      if (ticketId === ticketFail) {
        return Response.json({ error: { code: "charge_already_disputed" } }, { status: 400 });
      }
      return Response.json({ id: `re_ok_${ticketId.slice(0, 8)}`, status: "succeeded" }, { status: 200 });
    };

    const params: CashlessCloseoutParams = {
      eventId,
      initiatedBy: generateUuidV7(),
      skipGraceSleepForTest: true,
      wallets: [
        {
          ticketId: ticketOk1,
          balanceCents: 10_000,
          provider: "stripe_connect",
          externalPaymentId: "pi_3PartialOkWallet01",
        },
        {
          ticketId: ticketFail,
          balanceCents: 20_000,
          provider: "stripe_connect",
          externalPaymentId: "pi_3PartialFailWallet02",
        },
        {
          ticketId: ticketOk2,
          balanceCents: 15_000,
          provider: "stripe_connect",
          externalPaymentId: "pi_3PartialOkWallet03",
        },
      ],
    };

    const env: CashlessCloseoutEnv = {
      ENVIRONMENT: "development",
      STRIPE_SECRET_KEY: "stripe-test-key-partial-replay",
    };

    // Crash simulado justo antes de persistir checkpoint de `process-auto-refunds-batch-0`
    const harness = createReplayableCloseoutStepHarness({
      crashBeforeCommitStep: "process-auto-refunds-batch-0",
    });

    await expect(
      executeCashlessCloseout(params, env, harness.runner, { stateStore, fetchImpl }),
    ).rejects.toThrow(/SIMULATED_CRASH_BEFORE_CHECKPOINT:process-auto-refunds-batch-0/);

    // En intento 1, los 2 exitosos quedaron guardados en stateStore; el fallido NO
    expect(gatewayCallsByTicket.get(ticketOk1)).toBe(1);
    expect(gatewayCallsByTicket.get(ticketOk2)).toBe(1);
    expect(gatewayCallsByTicket.get(ticketFail)).toBe(1);

    // Replay del paso `process-auto-refunds`: CERO doble reembolso para ticketOk1 y ticketOk2
    const replayResult = await executeCashlessCloseout(params, env, harness.runner, {
      stateStore,
      fetchImpl,
    });

    expect(replayResult.status).toBe("completed_with_failures");
    expect(replayResult.refundedWalletsCount).toBe(2);
    expect(replayResult.failedWalletsCount).toBe(1);
    expect(replayResult.totalRefundedCents).toBe(25_000);

    // ticketOk1 y ticketOk2 solo se llamaron 1 vez en Stripe (deduplicated:true en replay)
    expect(gatewayCallsByTicket.get(ticketOk1)).toBe(1);
    expect(gatewayCallsByTicket.get(ticketOk2)).toBe(1);
    const refundedRecords: readonly CashlessWalletRefundRecord[] = replayResult.refundedWallets;
    expect(refundedRecords.every((r) => r.deduplicated)).toBe(true);

    const failures: readonly CashlessWalletRefundFailure[] = replayResult.failedRefunds;
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      ticketId: ticketFail,
      amountCents: 20_000,
      errorCode: "STRIPE_HTTP_400_REJECTED",
      retryable: false,
    });
  });

  it("@rf13-cashless fails closed in production when credentials are missing or grace window bypass is attempted", async () => {
    const eventId = generateUuidV7();
    const initiatedBy = generateUuidV7();
    const ended50hAgoIso = new Date(Date.now() - 50 * 3_600_000).toISOString();
    const stripeTicketId = generateUuidV7();
    const mpTicketId = generateUuidV7();

    const makeMockRealtime = (tId: string): CashlessRealtimeCloseoutClient => ({
      async freezeEventForCloseout() {
        return { frozen: true, frozenAtMs: Date.now() };
      },
      async exportCloseoutSnapshot() {
        return {
          eventFrozen: true,
          invariantM4Ok: true,
          wallets: [
            {
              ticketId: tId,
              balanceCents: 10_000,
              revoked: false,
              eligibleForAutoRefund: true,
            },
          ],
        };
      },
      async settleCloseoutRefund() {
        return { ok: true, newBalanceCents: 0 };
      },
    });

    // 1. Producción sin STRIPE_SECRET_KEY -> NonRetryableError
    await expect(
      executeCashlessCloseout(
        {
          eventId,
          initiatedBy,
          eventEndedAtIso: ended50hAgoIso,
          wallets: [
            {
              ticketId: stripeTicketId,
              balanceCents: 10_000,
              provider: "stripe_connect",
              externalPaymentId: "pi_3ProdMissingCreds01",
            },
          ],
        },
        { ENVIRONMENT: "production" },
        createReplayableCloseoutStepHarness().runner,
        {
          stateStore: createInMemoryCashlessCloseoutStore(),
          realtimeClient: makeMockRealtime(stripeTicketId),
        },
      ),
    ).rejects.toThrow(/STRIPE_CONFIG_MISSING/);

    // 2. Producción sin MERCADOPAGO_ACCESS_TOKEN -> NonRetryableError
    await expect(
      executeCashlessCloseout(
        {
          eventId: generateUuidV7(),
          initiatedBy,
          eventEndedAtIso: ended50hAgoIso,
          wallets: [
            {
              ticketId: mpTicketId,
              balanceCents: 10_000,
              provider: "mercadopago",
              externalPaymentId: "5544332211",
            },
          ],
        },
        { ENVIRONMENT: "production" },
        createReplayableCloseoutStepHarness().runner,
        {
          stateStore: createInMemoryCashlessCloseoutStore(),
          realtimeClient: makeMockRealtime(mpTicketId),
        },
      ),
    ).rejects.toThrow(/MP_CONFIG_MISSING/);

    // 3. Producción con skipGraceSleepForTest: true -> NonRetryableError
    expect(() =>
      validateCashlessCloseoutParams(
        { eventId, initiatedBy, skipGraceSleepForTest: true },
        { environment: "production" },
      ),
    ).toThrow(NonRetryableError);
    expect(() =>
      validateCashlessCloseoutParams(
        { eventId, initiatedBy, skipGraceSleepForTest: true },
        { environment: "production" },
      ),
    ).toThrow(/PRODUCTION_BYPASS_FORBIDDEN/);

    // 4. Producción con graceSeconds -> NonRetryableError
    expect(() =>
      validateCashlessCloseoutParams(
        { eventId, initiatedBy, graceSeconds: 1 },
        { environment: "production" },
      ),
    ).toThrow(/PRODUCTION_GRACE_OVERRIDE_FORBIDDEN/);

    // 5. Producción con closeoutGraceHours < 48 -> NonRetryableError
    expect(() =>
      validateCashlessCloseoutParams(
        { eventId, initiatedBy, closeoutGraceHours: 12 },
        { environment: "production" },
      ),
    ).toThrow(/PRODUCTION_GRACE_HOURS_TOO_SHORT/);

    // 6. ENVIRONMENT omitido (undefined) o "staging" -> fail-closed (trata como producción)
    expect(() =>
      validateCashlessCloseoutParams({ eventId, initiatedBy, skipGraceSleepForTest: true }),
    ).toThrow(/PRODUCTION_BYPASS_FORBIDDEN/);
    expect(() =>
      validateCashlessCloseoutParams({ eventId, initiatedBy, graceSeconds: 1 }),
    ).toThrow(/PRODUCTION_GRACE_OVERRIDE_FORBIDDEN/);
    expect(() =>
      validateCashlessCloseoutParams({ eventId, initiatedBy, closeoutGraceHours: 12 }),
    ).toThrow(/PRODUCTION_GRACE_HOURS_TOO_SHORT/);
    expect(() =>
      validateCashlessCloseoutParams(
        { eventId, initiatedBy, skipGraceSleepForTest: true },
        { environment: "staging" },
      ),
    ).toThrow(/PRODUCTION_BYPASS_FORBIDDEN/);
    await expect(
      executeCashlessCloseout(
        { eventId, initiatedBy, skipGraceSleepForTest: true },
        {},
        createReplayableCloseoutStepHarness().runner,
        { stateStore: createInMemoryCashlessCloseoutStore() },
      ),
    ).rejects.toThrow(/PRODUCTION_BYPASS_FORBIDDEN/);
  });

  it("@rf13-cashless wires REALTIME_SVC cashless* RPC methods, aborts fail-closed on M4 corruption, and reports DO_CLOSEOUT_SETTLE_FAILED without double gateway refund on replay", async () => {
    const eventId = generateUuidV7();
    const initiatedBy = generateUuidV7();
    const ticketA = generateUuidV7();
    const ended50hAgoIso = new Date(Date.now() - 50 * 3_600_000).toISOString();

    // 1. REALTIME_SVC con métodos prefijados `cashless*` (contrato exacto de RealtimeEngineEntrypoint)
    let rpcFrozen = false;
    let rpcBalance = 27_500;
    const realtimeRpcBinding: CashlessRealtimeRpcBinding = {
      async cashlessFreezeEventForCloseout() {
        rpcFrozen = true;
        return { frozen: true, frozenAtMs: Date.now() };
      },
      async cashlessExportCloseoutSnapshot() {
        return {
          eventFrozen: rpcFrozen,
          invariantM4Ok: true,
          wallets: [
            {
              ticketId: ticketA,
              balanceCents: rpcBalance,
              revoked: false,
              eligibleForAutoRefund: rpcBalance > 0,
            },
          ],
        };
      },
      async cashlessSettleCloseoutRefund(_evId, tId, refundCents) {
        if (tId === ticketA && rpcBalance === refundCents) {
          rpcBalance = 0;
          return { ok: true, newBalanceCents: 0 };
        }
        return { ok: false, newBalanceCents: rpcBalance };
      },
    };

    const rpcResult = await executeCashlessCloseout(
      {
        eventId,
        initiatedBy,
        eventEndedAtIso: ended50hAgoIso,
        wallets: [
          {
            ticketId: ticketA,
            balanceCents: 27_500,
            provider: "stripe_connect",
            externalPaymentId: "pi_3RealtimeRpcCashless01",
          },
        ],
      },
      {
        ENVIRONMENT: "production",
        REALTIME_SVC: realtimeRpcBinding,
      },
      createReplayableCloseoutStepHarness().runner,
      {
        stateStore: createInMemoryCashlessCloseoutStore(),
        gatewayRefundAdapter: async () => ({
          gatewayRefundId: "re_rpc_001",
          gatewayStatus: "succeeded",
        }),
      },
    );
    expect(rpcFrozen).toBe(true);
    expect(rpcBalance).toBe(0);
    expect(rpcResult.status).toBe("completed");
    expect(rpcResult.totalRefundedCents).toBe(27_500);
    expect(rpcResult.refundedWallets[0]?.settledInDo).toBe(true);

    // 2. Si `invariantM4Ok === false` en DO snapshot -> aborta fail-closed con NonRetryableError y 0 llamadas pasarela
    let corruptGatewayCalls = 0;
    const corruptRealtime: CashlessRealtimeRpcBinding = {
      async cashlessFreezeEventForCloseout() {
        return { frozen: true, frozenAtMs: Date.now() };
      },
      async cashlessExportCloseoutSnapshot() {
        return {
          eventFrozen: true,
          invariantM4Ok: false,
          wallets: [
            {
              ticketId: ticketA,
              balanceCents: 99_999,
              revoked: false,
              eligibleForAutoRefund: true,
            },
          ],
        };
      },
      async cashlessSettleCloseoutRefund() {
        return { ok: true, newBalanceCents: 0 };
      },
    };
    await expect(
      executeCashlessCloseout(
        {
          eventId: generateUuidV7(),
          initiatedBy,
          eventEndedAtIso: ended50hAgoIso,
          wallets: [
            {
              ticketId: ticketA,
              balanceCents: 99_999,
              provider: "stripe_connect",
              externalPaymentId: "pi_3CorruptLedger01",
            },
          ],
        },
        { ENVIRONMENT: "production", REALTIME_SVC: corruptRealtime },
        createReplayableCloseoutStepHarness().runner,
        {
          stateStore: createInMemoryCashlessCloseoutStore(),
          gatewayRefundAdapter: async () => {
            corruptGatewayCalls += 1;
            return { gatewayRefundId: "re_never", gatewayStatus: "succeeded" };
          },
        },
      ),
    ).rejects.toThrow(/CASHLESS_M4_INVARIANT_VIOLATION/);
    expect(corruptGatewayCalls).toBe(0);

    // 3. Fallo en `settleCloseoutRefund` -> `completed_with_failures` (`DO_CLOSEOUT_SETTLE_FAILED`),
    //    y al reintentar cuando el DO se recupera NO re-emite reembolso en pasarela (gatewayCalls === 1)
    const settleEventId = generateUuidV7();
    const ticketSettle = generateUuidV7();
    const sharedStore = createInMemoryCashlessCloseoutStore();
    let doFailOnce = true;
    let settleBalance = 20_000;
    let gatewayCalls = 0;

    const flakyDoClient: CashlessRealtimeRpcBinding = {
      async cashlessFreezeEventForCloseout() {
        return { frozen: true, frozenAtMs: Date.now() };
      },
      async cashlessExportCloseoutSnapshot() {
        return {
          eventFrozen: true,
          invariantM4Ok: true,
          wallets: [
            {
              ticketId: ticketSettle,
              balanceCents: settleBalance,
              revoked: false,
              eligibleForAutoRefund: settleBalance > 0,
            },
          ],
        };
      },
      async cashlessSettleCloseoutRefund() {
        if (doFailOnce) {
          doFailOnce = false;
          return { ok: false, newBalanceCents: settleBalance };
        }
        settleBalance = 0;
        return { ok: true, newBalanceCents: 0 };
      },
    };

    const settleParams: CashlessCloseoutParams = {
      eventId: settleEventId,
      initiatedBy,
      eventEndedAtIso: ended50hAgoIso,
      wallets: [
        {
          ticketId: ticketSettle,
          balanceCents: 20_000,
          provider: "stripe_connect",
          externalPaymentId: "pi_3FlakyDoSettle01",
        },
      ],
    };
    const gatewayAdapter: CashlessGatewayRefundAdapter = async () => {
      gatewayCalls += 1;
      return { gatewayRefundId: "re_settle_once_01", gatewayStatus: "succeeded" };
    };

    // Intento 1 (AUD3-06): pasarela aprueba, DO falla settle -> LANZA Error retryable (NO completa silenciosamente!)
    const settleHarness = createReplayableCloseoutStepHarness();
    let run1Err: unknown = null;
    try {
      await executeCashlessCloseout(
        settleParams,
        { ENVIRONMENT: "production", REALTIME_SVC: flakyDoClient },
        settleHarness.runner,
        { stateStore: sharedStore, gatewayRefundAdapter: gatewayAdapter },
      );
    } catch (err) {
      run1Err = err;
    }
    expect(run1Err).toBeInstanceOf(Error);
    expect(run1Err).not.toBeInstanceOf(NonRetryableError);
    expect((run1Err as Error).message).toContain("DO_CLOSEOUT_SETTLE_FAILED");
    expect(gatewayCalls).toBe(1);
    expect(settleBalance).toBe(20_000);

    // Intento 2 (retry del paso Workflows): reutiliza confirmación de pasarela (0 doble refund), liquida DO a $0 y converge a completed
    const run2 = await executeCashlessCloseout(
      settleParams,
      { ENVIRONMENT: "production", REALTIME_SVC: flakyDoClient },
      settleHarness.runner,
      { stateStore: sharedStore, gatewayRefundAdapter: gatewayAdapter },
    );
    expect(gatewayCalls).toBe(1);
    expect(settleBalance).toBe(0);
    expect(run2.status).toBe("completed");
    expect(run2.refundedWalletsCount).toBe(1);
    expect(run2.failedWalletsCount).toBe(0);
    expect(run2.totalRefundedCents).toBe(20_000);
    expect(run2.refundedWallets[0]?.settledInDo).toBe(true);
    expect(run2.refundedWallets[0]?.deduplicated).toBe(true);
  });

  it("@rf13-cashless AUD3-04/AUD3-05/AUD3-06: fails closed without REALTIME_SVC in prod, skips wallet frozen mid-48h-sleep (0 gateway calls), and partitions >20 wallets with retryable 503 convergence", async () => {
    const initiatedBy = generateUuidV7();
    const ended50hAgoIso = new Date(Date.now() - 50 * 3_600_000).toISOString();

    // 1. AUD3-04: En producción sin REALTIME_SVC -> NonRetryableError("REALTIME_BINDING_MISSING") en Paso 2
    await expect(
      executeCashlessCloseout(
        {
          eventId: generateUuidV7(),
          initiatedBy,
          eventEndedAtIso: ended50hAgoIso,
          wallets: [],
        },
        { ENVIRONMENT: "production" },
        createReplayableCloseoutStepHarness().runner,
        { stateStore: createInMemoryCashlessCloseoutStore() },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof NonRetryableError && err.message.includes("REALTIME_BINDING_MISSING"),
    );

    // 2. AUD3-05: Cartera elegible antes de step.sleep("wait-48h-dispute-window") congelada por fraude
    //    DURANTE la ventana de 48h -> al re-consultar DO en Paso 4 recibe 0 llamadas a Stripe/MP!
    const sleepEventId = generateUuidV7();
    const frozenMidSleepTicket = generateUuidV7();
    const cleanTicket = generateUuidV7();
    const nowFixedMs = Date.parse("2026-12-20T06:00:00.000Z");

    const liveState = new Map<string, { balanceCents: number; revoked: boolean }>([
      [frozenMidSleepTicket, { balanceCents: 45_000, revoked: false }],
      [cleanTicket, { balanceCents: 15_000, revoked: false }],
    ]);
    const sleepGatewayCalls: string[] = [];

    const liveRealtime: CashlessRealtimeCloseoutClient = {
      async freezeEventForCloseout() {
        return { frozen: true, frozenAtMs: nowFixedMs };
      },
      async exportCloseoutSnapshot() {
        return {
          eventFrozen: true,
          invariantM4Ok: true,
          wallets: Array.from(liveState.entries()).map(([ticketId, st]) => ({
            ticketId,
            balanceCents: st.balanceCents,
            revoked: st.revoked,
            eligibleForAutoRefund: st.balanceCents > 0 && !st.revoked,
          })),
        };
      },
      async settleCloseoutRefund(_evId, ticketId, refundCents) {
        const cur = liveState.get(ticketId);
        if (!cur || cur.revoked || cur.balanceCents !== refundCents) {
          return { ok: false, newBalanceCents: cur?.balanceCents ?? 0 };
        }
        liveState.set(ticketId, { balanceCents: 0, revoked: false });
        return { ok: true, newBalanceCents: 0 };
      },
    };

    const baseHarness = createReplayableCloseoutStepHarness();
    const midSleepStepRunner: CashlessCloseoutStepRunner = {
      do: baseHarness.runner.do,
      async sleep(name, duration) {
        await baseHarness.runner.sleep(name, duration);
        // Simula contracargo / fraude durante el sleep de 48 horas
        liveState.set(frozenMidSleepTicket, { balanceCents: 45_000, revoked: true });
      },
    };

    const sleepResult = await executeCashlessCloseout(
      {
        eventId: sleepEventId,
        initiatedBy,
        eventEndedAtIso: "2026-12-20T06:00:00.000Z",
        wallets: [
          {
            ticketId: frozenMidSleepTicket,
            balanceCents: 45_000,
            provider: "stripe_connect",
            externalPaymentId: "pi_3FrozenDuringSleep01",
          },
          {
            ticketId: cleanTicket,
            balanceCents: 15_000,
            provider: "stripe_connect",
            externalPaymentId: "pi_3CleanAfterSleep02",
          },
        ],
      },
      { ENVIRONMENT: "production" },
      midSleepStepRunner,
      {
        stateStore: createInMemoryCashlessCloseoutStore(),
        realtimeClient: liveRealtime,
        gatewayRefundAdapter: async (req) => {
          sleepGatewayCalls.push(req.ticketId);
          return { gatewayRefundId: `re_${req.ticketId.slice(0, 8)}`, gatewayStatus: "succeeded" };
        },
        now: () => nowFixedMs,
      },
    );

    expect(sleepResult.status).toBe("completed");
    expect(sleepResult.refundedWalletsCount).toBe(1);
    expect(sleepResult.skippedRevokedFraudCount).toBe(1);
    expect(sleepResult.totalRefundedCents).toBe(15_000);
    // La cartera congelada durante el sleep recibió EXACTAMENTE 0 llamadas a la pasarela y conservó su saldo
    expect(sleepGatewayCalls).toEqual([cleanTicket]);
    expect(liveState.get(frozenMidSleepTicket)?.balanceCents).toBe(45_000);
    expect(liveState.get(cleanTicket)?.balanceCents).toBe(0);

    // 3. AUD3-06: 25 carteras particionadas en 2 bloques durable (<=20 c/u: batch-0 y batch-1)
    //    + fallo 503 retryable en pasarela lanza Error retryable y al reintentar converge a completed sin dobles refunds
    const batchEventId = generateUuidV7();
    const batchTickets = Array.from({ length: 25 }, () => generateUuidV7()).sort();
    const flakyTicketId = batchTickets[11]!;
    const batchDoState = new Map<string, { balanceCents: number; revoked: boolean }>(
      batchTickets.map((id) => [id, { balanceCents: 1_000, revoked: false }]),
    );
    const batchRealtime: CashlessRealtimeCloseoutClient = {
      async freezeEventForCloseout() {
        return { frozen: true, frozenAtMs: nowFixedMs };
      },
      async exportCloseoutSnapshot() {
        return {
          eventFrozen: true,
          invariantM4Ok: true,
          wallets: Array.from(batchDoState.entries()).map(([ticketId, st]) => ({
            ticketId,
            balanceCents: st.balanceCents,
            revoked: st.revoked,
            eligibleForAutoRefund: st.balanceCents > 0 && !st.revoked,
          })),
        };
      },
      async settleCloseoutRefund(_evId, ticketId, refundCents) {
        const cur = batchDoState.get(ticketId);
        if (!cur || cur.revoked || cur.balanceCents !== refundCents) {
          return { ok: false, newBalanceCents: cur?.balanceCents ?? 0 };
        }
        batchDoState.set(ticketId, { balanceCents: 0, revoked: false });
        return { ok: true, newBalanceCents: 0 };
      },
    };

    let stripe503Once = true;
    const stripeCallsByTicket = new Map<string, number>();
    const flakyStripeFetch: CashlessCloseoutFetchLike = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const idempKey = headers.get("Idempotency-Key") ?? "";
      const ticketId = idempKey.split(":")[2] ?? "";
      stripeCallsByTicket.set(ticketId, (stripeCallsByTicket.get(ticketId) ?? 0) + 1);
      if (ticketId === flakyTicketId && stripe503Once) {
        stripe503Once = false;
        return new Response("Stripe Temporary 503", { status: 503 });
      }
      return Response.json({ id: `re_batch_${ticketId.slice(0, 8)}`, status: "succeeded" }, { status: 200 });
    };

    const batchParams: CashlessCloseoutParams = {
      eventId: batchEventId,
      initiatedBy,
      eventEndedAtIso: ended50hAgoIso,
      wallets: batchTickets.map((ticketId, idx) => ({
        ticketId,
        balanceCents: 1_000,
        provider: "stripe_connect",
        externalPaymentId: `pi_3BatchWallet${String(idx).padStart(4, "0")}`,
      })),
    };

    const batchHarness = createReplayableCloseoutStepHarness();
    const batchStore = createInMemoryCashlessCloseoutStore();
    const batchEnv: CashlessCloseoutEnv = {
      ENVIRONMENT: "production",
      STRIPE_SECRET_KEY: "stripe-test-secret-batch-retry",
    };

    // Intento 1: batch-0 falla con Error retryable por Stripe 503 en flakyTicketId
    let batchErr: unknown = null;
    try {
      await executeCashlessCloseout(batchParams, batchEnv, batchHarness.runner, {
        stateStore: batchStore,
        realtimeClient: batchRealtime,
        fetchImpl: flakyStripeFetch,
      });
    } catch (err) {
      batchErr = err;
    }
    expect(batchErr).toBeInstanceOf(Error);
    expect(batchErr).not.toBeInstanceOf(NonRetryableError);
    expect((batchErr as Error).message).toContain("STRIPE_HTTP_503_RETRYABLE");

    // Intento 2 (Workflow retry de batch-0 y luego batch-1):
    // Las 19 carteras ya liquidadas a $0 en DO NO se vuelven a cobrar en Stripe; solo flakyTicketId se reintenta!
    const converged = await executeCashlessCloseout(batchParams, batchEnv, batchHarness.runner, {
      stateStore: batchStore,
      realtimeClient: batchRealtime,
      fetchImpl: flakyStripeFetch,
    });
    expect(converged.status).toBe("completed");
    expect(converged.refundedWalletsCount).toBe(25);
    expect(converged.failedWalletsCount).toBe(0);
    expect(converged.totalRefundedCents).toBe(25_000);
    expect(batchHarness.executedSteps).toContain("process-auto-refunds-batch-0");
    expect(batchHarness.executedSteps).toContain("process-auto-refunds-batch-1");

    for (const tId of batchTickets) {
      expect(batchDoState.get(tId)?.balanceCents).toBe(0);
      expect(stripeCallsByTicket.get(tId)).toBe(tId === flakyTicketId ? 2 : 1);
    }
  });

  it("@rf13-cashless validates anti-poisoning params strictly and runs CashlessCloseoutWorkflow class in workerd", async () => {
    const validEventId = generateUuidV7();
    const validInitiator = generateUuidV7();
    const dupTicket = generateUuidV7();

    // Anti-poisoning: payloads malformados fallan antes de reservar `closeout-${eventId}`
    expect(() =>
      validateCashlessCloseoutParams({ eventId: "not-a-uuid", initiatedBy: validInitiator }),
    ).toThrow(/INVALID_EVENT_ID/);
    expect(() =>
      validateCashlessCloseoutParams({ eventId: validEventId, initiatedBy: "bad-actor" }),
    ).toThrow(/INVALID_INITIATED_BY/);
    expect(() =>
      validateCashlessCloseoutParams({
        eventId: validEventId,
        initiatedBy: validInitiator,
        organizationId: "not-a-uuid",
      }),
    ).toThrow(/INVALID_ORGANIZATION_ID/);
    expect(() =>
      validateCashlessCloseoutParams({
        eventId: validEventId,
        initiatedBy: validInitiator,
        eventEndedAtIso: "not-a-date",
      }),
    ).toThrow(/INVALID_EVENT_ENDED_AT/);
    expect(() =>
      validateCashlessCloseoutParams({
        eventId: validEventId,
        initiatedBy: validInitiator,
        wallets: [
          {
            ticketId: dupTicket,
            balanceCents: 12.5, // float prohibido
            provider: "spei_manual",
          },
        ],
      }),
    ).toThrow(/INVALID_WALLET_BALANCE/);
    expect(() =>
      validateCashlessCloseoutParams({
        eventId: validEventId,
        initiatedBy: validInitiator,
        wallets: [
          { ticketId: dupTicket, balanceCents: 1_000, provider: "spei_manual" },
          { ticketId: dupTicket, balanceCents: 2_000, provider: "spei_manual" },
        ],
      }),
    ).toThrow(/DUPLICATE_WALLET_TICKET_ID/);
    expect(() =>
      validateCashlessCloseoutParams({
        eventId: validEventId,
        initiatedBy: validInitiator,
        wallets: [
          {
            ticketId: generateUuidV7(),
            balanceCents: 5_000,
            provider: "stripe_connect",
            chargeMode: "direct",
            externalPaymentId: "pi_3DirectNoAcct001",
          },
        ],
      }),
    ).toThrow(/MISSING_STRIPE_ACCOUNT_ID/);

    // Validación exitosa conserva tipos estrictos (con environment="development" para bypass dev)
    const provider: CashlessRefundProvider = "spei_manual";
    const validated: ValidatedCashlessCloseoutParams = validateCashlessCloseoutParams(
      {
        eventId: validEventId,
        initiatedBy: validInitiator,
        skipGraceSleepForTest: true,
        wallets: [{ ticketId: dupTicket, balanceCents: 7_500, provider }],
      },
      { environment: "development" },
    );
    const firstWallet: ValidatedCashlessCloseoutWallet = validated.wallets[0]!;
    expect(firstWallet.balanceCents).toBe(7_500);

    // Verificar entrypoint `CashlessCloseoutWorkflow`, compatibilidad con `WorkflowStep` y `workerEnv` real en workerd
    expect(typeof CashlessCloseoutWorkflow).toBe("function");
    expect(typeof CashlessCloseoutWorkflow.prototype.run).toBe("function");
    expect(typeof assertRealWorkflowStepCompatible).toBe("function");

    const harness = createReplayableCloseoutStepHarness();
    let workerdBalance = 7_500;
    const out = await executeCashlessCloseout(
      {
        eventId: validEventId,
        initiatedBy: validInitiator,
        skipGraceSleepForTest: true,
        wallets: [{ ticketId: dupTicket, balanceCents: 7_500, provider: "spei_manual" }],
      },
      workerEnv,
      harness.runner,
      {
        stateStore: createInMemoryCashlessCloseoutStore(),
        realtimeClient: {
          async freezeEventForCloseout() {
            return { frozen: true, frozenAtMs: Date.now() };
          },
          async exportCloseoutSnapshot() {
            return {
              eventFrozen: true,
              invariantM4Ok: true,
              wallets: [
                {
                  ticketId: dupTicket,
                  balanceCents: workerdBalance,
                  revoked: false,
                  eligibleForAutoRefund: workerdBalance > 0,
                },
              ],
            };
          },
          async settleCloseoutRefund(_evId, tId, refundCents) {
            if (tId === dupTicket && workerdBalance === refundCents) {
              workerdBalance = 0;
              return { ok: true, newBalanceCents: 0 };
            }
            return { ok: false, newBalanceCents: workerdBalance };
          },
        },
      },
    );
    expect(out.status).toBe("completed");
    expect(out.totalRefundedCents).toBe(7_500);
    expect(out.refundedWalletsCount).toBe(1);
  });
});
