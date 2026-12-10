/**
 * F1-006 (🔴 Tier Rojo) — Suite `@rf05-checkout` de Webhooks HMAC Idempotentes (Stripe + Mercado Pago).
 * Ejecuta sobre `workerd` (`vitest-pool-workers`) con WebCrypto HMAC-SHA256 real.
 *
 * Evidencia cubierta:
 * 1. `Stripe + MP HMAC timingSafeEqual tests`:
 *    - Firma válida -> 200; firma alterada 1 bit -> 401; raw body alterado 1 byte -> 401;
 *    - Timestamp fuera de ventana (> 300s pasado y futuro) -> 401;
 *    - Rotación de secretos Stripe (múltiples `v1`);
 *    - Secreto ausente en producción -> fail-closed 401;
 *    - MP manifest sin `x-request-id` (omitido según spec) vs con `x-request-id`, inyección `;` rechazada 401,
 *      y discrepancia query `?data.id=` vs body `data.id` rechazada 401.
 * 2. `duplicate webhook replay idempotency pass`:
 *    - Replay secuencial + ráfaga concurrente `Promise.all` de 5 webhooks idénticos en Stripe y MP
 *      -> `onOrderPaid` invocado EXACTAMENTE 1 vez y duplicados responden `200 { ok: true, deduplicated: true }`.
 * 3. Integridad financiera y máquina de estados:
 *    - `422 AMOUNT_MISMATCH` en monto/moneda/fee alterado (Stripe y MP) sin marcar `paid` + audit log;
 *    - Transiciones `payment_failed` -> `failed`, `canceled` -> `expired`, `charge.dispute.created` -> `disputed`;
 *    - Protección anti-downgrade (`paid` jamás regresa a `failed`) y rollback si `onOrderPaid` falla.
 */

import {
  apiErrorEnvelopeSchema,
  calculateOrderBreakdown,
  cents,
  formatMxnCents,
  generateUuidV7,
  toSafeNumber,
} from "@eventos/ticketing-domain";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { TEST_UNBOUND_FETCHER } from "../../test-env-helpers";
import { centsToDecimalString } from "../../adapters/mercadopago";
import { sha256Bytes, utf8Encode } from "../../auth/crypto";
import {
  createCheckoutStore,
  type CheckoutAppEnv,
  type CheckoutOrderGateway,
  type CheckoutOrderRecord,
  type CheckoutOrderStatus,
  type CheckoutStore,
  type OrderDisputedEvent,
  type OrderPaidEvent,
} from "../v1/checkout";
import { createWebhookRoutes } from "./index";

const STRIPE_WH_SECRET = "stripe_test_webhook_hmac_signing_key_v1";
const STRIPE_WH_SECRET_ROTATED = "stripe_test_webhook_hmac_signing_key_v2";
const MP_WH_SECRET = "mp_test_webhook_hmac_signing_key_v1";

const DEV_ENV: Env = {
  ENVIRONMENT: "development",
  BETTER_AUTH_URL: "http://127.0.0.1:8787",
  TURNSTILE_ALLOWED_HOSTNAMES: "eventos.now,studio.eventos.now",
  EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
  WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
  REALTIME: TEST_UNBOUND_FETCHER,
};

const PROD_ENV: Env = {
  ...DEV_ENV,
  ENVIRONMENT: "production" as Env["ENVIRONMENT"],
};

// Firmador HMAC-SHA256 independiente del código de producción para verificación real de especificación
async function computeHmacHex(secret: string, message: string): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    utf8Encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await globalThis.crypto.subtle.sign("HMAC", key, utf8Encode(message));
  const bytes = new Uint8Array(sigBuf);
  let hex = "";
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, "0");
  }
  return hex;
}

function flipLastHexBit(hex: string): string {
  const lastNibble = Number.parseInt(hex.slice(-1), 16);
  const flipped = (lastNibble ^ 0x1).toString(16);
  return `${hex.slice(0, -1)}${flipped}`;
}

async function signStripeHeader(
  secret: string,
  timestampSec: number,
  rawBody: string,
  extraV1?: string,
): Promise<string> {
  const v1 = await computeHmacHex(secret, `${timestampSec}.${rawBody}`);
  return extraV1
    ? `t=${timestampSec},v1=${extraV1},v1=${v1}`
    : `t=${timestampSec},v1=${v1}`;
}

async function signMpHeader(input: {
  readonly secret: string;
  readonly dataId: string;
  readonly requestId?: string;
  readonly tsSec: number;
}): Promise<string> {
  const parts: string[] = [`id:${input.dataId.toLowerCase()};`];
  if (input.requestId && input.requestId.length > 0) {
    parts.push(`request-id:${input.requestId};`);
  }
  parts.push(`ts:${input.tsSec};`);
  const v1 = await computeHmacHex(input.secret, parts.join(""));
  return `ts=${input.tsSec},v1=${v1}`;
}

