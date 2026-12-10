/**
 * F1-011 (🔴 Tier Rojo) — Suite de pruebas de API Financiera de Studio
 * (`/api/v1/studio/orgs/:orgId/orders/:orderId/refund`, `/events/:eventId/cancel`, `/exports`).
 * Ejecuta sobre `workerd` (`vitest-pool-workers`).
 */

import {
  ZERO_CENTS,
  apiErrorEnvelopeSchema,
  cents,
  encodeBase64Url,
  generateQrNonce,
  generateUuidV7,
} from "@eventos/ticketing-domain";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { TEST_UNBOUND_FETCHER, createMockServiceFetcher } from "../../test-env-helpers";
import {
  InMemoryAuthStore,
  SESSION_COOKIE_NAME,
  createAuthService,
  issueSignedSession,
  type AuthAppEnv,
} from "../../auth";
import type { OrgRole } from "../../middleware/rbac";
import {
  createStudioFinanceRoutes,
  createStudioFinanceStore,
  type CancelEventResponseDto,
  type FinanceExportRow,
  type RefundOrderResponseDto,
  type RefundWorkflowDispatchInput,
  type StudioExportJobDto,
} from "./studio-finance";

const STUDIO_ORIGIN = "https://studio.eventos.now";
const TEST_AUTH_SECRET = "test-only-finance-hmac-secret-32bytes-minimum-key";

function createTestEnv(): Env {
  return {
    ENVIRONMENT: "development",
    BETTER_AUTH_URL: "http://127.0.0.1:8787",
    TURNSTILE_ALLOWED_HOSTNAMES: "eventos.now,studio.eventos.now",
    EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
    WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
    REALTIME: TEST_UNBOUND_FETCHER,
  };
}

