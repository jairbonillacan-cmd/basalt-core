/**
 * Suite E2E cross-slice y regresiones de seguridad (`apps/api-core/src/integration-e2e.test.ts`).
 * Ejecuta sobre `workerd` (`vitest-pool-workers`) directamente contra `app.fetch` de `createApiCoreApp()`.
 *
 * Verifica:
 * 1. Flujo completo cross-slice E2E:
 *    POST /api/v1/holds (action="hold_create" + rpCode + 2x1) -> POST /api/v1/checkout/sessions (Stripe)
 *    -> POST /api/webhooks/stripe (HMAC real -> onOrderPaid -> markHoldSold + registro en studio-events,
 *       studio-finance, staff, rps y WORKFLOWS_SVC)
 *    -> DELETE /api/v1/holds/:holdId tras conversión rechazado con 409 HOLD_ALREADY_CONVERTED
 *    -> POST /api/v1/studio/orgs/:orgId/orders/:orderId/refund (owner + Step-Up + CSRF)
 *    -> GET /api/v1/staff/events/:eventId/manifest & POST /api/v1/staff/events/:eventId/scans/sync -> REVOKED_TICKET
 * 2. Hardening P0/P1/P2:
 *    - POST /api/v1/catalog/cache/purge sin auth -> 401 AUTH_REQUIRED, secreto inválido -> 403
 *    - ENVIRONMENT omitido / "staging" fail-closed (CORS localhost bloqueado, BETTER_AUTH_SECRET requerido, MP webhook 503 sin MP_ACCESS_TOKEN)
 *    - Stripe webhook application_fee_amount: null -> 422 AMOUNT_MISMATCH; partial charge.refunded no revoca
 *    - OTP verification concurrente (`Promise.all`) bloquea intentos > 5 (anti-TOCTOU)
 *    - Org suspended no puede revivirse en carrera KYC/OAuth (anti-lost-update TOCTOU)
 *    - Cross-org RP hijacking rechazado con 403 RBAC_FORBIDDEN
 *    - Turnstile replay store compartido + liberación de fallos (`success: false`) anti-eviction DoS
 *    - Orgs creadas visibles en `/orgs/:slug/public` y `/og/org/:slug`, eventos Studio publicados visibles en catalog/holds, cancelación bloquea holds
 *    - `toDbOrgRole("staff_door") === null`, `X-Request-Id` con 36 guiones saneado a UUIDv7, Guest SPEI auto-customer, Staff mid-batch `SCAN_ID_COLLISION` sin mutaciones parciales.
 */

import {
  apiErrorEnvelopeSchema,
  decodeBase64UrlStrict,
  encodeBase64Url,
  generateEventSigningKeyPair,
  generateUuidV7,
  isValidUuid,
  signTicketQr,
  verifyTicketQr,
} from "@eventos/ticketing-domain";
import { describe, expect, it, vi } from "vitest";
import { SESSION_COOKIE_NAME, issueSignedSession } from "./auth";
import { createApiCoreApp } from "./index";
import { TEST_UNBOUND_FETCHER, createMockServiceFetcher } from "./test-env-helpers";
import { toDbOrgRole } from "./middleware/rbac";
import {
  InMemoryTurnstileReplayStore,
  verifyTurnstileAssertion,
} from "./middleware/turnstile";
import {
  createOrgsOnboardingRoutes,
  createOnboardingStore,
  type KycVerifierAdapter,
} from "./routes/v1/orgs-onboarding";
import { createAuthService } from "./auth";
import { Hono } from "hono";
import type { AuthAppEnv } from "./auth";

const SOLARIS_ORG_ID = "019b04a2-8c1e-7a21-b410-9f4a20260011";
const SOLARIS_EVENT_ID = "019b04a2-8c1e-7a21-b410-9f4a20260101";
const SOLARIS_FASE2_RELEASE_ID = "019b04a2-8c1e-7a21-b410-9f4a20261102";
const ROMA_ORG_ID = "019b04a2-8c1e-7a21-b410-9f4a20260014";
const ROMA_EVENT_ID = "019b04a2-8c1e-7a21-b410-9f4a20260104";
const ROMA_EVENT_SLUG = "noche-de-vinilo-club-tokio";

const TEST_AUTH_SECRET = "e2e-test-only-better-auth-secret-32bytes-min";
const TEST_STRIPE_KEY = "sk_test_e2e_platform_secret_fixture_0001";
const TEST_STRIPE_WH_SECRET = "whsec_test_e2e_stripe_hmac_secret_0001";
const TEST_MP_WH_SECRET = "mp_whsec_test_e2e_hmac_secret_0001";
const TEST_STAFF_SECRET = "e2e-test-only-staff-door-hmac-secret-32b";
const TEST_TURNSTILE_SECRET = "e2e-test-only-turnstile-secret-fixture-01";
const TEST_EXPORT_SECRET = "e2e-test-only-export-signing-secret-32b!";
const STUDIO_ORIGIN = "https://studio.eventos.now";

interface TestWorkflowsBinding extends Fetcher {
  triggerOrderFulfillment?: (
    payload: Record<string, unknown>,
  ) => Promise<{ readonly workflowId: string }>;
  triggerRefundAndRevoke?: (
    payload: Record<string, unknown>,
  ) => Promise<{ readonly workflowId: string }>;
}

interface TestRuntimeEnv extends Env {
  readonly BETTER_AUTH_SECRET?: string | undefined;
  readonly STRIPE_SECRET_KEY?: string | undefined;
  readonly STRIPE_WEBHOOK_SECRET?: string | undefined;
  readonly MP_WEBHOOK_SECRET?: string | undefined;
  readonly MP_ACCESS_TOKEN?: string | undefined;
  readonly STAFF_TOKEN_SECRET?: string | undefined;
  readonly TURNSTILE_SECRET?: string | undefined;
  readonly EXPORT_SIGNING_SECRET?: string | undefined;
  readonly CACHE_PURGE_SECRET?: string | undefined;
  readonly ED25519_SIGNING_PRIVATE_KEY_B64URL?: string | undefined;
  readonly WORKFLOWS_SVC: TestWorkflowsBinding;
  readonly REALTIME: Fetcher;
}

let cachedTestEd25519Promise: Promise<{
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
  readonly privateKeyPkcs8B64Url: string;
  readonly publicKeySpkiB64Url: string;
}> | null = null;

async function getTestEd25519KeyMaterial() {
  if (!cachedTestEd25519Promise) {
    cachedTestEd25519Promise = (async () => {
      const kp = await generateEventSigningKeyPair();
      const pkcs8Buf = await crypto.subtle.exportKey("pkcs8", kp.privateKey);
      const spkiBuf = await crypto.subtle.exportKey("spki", kp.publicKey);
      return {
        privateKey: kp.privateKey,
        publicKey: kp.publicKey,
        privateKeyPkcs8B64Url: encodeBase64Url(new Uint8Array(pkcs8Buf)),
        publicKeySpkiB64Url: encodeBase64Url(new Uint8Array(spkiBuf)),
      };
    })();
  }
  return cachedTestEd25519Promise;
}

function makeProdEnv(overrides?: Partial<TestRuntimeEnv>): TestRuntimeEnv {
  return {
    ENVIRONMENT: "production" as Env["ENVIRONMENT"],
    BETTER_AUTH_URL: "https://api.eventos.now" as Env["BETTER_AUTH_URL"],
    TURNSTILE_ALLOWED_HOSTNAMES: "eventos.now,studio.eventos.now",
    EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
    WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
    REALTIME: TEST_UNBOUND_FETCHER,
    BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
    STRIPE_SECRET_KEY: TEST_STRIPE_KEY,
    STRIPE_WEBHOOK_SECRET: TEST_STRIPE_WH_SECRET,
    MP_WEBHOOK_SECRET: TEST_MP_WH_SECRET,
    STAFF_TOKEN_SECRET: TEST_STAFF_SECRET,
    TURNSTILE_SECRET: TEST_TURNSTILE_SECRET,
    EXPORT_SIGNING_SECRET: TEST_EXPORT_SECRET,
    ...overrides,
  };
}