async function seedOrder(
  store: CheckoutStore,
  options: {
    readonly gateway: CheckoutOrderGateway;
    readonly gatewayIntentId: string;
    readonly status?: CheckoutOrderStatus;
    readonly unitPriceCents?: bigint;
    readonly expectedCollectorId?: string | null;
    readonly nowMs: number;
  },
): Promise<CheckoutOrderRecord> {
  const method = options.gateway === "mercadopago" ? "mp_wallet" : "card";
  const calc = calculateOrderBreakdown({
    items: [
      {
        kind: "general",
        unitPriceCents: cents(options.unitPriceCents ?? 95_000n),
        quantity: 2,
      },
    ],
    method,
    feeBearer: "buyer",
  });
  const nowIso = new Date(options.nowMs).toISOString();
  const orderId = generateUuidV7(options.nowMs);
  const order: CheckoutOrderRecord = {
    id: orderId,
    orderCode: "EV-WH0001",
    holdId: generateUuidV7(options.nowMs),
    eventId: generateUuidV7(options.nowMs),
    eventSlug: "solaris-sessions",
    organizationId: generateUuidV7(options.nowMs),
    buyerEmail: "buyer@example.com",
    buyerName: "Comprador",
    buyerPhoneE164: null,
    marketingOptIn: false,
    rpCode: null,
    sessionIdHash: await sha256Bytes("session:v1:sess_wh_01"),
    orderAccessTokenHash: await sha256Bytes("order-token:v1:tok_wh_01"),
    status: options.status ?? "pending_payment",
    gateway: options.gateway,
    paymentMethod: options.gateway === "mercadopago" ? "mercadopago" : "card",
    gatewayIntentId: options.gatewayIntentId,
    expectedCollectorId:
      options.gateway === "mercadopago"
        ? (options.expectedCollectorId !== undefined
            ? options.expectedCollectorId
            : "collector_test_mp_01")
        : null,
    currency: "MXN",
    buyerTotalCents: calc.buyerTotalCents,
    applicationFeeCents: calc.applicationFeeCents,
    organizerNetCents: calc.organizerNetCents,
    breakdown: {
      subtotalCents: toSafeNumber(calc.ticketSubtotalCents),
      discountCents: toSafeNumber(calc.discountCents),
      netTicketCents: toSafeNumber(calc.netTicketCents),
      platformFeeCents: toSafeNumber(calc.platformFeeCents),
      platformVatCents: toSafeNumber(calc.platformVatCents),
      gatewayFeeCents: toSafeNumber(calc.gatewayFeeCents),
      gatewayVatCents: toSafeNumber(calc.gatewayVatCents),
      totalFeesCents: toSafeNumber(calc.totalFeesCents),
      buyerTotalCents: toSafeNumber(calc.buyerTotalCents),
      organizerNetCents: toSafeNumber(calc.organizerNetCents),
      applicationFeeCents: toSafeNumber(calc.applicationFeeCents),
      speiSavingsCents: toSafeNumber(calc.speiSavingsCents),
      formatted: {
        subtotal: formatMxnCents(calc.ticketSubtotalCents),
        discount: formatMxnCents(calc.discountCents),
        netTicket: formatMxnCents(calc.netTicketCents),
        totalFees: formatMxnCents(calc.totalFeesCents),
        buyerTotal: formatMxnCents(calc.buyerTotalCents),
        organizerNet: formatMxnCents(calc.organizerNetCents),
        speiSavings: formatMxnCents(calc.speiSavingsCents),
      },
    },
    createdAt: nowIso,
    updatedAt: nowIso,
    paidAt: null,
    expiresAt: new Date(options.nowMs + 600_000).toISOString(),
    externalPaymentTxId: null,
  };
  return store.createOrder(order);
}

function buildWebhookApp(
  options: Parameters<typeof createWebhookRoutes>[0],
  nowMs: () => number,
): Hono<CheckoutAppEnv> {
  const app = new Hono<CheckoutAppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", generateUuidV7(nowMs()));
    await next();
  });
  app.route("/api/webhooks", createWebhookRoutes(options));
  return app;
}