function createFinanceHarness(opts?: {
  readonly dispatchDelayMs?: number | undefined;
  readonly onDispatch?: ((input: RefundWorkflowDispatchInput) => void) | undefined;
  readonly omitWorkflowDispatcher?: boolean | undefined;
  readonly signingSecretOverride?: string | null | undefined;
  readonly envOverride?: Record<string, string | Fetcher | undefined> | undefined;
}) {
  const authStore = new InMemoryAuthStore();
  const financeStore = createStudioFinanceStore({ seedDemoData: false });
  let nowMs = Date.parse("2026-12-10T21:00:00.000Z");
  const dispatchedCalls: RefundWorkflowDispatchInput[] = [];

  const authService = createAuthService({
    store: authStore,
    authSecretOverride: TEST_AUTH_SECRET,
    environmentOverride: "production",
    now: () => nowMs,
  });

  const resolvedSigningOverride =
    opts?.signingSecretOverride === null
      ? undefined
      : (opts?.signingSecretOverride ?? "test-export-signing-secret-32chars-minimum");

  const app = new Hono<AuthAppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", generateUuidV7(nowMs));
    await next();
  });
  app.route(
    "/api/v1/studio",
    createStudioFinanceRoutes({
      authService,
      store: financeStore,
      ...(resolvedSigningOverride !== undefined
        ? { signingSecretOverride: resolvedSigningOverride }
        : {}),
      now: () => nowMs,
      ...(opts?.omitWorkflowDispatcher
        ? {}
        : {
            workflowDispatcher: {
              async triggerRefundAndRevoke(input) {
                opts?.onDispatch?.(input);
                dispatchedCalls.push(input);
                if (opts?.dispatchDelayMs && opts.dispatchDelayMs > 0) {
                  await new Promise((resolve) => setTimeout(resolve, opts.dispatchDelayMs));
                }
                return { workflowId: `refund-${input.orderId}` };
              },
            },
          }),
    }),
  );

  function seedOrg(slug: string, displayName: string): string {
    nowMs += 10;
    const orgId = generateUuidV7(nowMs);
    authStore.upsertOrganization({
      id: orgId,
      slug,
      displayName,
      trustTier: "tier_3",
    });
    return orgId;
  }

  async function createSession(input: {
    readonly email: string;
    readonly orgId?: string | undefined;
    readonly role?: OrgRole | undefined;
    readonly stepUpVerified?: boolean | undefined;
  }): Promise<{ readonly userId: string; readonly cookie: string }> {
    nowMs += 10;
    const userId = generateUuidV7(nowMs);
    const iso = new Date(nowMs).toISOString();
    const user = authStore.createUser({
      id: userId,
      email: input.email,
      emailVerified: true,
      phoneE164: null,
      phoneVerified: false,
      fullName: `Finance ${input.role ?? "user"}`,
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: iso,
      updatedAt: iso,
    });
    if (input.orgId && input.role) {
      authStore.upsertMembership({
        id: generateUuidV7(nowMs + 1),
        organizationId: input.orgId,
        userId,
        role: input.role,
        createdAt: iso,
      });
    }

    const cfg = authService.resolveConfig(createTestEnv());
    const issued = await issueSignedSession({
      store: authStore,
      config: {
        authSecret: cfg.authSecret ?? TEST_AUTH_SECRET,
        environment: cfg.environment,
        cookieDomain: cfg.cookieDomain,
        sessionTtlSeconds: cfg.sessionTtlSeconds,
      },
      user,
      authMethod: "passkey",
      emailVerifiedAtAuth: true,
      stepUpVerified: input.stepUpVerified ?? true,
      nowMs,
      ipAddress: "203.0.113.20",
      userAgent: "vitest-finance",
    });

    const cookieMatch = issued.setCookieHeader.match(new RegExp(`${SESSION_COOKIE_NAME}=[^;]+`));
    return {
      userId,
      cookie: cookieMatch ? cookieMatch[0] : "",
    };
  }

  function seedPaidOrder(input: {
    readonly orgId: string;
    readonly eventId: string;
    readonly orderCode: string;
    readonly paidAmountCents: number;
    readonly ticketsCount?: number | undefined;
  }) {
    nowMs += 10;
    const orderId = generateUuidV7(nowMs);
    const ticketCount = input.ticketsCount ?? 2;
    const tickets = Array.from({ length: ticketCount }, (_, idx) => ({
      ticketId: generateUuidV7(nowMs + idx + 1),
      orderId,
      eventId: input.eventId,
      organizationId: input.orgId,
      qrNonceB64Url: encodeBase64Url(generateQrNonce()),
      status: "valid" as const,
    }));

    financeStore.seedOrder(
      {
        id: orderId,
        orderCode: input.orderCode,
        organizationId: input.orgId,
        eventId: input.eventId,
        eventTitle: "Solaris Sessions · Vinícola El Marqués",
        buyerDisplayName: "Camila Mendoza",
        buyerEmailMasked: "c***@correo.mx",
        provider: "stripe_connect",
        externalPaymentId: `pi_3TestFin${input.orderCode.replace(/[^A-Za-z0-9]/g, "")}`,
        stripeAccountId: "acct_1TestFinOrg01",
        paymentMethod: "spei",
        status: "paid",
        paidAmountCents: cents(input.paidAmountCents),
        organizerNetCents: cents(input.paidAmountCents),
        platformFeeCents: cents(5_000),
        rpCode: "valeria-qro",
        createdAtIso: new Date(nowMs).toISOString(),
        refundedAmountCents: ZERO_CENTS,
        refundedAtIso: null,
      },
      tickets,
    );

    return { orderId, tickets };
  }

  function request(
    path: string,
    init: {
      readonly method?: string | undefined;
      readonly cookie?: string | undefined;
      readonly origin?: string | null | undefined;
      readonly idempotencyKey?: string | undefined;
      readonly body?: unknown;
    } = {},
  ): Promise<Response> {
    const headers = new Headers();
    if (init.cookie) headers.set("Cookie", init.cookie);
    if (init.origin !== null) headers.set("Origin", init.origin ?? STUDIO_ORIGIN);
    if (init.idempotencyKey) headers.set("Idempotency-Key", init.idempotencyKey);
    let bodyStr: string | undefined;
    if (init.body !== undefined) {
      headers.set("Content-Type", "application/json");
      bodyStr = JSON.stringify(init.body);
    }
    const runtimeEnv = opts?.envOverride
      ? ({ ...createTestEnv(), ...opts.envOverride } as Env)
      : createTestEnv();
    return Promise.resolve(
      app.fetch(
        new Request(`https://api.eventos.now${path}`, {
          method: init.method ?? "GET",
          headers,
          ...(bodyStr !== undefined ? { body: bodyStr } : {}),
        }),
        runtimeEnv,
      ),
    );
  }

  return {
    financeStore,
    dispatchedCalls,
    seedOrg,
    createSession,
    seedPaidOrder,
    request,
    getNowMs: () => nowMs,
    advanceTimeMs: (deltaMs: number) => {
      nowMs += deltaMs;
    },
  };
}