async function computeHmacHex(secret: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function signStripeWebhook(secret: string, tsSec: number, rawBody: string): Promise<string> {
  const mac = await computeHmacHex(secret, `${tsSec}.${rawBody}`);
  return `t=${tsSec},v1=${mac}`;
}

async function signMpWebhook(input: {
  readonly secret: string;
  readonly dataId: string;
  readonly requestId: string;
  readonly tsSec: number;
}): Promise<string> {
  const manifest = `id:${input.dataId};request-id:${input.requestId};ts:${input.tsSec};`;
  const mac = await computeHmacHex(input.secret, manifest);
  return `ts=${input.tsSec},v1=${mac}`;
}

async function issueOwnerCookie(
  bundle: ReturnType<typeof createApiCoreApp>,
  env: TestRuntimeEnv,
  orgId: string,
  email: string,
): Promise<{ readonly userId: string; readonly cookie: string }> {
  const nowIso = new Date().toISOString();
  const userId = generateUuidV7();
  const user = bundle.authService.store.createUser({
    id: userId,
    email,
    emailVerified: true,
    phoneE164: null,
    phoneVerified: false,
    fullName: "Owner E2E",
    avatarUrl: null,
    isShadowGuest: false,
    locale: "es-MX",
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  bundle.authService.store.upsertMembership({
    id: generateUuidV7(),
    organizationId: orgId,
    userId: user.id,
    role: "owner",
    createdAt: nowIso,
  });
  const cfg = bundle.authService.resolveSessionConfig(env)!;
  const issued = await issueSignedSession({
    store: bundle.authService.store,
    config: cfg,
    user,
    authMethod: "passkey",
    emailVerifiedAtAuth: true,
    stepUpVerified: true,
  });
  return { userId: user.id, cookie: `${SESSION_COOKIE_NAME}=${issued.rawToken}` };
}

async function issueVerifiedBuyerCookie(
  bundle: ReturnType<typeof createApiCoreApp>,
  env: TestRuntimeEnv,
  email: string,
  fullName: string,
): Promise<{ readonly userId: string; readonly cookie: string }> {
  const nowIso = new Date().toISOString();
  const userId = generateUuidV7();
  const user = bundle.authService.store.createUser({
    id: userId,
    email,
    emailVerified: true,
    phoneE164: null,
    phoneVerified: false,
    fullName,
    avatarUrl: null,
    isShadowGuest: false,
    locale: "es-MX",
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const cfg = bundle.authService.resolveSessionConfig(env)!;
  const issued = await issueSignedSession({
    store: bundle.authService.store,
    config: cfg,
    user,
    authMethod: "email_otp",
    emailVerifiedAtAuth: true,
    stepUpVerified: true,
  });
  return { userId: user.id, cookie: `${SESSION_COOKIE_NAME}=${issued.rawToken}` };
}

describe("apps/api-core - E2E Cross-Slice Integration & Security Regressions (workerd)", () => {
  it("runs complete E2E flow via app.fetch: holds -> checkout -> Stripe webhook -> markHoldSold/studio/staff/rps/workflows -> DELETE 409 -> refund -> staff manifest & scans/sync REVOKED_TICKET", async () => {
    const bundle = createApiCoreApp();
    const signingKeys = await getTestEd25519KeyMaterial();
    const fulfilledPayloads: Array<Record<string, unknown>> = [];
    const refundWorkflowPayloads: Array<Record<string, unknown>> = [];
    const env = makeProdEnv({
      ED25519_SIGNING_PRIVATE_KEY_B64URL: signingKeys.privateKeyPkcs8B64Url,
      WORKFLOWS_SVC: createMockServiceFetcher({
        async triggerOrderFulfillment(payload: Record<string, unknown>) {
          fulfilledPayloads.push(payload);
          return { workflowId: `fulfill-${String(payload.orderId)}` };
        },
        async triggerRefundAndRevoke(payload: Record<string, unknown>) {
          refundWorkflowPayloads.push(payload);
          return { workflowId: `refund-${String(payload.orderId)}` };
        },
      }),
    });

    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("challenges.cloudflare.com/turnstile/v0/siteverify")) {
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        const params = new URLSearchParams(bodyStr);
        const token = params.get("response") ?? "";
        const action = token.includes("checkout") ? "checkout_submit" : "hold_create";
        return Response.json({
          success: true,
          action,
          hostname: "eventos.now",
        });
      }
      if (url.includes("api.stripe.com/v1/payment_intents")) {
        const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        return Response.json(
          {
            id: "pi_e2e_solaris_0001",
            client_secret: "pi_e2e_solaris_0001_secret_xyz",
            status: "requires_payment_method",
            amount: Number(params.get("amount")),
            currency: params.get("currency") ?? "mxn",
          },
          { status: 200 },
        );
      }
      return new Response("unexpected fetch", { status: 500 });
    });

    try {
      // 1. POST /api/v1/holds (action="hold_create", rpCode="valeria-qro", 2 boletos Fase 2 con 2x1)
      const holdRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/holds", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "e2e_hold_idem_0001",
            "X-Turnstile-Token": "cf_turnstile_hold_e2e_token_0001",
            "X-Session-Id": "sess_e2e_buyer_0001",
          },
          body: JSON.stringify({
            eventId: SOLARIS_EVENT_ID,
            items: [{ releaseId: SOLARIS_FASE2_RELEASE_ID, qty: 2 }],
            rpCode: "valeria-qro",
            method: "card",
          }),
        }),
        env,
      );
      expect(holdRes.status).toBe(201);
      const holdBody = (await holdRes.json()) as {
        holdId: string;
        holdToken: string;
        sessionId: string;
        rpCode?: string;
        breakdown: { card: { buyerTotalCents: number; applicationFeeCents: number } };
      };
      expect(holdBody.rpCode).toBe("valeria-qro");
      expect(holdBody.breakdown.card.buyerTotalCents).toBeGreaterThan(0);

      // 2. POST /api/v1/checkout/sessions usando el hold recién creado (cross-slice holds <-> checkout!)
      const checkoutRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "e2e_checkout_idem_0001",
            "X-Hold-Token": holdBody.holdToken,
            "X-Session-Id": holdBody.sessionId,
            "X-Turnstile-Token": "cf_turnstile_checkout_e2e_token_0002",
          },
          body: JSON.stringify({
            holdId: holdBody.holdId,
            paymentMethod: "card",
            buyerEmail: "lucia.e2e@example.com",
            buyerName: "Lucía E2E",
            expectedTotalCents: holdBody.breakdown.card.buyerTotalCents,
          }),
        }),
        env,
      );
      expect(checkoutRes.status).toBe(201);
      const checkoutBody = (await checkoutRes.json()) as {
        orderId: string;
        orderCode: string;
        rpCode: string | null;
        providerPaymentId: string;
        breakdown: { buyerTotalCents: number; applicationFeeCents: number };
      };
      // rpCode heredado del hold aunque no se repitió en checkout
      expect(checkoutBody.rpCode).toBe("valeria-qro");
      expect(checkoutBody.providerPaymentId).toBe("pi_e2e_solaris_0001");

      // 3. DELETE /api/v1/holds/:holdId tras conversión -> 409 HOLD_ALREADY_CONVERTED (cero liberación de stock!)
      const deleteConvertedRes = await bundle.app.fetch(
        new Request(`https://api.eventos.now/api/v1/holds/${holdBody.holdId}`, {
          method: "DELETE",
          headers: {
            "X-Hold-Token": holdBody.holdToken,
            "X-Session-Id": holdBody.sessionId,
          },
        }),
        env,
      );
      expect(deleteConvertedRes.status).toBe(409);
      expect(apiErrorEnvelopeSchema.parse(await deleteConvertedRes.json()).error.code).toBe(
        "HOLD_ALREADY_CONVERTED",
      );

      // 4. Stripe webhook con application_fee_amount: null -> 422 AMOUNT_MISMATCH (no marca paid!)
      const nowSec = Math.floor(Date.now() / 1000);
      const badFeeRaw = JSON.stringify({
        id: "evt_e2e_bad_fee_0001",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_e2e_solaris_0001",
            amount_received: checkoutBody.breakdown.buyerTotalCents,
            application_fee_amount: null,
            currency: "mxn",
            metadata: { order_id: checkoutBody.orderId },
          },
        },
      });
      const badFeeRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": await signStripeWebhook(TEST_STRIPE_WH_SECRET, nowSec, badFeeRaw),
          },
          body: badFeeRaw,
        }),
        env,
      );
      expect(badFeeRes.status).toBe(422);
      expect(apiErrorEnvelopeSchema.parse(await badFeeRes.json()).error.code).toBe(
        "AMOUNT_MISMATCH",
      );

      // 5. Stripe webhook válido (HMAC real + monto + application_fee_amount exacto)
      const rpBefore = bundle.rpsStore.getRpByCode("valeria-qro")!;
      const validStripeRaw = JSON.stringify({
        id: "evt_e2e_paid_0001",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_e2e_solaris_0001",
            amount_received: checkoutBody.breakdown.buyerTotalCents,
            application_fee_amount: checkoutBody.breakdown.applicationFeeCents,
            currency: "mxn",
            metadata: { order_id: checkoutBody.orderId },
          },
        },
      });
      const paidRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": await signStripeWebhook(
              TEST_STRIPE_WH_SECRET,
              nowSec,
              validStripeRaw,
            ),
          },
          body: validStripeRaw,
        }),
        env,
      );
      expect(paidRes.status).toBe(200);

      // Verificar propagación cross-slice tras pago:
      // (a) WORKFLOWS_SVC.triggerOrderFulfillment disparado con contrato exacto OrderFulfillmentParams
      expect(fulfilledPayloads).toHaveLength(1);
      expect(fulfilledPayloads[0]?.orderId).toBe(checkoutBody.orderId);
      expect(fulfilledPayloads[0]?.provider).toBe("stripe_connect");
      expect(fulfilledPayloads[0]?.currency).toBe("MXN");
      expect(fulfilledPayloads[0]?.totalCents).toBe(checkoutBody.breakdown.buyerTotalCents);
      expect(Array.isArray(fulfilledPayloads[0]?.items)).toBe(true);
      const wfItems = fulfilledPayloads[0]?.items as Array<{
        releaseId: string;
        tierName: string;
        qty: number;
        unitPriceCents: number;
      }>;
      expect(wfItems).toHaveLength(1);
      expect(wfItems[0]?.releaseId).toBe(SOLARIS_FASE2_RELEASE_ID);
      expect(wfItems[0]?.qty).toBe(2);

      // (b) RP attribution registrada
      const rpAfter = bundle.rpsStore.getRpByCode("valeria-qro")!;
      expect(rpAfter.attributedOrders).toBe(rpBefore.attributedOrders + 1);
      expect(rpAfter.attributedCommissionCents).toBeGreaterThan(rpBefore.attributedCommissionCents);

      // (c) Orden visible en Studio Events (`/orders`) y en Studio Finance
      const owner = await issueOwnerCookie(bundle, env, SOLARIS_ORG_ID, "owner-e2e@solaris.mx");
      const studioOrdersRes = await bundle.app.fetch(
        new Request(
          `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/orders?eventId=${SOLARIS_EVENT_ID}`,
          { headers: { Cookie: owner.cookie } },
        ),
        env,
      );
      expect(studioOrdersRes.status).toBe(200);
      const studioOrdersBody = (await studioOrdersRes.json()) as {
        orders: Array<{ id: string; status: string; rpCode: string | null }>;
      };
      expect(
        studioOrdersBody.orders.some(
          (o) => o.id === checkoutBody.orderId && o.status === "paid" && o.rpCode === "valeria-qro",
        ),
      ).toBe(true);

      // (d) Boletos emitidos registrados en Staff Store y visibles en `/manifest`
      const issuedTickets = bundle.studioFinanceStore.listTicketsByOrder(checkoutBody.orderId);
      expect(issuedTickets).toHaveLength(2);
      const firstTicket = issuedTickets[0]!;
      // AUD1-05 / AUD2-03: Verificar cero split-brain entre allocatedTickets del workflow y staffStore/studioFinanceStore
      const wfAllocated = fulfilledPayloads[0]?.allocatedTickets as Array<{
        ticketId: string;
        qrNonceB64Url: string;
      }>;
      expect(wfAllocated).toHaveLength(2);
      expect(wfAllocated.map((t) => `${t.ticketId}:${t.qrNonceB64Url}`).sort()).toEqual(
        issuedTickets.map((t) => `${t.ticketId}:${t.qrNonceB64Url}`).sort(),
      );

      await bundle.staffStore.registerEventCode({
        eventId: SOLARIS_EVENT_ID,
        organizationId: SOLARIS_ORG_ID,
        plainCode: "SOLARIS-E2E-DOOR",
        label: "Puerta Principal E2E",
        validFromMs: Date.now() - 60_000,
        validUntilMs: Date.now() + 3_600_000,
      });

      const staffAuthRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/staff/auth/event-code", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.25",
            "X-Staff-Device-Id": "device-e2e-gate-01",
          },
          body: JSON.stringify({
            eventId: SOLARIS_EVENT_ID,
            eventCode: "SOLARIS-E2E-DOOR",
            gateName: "Puerta E2E",
          }),
        }),
        env,
      );
      expect(staffAuthRes.status).toBe(200);
      const staffAuthBody = (await staffAuthRes.json()) as { token: string };

      // 6. POST /api/v1/studio/orgs/:orgId/orders/:orderId/refund -> revoca QR inmediatamente en staffStore
      const refundRes = await bundle.app.fetch(
        new Request(
          `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/orders/${checkoutBody.orderId}/refund`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Cookie: owner.cookie,
              Origin: STUDIO_ORIGIN,
              "Idempotency-Key": "e2e_refund_idem_0001",
            },
            body: JSON.stringify({
              reason: "refund",
              note: "Solicitud del comprador E2E",
            }),
          },
        ),
        env,
      );
      expect(refundRes.status).toBe(200);
      const refundBody = (await refundRes.json()) as {
        status: string;
        revokedNoncesCount: number;
      };
      expect(refundBody.status).toBe("refunded");
      expect(refundBody.revokedNoncesCount).toBe(2);
      expect(refundWorkflowPayloads).toHaveLength(1);
      expect(refundWorkflowPayloads[0]?.idempotencyKey).toBe(`refund-${checkoutBody.orderId}`);

      // 7. GET /api/v1/staff/events/:eventId/manifest (con prefijo `bearer ` minúscula) contiene los qrNonces revocados
      const manifestRes = await bundle.app.fetch(
        new Request(
          `https://api.eventos.now/api/v1/staff/events/${SOLARIS_EVENT_ID}/manifest`,
          {
            headers: {
              Authorization: `bearer ${staffAuthBody.token}`,
              "X-Staff-Device-Id": "device-e2e-gate-01",
            },
          },
        ),
        env,
      );
      expect(manifestRes.status).toBe(200);
      const manifestBody = (await manifestRes.json()) as {
        revokedNonces: Array<{ qrNonce: string; reason: string }>;
      };
      expect(
        manifestBody.revokedNonces.some((r) => r.qrNonce === firstTicket.qrNonceB64Url),
      ).toBe(true);

      // 8. POST /api/v1/staff/events/:eventId/scans/sync rechaza inmediatamente con REVOKED_TICKET
      const firstTicketManaged = bundle.waitlistResaleStore.getTicketById(firstTicket.ticketId);
      expect(firstTicketManaged?.qrPayload).toBeTruthy();
      const syncRes = await bundle.app.fetch(
        new Request(
          `https://api.eventos.now/api/v1/staff/events/${SOLARIS_EVENT_ID}/scans/sync`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${staffAuthBody.token}`,
              "X-Staff-Device-Id": "device-e2e-gate-01",
            },
            body: JSON.stringify({
              scans: [
                {
                  scanId: generateUuidV7(),
                  ticketId: firstTicket.ticketId,
                  qrNonce: firstTicket.qrNonceB64Url,
                  qrPayload: firstTicketManaged!.qrPayload,
                  scannedAtMs: Date.now(),
                  gateName: "Puerta E2E",
                  offlineMode: true,
                },
              ],
            }),
          },
        ),
        env,
      );
      expect(syncRes.status).toBe(200);
      const syncBody = (await syncRes.json()) as {
        results: Array<{ ticketId: string; status: string }>;
      };
      expect(syncBody.results[0]?.status).toBe("REVOKED_TICKET");
    } finally {
      fetchSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it("enforces fail-closed security on unauthenticated purge, missing/staging ENVIRONMENT, X-Request-Id sanitization, and toDbOrgRole('staff_door')", async () => {
    const bundle = createApiCoreApp();
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    try {
      // 1. toDbOrgRole("staff_door") === null (cero escalación a gate_supervisor)
      expect(toDbOrgRole("staff_door")).toBeNull();

      // 2. X-Request-Id con 36 guiones debe ser rechazado y reemplazado por UUIDv7 válido
      const badReqIdRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/health", {
          headers: { "X-Request-Id": "------------------------------------" },
        }),
        makeProdEnv(),
      );
      expect(badReqIdRes.status).toBe(200);
      const effectiveReqId = badReqIdRes.headers.get("X-Request-Id") ?? "";
      expect(effectiveReqId).not.toBe("------------------------------------");
      expect(isValidUuid(effectiveReqId)).toBe(true);

      // 3. POST /api/v1/catalog/cache/purge sin auth -> 401; secreto incorrecto -> 403
      const unauthPurge = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/catalog/cache/purge", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tags: ["city:cdmx"] }),
        }),
        makeProdEnv({ CACHE_PURGE_SECRET: "real-purge-secret-32bytes-minimum" }),
      );
      expect(unauthPurge.status).toBe(401);

      const badSecretPurge = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/catalog/cache/purge", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Purge-Secret": "wrong-secret-value-000000000000",
          },
          body: JSON.stringify({ tags: ["city:cdmx"] }),
        }),
        makeProdEnv({ CACHE_PURGE_SECRET: "real-purge-secret-32bytes-minimum" }),
      );
      expect(badSecretPurge.status).toBe(403);

      // 4. ENVIRONMENT omitido o "staging" -> fail-closed:
      // (a) CORS localhost rechazado
      const stagingEnv: TestRuntimeEnv = {
        ENVIRONMENT: "staging" as Env["ENVIRONMENT"],
        BETTER_AUTH_URL: "https://staging-api.eventos.now" as Env["BETTER_AUTH_URL"],
        TURNSTILE_ALLOWED_HOSTNAMES: "eventos.now,localhost" as Env["TURNSTILE_ALLOWED_HOSTNAMES"],
        EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
        WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
        REALTIME: TEST_UNBOUND_FETCHER,
        MP_WEBHOOK_SECRET: TEST_MP_WH_SECRET,
      };
      const stagingCors = await bundle.app.fetch(
        new Request("https://api.eventos.now/health", {
          headers: { Origin: "http://localhost:3000" },
        }),
        stagingEnv,
      );
      expect(stagingCors.headers.get("Access-Control-Allow-Origin")).toBeNull();

      // (b) Sin BETTER_AUTH_SECRET en staging o sin ENVIRONMENT -> 500 AUTH_CONFIG_INVALID (no secreto efímero)
      const missingEnvObj: TestRuntimeEnv = {
        ENVIRONMENT: "" as Env["ENVIRONMENT"],
        BETTER_AUTH_URL: "https://api.eventos.now" as Env["BETTER_AUTH_URL"],
        TURNSTILE_ALLOWED_HOSTNAMES: "eventos.now" as Env["TURNSTILE_ALLOWED_HOSTNAMES"],
        EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
        WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
        REALTIME: TEST_UNBOUND_FETCHER,
      };
      const noSecretOtp = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/auth/otp/request", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
          },
          body: JSON.stringify({ email: "user@example.com", turnstileToken: "tok_1234567890" }),
        }),
        missingEnvObj,
      );
      expect(noSecretOtp.status).toBe(500);
      expect(apiErrorEnvelopeSchema.parse(await noSecretOtp.json()).error.code).toBe(
        "AUTH_CONFIG_INVALID",
      );

      // (c) Mercado Pago webhook en staging sin MP_ACCESS_TOKEN -> 503 GATEWAY_UNAVAILABLE (no confía en JSON body)
      const nowSec = Math.floor(Date.now() / 1000);
      const mpRaw = JSON.stringify({
        id: "mp_evt_staging_01",
        type: "payment",
        action: "payment.updated",
        data: {
          id: "999888777",
          status: "approved",
          transaction_amount: "950.00",
          currency_id: "MXN",
        },
      });
      const mpSig = await signMpWebhook({
        secret: TEST_MP_WH_SECRET,
        dataId: "999888777",
        requestId: "req-staging-mp-01",
        tsSec: nowSec,
      });
      const mpStagingRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/webhooks/mercadopago", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature": mpSig,
            "x-request-id": "req-staging-mp-01",
          },
          body: mpRaw,
        }),
        stagingEnv,
      );
      expect(mpStagingRes.status).toBe(503);
      expect(apiErrorEnvelopeSchema.parse(await mpStagingRes.json()).error.code).toBe(
        "GATEWAY_UNAVAILABLE",
      );
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("blocks concurrent OTP TOCTOU brute-force, prevents org suspended revival, blocks cross-org RP hijacking (403), and releases failed Turnstile tokens anti-eviction", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    try {
      // 1. OTP concurrent TOCTOU (`Promise.all` de 8 intentos: 5 erróneos + 3 incluyendo el código real en posición 6+)
      let deliveredOtp = "";
      const otpAuth = createAuthService({
        authSecretOverride: TEST_AUTH_SECRET,
        environmentOverride: "production",
        turnstileSecretOverride: TEST_TURNSTILE_SECRET,
        turnstileVerifier: {
          async verify() {
            return { ok: true, hostname: "eventos.now", action: "auth_otp" };
          },
        },
        otpDelivery: {
          async sendEmailOtp(payload) {
            deliveredOtp = payload.code;
          },
        },
      });
      const otpApp = new Hono<AuthAppEnv>();
      otpApp.use("*", async (c, next) => {
        c.set("requestId", generateUuidV7());
        await next();
      });
      const { createAuthRoutes } = await import("./auth");
      otpApp.route("/api/v1/auth", createAuthRoutes(otpAuth));

      const reqOtp = await otpApp.request("https://api.eventos.now/api/v1/auth/otp/request", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          "CF-Connecting-IP": "198.51.100.77",
        },
        body: JSON.stringify({
          email: "toctou-otp@example.com",
          turnstileToken: "valid_turnstile_token_0001",
        }),
      });
      expect(reqOtp.status).toBe(200);
      expect(deliveredOtp).toMatch(/^\d{6}$/);

      const wrongCode = deliveredOtp === "000000" ? "111111" : "000000";
      const burstCodes = [
        wrongCode,
        wrongCode,
        wrongCode,
        wrongCode,
        wrongCode,
        deliveredOtp,
        deliveredOtp,
        deliveredOtp,
      ];
      const burstResults = await Promise.all(
        burstCodes.map((code) =>
          otpApp.request("https://api.eventos.now/api/v1/auth/otp/verify", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: STUDIO_ORIGIN,
              "CF-Connecting-IP": "198.51.100.77",
            },
            body: JSON.stringify({ email: "toctou-otp@example.com", code }),
          }),
        ),
      );
      // Como los primeros 5 slots los consumen códigos erróneos antes de cualquier await, ninguno de los 3 códigos correctos debe triunfar!
      expect(burstResults.filter((r) => r.status === 200)).toHaveLength(0);
      expect(burstResults.some((r) => r.status === 429)).toBe(true);

      // 2. Org suspended revival race: si una org pasa a `suspended` durante el await de KYC, el callback rechaza 403 y jamás revive la org
      const onboardingStore = createOnboardingStore();
      const orgAuth = createAuthService({
        authSecretOverride: TEST_AUTH_SECRET,
        environmentOverride: "production",
      });
      const nowIso = new Date().toISOString();
      const ownerUser = orgAuth.store.createUser({
        id: generateUuidV7(),
        email: "suspend-race@example.com",
        emailVerified: true,
        phoneE164: null,
        phoneVerified: false,
        fullName: "Owner Suspend",
        avatarUrl: null,
        isShadowGuest: false,
        locale: "es-MX",
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      const orgId = generateUuidV7();
      onboardingStore.createOrganization({
        id: orgId,
        slug: "org-suspend-race",
        displayName: "Org Suspend Race",
        city: "cdmx",
        category: "musica",
        legalName: null,
        rfc: null,
        taxRegimeCode: null,
        bio: null,
        supportWhatsapp: null,
        trustTier: "tier_1",
        kycStatus: "none",
        kycProviderRef: null,
        openSalesLimitCents: 0n,
        defaultCurrency: "MXN",
        historyMetrics: { completedEventsCount: 0, checkinRateBps: 0, disputeRateBps: 0 },
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      orgAuth.store.upsertOrganization({
        id: orgId,
        slug: "org-suspend-race",
        displayName: "Org Suspend Race",
        trustTier: "tier_1",
      });
      orgAuth.store.upsertMembership({
        id: generateUuidV7(),
        organizationId: orgId,
        userId: ownerUser.id,
        role: "owner",
        createdAt: nowIso,
      });
      const ownerSess = await issueSignedSession({
        store: orgAuth.store,
        config: orgAuth.resolveSessionConfig()!,
        user: ownerUser,
        authMethod: "passkey",
        emailVerifiedAtAuth: true,
        stepUpVerified: true,
      });

      const slowKycAdapter: KycVerifierAdapter = {
        async verifyOrganizationKyc() {
          // Simula suspensión concurrente mientras corre la llamada externa KYC
          onboardingStore.updateOrganization(orgId, { trustTier: "suspended" });
          return { status: "verified", providerRef: "kyc_ext_race_01" };
        },
      };
      const orgsApp = new Hono<AuthAppEnv>();
      orgsApp.use("*", async (c, next) => {
        c.set("requestId", generateUuidV7());
        await next();
      });
      orgsApp.route(
        "/api/v1/orgs",
        createOrgsOnboardingRoutes({
          authService: orgAuth,
          store: onboardingStore,
          kycAdapter: slowKycAdapter,
        }),
      );

      const kycRes = await orgsApp.request(
        `https://api.eventos.now/api/v1/orgs/${orgId}/kyc`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: `${SESSION_COOKIE_NAME}=${ownerSess.rawToken}`,
          },
          body: JSON.stringify({
            legalName: "Productora Suspendida S.A.",
            rfc: "PSA240101AB1",
            taxRegimeCode: "601",
            identityVerificationToken: "kyc_token_valid_0001",
          }),
        },
      );
      expect(kycRes.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await kycRes.json()).error.code).toBe("ORG_SUSPENDED");
      expect(onboardingStore.getOrganizationById(orgId)?.trustTier).toBe("suspended");

      // 3. Cross-org RP hijacking -> 403 RBAC_FORBIDDEN
      const bundle = createApiCoreApp();
      const env = makeProdEnv();
      const solarisOwner = await issueOwnerCookie(bundle, env, SOLARIS_ORG_ID, "owner-rp@solaris.mx");

      // Solaris intenta crear un RP link apuntando al evento de Roma Sound System!
      const hijackRes = await bundle.app.fetch(
        new Request(`https://api.eventos.now/api/v1/orgs/${SOLARIS_ORG_ID}/rps`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: solarisOwner.cookie,
          },
          body: JSON.stringify({
            code: "hijack-roma-01",
            displayName: "RP Hijack",
            eventId: ROMA_EVENT_ID,
            eventSlug: ROMA_EVENT_SLUG,
            commissionBps: 500,
          }),
        }),
        env,
      );
      expect(hijackRes.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await hijackRes.json()).error.code).toBe("RBAC_FORBIDDEN");
      expect(bundle.rpsStore.getRpByCode("hijack-roma-01")).toBeNull();
      expect(ROMA_ORG_ID).not.toBe(SOLARIS_ORG_ID);

      // 4. Turnstile failed verifications (`success: false`) se liberan del replayStore (anti-eviction DoS)
      const smallReplayStore = new InMemoryTurnstileReplayStore(100);
      const validRes = await verifyTurnstileAssertion({
        token: "cf_valid_token_stays_protected_0001",
        expectedAction: "hold_create",
        secret: TEST_TURNSTILE_SECRET,
        allowedHostnamesRaw: "eventos.now",
        environment: "production",
        replayStore: smallReplayStore,
        fetchImpl: async () =>
          Response.json({ success: true, action: "hold_create", hostname: "eventos.now" }),
      });
      expect(validRes.ok).toBe(true);

      // Flood de 150 tokens inválidos (`success: false`) NO debe evictar el token válido!
      for (let i = 0; i < 150; i += 1) {
        const failRes = await verifyTurnstileAssertion({
          token: `cf_invalid_flood_token_${String(i).padStart(4, "0")}`,
          expectedAction: "hold_create",
          secret: TEST_TURNSTILE_SECRET,
          allowedHostnamesRaw: "eventos.now",
          environment: "production",
          replayStore: smallReplayStore,
          fetchImpl: async () =>
            Response.json({ success: false, action: "hold_create", hostname: "eventos.now" }),
        });
        expect(failRes.ok).toBe(false);
      }

      const replayAfterFlood = await verifyTurnstileAssertion({
        token: "cf_valid_token_stays_protected_0001",
        expectedAction: "hold_create",
        secret: TEST_TURNSTILE_SECRET,
        allowedHostnamesRaw: "eventos.now",
        environment: "production",
        replayStore: smallReplayStore,
        fetchImpl: async () =>
          Response.json({ success: true, action: "hold_create", hostname: "eventos.now" }),
      });
      expect(replayAfterFlood.ok).toBe(false);
      if (!replayAfterFlood.ok) {
        expect(replayAfterFlood.code).toBe("TURNSTILE_TOKEN_REPLAYED");
      }

      // 5. Cross-slice Org sync: POST /api/v1/orgs crea org visible inmediatamente en `/orgs/:slug/public` y `/og/org/:slug`
      const creatorUser = bundle.authService.store.createUser({
        id: generateUuidV7(),
        email: "new-org-creator@example.com",
        emailVerified: true,
        phoneE164: null,
        phoneVerified: false,
        fullName: "Creadora Org",
        avatarUrl: null,
        isShadowGuest: false,
        locale: "es-MX",
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      const creatorSess = await issueSignedSession({
        store: bundle.authService.store,
        config: bundle.authService.resolveSessionConfig(env)!,
        user: creatorUser,
        authMethod: "email_otp",
        emailVerifiedAtAuth: true,
        stepUpVerified: true,
      });

      const createOrgRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/orgs", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: `${SESSION_COOKIE_NAME}=${creatorSess.rawToken}`,
          },
          body: JSON.stringify({
            displayName: "Estudio Nómada Tulum",
            slug: "estudio-nomada-tulum",
            city: "tulum",
            category: "teatro",
          }),
        }),
        env,
      );
      expect(createOrgRes.status).toBe(201);

      const publicOrgRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/orgs/estudio-nomada-tulum/public"),
        env,
      );
      expect(publicOrgRes.status).toBe(200);

      const ogOrgRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/og/org/estudio-nomada-tulum"),
        env,
      );
      expect(ogOrgRes.status).toBe(200);
      expect(ogOrgRes.headers.get("Content-Type")).toContain("image/svg+xml");

      // Taxonomía MX alineada: tulum + teatro aceptados en catalog y search (no 400!)
      const catTulum = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/catalog?city=tulum&category=teatro"),
        env,
      );
      expect(catTulum.status).toBe(200);
      const searchTulum = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/search?city=tulum&category=teatro"),
        env,
      );
      expect(searchTulum.status).toBe(200);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("verifies Guest SPEI auto-customer, Staff mid-batch SCAN_ID_COLLISION atomicity, partial vs full Stripe charge.refunded, and MP server-to-server payment lookup", async () => {
    const bundle = createApiCoreApp();
    const signingKeys = await getTestEd25519KeyMaterial();
    const env = makeProdEnv({
      MP_ACCESS_TOKEN: "mp_prod_access_token_test_0001",
      ED25519_SIGNING_PRIVATE_KEY_B64URL: signingKeys.privateKeyPkcs8B64Url,
      WORKFLOWS_SVC: createMockServiceFetcher({
        async triggerOrderFulfillment(payload: Record<string, unknown>) {
          return { workflowId: `fulfill-${String(payload.orderId)}` };
        },
        async triggerRefundAndRevoke(payload: Record<string, unknown>) {
          return { workflowId: `refund-${String(payload.orderId)}` };
        },
      }),
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    let createdStripeCustomer = false;
    let sawConfirmTrue = false;
    let sawMpApiLookup = false;

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("challenges.cloudflare.com/turnstile/v0/siteverify")) {
        const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        const token = params.get("response") ?? "";
        return Response.json({
          success: true,
          action: token.includes("checkout") ? "checkout_submit" : "hold_create",
          hostname: "eventos.now",
        });
      }
      if (url.includes("api.stripe.com/v1/customers")) {
        createdStripeCustomer = true;
        return Response.json({ id: "cus_guest_spei_auto_01" }, { status: 200 });
      }
      if (url.includes("api.stripe.com/v1/payment_intents")) {
        const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        if (params.get("customer") === "cus_guest_spei_auto_01" && params.get("confirm") === "true") {
          sawConfirmTrue = true;
        }
        return Response.json(
          {
            id: "pi_guest_spei_0001",
            client_secret: "pi_guest_spei_0001_secret",
            status: "requires_action",
            amount: Number(params.get("amount")),
            currency: params.get("currency") ?? "mxn",
            next_action: {
              display_bank_transfer_instructions: {
                reference: "REF-SPEI-01",
                financial_addresses: [
                  {
                    spei: {
                      clabe: "646180111812345678",
                      bank_name: "STP",
                    },
                  },
                ],
              },
            },
          },
          { status: 200 },
        );
      }
      if (url.includes("api.mercadopago.com/v1/payments/777666555")) {
        sawMpApiLookup = true;
        return Response.json(
          {
            id: "777666555",
            status: "approved",
            transaction_amount: 100,
            currency_id: "MXN",
            external_reference: generateUuidV7(),
          },
          { status: 200 },
        );
      }
      return new Response("unexpected", { status: 500 });
    });

    try {
      // 1. Guest SPEI sin stripeCustomerId -> auto-aprovisiona customer + confirm=true
      const holdRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/holds", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "guest_spei_hold_01",
            "X-Turnstile-Token": "cf_turnstile_guest_spei_hold_01",
            "X-Session-Id": "sess_guest_spei_01",
          },
          body: JSON.stringify({
            eventId: SOLARIS_EVENT_ID,
            items: [{ releaseId: SOLARIS_FASE2_RELEASE_ID, qty: 1 }],
            method: "spei",
          }),
        }),
        env,
      );
      expect(holdRes.status).toBe(201);
      const hold = (await holdRes.json()) as { holdId: string; holdToken: string; sessionId: string };

      const speiRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "guest_spei_checkout_01",
            "X-Hold-Token": hold.holdToken,
            "X-Session-Id": hold.sessionId,
            "X-Turnstile-Token": "cf_turnstile_guest_spei_checkout_01",
          },
          body: JSON.stringify({
            holdId: hold.holdId,
            paymentMethod: "spei",
            buyerEmail: "guest-spei@example.com",
            buyerName: "Invitado SPEI",
          }),
        }),
        env,
      );
      expect(speiRes.status).toBe(201);
      expect(createdStripeCustomer).toBe(true);
      expect(sawConfirmTrue).toBe(true);
      const speiOrder = (await speiRes.json()) as {
        orderId: string;
        breakdown: { buyerTotalCents: number; applicationFeeCents: number };
      };

      // Pagar orden vía Stripe webhook
      const nowSec = Math.floor(Date.now() / 1000);
      const paidRaw = JSON.stringify({
        id: "evt_guest_spei_paid_01",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_guest_spei_0001",
            amount_received: speiOrder.breakdown.buyerTotalCents,
            application_fee_amount: speiOrder.breakdown.applicationFeeCents,
            currency: "mxn",
            metadata: { order_id: speiOrder.orderId },
          },
        },
      });
      const paidRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": await signStripeWebhook(TEST_STRIPE_WH_SECRET, nowSec, paidRaw),
          },
          body: paidRaw,
        }),
        env,
      );
      expect(paidRes.status).toBe(200);

      // 2. Partial charge.refunded (`refunded: false`) NO revoca boleto ni marca orden refunded
      const partialRefRaw = JSON.stringify({
        id: "evt_partial_refund_01",
        type: "charge.refunded",
        data: {
          object: {
            payment_intent: "pi_guest_spei_0001",
            refunded: false,
            amount: speiOrder.breakdown.buyerTotalCents,
            amount_refunded: 100,
            metadata: { order_id: speiOrder.orderId },
          },
        },
      });
      const partialRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": await signStripeWebhook(TEST_STRIPE_WH_SECRET, nowSec, partialRefRaw),
          },
          body: partialRefRaw,
        }),
        env,
      );
      expect(partialRes.status).toBe(200);
      expect(bundle.checkoutStore.getOrderById(speiOrder.orderId)?.status).toBe("paid");

      // 3. Full charge.refunded (`refunded: true`) SÍ marca refunded y revoca QR en staffStore
      const fullRefRaw = JSON.stringify({
        id: "evt_full_refund_01",
        type: "charge.refunded",
        data: {
          object: {
            payment_intent: "pi_guest_spei_0001",
            refunded: true,
            amount: speiOrder.breakdown.buyerTotalCents,
            amount_refunded: speiOrder.breakdown.buyerTotalCents,
            metadata: { order_id: speiOrder.orderId },
          },
        },
      });
      const fullRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": await signStripeWebhook(TEST_STRIPE_WH_SECRET, nowSec, fullRefRaw),
          },
          body: fullRefRaw,
        }),
        env,
      );
      expect(fullRes.status).toBe(200);
      expect(bundle.checkoutStore.getOrderById(speiOrder.orderId)?.status).toBe("refunded");
      const refundedTicket = bundle.studioFinanceStore.listTicketsByOrder(speiOrder.orderId)[0]!;
      expect(bundle.staffStore.getEvent(SOLARIS_EVENT_ID)?.revokedNonces.has(refundedTicket.qrNonceB64Url)).toBe(true);

      // 4. Staff mid-batch SCAN_ID_COLLISION no deja mutaciones parciales en boletos anteriores del lote
      await bundle.staffStore.registerEventCode({
        eventId: SOLARIS_EVENT_ID,
        organizationId: SOLARIS_ORG_ID,
        plainCode: "SOLARIS-BATCH-01",
        label: "Puerta Batch",
        validFromMs: Date.now() - 60_000,
        validUntilMs: Date.now() + 3_600_000,
      });
      const authRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/staff/auth/event-code", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.88",
            "X-Staff-Device-Id": "device-batch-01",
          },
          body: JSON.stringify({
            eventId: SOLARIS_EVENT_ID,
            eventCode: "SOLARIS-BATCH-01",
            gateName: "Puerta Batch",
          }),
        }),
        env,
      );
      expect(authRes.status).toBe(200);
      const { token } = (await authRes.json()) as { token: string };

      const seedTickets = bundle.studioFinanceStore.listTicketsByEvent(SOLARIS_ORG_ID, SOLARIS_EVENT_ID)
        .filter((t) => t.status === "valid");
      expect(seedTickets.length).toBeGreaterThanOrEqual(2);
      const t1 = seedTickets[0]!;
      const t2 = seedTickets[1]!;
      const t1Signed = await signTicketQr({
        ticketId: t1.ticketId,
        eventId: SOLARIS_EVENT_ID,
        keyVersion: 1,
        privateKey: signingKeys.privateKey,
        nonceBytes: decodeBase64UrlStrict(t1.qrNonceB64Url)!,
      });
      const t2Signed = await signTicketQr({
        ticketId: t2.ticketId,
        eventId: SOLARIS_EVENT_ID,
        keyVersion: 1,
        privateKey: signingKeys.privateKey,
        nonceBytes: decodeBase64UrlStrict(t2.qrNonceB64Url)!,
      });
      const usedScanId = generateUuidV7();

      // Registrar primer scan válido en t1
      const firstScanRes = await bundle.app.fetch(
        new Request(`https://api.eventos.now/api/v1/staff/events/${SOLARIS_EVENT_ID}/scans/sync`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
            "X-Staff-Device-Id": "device-batch-01",
          },
          body: JSON.stringify({
            scans: [
              {
                scanId: usedScanId,
                ticketId: t1.ticketId,
                qrNonce: t1.qrNonceB64Url,
                qrPayload: t1Signed.payload,
                scannedAtMs: Date.now(),
                gateName: "Puerta Batch",
                offlineMode: false,
              },
            ],
          }),
        }),
        env,
      );
      expect(firstScanRes.status).toBe(200);

      // Lote con [nuevo scan válido para t2, colisión scanId sobre t2] -> 409 y t2 NO debe quedar checked_in!
      const collisionBatchRes = await bundle.app.fetch(
        new Request(`https://api.eventos.now/api/v1/staff/events/${SOLARIS_EVENT_ID}/scans/sync`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
            "X-Staff-Device-Id": "device-batch-01",
          },
          body: JSON.stringify({
            scans: [
              {
                scanId: generateUuidV7(),
                ticketId: t2.ticketId,
                qrNonce: t2.qrNonceB64Url,
                qrPayload: t2Signed.payload,
                scannedAtMs: Date.now(),
                gateName: "Puerta Batch",
                offlineMode: false,
              },
              {
                scanId: usedScanId,
                ticketId: t2.ticketId,
                qrNonce: t2.qrNonceB64Url,
                qrPayload: t2Signed.payload,
                scannedAtMs: Date.now(),
                gateName: "Puerta Batch",
                offlineMode: false,
              },
            ],
          }),
        }),
        env,
      );
      expect(collisionBatchRes.status).toBe(409);
      expect(bundle.staffStore.getAuthoritativeWinner(SOLARIS_EVENT_ID, t2.qrNonceB64Url)).toBeNull();

      // Revocar t1 después de check-in -> replay con mismo usedScanId devuelve REVOKED_TICKET (jamás ACCEPTED!)
      bundle.staffStore.revokeTicketNonce(SOLARIS_EVENT_ID, t1.qrNonceB64Url, "refund");
      const replayAfterRevoke = await bundle.app.fetch(
        new Request(`https://api.eventos.now/api/v1/staff/events/${SOLARIS_EVENT_ID}/scans/sync`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
            "X-Staff-Device-Id": "device-batch-01",
          },
          body: JSON.stringify({
            scans: [
              {
                scanId: usedScanId,
                ticketId: t1.ticketId,
                qrNonce: t1.qrNonceB64Url,
                qrPayload: t1Signed.payload,
                scannedAtMs: Date.now(),
                gateName: "Puerta Batch",
                offlineMode: false,
              },
            ],
          }),
        }),
        env,
      );
      expect(replayAfterRevoke.status).toBe(200);
      const replayBody = (await replayAfterRevoke.json()) as { results: Array<{ status: string }> };
      expect(replayBody.results[0]?.status).toBe("REVOKED_TICKET");

      // 5. Mercado Pago webhook en producción con MP_ACCESS_TOKEN consulta api.mercadopago.com server-to-server
      const mpRaw = JSON.stringify({
        id: "mp_evt_prod_live_01",
        type: "payment",
        action: "payment.updated",
        data: { id: "777666555" },
      });
      const mpSig = await signMpWebhook({
        secret: TEST_MP_WH_SECRET,
        dataId: "777666555",
        requestId: "req-prod-mp-01",
        tsSec: nowSec,
      });
      const mpRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/webhooks/mercadopago", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature": mpSig,
            "x-request-id": "req-prod-mp-01",
          },
          body: mpRaw,
        }),
        env,
      );
      expect(mpRes.status).toBe(200);
      expect(sawMpApiLookup).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it("blocks cross-tenant and global catalog cache purge by Tier-1 self-serve org owners while allowing own org:<slug> and internal secret", async () => {
    const bundle = createApiCoreApp();
    const purgeSecret = "e2e-test-only-catalog-purge-secret-32b";
    const env = makeProdEnv({ CACHE_PURGE_SECRET: purgeSecret });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    try {
      // Atacante self-serve autenticado crea su propia organización Tier 1 (`owner`)
      const nowIso = new Date().toISOString();
      const attackerUser = bundle.authService.store.createUser({
        id: generateUuidV7(),
        email: "attacker-purge@evil.test",
        emailVerified: true,
        phoneE164: null,
        phoneVerified: false,
        fullName: "Attacker Self-Serve",
        avatarUrl: null,
        isShadowGuest: false,
        locale: "es-MX",
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      const attackerSession = await issueSignedSession({
        store: bundle.authService.store,
        config: bundle.authService.resolveSessionConfig(env)!,
        user: attackerUser,
        authMethod: "email_otp",
        emailVerifiedAtAuth: true,
        stepUpVerified: true,
      });
      const attackerCookie = `${SESSION_COOKIE_NAME}=${attackerSession.rawToken}`;

      const createOrgRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/orgs", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: attackerCookie,
            Origin: STUDIO_ORIGIN,
            "CF-Connecting-IP": "198.51.100.77",
          },
          body: JSON.stringify({
            displayName: "Attacker Org",
            slug: "attacker-tier1-org",
            city: "cdmx",
            category: "musica",
          }),
        }),
        env,
      );
      expect(createOrgRes.status).toBe(201);

      // 1. Intento de purgar tag global ("feed") -> 403 RBAC_FORBIDDEN
      const globalPurge = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/catalog/cache/purge", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: attackerCookie,
            Origin: STUDIO_ORIGIN,
          },
          body: JSON.stringify({ tags: ["feed"] }),
        }),
        env,
      );
      expect(globalPurge.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await globalPurge.json()).error.code).toBe("RBAC_FORBIDDEN");

      // 2. Intento de purgar tag de competidor ("org:solaris-mx") -> 403 RBAC_FORBIDDEN
      const crossTenantPurge = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/catalog/cache/purge", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: attackerCookie,
            Origin: STUDIO_ORIGIN,
          },
          body: JSON.stringify({ tags: ["org:solaris-mx"] }),
        }),
        env,
      );
      expect(crossTenantPurge.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await crossTenantPurge.json()).error.code).toBe("RBAC_FORBIDDEN");

      // 3. Intento mixto (propia org + competidor) -> 403 atómico
      const mixedPurge = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/catalog/cache/purge", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: attackerCookie,
            Origin: STUDIO_ORIGIN,
          },
          body: JSON.stringify({ tags: ["org:attacker-tier1-org", "org:solaris-mx"] }),
        }),
        env,
      );
      expect(mixedPurge.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await mixedPurge.json()).error.code).toBe("RBAC_FORBIDDEN");

      // 4. Purga de su propia etiqueta `org:attacker-tier1-org` -> 200 permitido
      const ownOrgPurge = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/catalog/cache/purge", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: attackerCookie,
            Origin: STUDIO_ORIGIN,
          },
          body: JSON.stringify({ tags: ["org:attacker-tier1-org"] }),
        }),
        env,
      );
      expect(ownOrgPurge.status).toBe(200);

      // 5. Secreto interno puede purgar tags globales ("feed", "city:cdmx") -> 200
      const internalPurge = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/catalog/cache/purge", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Purge-Secret": purgeSecret,
          },
          body: JSON.stringify({ tags: ["feed", "city:cdmx"] }),
        }),
        env,
      );
      expect(internalPurge.status).toBe(200);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("keeps handleOrderPaid idempotent across webhook retries after transient WORKFLOWS_SVC failure (no double RP commission, no orphan Staff tickets)", async () => {
    const bundle = createApiCoreApp();
    const signingKeys = await getTestEd25519KeyMaterial();
    let wfCalls = 0;
    const seenAllocatedByAttempt: Array<unknown> = [];
    const env = makeProdEnv({
      ED25519_SIGNING_PRIVATE_KEY_B64URL: signingKeys.privateKeyPkcs8B64Url,
      WORKFLOWS_SVC: createMockServiceFetcher({
        triggerOrderFulfillment: async (payload: Record<string, unknown>) => {
          wfCalls += 1;
          seenAllocatedByAttempt.push(payload.allocatedTickets);
          if (wfCalls === 1) {
            throw new Error("Transient WORKFLOWS_SVC outage on attempt 1");
          }
          return { workflowId: `fulfill-${String(payload.orderId)}` };
        },
        triggerRefundAndRevoke: async (payload: Record<string, unknown>) => ({
          workflowId: `refund-${String(payload.orderId)}`,
        }),
      }),
    });

    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("challenges.cloudflare.com/turnstile/v0/siteverify")) {
        const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        const token = params.get("response") ?? "";
        return Response.json({
          success: true,
          action: token.includes("checkout") ? "checkout_submit" : "hold_create",
          hostname: "eventos.now",
        });
      }
      if (url.includes("api.stripe.com/v1/payment_intents")) {
        const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        return Response.json(
          {
            id: "pi_retry_idempotent_0001",
            client_secret: "pi_retry_idempotent_0001_secret",
            status: "requires_payment_method",
            amount: Number(params.get("amount")),
            currency: params.get("currency") ?? "mxn",
          },
          { status: 200 },
        );
      }
      if (url.includes("api.stripe.com/v1/refunds")) {
        return Response.json({ id: "re_retry_idempotent_0001", status: "succeeded" }, { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    });

    try {
      const holdRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/holds", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "retry_idem_hold_01",
            "X-Turnstile-Token": "cf_turnstile_retry_hold_01",
            "X-Session-Id": "sess_retry_idem_01",
          },
          body: JSON.stringify({
            eventId: SOLARIS_EVENT_ID,
            items: [{ releaseId: SOLARIS_FASE2_RELEASE_ID, qty: 2 }],
            method: "card",
            rpCode: "valeria-qro",
          }),
        }),
        env,
      );
      expect(holdRes.status).toBe(201);
      const holdBody = (await holdRes.json()) as {
        holdId: string;
        holdToken: string;
        sessionId: string;
        breakdown: { card: { buyerTotalCents: number; applicationFeeCents: number } };
      };

      const checkoutRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "retry_idem_checkout_01",
            "X-Hold-Token": holdBody.holdToken,
            "X-Turnstile-Token": "cf_turnstile_retry_checkout_01",
            "X-Session-Id": holdBody.sessionId,
          },
          body: JSON.stringify({
            holdId: holdBody.holdId,
            paymentMethod: "card",
            buyerEmail: "retry-buyer@eventos.now",
            buyerName: "Comprador Retry",
            expectedTotalCents: holdBody.breakdown.card.buyerTotalCents,
          }),
        }),
        env,
      );
      expect(checkoutRes.status).toBe(201);
      const checkoutBody = (await checkoutRes.json()) as {
        orderId: string;
        breakdown: { buyerTotalCents: number; platformFeeCents: number; platformVatCents: number };
      };

      const rpBefore = bundle.rpsStore.getRpByCode("valeria-qro")!;
      const rpOrdersBefore = rpBefore.attributedOrders;
      const rpCommBefore = rpBefore.attributedCommissionCents;
      const staffCountBefore = bundle.staffStore.getEvent(SOLARIS_EVENT_ID)!.ticketsByNonce.size;

      const nowSec = Math.floor(Date.now() / 1000);
      const appFeeCents =
        checkoutBody.breakdown.platformFeeCents + checkoutBody.breakdown.platformVatCents;
      const webhookRaw = JSON.stringify({
        id: "evt_retry_idempotent_0001",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_retry_idempotent_0001",
            amount: checkoutBody.breakdown.buyerTotalCents,
            amount_received: checkoutBody.breakdown.buyerTotalCents,
            application_fee_amount: appFeeCents,
            currency: "mxn",
            metadata: { order_id: checkoutBody.orderId },
          },
        },
      });
      const sig = await signStripeWebhook(TEST_STRIPE_WH_SECRET, nowSec, webhookRaw);

      // Intento 1: WORKFLOWS_SVC falla -> 500 + rollback de checkoutStore
      const attempt1 = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": sig,
          },
          body: webhookRaw,
        }),
        env,
      );
      expect(attempt1.status).toBe(500);
      expect(bundle.checkoutStore.getOrderById(checkoutBody.orderId)?.status).toBe("pending_payment");

      // Intento 2 (reentrega del MISMO evento Stripe): WORKFLOWS_SVC responde OK -> 200
      const attempt2 = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": sig,
          },
          body: webhookRaw,
        }),
        env,
      );
      expect(attempt2.status).toBe(200);
      expect(wfCalls).toBe(2);
      expect(seenAllocatedByAttempt[0]).toEqual(seenAllocatedByAttempt[1]);
      expect(bundle.checkoutStore.getOrderById(checkoutBody.orderId)?.status).toBe("paid");

      // Verificar ZERO duplicación de RP y ZERO boletos huérfanos en StaffStore
      const rpAfter = bundle.rpsStore.getRpByCode("valeria-qro")!;
      expect(rpAfter.attributedOrders).toBe(rpOrdersBefore + 1);
      expect(rpAfter.attributedCommissionCents).toBeGreaterThan(rpCommBefore);

      const staffEventAfterPay = bundle.staffStore.getEvent(SOLARIS_EVENT_ID)!;
      expect(staffEventAfterPay.ticketsByNonce.size).toBe(staffCountBefore + 2);
      const financeTickets = bundle.studioFinanceStore.listTicketsByOrder(checkoutBody.orderId);
      expect(financeTickets).toHaveLength(2);
      for (const ft of financeTickets) {
        expect(staffEventAfterPay.ticketsByNonce.get(ft.qrNonceB64Url)?.status).toBe("valid");
      }

      // Verificar que un reembolso posterior revoca el 100% de los boletos de esa orden (cero huérfanos `valid`)
      const owner = await issueOwnerCookie(bundle, env, SOLARIS_ORG_ID, "owner-retry@solaris.mx");
      const refundRes = await bundle.app.fetch(
        new Request(
          `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/orders/${checkoutBody.orderId}/refund`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Cookie: owner.cookie,
              Origin: STUDIO_ORIGIN,
              "Idempotency-Key": "retry_idem_refund_01",
            },
            body: JSON.stringify({ reason: "refund", note: "Verificación anti-huérfanos" }),
          },
        ),
        env,
      );
      expect(refundRes.status).toBe(200);
      const validForBuyerAfterRefund = Array.from(
        bundle.staffStore.getEvent(SOLARIS_EVENT_ID)!.ticketsByNonce.values(),
      ).filter((t) => t.holderName === "Comprador Retry" && t.status === "valid");
      expect(validForBuyerAfterRefund).toHaveLength(0);
      for (const ft of financeTickets) {
        expect(
          bundle.staffStore.getEvent(SOLARIS_EVENT_ID)!.revokedNonces.has(ft.qrNonceB64Url),
        ).toBe(true);
      }
    } finally {
      fetchSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it("AUD2-02 cross-store sync: blocks transfer after Staff check-in (409), blocks transfer after refund/dispute (409), and revokes descendant T2 in staffStore on post-transfer refund", async () => {
    const bundle = createApiCoreApp();
    const signingKeys = await getTestEd25519KeyMaterial();
    const env = makeProdEnv({
      ED25519_SIGNING_PRIVATE_KEY_B64URL: signingKeys.privateKeyPkcs8B64Url,
      WORKFLOWS_SVC: createMockServiceFetcher({
        async triggerOrderFulfillment(payload: Record<string, unknown>) {
          return { workflowId: `fulfill-${String(payload.orderId)}` };
        },
        async triggerRefundAndRevoke(payload: Record<string, unknown>) {
          return { workflowId: `refund-${String(payload.orderId)}` };
        },
      }),
    });

    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    let piSeq = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("challenges.cloudflare.com/turnstile/v0/siteverify")) {
        const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        const token = params.get("response") ?? "";
        return Response.json({
          success: true,
          action: token.includes("checkout") ? "checkout_submit" : "hold_create",
          hostname: "eventos.now",
        });
      }
      if (url.includes("api.stripe.com/v1/payment_intents")) {
        piSeq += 1;
        const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        return Response.json(
          {
            id: `pi_aud202_${piSeq}`,
            client_secret: `pi_aud202_${piSeq}_secret`,
            status: "requires_payment_method",
            amount: Number(params.get("amount")),
            currency: params.get("currency") ?? "mxn",
          },
          { status: 200 },
        );
      }
      return new Response("unexpected", { status: 500 });
    });

    try {
      const buyer = await issueVerifiedBuyerCookie(
        bundle,
        env,
        "buyer-aud202@example.com",
        "Comprador Sync",
      );
      const recipient = await issueVerifiedBuyerCookie(
        bundle,
        env,
        "recipient-aud202@example.com",
        "Destinatario T2",
      );
      const owner = await issueOwnerCookie(bundle, env, SOLARIS_ORG_ID, "owner-aud202@solaris.mx");

      const buyTicket = async (tag: string): Promise<{
        readonly orderId: string;
        readonly paymentIntentId: string;
        readonly buyerTotalCents: number;
        readonly ticketId: string;
        readonly qrNonce: string;
        readonly qrPayload: string;
      }> => {
        const holdRes = await bundle.app.fetch(
          new Request("https://api.eventos.now/api/v1/holds", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": `aud202_hold_${tag}`,
              "X-Turnstile-Token": `cf_turnstile_hold_${tag}`,
              "X-Session-Id": `sess_aud202_${tag}`,
            },
            body: JSON.stringify({
              eventId: SOLARIS_EVENT_ID,
              items: [{ releaseId: SOLARIS_FASE2_RELEASE_ID, qty: 1 }],
              method: "card",
            }),
          }),
          env,
        );
        expect(holdRes.status).toBe(201);
        const hold = (await holdRes.json()) as {
          holdId: string;
          holdToken: string;
          sessionId: string;
          breakdown: { card: { buyerTotalCents: number } };
        };

        const checkoutRes = await bundle.app.fetch(
          new Request("https://api.eventos.now/api/v1/checkout/sessions", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": `aud202_checkout_${tag}`,
              "X-Hold-Token": hold.holdToken,
              "X-Session-Id": hold.sessionId,
              "X-Turnstile-Token": `cf_turnstile_checkout_${tag}`,
              Cookie: buyer.cookie,
              Origin: "https://eventos.now",
            },
            body: JSON.stringify({
              holdId: hold.holdId,
              paymentMethod: "card",
              buyerEmail: "buyer-aud202@example.com",
              buyerName: "Comprador Sync",
              expectedTotalCents: hold.breakdown.card.buyerTotalCents,
            }),
          }),
          env,
        );
        expect(checkoutRes.status).toBe(201);
        const checkout = (await checkoutRes.json()) as {
          orderId: string;
          providerPaymentId: string;
          breakdown: { buyerTotalCents: number; applicationFeeCents: number };
        };

        const nowSec = Math.floor(Date.now() / 1000);
        const raw = JSON.stringify({
          id: `evt_aud202_paid_${tag}`,
          type: "payment_intent.succeeded",
          data: {
            object: {
              id: checkout.providerPaymentId,
              amount_received: checkout.breakdown.buyerTotalCents,
              application_fee_amount: checkout.breakdown.applicationFeeCents,
              currency: "mxn",
              metadata: { order_id: checkout.orderId },
            },
          },
        });
        const whRes = await bundle.app.fetch(
          new Request("https://api.eventos.now/api/webhooks/stripe", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Stripe-Signature": await signStripeWebhook(TEST_STRIPE_WH_SECRET, nowSec, raw),
            },
            body: raw,
          }),
          env,
        );
        expect(whRes.status).toBe(200);
        const issued = bundle.studioFinanceStore.listTicketsByOrder(checkout.orderId)[0]!;
        const managed = bundle.waitlistResaleStore.getTicketById(issued.ticketId)!;
        return {
          orderId: checkout.orderId,
          paymentIntentId: checkout.providerPaymentId,
          buyerTotalCents: checkout.breakdown.buyerTotalCents,
          ticketId: issued.ticketId,
          qrNonce: issued.qrNonceB64Url,
          qrPayload: managed.qrPayload,
        };
      };

      // Autenticar Staff Door
      await bundle.staffStore.registerEventCode({
        eventId: SOLARIS_EVENT_ID,
        organizationId: SOLARIS_ORG_ID,
        plainCode: "SOLARIS-SYNC-DOOR",
        label: "Puerta Sync",
        validFromMs: Date.now() - 60_000,
        validUntilMs: Date.now() + 3_600_000,
      });
      const staffAuthRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/staff/auth/event-code", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.31",
            "X-Staff-Device-Id": "device-sync-01",
          },
          body: JSON.stringify({
            eventId: SOLARIS_EVENT_ID,
            eventCode: "SOLARIS-SYNC-DOOR",
            gateName: "Puerta Sync",
          }),
        }),
        env,
      );
      expect(staffAuthRes.status).toBe(200);
      const { token: staffToken } = (await staffAuthRes.json()) as { token: string };

      // Path 1: Check-in en puerta bloquea transferencia posterior (409)
      const ticketCheckin = await buyTicket("checkin_01");
      const scanOkRes = await bundle.app.fetch(
        new Request(`https://api.eventos.now/api/v1/staff/events/${SOLARIS_EVENT_ID}/scans/sync`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${staffToken}`,
            "X-Staff-Device-Id": "device-sync-01",
          },
          body: JSON.stringify({
            scans: [
              {
                scanId: generateUuidV7(),
                ticketId: ticketCheckin.ticketId,
                qrNonce: ticketCheckin.qrNonce,
                qrPayload: ticketCheckin.qrPayload,
                scannedAtMs: Date.now(),
                gateName: "Puerta Sync",
                offlineMode: false,
              },
            ],
          }),
        }),
        env,
      );
      expect(scanOkRes.status).toBe(200);
      const scanOkBody = (await scanOkRes.json()) as { results: Array<{ status: string }> };
      expect(scanOkBody.results[0]?.status).toBe("ACCEPTED");
      expect(bundle.waitlistResaleStore.getTicketById(ticketCheckin.ticketId)?.status).toBe("checked_in");

      const transferAfterCheckin = await bundle.app.fetch(
        new Request(`https://api.eventos.now/api/v1/tickets/${ticketCheckin.ticketId}/transfer`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: buyer.cookie,
            Origin: "https://eventos.now",
          },
          body: JSON.stringify({
            recipientEmail: "recipient-aud202@example.com",
            recipientName: "Destinatario T2",
          }),
        }),
        env,
      );
      expect(transferAfterCheckin.status).toBe(409);

      // Path 2: Reembolso vía Stripe webhook (`charge.refunded`) bloquea transferencia posterior (409)
      const ticketRefunded = await buyTicket("refunded_02");
      const nowSec = Math.floor(Date.now() / 1000);
      const refundWhRaw = JSON.stringify({
        id: "evt_aud202_charge_refunded_02",
        type: "charge.refunded",
        data: {
          object: {
            payment_intent: ticketRefunded.paymentIntentId,
            refunded: true,
            amount: ticketRefunded.buyerTotalCents,
            amount_refunded: ticketRefunded.buyerTotalCents,
            metadata: { order_id: ticketRefunded.orderId },
          },
        },
      });
      const refundWhRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": await signStripeWebhook(TEST_STRIPE_WH_SECRET, nowSec, refundWhRaw),
          },
          body: refundWhRaw,
        }),
        env,
      );
      expect(refundWhRes.status).toBe(200);
      expect(bundle.waitlistResaleStore.getTicketById(ticketRefunded.ticketId)?.status).toBe("refunded");

      const transferAfterRefund = await bundle.app.fetch(
        new Request(`https://api.eventos.now/api/v1/tickets/${ticketRefunded.ticketId}/transfer`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: buyer.cookie,
            Origin: "https://eventos.now",
          },
          body: JSON.stringify({
            recipientEmail: "recipient-aud202@example.com",
            recipientName: "Destinatario T2",
          }),
        }),
        env,
      );
      expect(transferAfterRefund.status).toBe(409);

      // Path 3: Transferencia T1 -> T2 y luego reembolso de orden original -> T2 revocado en staffStore!
      const ticketT1 = await buyTicket("descendant_03");
      const initTransferRes = await bundle.app.fetch(
        new Request(`https://api.eventos.now/api/v1/tickets/${ticketT1.ticketId}/transfer`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: buyer.cookie,
            Origin: "https://eventos.now",
          },
          body: JSON.stringify({
            recipientEmail: "recipient-aud202@example.com",
            recipientName: "Destinatario T2",
          }),
        }),
        env,
      );
      expect(initTransferRes.status).toBe(201);
      const transferInit = (await initTransferRes.json()) as {
        transferId: string;
        acceptToken: string;
      };

      const acceptTransferRes = await bundle.app.fetch(
        new Request(
          `https://api.eventos.now/api/v1/tickets/transfers/${transferInit.transferId}/accept`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Cookie: recipient.cookie,
              Origin: "https://eventos.now",
            },
            body: JSON.stringify({
              acceptToken: transferInit.acceptToken,
              holderName: "Destinatario T2",
            }),
          },
        ),
        env,
      );
      expect(acceptTransferRes.status).toBe(200);
      const acceptedT2 = (await acceptTransferRes.json()) as {
        newTicketId: string;
        qrNonce: string;
        qrPayload: string;
      };

      // Reembolsar orden original en Studio Finance -> DEBE revocar también T2
      const studioRefundRes = await bundle.app.fetch(
        new Request(
          `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/orders/${ticketT1.orderId}/refund`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Cookie: owner.cookie,
              Origin: STUDIO_ORIGIN,
              "Idempotency-Key": "aud202_refund_descendant_03",
            },
            body: JSON.stringify({
              reason: "refund",
              note: "Reembolso post-transferencia",
            }),
          },
        ),
        env,
      );
      expect(studioRefundRes.status).toBe(200);
      expect(
        bundle.staffStore.getEvent(SOLARIS_EVENT_ID)?.revokedNonces.has(acceptedT2.qrNonce),
      ).toBe(true);
      expect(bundle.waitlistResaleStore.getTicketById(acceptedT2.newTicketId)?.status).toBe("refunded");

      // Escanear T2 en puerta DEBE devolver REVOKED_TICKET
      const scanT2Res = await bundle.app.fetch(
        new Request(`https://api.eventos.now/api/v1/staff/events/${SOLARIS_EVENT_ID}/scans/sync`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${staffToken}`,
            "X-Staff-Device-Id": "device-sync-01",
          },
          body: JSON.stringify({
            scans: [
              {
                scanId: generateUuidV7(),
                ticketId: acceptedT2.newTicketId,
                qrNonce: acceptedT2.qrNonce,
                qrPayload: acceptedT2.qrPayload,
                scannedAtMs: Date.now(),
                gateName: "Puerta Sync",
                offlineMode: false,
              },
            ],
          }),
        }),
        env,
      );
      expect(scanT2Res.status).toBe(200);
      const scanT2Body = (await scanT2Res.json()) as { results: Array<{ status: string }> };
      expect(scanT2Body.results[0]?.status).toBe("REVOKED_TICKET");
    } finally {
      fetchSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it("AUD1-01 + AUD1-07 E2E: enforces 2-phase payment-gated resale (webhook settlement rotates & revokes) and authenticated GET /api/v1/me/tickets", async () => {
    const bundle = createApiCoreApp();
    const signingKeys = await getTestEd25519KeyMaterial();
    const env = makeProdEnv({
      ED25519_SIGNING_PRIVATE_KEY_B64URL: signingKeys.privateKeyPkcs8B64Url,
      WORKFLOWS_SVC: createMockServiceFetcher({
        async triggerOrderFulfillment(payload: Record<string, unknown>) {
          return { workflowId: `fulfill-${String(payload.orderId)}` };
        },
        async triggerRefundAndRevoke(payload: Record<string, unknown>) {
          return { workflowId: `refund-${String(payload.orderId)}` };
        },
      }),
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("challenges.cloudflare.com/turnstile/v0/siteverify")) {
        const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        const token = params.get("response") ?? "";
        return Response.json({
          success: true,
          action: token.includes("checkout") ? "checkout_submit" : "hold_create",
          hostname: "eventos.now",
        });
      }
      if (url.includes("api.stripe.com/v1/payment_intents")) {
        const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        return Response.json(
          {
            id: "pi_resale_e2e_01",
            client_secret: "pi_resale_e2e_01_secret",
            status: "requires_payment_method",
            amount: Number(params.get("amount")),
            currency: params.get("currency") ?? "mxn",
          },
          { status: 200 },
        );
      }
      return new Response("unexpected", { status: 500 });
    });

    try {
      // Unauthenticated GET /api/v1/me/tickets -> 401 AUTH_REQUIRED
      const unauthMe = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/me/tickets"),
        env,
      );
      expect(unauthMe.status).toBe(401);

      const seller = await issueVerifiedBuyerCookie(
        bundle,
        env,
        "seller-resale@example.com",
        "Vendedor Reventa",
      );
      const resaleBuyer = await issueVerifiedBuyerCookie(
        bundle,
        env,
        "buyer-resale@example.com",
        "Comprador Reventa",
      );

      // Seller buys original ticket via holds -> checkout -> Stripe webhook
      const holdRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/holds", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "resale_e2e_hold_01",
            "X-Turnstile-Token": "cf_turnstile_hold_resale_01",
            "X-Session-Id": "sess_resale_e2e_01",
          },
          body: JSON.stringify({
            eventId: SOLARIS_EVENT_ID,
            items: [{ releaseId: SOLARIS_FASE2_RELEASE_ID, qty: 1 }],
            method: "card",
          }),
        }),
        env,
      );
      expect(holdRes.status).toBe(201);
      const hold = (await holdRes.json()) as {
        holdId: string;
        holdToken: string;
        sessionId: string;
        breakdown: { card: { buyerTotalCents: number } };
      };
      const checkoutRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "resale_e2e_checkout_01",
            "X-Hold-Token": hold.holdToken,
            "X-Session-Id": hold.sessionId,
            "X-Turnstile-Token": "cf_turnstile_checkout_resale_01",
            Cookie: seller.cookie,
            Origin: "https://eventos.now",
          },
          body: JSON.stringify({
            holdId: hold.holdId,
            paymentMethod: "card",
            buyerEmail: "seller-resale@example.com",
            buyerName: "Vendedor Reventa",
            expectedTotalCents: hold.breakdown.card.buyerTotalCents,
          }),
        }),
        env,
      );
      expect(checkoutRes.status).toBe(201);
      const checkout = (await checkoutRes.json()) as {
        orderId: string;
        providerPaymentId: string;
        breakdown: { buyerTotalCents: number; applicationFeeCents: number };
      };

      const nowSec = Math.floor(Date.now() / 1000);
      const paidRaw = JSON.stringify({
        id: "evt_resale_orig_paid_01",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: checkout.providerPaymentId,
            amount_received: checkout.breakdown.buyerTotalCents,
            application_fee_amount: checkout.breakdown.applicationFeeCents,
            currency: "mxn",
            metadata: { order_id: checkout.orderId },
          },
        },
      });
      const paidRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": await signStripeWebhook(TEST_STRIPE_WH_SECRET, nowSec, paidRaw),
          },
          body: paidRaw,
        }),
        env,
      );
      expect(paidRes.status).toBe(200);

      // Seller fetches GET /api/v1/me/tickets -> returns canonical ticket with valid Ed25519 QR
      const sellerMeRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/me/tickets", {
          headers: { Cookie: seller.cookie },
        }),
        env,
      );
      expect(sellerMeRes.status).toBe(200);
      expect(sellerMeRes.headers.get("Cache-Control")).toBe("private, no-store");
      const sellerMe = (await sellerMeRes.json()) as {
        tickets: Array<{ ticketId: string; qrNonce: string; qrPayload: string; status: string }>;
      };
      expect(sellerMe.tickets).toHaveLength(1);
      const origTicket = sellerMe.tickets[0]!;
      const verifiedOrig = await verifyTicketQr({
        payload: origTicket.qrPayload,
        expectedEventId: SOLARIS_EVENT_ID,
        publicKeysByVersion: new Map([[1, signingKeys.publicKey]]),
      });
      expect(verifiedOrig.ok).toBe(true);

      // Seller lists ticket for resale at face value
      const managedOrig = bundle.waitlistResaleStore.getTicketById(origTicket.ticketId)!;
      const askingCents = Number(managedOrig.faceValueCents);
      const listRes = await bundle.app.fetch(
        new Request(`https://api.eventos.now/api/v1/tickets/${origTicket.ticketId}/resale`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: seller.cookie,
            Origin: "https://eventos.now",
          },
          body: JSON.stringify({ askingPriceCents: askingCents }),
        }),
        env,
      );
      expect(listRes.status).toBe(201);
      const listing = (await listRes.json()) as { listingId: string; askingPriceCents: number };

      // Phase 1: Buyer reserves listing -> 202 pending_payment, NO qrPayload, seller ticket NOT revoked!
      const phase1Res = await bundle.app.fetch(
        new Request(`https://api.eventos.now/api/v1/resale/${listing.listingId}/purchase`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "resale_e2e_buy_idem_01",
            Cookie: resaleBuyer.cookie,
            Origin: "https://eventos.now",
          },
          body: JSON.stringify({
            expectedAskingPriceCents: listing.askingPriceCents,
            paymentMethod: "card",
          }),
        }),
        env,
      );
      expect(phase1Res.status).toBe(202);
      const phase1Body = (await phase1Res.json()) as Record<string, unknown>;
      expect(phase1Body.status).toBe("pending_payment");
      expect(typeof phase1Body.resaleOrderId).toBe("string");
      expect(phase1Body.qrPayload).toBeUndefined();
      expect(phase1Body.qrNonce).toBeUndefined();
      expect(bundle.waitlistResaleStore.getTicketById(origTicket.ticketId)?.status).toBe(
        "listed_for_resale",
      );
      expect(
        bundle.staffStore.getEvent(SOLARIS_EVENT_ID)?.revokedNonces.has(origTicket.qrNonce),
      ).toBe(false);

      // Phase 2: Verified Stripe webhook settles resale order -> rotates QR & revokes seller QR
      const resaleOrderId = String(phase1Body.resaleOrderId);
      const resaleWhRaw = JSON.stringify({
        id: "evt_resale_settled_01",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_resale_settled_01",
            amount_received: listing.askingPriceCents,
            currency: "mxn",
            metadata: { resale_order_id: resaleOrderId },
          },
        },
      });
      const resaleWhRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": await signStripeWebhook(TEST_STRIPE_WH_SECRET, nowSec, resaleWhRaw),
          },
          body: resaleWhRaw,
        }),
        env,
      );
      expect(resaleWhRes.status).toBe(200);
      expect(bundle.waitlistResaleStore.getTicketById(origTicket.ticketId)?.status).toBe("revoked");
      expect(
        bundle.staffStore.getEvent(SOLARIS_EVENT_ID)?.revokedNonces.has(origTicket.qrNonce),
      ).toBe(true);

      // Resale buyer now sees their new valid rotated ticket via GET /api/v1/me/tickets!
      const buyerMeRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/me/tickets", {
          headers: { Cookie: resaleBuyer.cookie },
        }),
        env,
      );
      expect(buyerMeRes.status).toBe(200);
      const buyerMe = (await buyerMeRes.json()) as {
        tickets: Array<{ ticketId: string; qrNonce: string; qrPayload: string; status: string }>;
      };
      expect(buyerMe.tickets).toHaveLength(1);
      const newTicket = buyerMe.tickets[0]!;
      expect(newTicket.ticketId).not.toBe(origTicket.ticketId);
      expect(newTicket.qrNonce).not.toBe(origTicket.qrNonce);
      const verifiedNew = await verifyTicketQr({
        payload: newTicket.qrPayload,
        expectedEventId: SOLARIS_EVENT_ID,
        publicKeysByVersion: new Map([[1, signingKeys.publicKey]]),
      });
      expect(verifiedNew.ok).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it("AUD1-03 E2E: disconnecting payment account on Tier 3 org demotes to tier_1, clears checkoutStore, and blocks paid checkout (403 TIER_PAYMENTS_LOCKED)", async () => {
    const bundle = createApiCoreApp();
    const signingKeys = await getTestEd25519KeyMaterial();
    const env = makeProdEnv({
      ED25519_SIGNING_PRIVATE_KEY_B64URL: signingKeys.privateKeyPkcs8B64Url,
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("challenges.cloudflare.com/turnstile/v0/siteverify")) {
        const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        const token = params.get("response") ?? "";
        return Response.json({
          success: true,
          action: token.includes("checkout") ? "checkout_submit" : "hold_create",
          hostname: "eventos.now",
        });
      }
      return new Response("unexpected", { status: 500 });
    });

    try {
      // Confirm SOLARIS_ORG_ID starts as tier_3 with stripe_connect active
      expect(bundle.onboardingStore.getOrganizationById(SOLARIS_ORG_ID)?.trustTier).toBe("tier_3");
      expect(bundle.checkoutStore.getPaymentAccount(SOLARIS_ORG_ID, "stripe_connect")).not.toBeNull();

      // Create an active hold BEFORE disconnect
      const holdRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/holds", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "aud103_hold_idem_01",
            "X-Turnstile-Token": "cf_turnstile_hold_aud103_01",
            "X-Session-Id": "sess_aud103_01",
          },
          body: JSON.stringify({
            eventId: SOLARIS_EVENT_ID,
            items: [{ releaseId: SOLARIS_FASE2_RELEASE_ID, qty: 1 }],
            method: "card",
          }),
        }),
        env,
      );
      expect(holdRes.status).toBe(201);
      const hold = (await holdRes.json()) as {
        holdId: string;
        holdToken: string;
        sessionId: string;
        breakdown: { card: { buyerTotalCents: number } };
      };

      // Owner disconnects Stripe Connect -> Tier 3 MUST demote to tier_1 & delete from checkoutStore
      const owner = await issueOwnerCookie(bundle, env, SOLARIS_ORG_ID, "owner-aud103@solaris.mx");
      const disconnectRes = await bundle.app.fetch(
        new Request(`https://api.eventos.now/api/v1/orgs/${SOLARIS_ORG_ID}/payments/stripe_connect`, {
          method: "DELETE",
          headers: {
            Cookie: owner.cookie,
            Origin: STUDIO_ORIGIN,
          },
        }),
        env,
      );
      expect(disconnectRes.status).toBe(200);
      expect(bundle.onboardingStore.getOrganizationById(SOLARIS_ORG_ID)?.trustTier).toBe("tier_1");
      expect(bundle.checkoutStore.getPaymentAccount(SOLARIS_ORG_ID, "stripe_connect")).toBeNull();

      // Paid checkout MUST fail closed with 403 TIER_PAYMENTS_LOCKED (no resurrected stale account)
      const checkoutRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "aud103_checkout_idem_01",
            "X-Hold-Token": hold.holdToken,
            "X-Session-Id": hold.sessionId,
            "X-Turnstile-Token": "cf_turnstile_checkout_aud103_01",
          },
          body: JSON.stringify({
            holdId: hold.holdId,
            paymentMethod: "card",
            buyerEmail: "blocked-buyer@example.com",
            buyerName: "Comprador Bloqueado",
            expectedTotalCents: hold.breakdown.card.buyerTotalCents,
          }),
        }),
        env,
      );
      expect(checkoutRes.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await checkoutRes.json()).error.code).toBe(
        "TIER_PAYMENTS_LOCKED",
      );
    } finally {
      fetchSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it("AUD2-04 + AUD1-05/AUD2-03 E2E: prevents oversell when hold expired (auto-refunds without minting), fails closed without WORKFLOWS_SVC, and never serves dummy 0x11 staff key", async () => {
    const bundle = createApiCoreApp();
    const signingKeys = await getTestEd25519KeyMaterial();
    const fulfilledPayloads: Array<Record<string, unknown>> = [];
    const refundPayloads: Array<Record<string, unknown>> = [];
    const prodEnv = makeProdEnv({
      ED25519_SIGNING_PRIVATE_KEY_B64URL: signingKeys.privateKeyPkcs8B64Url,
      WORKFLOWS_SVC: createMockServiceFetcher({
        async triggerOrderFulfillment(payload: Record<string, unknown>) {
          fulfilledPayloads.push(payload);
          return { workflowId: `fulfill-${String(payload.orderId)}` };
        },
        async triggerRefundAndRevoke(payload: Record<string, unknown>) {
          refundPayloads.push(payload);
          return { workflowId: `refund-${String(payload.orderId)}` };
        },
      }),
    });

    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("challenges.cloudflare.com/turnstile/v0/siteverify")) {
        const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        const token = params.get("response") ?? "";
        return Response.json({
          success: true,
          action: token.includes("checkout") ? "checkout_submit" : "hold_create",
          hostname: "eventos.now",
        });
      }
      if (url.includes("api.stripe.com/v1/payment_intents")) {
        const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        return Response.json(
          {
            id: "pi_oversell_late_01",
            client_secret: "pi_oversell_late_01_secret",
            status: "requires_payment_method",
            amount: Number(params.get("amount")),
            currency: params.get("currency") ?? "mxn",
          },
          { status: 200 },
        );
      }
      return new Response("unexpected", { status: 500 });
    });

    const baseNow = Date.now();
    let fakeNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    try {
      // 1. Missing ED25519_SIGNING_PRIVATE_KEY_B64URL in production -> Staff door fails closed 503 (zero dummy 0x11 key)
      const noKeyBundle = createApiCoreApp();
      const noKeyEnv = makeProdEnv({ ED25519_SIGNING_PRIVATE_KEY_B64URL: undefined });
      await noKeyBundle.staffStore.registerEventCode({
        eventId: SOLARIS_EVENT_ID,
        organizationId: SOLARIS_ORG_ID,
        plainCode: "SOLARIS-NOKEY-01",
        label: "Puerta Sin Llave",
        validFromMs: fakeNow - 60_000,
        validUntilMs: fakeNow + 3_600_000,
      });
      const noKeyAuth = await noKeyBundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/staff/auth/event-code", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.44",
            "X-Staff-Device-Id": "device-nokey-01",
          },
          body: JSON.stringify({
            eventId: SOLARIS_EVENT_ID,
            eventCode: "SOLARIS-NOKEY-01",
            gateName: "Puerta Sin Llave",
          }),
        }),
        noKeyEnv,
      );
      expect(noKeyAuth.status).toBe(503);
      expect(apiErrorEnvelopeSchema.parse(await noKeyAuth.json()).error.code).toBe(
        "STAFF_EVENT_KEYS_UNAVAILABLE",
      );
      expect(
        Object.keys(noKeyBundle.staffStore.getEvent(SOLARIS_EVENT_ID)?.publicKeysByVersion ?? {}),
      ).toHaveLength(0);

      // 2. Late payment webhook arriving after 15-min hold expired -> markHoldSold returns finalized:false
      //    MUST NOT mint tickets, MUST log oversell_prevented, MUST trigger auto-refund workflow!
      const holdRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/holds", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "oversell_hold_idem_01",
            "X-Turnstile-Token": "cf_turnstile_hold_oversell_01",
            "X-Session-Id": "sess_oversell_01",
          },
          body: JSON.stringify({
            eventId: SOLARIS_EVENT_ID,
            items: [{ releaseId: SOLARIS_FASE2_RELEASE_ID, qty: 1 }],
            method: "card",
          }),
        }),
        prodEnv,
      );
      expect(holdRes.status).toBe(201);
      const hold = (await holdRes.json()) as {
        holdId: string;
        holdToken: string;
        sessionId: string;
        breakdown: { card: { buyerTotalCents: number } };
      };

      const checkoutRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "oversell_checkout_idem_01",
            "X-Hold-Token": hold.holdToken,
            "X-Session-Id": hold.sessionId,
            "X-Turnstile-Token": "cf_turnstile_checkout_oversell_01",
          },
          body: JSON.stringify({
            holdId: hold.holdId,
            paymentMethod: "card",
            buyerEmail: "late-buyer@example.com",
            buyerName: "Comprador Tardío",
            expectedTotalCents: hold.breakdown.card.buyerTotalCents,
          }),
        }),
        prodEnv,
      );
      expect(checkoutRes.status).toBe(201);
      const checkout = (await checkoutRes.json()) as {
        orderId: string;
        providerPaymentId: string;
        breakdown: { buyerTotalCents: number; applicationFeeCents: number };
      };

      // Advance clock +20 minutes so the 15-min hold expires before webhook arrives!
      fakeNow = baseNow + 20 * 60 * 1_000;
      const lateSec = Math.floor(fakeNow / 1000);
      const lateRaw = JSON.stringify({
        id: "evt_oversell_late_paid_01",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: checkout.providerPaymentId,
            amount_received: checkout.breakdown.buyerTotalCents,
            application_fee_amount: checkout.breakdown.applicationFeeCents,
            currency: "mxn",
            metadata: { order_id: checkout.orderId },
          },
        },
      });
      const lateWhRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": await signStripeWebhook(TEST_STRIPE_WH_SECRET, lateSec, lateRaw),
          },
          body: lateRaw,
        }),
        prodEnv,
      );
      expect(lateWhRes.status).toBe(200);
      expect(fulfilledPayloads).toHaveLength(0);
      expect(bundle.studioFinanceStore.listTicketsByOrder(checkout.orderId)).toHaveLength(0);
      expect(refundPayloads).toHaveLength(1);
      expect(refundPayloads[0]?.reason).toBe("oversell_prevented");
      expect(refundPayloads[0]?.idempotencyKey).toBe(`refund-${checkout.orderId}`);
      expect(refundPayloads[0]?.tickets).toEqual([]);
      expect(refundPayloads[0]?.revokedNonces).toBeUndefined();
      expect(bundle.checkoutStore.getOrderById(checkout.orderId)?.status).toBe("refunded");
      expect(
        warnSpy.mock.calls.some((args) => String(args[0] ?? "").includes("oversell_prevented")),
      ).toBe(true);

      // 3. Missing WORKFLOWS_SVC.triggerOrderFulfillment in production fails closed (500 retryable)
      const noWfEnv = makeProdEnv({
        ED25519_SIGNING_PRIVATE_KEY_B64URL: signingKeys.privateKeyPkcs8B64Url,
        WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
      });
      const hold2Res = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/holds", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "nowf_hold_idem_01",
            "X-Turnstile-Token": "cf_turnstile_hold_nowf_01",
            "X-Session-Id": "sess_nowf_01",
          },
          body: JSON.stringify({
            eventId: SOLARIS_EVENT_ID,
            items: [{ releaseId: SOLARIS_FASE2_RELEASE_ID, qty: 1 }],
            method: "card",
          }),
        }),
        noWfEnv,
      );
      expect(hold2Res.status).toBe(201);
      const hold2 = (await hold2Res.json()) as {
        holdId: string;
        holdToken: string;
        sessionId: string;
        breakdown: { card: { buyerTotalCents: number } };
      };
      const checkout2Res = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "nowf_checkout_idem_01",
            "X-Hold-Token": hold2.holdToken,
            "X-Session-Id": hold2.sessionId,
            "X-Turnstile-Token": "cf_turnstile_checkout_nowf_01",
          },
          body: JSON.stringify({
            holdId: hold2.holdId,
            paymentMethod: "card",
            buyerEmail: "nowf-buyer@example.com",
            buyerName: "Comprador Sin Workflow",
            expectedTotalCents: hold2.breakdown.card.buyerTotalCents,
          }),
        }),
        noWfEnv,
      );
      expect(checkout2Res.status).toBe(201);
      const checkout2 = (await checkout2Res.json()) as {
        orderId: string;
        providerPaymentId: string;
        breakdown: { buyerTotalCents: number; applicationFeeCents: number };
      };
      const noWfRaw = JSON.stringify({
        id: "evt_nowf_paid_01",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: checkout2.providerPaymentId,
            amount_received: checkout2.breakdown.buyerTotalCents,
            application_fee_amount: checkout2.breakdown.applicationFeeCents,
            currency: "mxn",
            metadata: { order_id: checkout2.orderId },
          },
        },
      });
      const noWfRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": await signStripeWebhook(TEST_STRIPE_WH_SECRET, lateSec, noWfRaw),
          },
          body: noWfRaw,
        }),
        noWfEnv,
      );
      expect(noWfRes.status).toBe(500);
    } finally {
      nowSpy.mockRestore();
      fetchSpy.mockRestore();
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });
});