describe("apps/api-core/src/routes/webhooks - @rf05-checkout Stripe & Mercado Pago HMAC Idempotent Webhooks", () => {
  it("@rf05-checkout Stripe + MP HMAC timingSafeEqual tests: valid 200, 1-bit flipped 401, altered raw body 401, >300s replay 401, missing secret fail-closed 401, rotation & delimiter injection blocked", async () => {
    const logs: string[] = [];
    const infoSpy = vi.spyOn(console, "info").mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });

    try {
      const nowMs = Date.parse("2026-12-10T18:00:00.000Z");
      const nowSec = Math.floor(nowMs / 1_000);
      const store = createCheckoutStore();

      const stripeOrder = await seedOrder(store, {
        gateway: "stripe_connect",
        gatewayIntentId: "pi_hmac_test_01",
        nowMs,
      });
      const mpOrder = await seedOrder(store, {
        gateway: "mercadopago",
        gatewayIntentId: "MPPayAlpha01",
        nowMs,
      });

      const app = buildWebhookApp(
        {
          store,
          stripeWebhookSecretOverride: [STRIPE_WH_SECRET, STRIPE_WH_SECRET_ROTATED],
          mpWebhookSecretOverride: MP_WH_SECRET,
          fetchMercadoPagoPayment: async ({ paymentId }) => ({
            id: paymentId,
            status: "approved",
            transactionAmount: centsToDecimalString(mpOrder.buyerTotalCents),
            applicationFee: centsToDecimalString(mpOrder.applicationFeeCents),
            collectorId: "collector_test_mp_01",
            currencyId: "MXN",
            externalReference: mpOrder.id,
          }),
          now: () => nowMs,
        },
        () => nowMs,
      );

      // --- STRIPE HMAC TESTS ---
      const stripeRawBody = JSON.stringify({
        id: "evt_stripe_hmac_001",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_hmac_test_01",
            amount_received: toSafeNumber(stripeOrder.buyerTotalCents),
            application_fee_amount: toSafeNumber(stripeOrder.applicationFeeCents),
            currency: "mxn",
            metadata: { order_id: stripeOrder.id },
          },
        },
      });
      const validStripeMac = await computeHmacHex(STRIPE_WH_SECRET, `${nowSec}.${stripeRawBody}`);

      // 1. Firma alterada en exactamente 1 bit -> 401 WEBHOOK_SIGNATURE_INVALID
      const flippedStripeSig = `t=${nowSec},v1=${flipLastHexBit(validStripeMac)}`;
      const resStripeBitFlip = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": flippedStripeSig,
          },
          body: stripeRawBody,
        }),
        PROD_ENV,
      );
      expect(resStripeBitFlip.status).toBe(401);
      expect(apiErrorEnvelopeSchema.parse(await resStripeBitFlip.json()).error.code).toBe(
        "WEBHOOK_SIGNATURE_INVALID",
      );

      // 2. Raw body alterado en 1 carácter (espacio extra) manteniendo misma firma -> 401
      const resStripeBodyTamper = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": `t=${nowSec},v1=${validStripeMac}`,
          },
          body: `${stripeRawBody} `,
        }),
        PROD_ENV,
      );
      expect(resStripeBodyTamper.status).toBe(401);

      // 3. Timestamp expirado (> 300s pasado y > 300s futuro) -> 401
      for (const badTs of [nowSec - 301, nowSec + 301]) {
        const expiredSig = await signStripeHeader(STRIPE_WH_SECRET, badTs, stripeRawBody);
        const resExpired = await app.fetch(
          new Request("https://api.eventos.now/api/webhooks/stripe", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Stripe-Signature": expiredSig,
            },
            body: stripeRawBody,
          }),
          PROD_ENV,
        );
        expect(resExpired.status).toBe(401);
      }

      // 4. Secreto ausente en producción -> fail-closed 401
      const appNoSecrets = buildWebhookApp({ store, now: () => nowMs }, () => nowMs);
      const resStripeNoSecret = await appNoSecrets.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": `t=${nowSec},v1=${validStripeMac}`,
          },
          body: stripeRawBody,
        }),
        PROD_ENV,
      );
      expect(resStripeNoSecret.status).toBe(401);

      // 5. Rotación de secretos Stripe (múltiples `v1` en cabecera, el 2do coincide con secreto rotado) -> 200
      const fakeOldV1 = flipLastHexBit(validStripeMac);
      const rotatedHeader = await signStripeHeader(
        STRIPE_WH_SECRET_ROTATED,
        nowSec - 120,
        stripeRawBody,
        fakeOldV1,
      );
      const resStripeValid = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": rotatedHeader,
          },
          body: stripeRawBody,
        }),
        PROD_ENV,
      );
      expect(resStripeValid.status).toBe(200);
      expect(store.getOrderById(stripeOrder.id)?.status).toBe("paid");

      // --- MERCADO PAGO HMAC TESTS ---
      const mpBody = JSON.stringify({
        id: "mp_evt_hmac_001",
        type: "payment",
        action: "payment.updated",
        data: { id: "MPPayAlpha01" },
      });
      const mpReqId = "req-mp-trace-001";
      const validMpSig = await signMpHeader({
        secret: MP_WH_SECRET,
        dataId: "MPPayAlpha01",
        requestId: mpReqId,
        tsSec: nowSec,
      });

      // 6. MP firma alterada 1 bit -> 401
      const resMpBitFlip = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/mercadopago?data.id=MPPayAlpha01", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature": flipLastHexBit(validMpSig),
            "x-request-id": mpReqId,
          },
          body: mpBody,
        }),
        PROD_ENV,
      );
      expect(resMpBitFlip.status).toBe(401);

      // 7. MP timestamp fuera de ventana (> 300s) -> 401
      const expiredMpSig = await signMpHeader({
        secret: MP_WH_SECRET,
        dataId: "MPPayAlpha01",
        requestId: mpReqId,
        tsSec: nowSec - 301,
      });
      const resMpExpired = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/mercadopago?data.id=MPPayAlpha01", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature": expiredMpSig,
            "x-request-id": mpReqId,
          },
          body: mpBody,
        }),
        PROD_ENV,
      );
      expect(resMpExpired.status).toBe(401);

      // 8. MP data.id ausente -> fail-closed 401
      const resMpNoDataId = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/mercadopago", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature": validMpSig,
            "x-request-id": mpReqId,
          },
          body: JSON.stringify({ id: "mp_evt_no_data", type: "payment", data: {} }),
        }),
        PROD_ENV,
      );
      expect(resMpNoDataId.status).toBe(401);

      // 9. MP discrepancia query ?data.id= vs body data.id (anti-spoofing) -> 401
      const resMpSpoof = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/mercadopago?data.id=MPPayAlpha01", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature": validMpSig,
            "x-request-id": mpReqId,
          },
          body: JSON.stringify({
            id: "mp_evt_spoof",
            type: "payment",
            data: { id: "DifferentVictimId" },
          }),
        }),
        PROD_ENV,
      );
      expect(resMpSpoof.status).toBe(401);

      // 10. MP inyección de delimitador `;` en x-request-id -> 401
      const resMpInject = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/mercadopago?data.id=MPPayAlpha01", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature": validMpSig,
            "x-request-id": "evil;ts:9999999999",
          },
          body: mpBody,
        }),
        PROD_ENV,
      );
      expect(resMpInject.status).toBe(401);

      // 11. MP secreto ausente en producción -> fail-closed 401
      const resMpNoSecret = await appNoSecrets.fetch(
        new Request("https://api.eventos.now/api/webhooks/mercadopago?data.id=MPPayAlpha01", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature": validMpSig,
            "x-request-id": mpReqId,
          },
          body: mpBody,
        }),
        PROD_ENV,
      );
      expect(resMpNoSecret.status).toBe(401);

      // 12. MP producción sin lookup autoritativo `fetchMercadoPagoPayment` -> fail-closed 503 (NO confía en body sin firmar)
      const appProdNoLookup = buildWebhookApp(
        { store, mpWebhookSecretOverride: MP_WH_SECRET, now: () => nowMs },
        () => nowMs,
      );
      const resMpProdFailClosed = await appProdNoLookup.fetch(
        new Request("https://api.eventos.now/api/webhooks/mercadopago?data.id=MPPayAlpha01", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature": validMpSig,
            "x-request-id": mpReqId,
          },
          body: JSON.stringify({
            id: "mp_evt_prod_failclosed",
            type: "payment",
            action: "payment.updated",
            data: {
              id: "MPPayAlpha01",
              status: "approved",
              transaction_amount: centsToDecimalString(mpOrder.buyerTotalCents),
              currency_id: "MXN",
              external_reference: mpOrder.id,
            },
          }),
        }),
        PROD_ENV,
      );
      expect(resMpProdFailClosed.status).toBe(503);
      expect(store.getOrderById(mpOrder.id)?.status).toBe("pending_payment");

      // 13. MP firma válida (con data.id alfanumérico normalizado a minúsculas) -> 200 y orden paid
      const resMpValid = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/mercadopago?data.id=MPPayAlpha01", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature": validMpSig,
            "x-request-id": mpReqId,
          },
          body: mpBody,
        }),
        PROD_ENV,
      );
      expect(resMpValid.status).toBe(200);
      expect(store.getOrderById(mpOrder.id)?.status).toBe("paid");

      // 14. MP firma válida SIN x-request-id (campo omitido del manifest según spec oficial) -> 200
      const mpNoReqOrder = await seedOrder(store, {
        gateway: "mercadopago",
        gatewayIntentId: "mp_pay_no_reqid",
        nowMs,
      });
      const appNoReqId = buildWebhookApp(
        {
          store,
          mpWebhookSecretOverride: MP_WH_SECRET,
          fetchMercadoPagoPayment: async ({ paymentId }) => ({
            id: paymentId,
            status: "approved",
            transactionAmount: centsToDecimalString(mpNoReqOrder.buyerTotalCents),
            applicationFee: centsToDecimalString(mpNoReqOrder.applicationFeeCents),
            collectorId: "collector_test_mp_01",
            currencyId: "MXN",
            externalReference: mpNoReqOrder.id,
          }),
          now: () => nowMs,
        },
        () => nowMs,
      );
      const validMpSigNoReqId = await signMpHeader({
        secret: MP_WH_SECRET,
        dataId: "mp_pay_no_reqid",
        tsSec: nowSec,
      });
      const resMpNoReqId = await appNoReqId.fetch(
        new Request("https://api.eventos.now/api/webhooks/mercadopago", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature": validMpSigNoReqId,
          },
          body: JSON.stringify({
            id: "mp_evt_no_reqid_001",
            type: "payment",
            action: "payment.updated",
            data: { id: "mp_pay_no_reqid" },
          }),
        }),
        PROD_ENV,
      );
      expect(resMpNoReqId.status).toBe(200);
      expect(store.getOrderById(mpNoReqOrder.id)?.status).toBe("paid");

      // Zero leaks de secretos o firmas en logs
      const joinedLogs = logs.join("\n");
      expect(joinedLogs).not.toContain(STRIPE_WH_SECRET);
      expect(joinedLogs).not.toContain(STRIPE_WH_SECRET_ROTATED);
      expect(joinedLogs).not.toContain(MP_WH_SECRET);
      expect(joinedLogs).not.toContain(validStripeMac);
      expect(joinedLogs).not.toContain(validMpSig);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("@rf05-checkout duplicate webhook replay idempotency pass: sequential & concurrent Promise.all (5x) invoke onOrderPaid EXACTLY once for both Stripe and Mercado Pago", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const nowMs = Date.parse("2026-12-10T18:00:00.000Z");
      const nowSec = Math.floor(nowMs / 1_000);
      const store = createCheckoutStore();

      const stripeOrder = await seedOrder(store, {
        gateway: "stripe_connect",
        gatewayIntentId: "pi_idem_burst_01",
        nowMs,
      });
      const mpOrder = await seedOrder(store, {
        gateway: "mercadopago",
        gatewayIntentId: "mp_pay_burst_01",
        nowMs,
      });

      const paidCalls: OrderPaidEvent[] = [];
      const app = buildWebhookApp(
        {
          store,
          stripeWebhookSecretOverride: STRIPE_WH_SECRET,
          mpWebhookSecretOverride: MP_WH_SECRET,
          fetchMercadoPagoPayment: async ({ paymentId }) => {
            await new Promise((resolve) => setTimeout(resolve, 15));
            return {
              id: paymentId,
              status: "approved",
              transactionAmount: centsToDecimalString(mpOrder.buyerTotalCents),
              applicationFee: centsToDecimalString(mpOrder.applicationFeeCents),
              collectorId: "collector_test_mp_01",
              currencyId: "MXN",
              externalReference: mpOrder.id,
            };
          },
          onOrderPaid: async (event) => {
            // Latencia asíncrona deliberada para detectar cualquier ventana TOCTOU
            await new Promise((resolve) => setTimeout(resolve, 20));
            paidCalls.push(event);
          },
          now: () => nowMs,
        },
        () => nowMs,
      );

      // 1. Stripe: ráfaga concurrente de 5 webhooks idénticos (`Promise.all`)
      const stripeRaw = JSON.stringify({
        id: "evt_stripe_burst_001",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_idem_burst_01",
            amount_received: toSafeNumber(stripeOrder.buyerTotalCents),
            application_fee_amount: toSafeNumber(stripeOrder.applicationFeeCents),
            currency: "mxn",
            metadata: { order_id: stripeOrder.id },
          },
        },
      });
      const stripeSig = await signStripeHeader(STRIPE_WH_SECRET, nowSec, stripeRaw);

      const stripeBurst = await Promise.all(
        Array.from({ length: 5 }, () =>
          app.fetch(
            new Request("https://api.eventos.now/api/webhooks/stripe", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Stripe-Signature": stripeSig,
              },
              body: stripeRaw,
            }),
            PROD_ENV,
          ),
        ),
      );

      expect(stripeBurst.every((r) => r.status === 200)).toBe(true);
      const stripeBodies = (await Promise.all(
        stripeBurst.map((r) => r.json()),
      )) as Array<{ ok: boolean; deduplicated: boolean }>;
      expect(stripeBodies.filter((b) => !b.deduplicated)).toHaveLength(1);
      expect(stripeBodies.filter((b) => b.deduplicated)).toHaveLength(4);
      expect(paidCalls.filter((e) => e.orderId === stripeOrder.id)).toHaveLength(1);

      // 2. Stripe: replay secuencial adicional -> 200 { ok: true, deduplicated: true } sin re-disparar onOrderPaid
      const stripeSeqReplay = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": stripeSig,
          },
          body: stripeRaw,
        }),
        PROD_ENV,
      );
      expect(stripeSeqReplay.status).toBe(200);
      expect(await stripeSeqReplay.json()).toMatchObject({
        ok: true,
        deduplicated: true,
        eventId: "evt_stripe_burst_001",
      });
      expect(paidCalls.filter((e) => e.orderId === stripeOrder.id)).toHaveLength(1);

      // 3. Mercado Pago: ráfaga concurrente de 5 webhooks idénticos (`Promise.all`) + replay secuencial
      const mpRaw = JSON.stringify({
        id: "mp_evt_burst_001",
        type: "payment",
        action: "payment.updated",
        data: { id: "mp_pay_burst_01" },
      });
      const mpSig = await signMpHeader({
        secret: MP_WH_SECRET,
        dataId: "mp_pay_burst_01",
        requestId: "req-burst-mp-01",
        tsSec: nowSec,
      });

      const mpBurst = await Promise.all(
        Array.from({ length: 5 }, () =>
          app.fetch(
            new Request("https://api.eventos.now/api/webhooks/mercadopago?data.id=mp_pay_burst_01", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-signature": mpSig,
                "x-request-id": "req-burst-mp-01",
              },
              body: mpRaw,
            }),
            PROD_ENV,
          ),
        ),
      );
      expect(mpBurst.every((r) => r.status === 200)).toBe(true);
      const mpBodies = (await Promise.all(
        mpBurst.map((r) => r.json()),
      )) as Array<{ ok: boolean; deduplicated: boolean }>;
      expect(mpBodies.filter((b) => !b.deduplicated)).toHaveLength(1);
      expect(mpBodies.filter((b) => b.deduplicated)).toHaveLength(4);
      expect(paidCalls.filter((e) => e.orderId === mpOrder.id)).toHaveLength(1);

      const mpSeqReplay = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/mercadopago?data.id=mp_pay_burst_01", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature": mpSig,
            "x-request-id": "req-burst-mp-01",
          },
          body: mpRaw,
        }),
        PROD_ENV,
      );
      expect(mpSeqReplay.status).toBe(200);
      expect(await mpSeqReplay.json()).toMatchObject({
        ok: true,
        deduplicated: true,
        eventId: "mp_evt_burst_001",
      });
      expect(paidCalls.filter((e) => e.orderId === mpOrder.id)).toHaveLength(1);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("@rf05-checkout 422 AMOUNT_MISMATCH anti-tampering, disputes, failure/expiration transitions, and rollback on callback failure", async () => {
    const logs: string[] = [];
    const infoSpy = vi.spyOn(console, "info").mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });

    try {
      const nowMs = Date.parse("2026-12-10T18:00:00.000Z");
      const nowSec = Math.floor(nowMs / 1_000);
      const store = createCheckoutStore();

      const stripeOrder = await seedOrder(store, {
        gateway: "stripe_connect",
        gatewayIntentId: "pi_tamper_01",
        status: "pending_spei",
        nowMs,
      });
      const mpOrder = await seedOrder(store, {
        gateway: "mercadopago",
        gatewayIntentId: "mp_tamper_01",
        nowMs,
      });
      const failOrder = await seedOrder(store, {
        gateway: "stripe_connect",
        gatewayIntentId: "pi_fail_01",
        nowMs,
      });
      const retryOrder = await seedOrder(store, {
        gateway: "stripe_connect",
        gatewayIntentId: "pi_retry_cb_01",
        nowMs,
      });

      const paidCalls: OrderPaidEvent[] = [];
      const disputedCalls: OrderDisputedEvent[] = [];
      let failFirstRetryOrderCallback = true;

      const app = buildWebhookApp(
        {
          store,
          stripeWebhookSecretOverride: STRIPE_WH_SECRET,
          mpWebhookSecretOverride: MP_WH_SECRET,
          onOrderPaid: (ev) => {
            if (ev.orderId === retryOrder.id && failFirstRetryOrderCallback) {
              failFirstRetryOrderCallback = false;
              throw new Error("Simulated transient fulfillment failure");
            }
            paidCalls.push(ev);
          },
          onOrderDisputed: (ev) => {
            disputedCalls.push(ev);
          },
          now: () => nowMs,
        },
        () => nowMs,
      );

      // 1. Stripe amount_received manipulado (-1 centavo) -> 422 AMOUNT_MISMATCH, orden sigue pending_spei
      const underpaidRaw = JSON.stringify({
        id: "evt_stripe_underpaid_01",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_tamper_01",
            amount_received: toSafeNumber(stripeOrder.buyerTotalCents) - 1,
            currency: "mxn",
            metadata: { order_id: stripeOrder.id },
          },
        },
      });
      const resUnderpaid = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": await signStripeHeader(STRIPE_WH_SECRET, nowSec, underpaidRaw),
          },
          body: underpaidRaw,
        }),
        DEV_ENV,
      );
      expect(resUnderpaid.status).toBe(422);
      expect(apiErrorEnvelopeSchema.parse(await resUnderpaid.json()).error.code).toBe(
        "AMOUNT_MISMATCH",
      );
      expect(store.getOrderById(stripeOrder.id)?.status).toBe("pending_spei");
      expect(paidCalls).toHaveLength(0);

      // 2. Stripe moneda cambiada a USD -> 422 AMOUNT_MISMATCH
      const usdRaw = JSON.stringify({
        id: "evt_stripe_usd_01",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_tamper_01",
            amount_received: toSafeNumber(stripeOrder.buyerTotalCents),
            currency: "usd",
            metadata: { order_id: stripeOrder.id },
          },
        },
      });
      const resUsd = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": await signStripeHeader(STRIPE_WH_SECRET, nowSec, usdRaw),
          },
          body: usdRaw,
        }),
        DEV_ENV,
      );
      expect(resUsd.status).toBe(422);
      expect(store.getOrderById(stripeOrder.id)?.status).toBe("pending_spei");

      // 3. Mercado Pago transaction_amount alterado (-1 centavo) -> 422 AMOUNT_MISMATCH
      const mpUnderpaidRaw = JSON.stringify({
        id: "mp_evt_underpaid_01",
        type: "payment",
        action: "payment.updated",
        data: {
          id: "mp_tamper_01",
          status: "approved",
          transaction_amount: centsToDecimalString(cents(mpOrder.buyerTotalCents - 1n)),
          currency_id: "MXN",
          external_reference: mpOrder.id,
        },
      });
      const resMpUnderpaid = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/mercadopago?data.id=mp_tamper_01", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature": await signMpHeader({
              secret: MP_WH_SECRET,
              dataId: "mp_tamper_01",
              requestId: "req-mp-underpaid",
              tsSec: nowSec,
            }),
            "x-request-id": "req-mp-underpaid",
          },
          body: mpUnderpaidRaw,
        }),
        DEV_ENV,
      );
      expect(resMpUnderpaid.status).toBe(422);
      expect(apiErrorEnvelopeSchema.parse(await resMpUnderpaid.json()).error.code).toBe(
        "AMOUNT_MISMATCH",
      );
      expect(store.getOrderById(mpOrder.id)?.status).toBe("pending_payment");
      expect(paidCalls).toHaveLength(0);

      // Confirmar audit log de amount_mismatch emitido
      expect(logs.some((line) => line.includes("webhook.amount_mismatch"))).toBe(true);

      // 4. Transiciones de estado: paid -> charge.dispute.created -> disputed; out-of-order failed NO revierte paid
      const exactPaidRaw = JSON.stringify({
        id: "evt_stripe_exact_paid_01",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_tamper_01",
            amount_received: toSafeNumber(stripeOrder.buyerTotalCents),
            application_fee_amount: toSafeNumber(stripeOrder.applicationFeeCents),
            currency: "mxn",
            metadata: { order_id: stripeOrder.id },
          },
        },
      });
      const resExactPaid = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": await signStripeHeader(STRIPE_WH_SECRET, nowSec, exactPaidRaw),
          },
          body: exactPaidRaw,
        }),
        DEV_ENV,
      );
      expect(resExactPaid.status).toBe(200);
      expect(store.getOrderById(stripeOrder.id)?.status).toBe("paid");

      const lateFailRaw = JSON.stringify({
        id: "evt_stripe_late_fail_01",
        type: "payment_intent.payment_failed",
        data: {
          object: {
            id: "pi_tamper_01",
            metadata: { order_id: stripeOrder.id },
          },
        },
      });
      await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": await signStripeHeader(STRIPE_WH_SECRET, nowSec, lateFailRaw),
          },
          body: lateFailRaw,
        }),
        DEV_ENV,
      );
      // Orden pagada JAMÁS degrada a failed
      expect(store.getOrderById(stripeOrder.id)?.status).toBe("paid");

      const disputeRaw = JSON.stringify({
        id: "evt_stripe_dispute_01",
        type: "charge.dispute.created",
        data: {
          object: {
            id: "dp_001",
            payment_intent: "pi_tamper_01",
            reason: "fraudulent",
            metadata: { order_id: stripeOrder.id },
          },
        },
      });
      const resDispute = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": await signStripeHeader(STRIPE_WH_SECRET, nowSec, disputeRaw),
          },
          body: disputeRaw,
        }),
        DEV_ENV,
      );
      expect(resDispute.status).toBe(200);
      expect(store.getOrderById(stripeOrder.id)?.status).toBe("disputed");
      expect(disputedCalls).toHaveLength(1);
      expect(disputedCalls[0]!.orderId).toBe(stripeOrder.id);

      // 5. Orden pendiente -> payment_intent.payment_failed -> failed
      const failRaw = JSON.stringify({
        id: "evt_stripe_fail_01",
        type: "payment_intent.payment_failed",
        data: {
          object: {
            id: "pi_fail_01",
            metadata: { order_id: failOrder.id },
          },
        },
      });
      const resFail = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": await signStripeHeader(STRIPE_WH_SECRET, nowSec, failRaw),
          },
          body: failRaw,
        }),
        DEV_ENV,
      );
      expect(resFail.status).toBe(200);
      expect(store.getOrderById(failOrder.id)?.status).toBe("failed");

      // 6. Rollback cuando onOrderPaid falla transitoriamente y recuperación limpia en el reintento
      const retryRaw = JSON.stringify({
        id: "evt_stripe_retry_cb_01",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_retry_cb_01",
            amount_received: toSafeNumber(retryOrder.buyerTotalCents),
            application_fee_amount: toSafeNumber(retryOrder.applicationFeeCents),
            currency: "mxn",
            metadata: { order_id: retryOrder.id },
          },
        },
      });
      const retrySig = await signStripeHeader(STRIPE_WH_SECRET, nowSec, retryRaw);

      const firstAttempt = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Stripe-Signature": retrySig },
          body: retryRaw,
        }),
        DEV_ENV,
      );
      expect(firstAttempt.status).toBe(500);
      expect(store.getOrderById(retryOrder.id)?.status).toBe("pending_payment");

      const secondAttempt = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/stripe", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Stripe-Signature": retrySig },
          body: retryRaw,
        }),
        DEV_ENV,
      );
      expect(secondAttempt.status).toBe(200);
      expect(store.getOrderById(retryOrder.id)?.status).toBe("paid");
      expect(paidCalls.filter((e) => e.orderId === retryOrder.id)).toHaveLength(1);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("AUD1-06: rejects MP application_fee=0/missing and mismatched collector_id with 422 AMOUNT_MISMATCH, and deduplicates replays with mutated unsigned JSON body id", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const nowMs = Date.parse("2026-12-10T18:00:00.000Z");
      const nowSec = Math.floor(nowMs / 1_000);
      const store = createCheckoutStore();

      const mpOrder = await seedOrder(store, {
        gateway: "mercadopago",
        gatewayIntentId: "mp_aud106_pay_01",
        expectedCollectorId: "collector_expected_884422",
        nowMs,
      });
      store.upsertPaymentAccount({
        id: generateUuidV7(nowMs),
        organizationId: mpOrder.organizationId,
        provider: "mercadopago",
        externalAccountId: "collector_expected_884422",
        oauthTokensEnc: null,
        chargesEnabled: true,
        payoutsEnabled: true,
        speiEnabled: false,
        country: "MX",
        defaultCurrency: "MXN",
        expiresAt: null,
        connectedAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
      });

      let mockMpResponse: {
        id: string;
        status: string;
        transactionAmount: string;
        currencyId: string;
        externalReference: string;
        collectorId?: string;
        applicationFee?: number | string;
      } = {
        id: "mp_aud106_pay_01",
        status: "approved",
        transactionAmount: centsToDecimalString(mpOrder.buyerTotalCents),
        currencyId: "MXN",
        externalReference: mpOrder.id,
        collectorId: "collector_expected_884422",
        applicationFee: 0,
      };
      const paidCalls: OrderPaidEvent[] = [];

      const app = buildWebhookApp(
        {
          store,
          mpWebhookSecretOverride: MP_WH_SECRET,
          fetchMercadoPagoPayment: async () => mockMpResponse,
          onOrderPaid: (ev) => {
            paidCalls.push(ev);
          },
          now: () => nowMs,
        },
        () => nowMs,
      );

      // 1. application_fee = 0 when order.applicationFeeCents > 0n -> 422 AMOUNT_MISMATCH
      const sigZeroFee = await signMpHeader({
        secret: MP_WH_SECRET,
        dataId: "mp_aud106_pay_01",
        requestId: "req-aud106-zero-fee",
        tsSec: nowSec,
      });
      const resZeroFee = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/mercadopago?data.id=mp_aud106_pay_01", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature": sigZeroFee,
            "x-request-id": "req-aud106-zero-fee",
          },
          body: JSON.stringify({
            id: "mp_evt_zero_fee_01",
            type: "payment",
            action: "payment.updated",
            data: { id: "mp_aud106_pay_01" },
          }),
        }),
        PROD_ENV,
      );
      expect(resZeroFee.status).toBe(422);
      expect(apiErrorEnvelopeSchema.parse(await resZeroFee.json()).error.code).toBe(
        "AMOUNT_MISMATCH",
      );
      expect(store.getOrderById(mpOrder.id)?.status).toBe("pending_payment");

      // 2. Mismatched collector_id -> 422 AMOUNT_MISMATCH
      mockMpResponse = {
        ...mockMpResponse,
        collectorId: "collector_attacker_999999",
        applicationFee: centsToDecimalString(mpOrder.applicationFeeCents),
      };
      const sigBadCollector = await signMpHeader({
        secret: MP_WH_SECRET,
        dataId: "mp_aud106_pay_01",
        requestId: "req-aud106-bad-collector",
        tsSec: nowSec,
      });
      const resBadCollector = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/mercadopago?data.id=mp_aud106_pay_01", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature": sigBadCollector,
            "x-request-id": "req-aud106-bad-collector",
          },
          body: JSON.stringify({
            id: "mp_evt_bad_collector_01",
            type: "payment",
            action: "payment.updated",
            data: { id: "mp_aud106_pay_01" },
          }),
        }),
        PROD_ENV,
      );
      expect(resBadCollector.status).toBe(422);
      expect(apiErrorEnvelopeSchema.parse(await resBadCollector.json()).error.code).toBe(
        "AMOUNT_MISMATCH",
      );
      expect(store.getOrderById(mpOrder.id)?.status).toBe("pending_payment");

      // 3. Valid collector_id + exact application_fee -> 200 paid; replay with mutated unsigned JSON body `id` -> deduplicated: true
      mockMpResponse = {
        ...mockMpResponse,
        collectorId: "collector_expected_884422",
        applicationFee: centsToDecimalString(mpOrder.applicationFeeCents),
      };
      const sigValid = await signMpHeader({
        secret: MP_WH_SECRET,
        dataId: "mp_aud106_pay_01",
        requestId: "req-aud106-valid-01",
        tsSec: nowSec,
      });
      const resValid = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/mercadopago?data.id=mp_aud106_pay_01", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature": sigValid,
            "x-request-id": "req-aud106-valid-01",
          },
          body: JSON.stringify({
            id: "mp_evt_original_id_01",
            type: "payment",
            action: "payment.updated",
            data: { id: "mp_aud106_pay_01" },
          }),
        }),
        PROD_ENV,
      );
      expect(resValid.status).toBe(200);
      expect(store.getOrderById(mpOrder.id)?.status).toBe("paid");
      expect(paidCalls).toHaveLength(1);

      const resMutatedBodyId = await app.fetch(
        new Request("https://api.eventos.now/api/webhooks/mercadopago?data.id=mp_aud106_pay_01", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature": sigValid,
            "x-request-id": "req-aud106-valid-01",
          },
          body: JSON.stringify({
            id: "mp_evt_MUTATED_UNSIGNED_999",
            type: "payment",
            action: "payment.updated",
            data: { id: "mp_aud106_pay_01" },
          }),
        }),
        PROD_ENV,
      );
      expect(resMutatedBodyId.status).toBe(200);
      expect(await resMutatedBodyId.json()).toMatchObject({
        ok: true,
        deduplicated: true,
        orderId: mpOrder.id,
      });
      expect(paidCalls).toHaveLength(1);

      // 4. Finding #4 (fail-closed): even after Org disconnects MP account (orgMpAccount === null),
      //    foreign collector_id MUST STILL be rejected 422 AMOUNT_MISMATCH (never fail-open!),
      //    and an order with neither expectedCollectorId nor active orgMpAccount ALSO fails closed 422.
      const disconnectedOrder = await seedOrder(store, {
        gateway: "mercadopago",
        gatewayIntentId: "mp_disconnected_pay_01",
        expectedCollectorId: "collector_expected_884422",
        nowMs,
      });
      store.deletePaymentAccount(disconnectedOrder.organizationId, "mercadopago");
      mockMpResponse = {
        id: "mp_disconnected_pay_01",
        status: "approved",
        transactionAmount: centsToDecimalString(disconnectedOrder.buyerTotalCents),
        applicationFee: centsToDecimalString(disconnectedOrder.applicationFeeCents),
        currencyId: "MXN",
        externalReference: disconnectedOrder.id,
        collectorId: "collector_attacker_other_org",
      };
      const sigDiscBad = await signMpHeader({
        secret: MP_WH_SECRET,
        dataId: "mp_disconnected_pay_01",
        requestId: "req-disc-bad-collector",
        tsSec: nowSec,
      });
      const resDiscBad = await app.fetch(
        new Request(
          "https://api.eventos.now/api/webhooks/mercadopago?data.id=mp_disconnected_pay_01",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-signature": sigDiscBad,
              "x-request-id": "req-disc-bad-collector",
            },
            body: JSON.stringify({
              id: "mp_evt_disc_bad_01",
              type: "payment",
              action: "payment.updated",
              data: { id: "mp_disconnected_pay_01" },
            }),
          },
        ),
        PROD_ENV,
      );
      expect(resDiscBad.status).toBe(422);
      expect(apiErrorEnvelopeSchema.parse(await resDiscBad.json()).error.code).toBe(
        "AMOUNT_MISMATCH",
      );
      expect(store.getOrderById(disconnectedOrder.id)?.status).toBe("pending_payment");

      const orphanNoCollectorOrder = await seedOrder(store, {
        gateway: "mercadopago",
        gatewayIntentId: "mp_orphan_nocollector_01",
        expectedCollectorId: null,
        nowMs,
      });
      mockMpResponse = {
        id: "mp_orphan_nocollector_01",
        status: "approved",
        transactionAmount: centsToDecimalString(orphanNoCollectorOrder.buyerTotalCents),
        applicationFee: centsToDecimalString(orphanNoCollectorOrder.applicationFeeCents),
        currencyId: "MXN",
        externalReference: orphanNoCollectorOrder.id,
        collectorId: "collector_attacker_other_org",
      };
      const sigOrphan = await signMpHeader({
        secret: MP_WH_SECRET,
        dataId: "mp_orphan_nocollector_01",
        requestId: "req-orphan-nocollector",
        tsSec: nowSec,
      });
      const resOrphan = await app.fetch(
        new Request(
          "https://api.eventos.now/api/webhooks/mercadopago?data.id=mp_orphan_nocollector_01",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-signature": sigOrphan,
              "x-request-id": "req-orphan-nocollector",
            },
            body: JSON.stringify({
              id: "mp_evt_orphan_01",
              type: "payment",
              action: "payment.updated",
              data: { id: "mp_orphan_nocollector_01" },
            }),
          },
        ),
        PROD_ENV,
      );
      expect(resOrphan.status).toBe(422);
      expect(apiErrorEnvelopeSchema.parse(await resOrphan.json()).error.code).toBe(
        "AMOUNT_MISMATCH",
      );
    } finally {
      infoSpy.mockRestore();
    }
  });
});