describe("@rf05-refund - Studio Finance API (RBAC + Step-Up + CSRF + Anti-TOCTOU + Immediate QR Revocation + Cancel + >10k Exports)", () => {
  it("@rf05-refund enforces RBAC (rp/promoter/admin -> 403), Step-Up (owner without step-up -> 403 STEP_UP_REQUIRED), CSRF Origin & cross-org isolation", async () => {
    const h = createFinanceHarness();
    const orgA = h.seedOrg("solaris-a", "Solaris A");
    const orgB = h.seedOrg("solaris-b", "Solaris B");
    const eventA = generateUuidV7();
    h.financeStore.seedEvent({
      id: eventA,
      organizationId: orgA,
      title: "Evento A",
      status: "published",
      cancelledAtIso: null,
    });
    const { orderId: orderA } = h.seedPaidOrder({
      orgId: orgA,
      eventId: eventA,
      orderCode: "EV-RBAC-01",
      paidAmountCents: 190_000,
    });

    const rpSession = await h.createSession({ email: "rp@a.mx", orgId: orgA, role: "rp" });
    const promoterSession = await h.createSession({
      email: "promoter@a.mx",
      orgId: orgA,
      role: "promoter",
    });
    const adminSession = await h.createSession({ email: "admin@a.mx", orgId: orgA, role: "admin" });
    const ownerNoStepUp = await h.createSession({
      email: "owner.nostepup@a.mx",
      orgId: orgA,
      role: "owner",
      stepUpVerified: false,
    });
    const ownerOrgB = await h.createSession({
      email: "owner@b.mx",
      orgId: orgB,
      role: "owner",
      stepUpVerified: true,
    });
    const financeOrgA = await h.createSession({
      email: "finance@a.mx",
      orgId: orgA,
      role: "finance",
      stepUpVerified: true,
    });

    // 1. CSRF Origin malicioso -> 403 CSRF_ORIGIN_FORBIDDEN
    const csrfRes = await h.request(`/api/v1/studio/orgs/${orgA}/orders/${orderA}/refund`, {
      method: "POST",
      cookie: financeOrgA.cookie,
      origin: "https://attacker.example",
      idempotencyKey: "refund-csrf-0001",
      body: { amountCents: 190_000 },
    });
    expect(csrfRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await csrfRes.json()).error.code).toBe(
      "CSRF_ORIGIN_FORBIDDEN",
    );

    // 2. rp / promoter / admin -> 403 RBAC_FORBIDDEN
    for (const denied of [rpSession, promoterSession, adminSession]) {
      const res = await h.request(`/api/v1/studio/orgs/${orgA}/orders/${orderA}/refund`, {
        method: "POST",
        cookie: denied.cookie,
        idempotencyKey: "refund-rbac-0001",
        body: { amountCents: 190_000 },
      });
      expect(res.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("RBAC_FORBIDDEN");
    }

    // 3. owner sin Step-Up -> 403 STEP_UP_REQUIRED
    const noStepUpRes = await h.request(`/api/v1/studio/orgs/${orgA}/orders/${orderA}/refund`, {
      method: "POST",
      cookie: ownerNoStepUp.cookie,
      idempotencyKey: "refund-stepup-001",
      body: { amountCents: 190_000 },
    });
    expect(noStepUpRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await noStepUpRes.json()).error.code).toBe(
      "STEP_UP_REQUIRED",
    );

    // 4. owner de orgB intentando mutar orgA -> 403 RBAC_FORBIDDEN
    const crossOrgRes = await h.request(`/api/v1/studio/orgs/${orgA}/orders/${orderA}/refund`, {
      method: "POST",
      cookie: ownerOrgB.cookie,
      idempotencyKey: "refund-cross-0001",
      body: { amountCents: 190_000 },
    });
    expect(crossOrgRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await crossOrgRes.json()).error.code).toBe("RBAC_FORBIDDEN");

    // 5. Anti-IDOR: owner de orgB pasando orderId de orgA bajo su propia URL orgB -> 404 ORDER_NOT_FOUND
    const idorRes = await h.request(`/api/v1/studio/orgs/${orgB}/orders/${orderA}/refund`, {
      method: "POST",
      cookie: ownerOrgB.cookie,
      idempotencyKey: "refund-idor-0001",
      body: { amountCents: 190_000 },
    });
    expect(idorRes.status).toBe(404);
    expect(apiErrorEnvelopeSchema.parse(await idorRes.json()).error.code).toBe("ORDER_NOT_FOUND");

    // 6. Exceso de monto (> paidAmountCents) -> 422 INVALID_REFUND_AMOUNT (sin revocar QRs ni despachar)
    const overAmountRes = await h.request(`/api/v1/studio/orgs/${orgA}/orders/${orderA}/refund`, {
      method: "POST",
      cookie: financeOrgA.cookie,
      idempotencyKey: "refund-over-0001",
      body: { amountCents: 190_001 },
    });
    expect(overAmountRes.status).toBe(422);
    expect(apiErrorEnvelopeSchema.parse(await overAmountRes.json()).error.code).toBe(
      "INVALID_REFUND_AMOUNT",
    );
    expect(h.dispatchedCalls).toHaveLength(0);
    expect(h.financeStore.listRevokedNonces(orgA, eventA)).toHaveLength(0);
  });

  it("@rf05-refund prevents TOCTOU double-refund under concurrent Promise.all, revokes QR nonces BEFORE dispatch, and rejects 409 ORDER_ALREADY_REFUNDED", async () => {
    let noncesAlreadyRevokedAtDispatch = false;
    const h = createFinanceHarness({
      dispatchDelayMs: 25,
      onDispatch: (input) => {
        noncesAlreadyRevokedAtDispatch = input.revokedNonces.every((rec) =>
          h.financeStore.isNonceRevoked(rec.eventId, rec.qrNonceB64Url),
        );
      },
    });
    const orgId = h.seedOrg("solaris-toctou", "Solaris TOCTOU");
    const eventId = generateUuidV7();
    h.financeStore.seedEvent({
      id: eventId,
      organizationId: orgId,
      title: "Solaris Drop",
      status: "published",
      cancelledAtIso: null,
    });
    const { orderId, tickets } = h.seedPaidOrder({
      orgId,
      eventId,
      orderCode: "EV-TOCTOU-01",
      paidAmountCents: 250_000,
      ticketsCount: 3,
    });

    const owner = await h.createSession({
      email: "owner@toctou.mx",
      orgId,
      role: "owner",
      stepUpVerified: true,
    });

    // Ráfaga concurrente de 5 requests con la MISMA Idempotency-Key + 1 request concurrente con OTRA key
    const sameKey = "refund-concurrent-same-key-01";
    const [r1, r2, r3, r4, r5, rOtherKey] = await Promise.all([
      h.request(`/api/v1/studio/orgs/${orgId}/orders/${orderId}/refund`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: sameKey,
        body: { amountCents: 250_000, reason: "refund" },
      }),
      h.request(`/api/v1/studio/orgs/${orgId}/orders/${orderId}/refund`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: sameKey,
        body: { amountCents: 250_000, reason: "refund" },
      }),
      h.request(`/api/v1/studio/orgs/${orgId}/orders/${orderId}/refund`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: sameKey,
        body: { amountCents: 250_000, reason: "refund" },
      }),
      h.request(`/api/v1/studio/orgs/${orgId}/orders/${orderId}/refund`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: sameKey,
        body: { amountCents: 250_000, reason: "refund" },
      }),
      h.request(`/api/v1/studio/orgs/${orgId}/orders/${orderId}/refund`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: sameKey,
        body: { amountCents: 250_000, reason: "refund" },
      }),
      h.request(`/api/v1/studio/orgs/${orgId}/orders/${orderId}/refund`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: "refund-concurrent-other-key-02",
        body: { amountCents: 250_000, reason: "refund" },
      }),
    ]);

    // Exactamente 1 único despacho al workflow/pasarela
    expect(h.dispatchedCalls).toHaveLength(1);
    expect(noncesAlreadyRevokedAtDispatch).toBe(true);

    // Los 5 requests con la misma key reciben 200 con idéntico refundId
    const sameKeyPayloads = (await Promise.all(
      [r1, r2, r3, r4, r5].map(async (res) => {
        expect(res.status).toBe(200);
        return (await res.json()) as RefundOrderResponseDto;
      }),
    )) as RefundOrderResponseDto[];
    const uniqueRefundIds = new Set(sameKeyPayloads.map((p) => p.refundId));
    expect(uniqueRefundIds.size).toBe(1);
    expect(sameKeyPayloads[0]?.revokedNoncesCount).toBe(3);

    // El competidor concurrente con distinta key fue bloqueado con 409
    expect(rOtherKey.status).toBe(409);

    // Re-intentar con nueva key tras reembolso completado -> 409 ORDER_ALREADY_REFUNDED
    const alreadyRes = await h.request(`/api/v1/studio/orgs/${orgId}/orders/${orderId}/refund`, {
      method: "POST",
      cookie: owner.cookie,
      idempotencyKey: "refund-after-complete-03",
      body: { amountCents: 250_000 },
    });
    expect(alreadyRes.status).toBe(409);
    expect(apiErrorEnvelopeSchema.parse(await alreadyRes.json()).error.code).toBe(
      "ORDER_ALREADY_REFUNDED",
    );

    // Reutilizar misma Idempotency-Key con monto distinto -> 409 IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD
    const mismatchRes = await h.request(`/api/v1/studio/orgs/${orgId}/orders/${orderId}/refund`, {
      method: "POST",
      cookie: owner.cookie,
      idempotencyKey: sameKey,
      body: { amountCents: 100_000 },
    });
    expect(mismatchRes.status).toBe(409);
    expect(apiErrorEnvelopeSchema.parse(await mismatchRes.json()).error.code).toBe(
      "IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD",
    );

    // Verificar vía endpoint HTTP que todos los qrNonce figuran revocados y hay entrada en audit_logs
    const revokedRes = await h.request(
      `/api/v1/studio/orgs/${orgId}/revoked-nonces?eventId=${eventId}`,
      { cookie: owner.cookie },
    );
    expect(revokedRes.status).toBe(200);
    const revokedBody = (await revokedRes.json()) as {
      count: number;
      revokedNonces: { qrNonceB64Url: string }[];
    };
    expect(revokedBody.count).toBe(3);
    for (const t of tickets) {
      expect(revokedBody.revokedNonces.some((r) => r.qrNonceB64Url === t.qrNonceB64Url)).toBe(true);
    }

    const auditRes = await h.request(`/api/v1/studio/orgs/${orgId}/finance/audit-logs`, {
      cookie: owner.cookie,
    });
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as {
      count: number;
      auditLogs: { action: string }[];
    };
    expect(auditBody.count).toBe(1);
    expect(auditBody.auditLogs[0]?.action).toBe("order.refunded_and_revoked");
  });

  it("@rf05-refund cancels an entire event with Step-Up, revoking all active tickets immediately and recording audit_logs", async () => {
    const h = createFinanceHarness();
    const orgId = h.seedOrg("solaris-cancel", "Solaris Cancel");
    const eventId = generateUuidV7();
    h.financeStore.seedEvent({
      id: eventId,
      organizationId: orgId,
      title: "Festival Cancelado",
      status: "published",
      cancelledAtIso: null,
    });
    h.seedPaidOrder({
      orgId,
      eventId,
      orderCode: "EV-CAN-01",
      paidAmountCents: 100_000,
      ticketsCount: 2,
    });
    h.seedPaidOrder({
      orgId,
      eventId,
      orderCode: "EV-CAN-02",
      paidAmountCents: 150_000,
      ticketsCount: 3,
    });

    const owner = await h.createSession({
      email: "owner@cancel.mx",
      orgId,
      role: "owner",
      stepUpVerified: true,
    });
    const ownerNoStepUp = await h.createSession({
      email: "owner.nostep@cancel.mx",
      orgId,
      role: "owner",
      stepUpVerified: false,
    });

    // Sin Step-Up -> 403 STEP_UP_REQUIRED
    const denied = await h.request(`/api/v1/studio/orgs/${orgId}/events/${eventId}/cancel`, {
      method: "POST",
      cookie: ownerNoStepUp.cookie,
      idempotencyKey: "cancel-event-0001",
      body: { reason: "Clima extremo en recinto" },
    });
    expect(denied.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await denied.json()).error.code).toBe("STEP_UP_REQUIRED");

    // Con Step-Up -> revoca los 5 boletos y reembolsa las 2 órdenes ($250,000 centavos)
    const okRes = await h.request(`/api/v1/studio/orgs/${orgId}/events/${eventId}/cancel`, {
      method: "POST",
      cookie: owner.cookie,
      idempotencyKey: "cancel-event-0001",
      body: { reason: "Clima extremo en recinto", refundApplicationFee: true },
    });
    expect(okRes.status).toBe(200);
    const payload = (await okRes.json()) as CancelEventResponseDto;
    expect(payload.status).toBe("cancelled");
    expect(payload.refundedOrdersCount).toBe(2);
    expect(payload.revokedTicketsCount).toBe(5);
    expect(payload.totalRefundedCents).toBe(250_000);
    expect(h.financeStore.listRevokedNonces(orgId, eventId)).toHaveLength(5);
    expect(h.financeStore.listAuditLogsForOrg(orgId)[0]?.action).toBe("event.cancelled_and_revoked");

    // Segunda cancelación con nueva key -> 409 EVENT_ALREADY_CANCELLED
    const dupRes = await h.request(`/api/v1/studio/orgs/${orgId}/events/${eventId}/cancel`, {
      method: "POST",
      cookie: owner.cookie,
      idempotencyKey: "cancel-event-0002",
      body: { reason: "Intento duplicado" },
    });
    expect(dupRes.status).toBe(409);
    expect(apiErrorEnvelopeSchema.parse(await dupRes.json()).error.code).toBe(
      "EVENT_ALREADY_CANCELLED",
    );
  });

  it("@rf05-refund dispatches >10,000-row CSV exports via export_container_do with SHA-256 and enforces cross-org/anti-IDOR 403/404", async () => {
    const h = createFinanceHarness();
    const orgA = h.seedOrg("export-org-a", "Export Org A");
    const orgB = h.seedOrg("export-org-b", "Export Org B");
    const eventA = generateUuidV7();
    h.financeStore.seedEvent({
      id: eventA,
      organizationId: orgA,
      title: "Macro Festival 12k",
      status: "published",
      cancelledAtIso: null,
    });

    // Sembrar 10,500 filas reales para disparar ruta >10k filas (ExportContainerDO)
    const rows: FinanceExportRow[] = Array.from({ length: 10_500 }, (_, i) => ({
      orderId: `019b04a2-8c1e-7a21-b410-${String(i + 1).padStart(12, "0")}`,
      orderCode: `EV-EXP-${i + 1}`,
      eventId: eventA,
      eventTitle: "Macro Festival 12k",
      buyerName: i === 0 ? "=CMD|'/C calc'!A0" : `Asistente ${i + 1}`,
      buyerEmailMasked: `u${i % 9}***@correo.mx`,
      status: "paid",
      paymentMethod: "spei",
      ticketsCount: 1,
      grossCents: cents(95_000),
      organizerNetCents: cents(90_000),
      platformFeeCents: cents(5_000),
      rpCode: null,
      createdAtIso: "2026-12-10T20:00:00.000Z",
    }));
    h.financeStore.seedExtraExportRows(orgA, rows);

    const financeA = await h.createSession({ email: "fin@a.mx", orgId: orgA, role: "finance" });
    const rpA = await h.createSession({ email: "rp@a.mx", orgId: orgA, role: "rp" });
    const financeB = await h.createSession({ email: "fin@b.mx", orgId: orgB, role: "finance" });

    // RP sin permiso reports:export -> 403
    const rpDenied = await h.request(`/api/v1/studio/orgs/${orgA}/exports`, {
      method: "POST",
      cookie: rpA.cookie,
      body: { kind: "orders_csv", eventId: eventA },
    });
    expect(rpDenied.status).toBe(403);

    // Finance de orgA dispara export >10k filas -> 201 con engine export_container_do + SHA-256 + <=15m
    const createRes = await h.request(`/api/v1/studio/orgs/${orgA}/exports`, {
      method: "POST",
      cookie: financeA.cookie,
      body: { kind: "orders_csv", eventId: eventA },
    });
    expect(createRes.status).toBe(201);
    const job = (await createRes.json()) as StudioExportJobDto;
    expect(job.status).toBe("completed");
    expect(job.engine).toBe("export_container_do");
    expect(job.rowCount).toBe(10_500);
    expect(job.sha256Hex).toMatch(/^[0-9a-f]{64}$/);
    expect(Date.parse(job.expiresAtIso) - Date.parse(job.completedAtIso)).toBeLessThanOrEqual(
      15 * 60 * 1_000,
    );

    // Consulta propia -> 200
    const getOwn = await h.request(`/api/v1/studio/orgs/${orgA}/exports/${job.jobId}`, {
      cookie: financeA.cookie,
    });
    expect(getOwn.status).toBe(200);

    // Cross-org: financeB consultando ruta orgA -> 403 RBAC_FORBIDDEN
    const crossOrg = await h.request(`/api/v1/studio/orgs/${orgA}/exports/${job.jobId}`, {
      cookie: financeB.cookie,
    });
    expect(crossOrg.status).toBe(403);

    // Anti-IDOR: financeB pasando jobId de orgA en su propia ruta orgB -> 404 EXPORT_JOB_NOT_FOUND
    const idorJob = await h.request(`/api/v1/studio/orgs/${orgB}/exports/${job.jobId}`, {
      cookie: financeB.cookie,
    });
    expect(idorJob.status).toBe(404);
    expect(apiErrorEnvelopeSchema.parse(await idorJob.json()).error.code).toBe(
      "EXPORT_JOB_NOT_FOUND",
    );

    // Descarga verificada vía GET /orgs/:orgId/exports/:jobId/download (200 + text/csv + nosniff + SHA-256 + anti CSV-Injection)
    const downloadOk = await h.request(job.downloadUrl, { cookie: financeA.cookie });
    expect(downloadOk.status).toBe(200);
    expect(downloadOk.headers.get("Content-Type")).toContain("text/csv");
    expect(downloadOk.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(downloadOk.headers.get("X-Export-Sha256")).toBe(job.sha256Hex);
    const csvText = await downloadOk.text();
    expect(csvText.slice(0, 1000)).toContain("'=CMD|'/C calc'!A0");
    const digestBuf = await globalThis.crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(csvText),
    );
    const actualHex = Array.from(new Uint8Array(digestBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    expect(actualHex).toBe(job.sha256Hex);

    // Firma o exp manipulados -> 403 EXPORT_SIGNATURE_INVALID
    const tamperedSigUrl = `${job.downloadUrl.replace(/sig=[^&]+/, "sig=tampered_hmac")}`;
    const tamperedSigRes = await h.request(tamperedSigUrl, { cookie: financeA.cookie });
    expect(tamperedSigRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await tamperedSigRes.json()).error.code).toBe(
      "EXPORT_SIGNATURE_INVALID",
    );

    // Descarga cross-org -> 403 RBAC_FORBIDDEN
    const crossDownload = await h.request(job.downloadUrl, { cookie: financeB.cookie });
    expect(crossDownload.status).toBe(403);

    // Expiración > 15 minutos -> 410 EXPORT_URL_EXPIRED
    h.advanceTimeMs(15 * 60 * 1_000 + 1_000);
    const expiredDownload = await h.request(job.downloadUrl, { cookie: financeA.cookie });
    expect(expiredDownload.status).toBe(410);
    expect(apiErrorEnvelopeSchema.parse(await expiredDownload.json()).error.code).toBe(
      "EXPORT_URL_EXPIRED",
    );
  });

  it("@rf05-refund blocks cross-endpoint TOCTOU race between POST /orders/:orderId/refund and POST /events/:eventId/cancel (exactly 1 dispatch per order)", async () => {
    // Orden 1: refund inicia primero y cancel compite en paralelo
    const h1 = createFinanceHarness({ dispatchDelayMs: 25 });
    const org1 = h1.seedOrg("race-org-1", "Race Org 1");
    const event1 = generateUuidV7();
    h1.financeStore.seedEvent({
      id: event1,
      organizationId: org1,
      title: "Race Event 1",
      status: "published",
      cancelledAtIso: null,
    });
    const { orderId: order1 } = h1.seedPaidOrder({
      orgId: org1,
      eventId: event1,
      orderCode: "EV-RACE-01",
      paidAmountCents: 120_000,
    });
    const owner1 = await h1.createSession({
      email: "owner@race1.mx",
      orgId: org1,
      role: "owner",
      stepUpVerified: true,
    });

    const [resRefund1, resCancel1] = await Promise.all([
      h1.request(`/api/v1/studio/orgs/${org1}/orders/${order1}/refund`, {
        method: "POST",
        cookie: owner1.cookie,
        idempotencyKey: "race-refund-key-0001",
        body: { amountCents: 120_000 },
      }),
      h1.request(`/api/v1/studio/orgs/${org1}/events/${event1}/cancel`, {
        method: "POST",
        cookie: owner1.cookie,
        idempotencyKey: "race-cancel-key-0001",
        body: { reason: "Cancelación concurrente" },
      }),
    ]);

    expect(h1.dispatchedCalls.filter((c) => c.orderId === order1)).toHaveLength(1);
    expect([resRefund1.status, resCancel1.status].sort()).toEqual([200, 409]);

    // Orden 2: cancel inicia primero y refund compite en paralelo
    const h2 = createFinanceHarness({ dispatchDelayMs: 25 });
    const org2 = h2.seedOrg("race-org-2", "Race Org 2");
    const event2 = generateUuidV7();
    h2.financeStore.seedEvent({
      id: event2,
      organizationId: org2,
      title: "Race Event 2",
      status: "published",
      cancelledAtIso: null,
    });
    const { orderId: order2 } = h2.seedPaidOrder({
      orgId: org2,
      eventId: event2,
      orderCode: "EV-RACE-02",
      paidAmountCents: 180_000,
    });
    const owner2 = await h2.createSession({
      email: "owner@race2.mx",
      orgId: org2,
      role: "owner",
      stepUpVerified: true,
    });

    const [resCancel2, resRefund2] = await Promise.all([
      h2.request(`/api/v1/studio/orgs/${org2}/events/${event2}/cancel`, {
        method: "POST",
        cookie: owner2.cookie,
        idempotencyKey: "race-cancel-key-0002",
        body: { reason: "Cancelación concurrente 2" },
      }),
      h2.request(`/api/v1/studio/orgs/${org2}/orders/${order2}/refund`, {
        method: "POST",
        cookie: owner2.cookie,
        idempotencyKey: "race-refund-key-0002",
        body: { amountCents: 180_000 },
      }),
    ]);

    expect(h2.dispatchedCalls.filter((c) => c.orderId === order2)).toHaveLength(1);
    expect([resCancel2.status, resRefund2.status].sort()).toEqual([200, 409]);
  });

  it("@rf05-refund fails closed (500 EXPORT_CONFIG_MISSING) when ENVIRONMENT is omitted/preview or EXPORT_SIGNING_SECRET < 32B", async () => {
    // 1. ENVIRONMENT omitido sin EXPORT_SIGNING_SECRET -> 500
    const hOmitted = createFinanceHarness({
      signingSecretOverride: null,
      envOverride: { ENVIRONMENT: undefined },
    });
    const orgOmitted = hOmitted.seedOrg("fail-closed-omitted", "Fail Closed Omitted");
    const finOmitted = await hOmitted.createSession({
      email: "fin@omitted.mx",
      orgId: orgOmitted,
      role: "finance",
    });
    const resOmitted = await hOmitted.request(`/api/v1/studio/orgs/${orgOmitted}/exports`, {
      method: "POST",
      cookie: finOmitted.cookie,
      body: { kind: "orders_csv" },
    });
    expect(resOmitted.status).toBe(500);
    expect(apiErrorEnvelopeSchema.parse(await resOmitted.json()).error.code).toBe(
      "EXPORT_CONFIG_MISSING",
    );

    // 2. ENVIRONMENT="preview" sin secreto -> 500
    const hPreview = createFinanceHarness({
      signingSecretOverride: null,
      envOverride: { ENVIRONMENT: "preview" },
    });
    const orgPreview = hPreview.seedOrg("fail-closed-preview", "Fail Closed Preview");
    const finPreview = await hPreview.createSession({
      email: "fin@preview.mx",
      orgId: orgPreview,
      role: "finance",
    });
    const resPreview = await hPreview.request(`/api/v1/studio/orgs/${orgPreview}/exports`, {
      method: "POST",
      cookie: finPreview.cookie,
      body: { kind: "orders_csv" },
    });
    expect(resPreview.status).toBe(500);
    expect(apiErrorEnvelopeSchema.parse(await resPreview.json()).error.code).toBe(
      "EXPORT_CONFIG_MISSING",
    );

    // 3. Secreto demasiado corto (< 32 bytes) -> 500
    const hShort = createFinanceHarness({
      signingSecretOverride: "short-16-byte-key",
      envOverride: { ENVIRONMENT: "production" },
    });
    const orgShort = hShort.seedOrg("fail-closed-short", "Fail Closed Short");
    const finShort = await hShort.createSession({
      email: "fin@short.mx",
      orgId: orgShort,
      role: "finance",
    });
    const resShort = await hShort.request(`/api/v1/studio/orgs/${orgShort}/exports`, {
      method: "POST",
      cookie: finShort.cookie,
      body: { kind: "orders_csv" },
    });
    expect(resShort.status).toBe(500);
    expect(apiErrorEnvelopeSchema.parse(await resShort.json()).error.code).toBe(
      "EXPORT_CONFIG_MISSING",
    );
  });

  it("AUD2-08 & AUD2-02: fails closed (503 REFUND_WORKFLOW_UNAVAILABLE) in non-dev without WORKFLOWS_SVC without mutating order/nonces, uses deterministic refund-${orderId} key, and revokes descendant tickets added via addTicketToOrder", async () => {
    // 1. Production without workflowDispatcher or WORKFLOWS_SVC -> 503 REFUND_WORKFLOW_UNAVAILABLE, order stays paid, 0 nonces revoked
    const hFailClosed = createFinanceHarness({
      omitWorkflowDispatcher: true,
      envOverride: { ENVIRONMENT: "production" },
    });
    const orgFc = hFailClosed.seedOrg("prod-no-wf", "Prod No Workflow");
    const eventFc = generateUuidV7();
    hFailClosed.financeStore.seedEvent({
      id: eventFc,
      organizationId: orgFc,
      title: "Show Sin Workflow",
      status: "published",
      cancelledAtIso: null,
    });
    const { orderId: fcOrderId, tickets: fcTickets } = hFailClosed.seedPaidOrder({
      orgId: orgFc,
      eventId: eventFc,
      orderCode: "EV-NOWF-01",
      paidAmountCents: 150_000,
    });
    const ownerFc = await hFailClosed.createSession({
      email: "owner@nowf.mx",
      orgId: orgFc,
      role: "owner",
      stepUpVerified: true,
    });

    const failClosedRes = await hFailClosed.request(
      `/api/v1/studio/orgs/${orgFc}/orders/${fcOrderId}/refund`,
      {
        method: "POST",
        cookie: ownerFc.cookie,
        idempotencyKey: "refund-prod-no-wf-001",
        body: { amountCents: 150_000, reason: "refund" },
      },
    );
    expect(failClosedRes.status).toBe(503);
    expect(apiErrorEnvelopeSchema.parse(await failClosedRes.json()).error.code).toBe(
      "REFUND_WORKFLOW_UNAVAILABLE",
    );
    expect(hFailClosed.financeStore.getOrderForOrg(orgFc, fcOrderId)?.status).toBe("paid");
    expect(hFailClosed.financeStore.isNonceRevoked(eventFc, fcTickets[0]!.qrNonceB64Url)).toBe(
      false,
    );

    // 2. Deterministic idempotencyKey `refund-${orderId}` + descendant ticket T2 added via addTicketToOrder is also revoked
    const hOk = createFinanceHarness({
      envOverride: { ENVIRONMENT: "production" },
    });
    const orgOk = hOk.seedOrg("prod-det-key", "Prod Det Key");
    const eventOk = generateUuidV7();
    hOk.financeStore.seedEvent({
      id: eventOk,
      organizationId: orgOk,
      title: "Show Con Transfer",
      status: "published",
      cancelledAtIso: null,
    });
    const { orderId: okOrderId } = hOk.seedPaidOrder({
      orgId: orgOk,
      eventId: eventOk,
      orderCode: "EV-DETKEY-01",
      paidAmountCents: 120_000,
    });
    const descendantNonce = encodeBase64Url(generateQrNonce());
    const descendantTicketId = generateUuidV7();
    expect(
      hOk.financeStore.addTicketToOrder(okOrderId, {
        ticketId: descendantTicketId,
        orderId: okOrderId,
        eventId: eventOk,
        organizationId: orgOk,
        qrNonceB64Url: descendantNonce,
        status: "valid",
      }),
    ).toBe(true);

    const ownerOk = await hOk.createSession({
      email: "owner@detkey.mx",
      orgId: orgOk,
      role: "owner",
      stepUpVerified: true,
    });
    const refundRes = await hOk.request(
      `/api/v1/studio/orgs/${orgOk}/orders/${okOrderId}/refund`,
      {
        method: "POST",
        cookie: ownerOk.cookie,
        idempotencyKey: "client-random-http-idem-key-9999",
        body: { amountCents: 120_000, reason: "refund" },
      },
    );
    expect(refundRes.status).toBe(200);
    expect(hOk.dispatchedCalls).toHaveLength(1);
    expect(hOk.dispatchedCalls[0]!.idempotencyKey).toBe(`refund-${okOrderId}`);
    expect(hOk.financeStore.isNonceRevoked(eventOk, descendantNonce)).toBe(true);

    // 3. Finding #1 Ratchet: env.WORKFLOWS_SVC.triggerRefundAndRevoke receives exact RefundRevokeParams
    //    `tickets: [{ ticketId, qrNonceB64Url }]` (matching validateRefundParams in workflows-worker)
    const wfBindingPayloads: Array<Record<string, unknown>> = [];
    const hWfBinding = createFinanceHarness({
      omitWorkflowDispatcher: true,
      envOverride: {
        ENVIRONMENT: "production",
        WORKFLOWS_SVC: createMockServiceFetcher({
          async triggerRefundAndRevoke(payload: Record<string, unknown>) {
            wfBindingPayloads.push(payload);
            return { workflowId: `refund-${String(payload["orderId"])}` };
          },
        }),
      },
    });
    const orgWf = hWfBinding.seedOrg("prod-wf-contract", "Prod WF Contract");
    const eventWf = generateUuidV7();
    hWfBinding.financeStore.seedEvent({
      id: eventWf,
      organizationId: orgWf,
      title: "Show WF Contract",
      status: "published",
      cancelledAtIso: null,
    });
    const { orderId: wfOrderId, tickets: wfTickets } = hWfBinding.seedPaidOrder({
      orgId: orgWf,
      eventId: eventWf,
      orderCode: "EV-WFCT-01",
      paidAmountCents: 90_000,
    });
    const ownerWf = await hWfBinding.createSession({
      email: "owner@wfcontract.mx",
      orgId: orgWf,
      role: "owner",
      stepUpVerified: true,
    });
    const wfRes = await hWfBinding.request(
      `/api/v1/studio/orgs/${orgWf}/orders/${wfOrderId}/refund`,
      {
        method: "POST",
        cookie: ownerWf.cookie,
        idempotencyKey: "refund-wf-contract-001",
        body: { amountCents: 90_000, reason: "refund" },
      },
    );
    expect(wfRes.status).toBe(200);
    expect(wfBindingPayloads).toHaveLength(1);
    expect(wfBindingPayloads[0]?.["tickets"]).toEqual(
      wfTickets.map((t) => ({ ticketId: t.ticketId, qrNonceB64Url: t.qrNonceB64Url })),
    );
    expect(wfBindingPayloads[0]?.["revokedNonces"]).toBeUndefined();
  });
});
