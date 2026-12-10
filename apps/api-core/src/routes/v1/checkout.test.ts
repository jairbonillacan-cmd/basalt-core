/**
 * F1-006 (🔴 Tier Rojo) — Suite `@rf05-checkout` de Checkout Multi-Pasarela No Custodio.
 * Ejecuta sobre `workerd` (`vitest-pool-workers`) con WebCrypto real (`AES-256-GCM`, `HKDF`, `SHA-256`).
 *
 * Evidencia cubierta:
 * 1. `SPEI + card cent-exact breakdown proof`: Stripe Connect Destination Charges (`card`, `apple_pay`,
 *    `google_pay`, `spei` con `mx_bank_transfer` y CLABE) + Direct Charge (`Stripe-Account`) +
 *    Mercado Pago Split (`preference` `marketplace_fee` y `payment` `application_fee` con OAuth cifrado AAD).
 * 2. Bloqueos de seguridad: Tier 1 pagado `403 TIER_PAYMENTS_LOCKED`, pasarela faltante `403`,
 *    hold expirado `409 HOLD_EXPIRED`, `422 FEE_CALCULATION_MISMATCH`, evento gratuito `$0` sin pasarela,
 *    concurrencia `Promise.all` con `Idempotency-Key` (1 solo cobro), concurrencia multi-key sobre mismo hold,
 *    anti-IDOR en `POST /checkout/sessions` y `GET /orders/:orderId`, y cero fugas de PII/secretos en logs.
 */

import {
  ZERO_CENTS,
  apiErrorEnvelopeSchema,
  calculateOrderBreakdown,
  cents,
  generateUuidV7,
  toSafeNumber,
} from "@eventos/ticketing-domain";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { TEST_UNBOUND_FETCHER } from "../../test-env-helpers";
import {
  MercadoPagoAdapterError,
  centsToDecimalString,
  createMercadoPagoSplitCheckout,
  decimalToCentsStrict,
} from "../../adapters/mercadopago";
import {
  StripeAdapterError,
  createStripePaymentIntent,
} from "../../adapters/stripe";
import {
  createOnboardingStore,
  encryptOAuthTokenBundle,
  type OnboardingOrganizationRecord,
  type StoredPaymentAccountRecord,
} from "./orgs-onboarding";
import {
  createCheckoutRoutes,
  createCheckoutStore,
  type CheckoutAppEnv,
  type CheckoutSessionResponseDto,
  type OrderDetailDto,
  type OrderPaidEvent,
} from "./checkout";

const TEST_STRIPE_KEY = "stripe_test_platform_secret_fixture_01";
const TEST_OAUTH_MASTER_KEY = "test-only-checkout-oauth-aes256-gcm-master-key-32b";
const TEST_MP_ACCESS_TOKEN = "mp_test_organizer_oauth_bearer_token_01";
const TEST_CLABE = "646180111812345678";

const BASE_ENV: Env = {
  ENVIRONMENT: "development",
  BETTER_AUTH_URL: "http://127.0.0.1:8787",
  TURNSTILE_ALLOWED_HOSTNAMES: "eventos.now,studio.eventos.now",
  EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
  WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
  REALTIME: TEST_UNBOUND_FETCHER,
};

function buildOrg(overrides?: Partial<OnboardingOrganizationRecord>): OnboardingOrganizationRecord {
  const nowIso = "2026-12-10T18:00:00.000Z";
  return {
    id: generateUuidV7(),
    slug: "solaris-mx",
    displayName: "Solaris MX",
    city: "queretaro",
    category: "musica",
    legalName: "Solaris Experiencias S.A. de C.V.",
    rfc: "SEX240101AB1",
    taxRegimeCode: "601",
    bio: "Productora de eventos",
    supportWhatsapp: "+524421234567",
    trustTier: "tier_2",
    kycStatus: "verified",
    kycProviderRef: "kyc_ref_01",
    openSalesLimitCents: 15_000_000n,
    defaultCurrency: "MXN",
    historyMetrics: {
      completedEventsCount: 3,
      checkinRateBps: 8_500,
      disputeRateBps: 10,
    },
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
}

function buildStripeAccount(
  orgId: string,
  overrides?: Partial<StoredPaymentAccountRecord>,
): StoredPaymentAccountRecord {
  const nowIso = "2026-12-10T18:00:00.000Z";
  return {
    id: generateUuidV7(),
    organizationId: orgId,
    provider: "stripe_connect",
    externalAccountId: "acct_1SolarisMX001",
    oauthTokensEnc: null,
    chargesEnabled: true,
    payoutsEnabled: true,
    speiEnabled: true,
    country: "MX",
    defaultCurrency: "MXN",
    expiresAt: null,
    connectedAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
}

async function buildMpAccount(
  orgId: string,
  options?: {
    readonly accessToken?: string;
    readonly ciphertextOverride?: Uint8Array | null;
    readonly expiresAt?: string | null;
    readonly chargesEnabled?: boolean;
  },
): Promise<StoredPaymentAccountRecord> {
  const nowIso = "2026-12-10T18:00:00.000Z";
  const enc =
    options?.ciphertextOverride !== undefined
      ? options.ciphertextOverride
      : await encryptOAuthTokenBundle({
          masterKey: TEST_OAUTH_MASTER_KEY,
          orgId,
          provider: "mercadopago",
          bundle: {
            accessToken: options?.accessToken ?? TEST_MP_ACCESS_TOKEN,
            refreshToken: "mp_test_refresh_token_01",
            expiresAt: options?.expiresAt ?? "2027-06-01T00:00:00.000Z",
          },
        });
  return {
    id: generateUuidV7(),
    organizationId: orgId,
    provider: "mercadopago",
    externalAccountId: "mp_collector_889900",
    oauthTokensEnc: enc,
    chargesEnabled: options?.chargesEnabled ?? true,
    payoutsEnabled: true,
    speiEnabled: false,
    country: "MX",
    defaultCurrency: "MXN",
    expiresAt: options?.expiresAt ?? "2027-06-01T00:00:00.000Z",
    connectedAt: nowIso,
    updatedAt: nowIso,
  };
}

function createApp(
  routeOptions: Parameters<typeof createCheckoutRoutes>[0],
  nowMs: () => number,
): Hono<CheckoutAppEnv> {
  const app = new Hono<CheckoutAppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", generateUuidV7(nowMs()));
    await next();
  });
  app.route("/api/v1", createCheckoutRoutes(routeOptions));
  return app;
}

describe("apps/api-core/src/routes/v1/checkout - @rf05-checkout Multi-Gateway Non-Custodial Checkout", () => {
  it("@rf05-checkout SPEI + card cent-exact breakdown proof: Stripe Card, Apple Pay, Google Pay, SPEI mx_bank_transfer + CLABE and zero float", async () => {
    const logs: string[] = [];
    const infoSpy = vi.spyOn(console, "info").mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });

    try {
      const nowMs = Date.parse("2026-12-10T18:00:00.000Z");
      const store = createCheckoutStore();
      const onboardingStore = createOnboardingStore();
      const org = buildOrg({ trustTier: "tier_3" });
      onboardingStore.createOrganization(org);
      onboardingStore.upsertPaymentAccount(buildStripeAccount(org.id));

      const stripeRequests: Array<{
        readonly url: string;
        readonly headers: Record<string, string>;
        readonly form: URLSearchParams;
      }> = [];

      const app = createApp(
        {
          store,
          onboardingStore,
          stripeSecretKeyOverride: TEST_STRIPE_KEY,
          extendHold: async (_holdId, newTtlSeconds) => ({
            extended: true,
            expiresAtMs: nowMs + newTtlSeconds * 1_000,
          }),
          now: () => nowMs,
          stripeFetchImpl: async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            const rawHeaders = new Headers(init?.headers);
            const form = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
            if (url.endsWith("/v1/customers")) {
              return Response.json({ id: "cus_AutoCreatedGuestMX01" }, { status: 200 });
            }
            stripeRequests.push({
              url,
              headers: {
                authorization: rawHeaders.get("Authorization") ?? "",
                idempotencyKey: rawHeaders.get("Idempotency-Key") ?? "",
                stripeAccount: rawHeaders.get("Stripe-Account") ?? "",
              },
              form,
            });

            const amount = Number(form.get("amount"));
            const method = form.get("metadata[payment_method]");
            const piId = `pi_test_${stripeRequests.length}`;
            const payload: Record<string, unknown> = {
              id: piId,
              client_secret: `${piId}_secret_fixture_value`,
              status: method === "spei" ? "requires_action" : "requires_payment_method",
              amount,
              currency: "mxn",
            };
            if (method === "spei") {
              payload.next_action = {
                display_bank_transfer_instructions: {
                  amount_remaining: amount,
                  currency: "mxn",
                  reference: "EV-SPEI-998877",
                  hosted_instructions_url: "https://payments.stripe.com/bank_transfers/test",
                  financial_addresses: [
                    {
                      type: "spei",
                      spei: {
                        clabe: TEST_CLABE,
                        bank_name: "STP",
                      },
                    },
                  ],
                },
              };
            }
            return Response.json(payload, { status: 200 });
          },
        },
        () => nowMs,
      );

      // Carrito mixto: 1 Mesa VIP ($10,000 MXN) + 2 Generales ($950 MXN c/u)
      const cartItems = [
        {
          releaseId: generateUuidV7(nowMs),
          ticketTypeId: generateUuidV7(nowMs),
          name: "Mesa Viñedo (6 personas)",
          kind: "table" as const,
          qty: 1,
          unitPriceCents: cents(1_000_000),
        },
        {
          releaseId: generateUuidV7(nowMs),
          ticketTypeId: generateUuidV7(nowMs),
          name: "Acceso General · Fase 2",
          kind: "general" as const,
          qty: 2,
          unitPriceCents: cents(95_000),
        },
      ];

      const expectedCard = calculateOrderBreakdown({
        items: cartItems.map((i) => ({ kind: i.kind, unitPriceCents: i.unitPriceCents, quantity: i.qty })),
        method: "card",
        feeBearer: "buyer",
      });
      const expectedSpei = calculateOrderBreakdown({
        items: cartItems.map((i) => ({ kind: i.kind, unitPriceCents: i.unitPriceCents, quantity: i.qty })),
        method: "spei",
        feeBearer: "buyer",
      });

      expect(expectedSpei.speiSavingsCents).toBeGreaterThan(0n);
      expect(expectedSpei.buyerTotalCents).toBeLessThan(expectedCard.buyerTotalCents);

      // 1. Checkout Stripe Card
      const holdCardId = generateUuidV7(nowMs);
      await store.registerHold({
        holdId: holdCardId,
        holdToken: "hold-token-card-01",
        sessionId: "sess_buyer_card_01",
        orderCode: "EV-CARD01",
        eventId: generateUuidV7(nowMs),
        eventSlug: "solaris-sessions",
        eventTitle: "Solaris Sessions",
        organizationId: org.id,
        expiresAtMs: nowMs + 600_000,
        items: cartItems,
      });

      const resCard = await app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-checkout-card-0001",
            "X-Hold-Token": "hold-token-card-01",
            "X-Session-Id": "sess_buyer_card_01",
          },
          body: JSON.stringify({
            holdId: holdCardId,
            paymentMethod: "card",
            buyerEmail: "Ana.Perez@Example.com",
            buyerName: "Ana Pérez",
            rpCode: "DJ_Marco-01",
            expectedTotalCents: toSafeNumber(expectedCard.buyerTotalCents),
          }),
        }),
        BASE_ENV,
      );

      expect(resCard.status).toBe(201);
      const cardDto = (await resCard.json()) as CheckoutSessionResponseDto;
      expect(cardDto.status).toBe("pending_payment");
      expect(cardDto.gateway).toBe("stripe_connect");
      expect(cardDto.rpCode).toBe("dj_marco-01");
      expect(cardDto.freeFulfilled).toBe(false);
      expect(cardDto.breakdown.buyerTotalCents).toBe(toSafeNumber(expectedCard.buyerTotalCents));
      expect(cardDto.breakdown.applicationFeeCents).toBe(toSafeNumber(expectedCard.applicationFeeCents));
      expect(cardDto.breakdown.organizerNetCents).toBe(toSafeNumber(expectedCard.organizerNetCents));
      // Invariante contable cent-exact
      expect(cardDto.breakdown.buyerTotalCents).toBe(
        cardDto.breakdown.organizerNetCents +
          cardDto.breakdown.platformFeeCents +
          cardDto.breakdown.platformVatCents +
          cardDto.breakdown.gatewayFeeCents +
          cardDto.breakdown.gatewayVatCents,
      );

      const stripeCardReq = stripeRequests[0]!;
      expect(stripeCardReq.url).toBe("https://api.stripe.com/v1/payment_intents");
      expect(stripeCardReq.headers.authorization).toBe(`Bearer ${TEST_STRIPE_KEY}`);
      expect(stripeCardReq.headers.idempotencyKey).toBe(`order:${cardDto.orderId}:attempt:1`);
      expect(stripeCardReq.form.get("transfer_data[destination]")).toBe("acct_1SolarisMX001");
      expect(stripeCardReq.form.get("amount")).toBe(expectedCard.buyerTotalCents.toString());
      expect(stripeCardReq.form.get("application_fee_amount")).toBe(
        expectedCard.applicationFeeCents.toString(),
      );
      expect(stripeCardReq.form.get("payment_method_types[0]")).toBe("card");

      // 2. Checkout Apple Pay & Google Pay (automatic_payment_methods)
      for (const walletMethod of ["apple_pay", "google_pay"] as const) {
        const walletHoldId = generateUuidV7(nowMs);
        await store.registerHold({
          holdId: walletHoldId,
          holdToken: `hold-token-${walletMethod}`,
          sessionId: `sess_${walletMethod}_01`,
          orderCode: walletMethod === "apple_pay" ? "EV-APAY01" : "EV-GPAY01",
          eventId: generateUuidV7(nowMs),
          eventSlug: "solaris-sessions",
          eventTitle: "Solaris Sessions",
          organizationId: org.id,
          expiresAtMs: nowMs + 600_000,
          items: [cartItems[1]!],
        });

        const resWallet = await app.fetch(
          new Request("https://api.eventos.now/api/v1/checkout/sessions", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": `idem-checkout-${walletMethod}-001`,
              "X-Hold-Token": `hold-token-${walletMethod}`,
              "X-Session-Id": `sess_${walletMethod}_01`,
            },
            body: JSON.stringify({
              holdId: walletHoldId,
              paymentMethod: walletMethod,
              buyerEmail: "wallet@example.com",
              buyerName: "Comprador Wallet",
            }),
          }),
          BASE_ENV,
        );
        expect(resWallet.status).toBe(201);
        const lastReq = stripeRequests[stripeRequests.length - 1]!;
        expect(lastReq.form.get("automatic_payment_methods[enabled]")).toBe("true");
        expect(lastReq.form.get("automatic_payment_methods[allow_redirects]")).toBe("never");
        expect(lastReq.form.get("transfer_data[destination]")).toBe("acct_1SolarisMX001");
      }

      // 3. Checkout Stripe SPEI (customer_balance + mx_bank_transfer + CLABE + speiSavingsCents > 0)
      const holdSpeiId = generateUuidV7(nowMs);
      await store.registerHold({
        holdId: holdSpeiId,
        holdToken: "hold-token-spei-01",
        sessionId: "sess_buyer_spei_01",
        orderCode: "EV-SPEI01",
        eventId: generateUuidV7(nowMs),
        eventSlug: "solaris-sessions",
        eventTitle: "Solaris Sessions",
        organizationId: org.id,
        expiresAtMs: nowMs + 600_000,
        items: cartItems,
      });

      const resSpei = await app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-checkout-spei-0001",
            "X-Hold-Token": "hold-token-spei-01",
            "X-Session-Id": "sess_buyer_spei_01",
          },
          body: JSON.stringify({
            holdId: holdSpeiId,
            paymentMethod: "spei",
            buyerEmail: "vip.buyer@example.com",
            buyerName: "Comprador VIP",
            speiExpirationSeconds: 1_800,
          }),
        }),
        BASE_ENV,
      );

      expect(resSpei.status).toBe(201);
      const speiDto = (await resSpei.json()) as CheckoutSessionResponseDto;
      expect(speiDto.status).toBe("pending_spei");
      expect(speiDto.breakdown.buyerTotalCents).toBe(toSafeNumber(expectedSpei.buyerTotalCents));
      expect(speiDto.breakdown.applicationFeeCents).toBe(toSafeNumber(expectedSpei.applicationFeeCents));
      expect(speiDto.breakdown.speiSavingsCents).toBe(toSafeNumber(expectedSpei.speiSavingsCents));
      expect(speiDto.breakdown.speiSavingsCents).toBeGreaterThan(0);
      expect(speiDto.spei?.clabe).toBe(TEST_CLABE);
      expect(speiDto.spei?.reference).toBe("EV-SPEI-998877");
      expect(speiDto.spei?.expiresAt).toBe(new Date(nowMs + 1_800 * 1_000).toISOString());

      const stripeSpeiReq = stripeRequests[stripeRequests.length - 1]!;
      expect(stripeSpeiReq.form.get("payment_method_types[0]")).toBe("customer_balance");
      expect(stripeSpeiReq.form.get("payment_method_options[customer_balance][funding_type]")).toBe(
        "bank_transfer",
      );
      expect(
        stripeSpeiReq.form.get("payment_method_options[customer_balance][bank_transfer][type]"),
      ).toBe("mx_bank_transfer");
      expect(stripeSpeiReq.form.get("customer")).toBe("cus_AutoCreatedGuestMX01");
      expect(stripeSpeiReq.form.get("confirm")).toBe("true");
      expect(stripeSpeiReq.form.get("amount")).toBe(expectedSpei.buyerTotalCents.toString());
      expect(stripeSpeiReq.form.get("application_fee_amount")).toBe(
        expectedSpei.applicationFeeCents.toString(),
      );

      // Verificar Direct Charge con cabecera Stripe-Account en el adaptador Stripe
      let capturedDirectHeader = "";
      let capturedTransferDest: string | null = "not-checked";
      await createStripePaymentIntent({
        secretKey: TEST_STRIPE_KEY,
        stripeAccountId: "acct_1DirectCharge01",
        chargeMode: "direct",
        paymentMethod: "card",
        amountCents: cents(50_000),
        applicationFeeCents: cents(3_480),
        idempotencyKey: "order:direct-test:attempt:1",
        orderId: generateUuidV7(nowMs),
        orderCode: "EV-DIR001",
        eventId: generateUuidV7(nowMs),
        organizationId: org.id,
        buyerEmail: "direct@example.com",
        fetchImpl: async (_url, init) => {
          capturedDirectHeader = new Headers(init?.headers).get("Stripe-Account") ?? "";
          capturedTransferDest = new URLSearchParams(String(init?.body ?? "")).get(
            "transfer_data[destination]",
          );
          return Response.json({
            id: "pi_direct_01",
            client_secret: "pi_direct_01_secret",
            status: "requires_payment_method",
            amount: 50_000,
            currency: "mxn",
          });
        },
      });
      expect(capturedDirectHeader).toBe("acct_1DirectCharge01");
      expect(capturedTransferDest).toBeNull();

      // Verificar GET /api/v1/orders/:orderId devuelve breakdown + SPEI sin exponer secretos
      const getSpeiOrder = await app.fetch(
        new Request(`https://api.eventos.now/api/v1/orders/${speiDto.orderId}`, {
          headers: {
            "X-Order-Token": speiDto.orderAccessToken,
          },
        }),
        BASE_ENV,
      );
      expect(getSpeiOrder.status).toBe(200);
      const orderDetail = (await getSpeiOrder.json()) as OrderDetailDto;
      expect(orderDetail.orderId).toBe(speiDto.orderId);
      expect(orderDetail.status).toBe("pending_spei");
      expect(orderDetail.spei?.clabe).toBe(TEST_CLABE);
      expect(orderDetail.breakdown.buyerTotalCents).toBe(toSafeNumber(expectedSpei.buyerTotalCents));
      expect("orderAccessToken" in orderDetail).toBe(false);
      expect("clientSecret" in orderDetail).toBe(false);

      // Zero PII y cero secretos en todos los logs capturados
      const joinedLogs = logs.join("\n");
      expect(joinedLogs).not.toContain(TEST_STRIPE_KEY);
      expect(joinedLogs).not.toContain(TEST_CLABE);
      expect(joinedLogs).not.toContain("secret_fixture_value");
      expect(joinedLogs).not.toContain("Ana.Perez@Example.com");
      expect(joinedLogs).not.toContain("vip.buyer@example.com");
      expect(joinedLogs).not.toContain(speiDto.orderAccessToken);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("@rf05-checkout SPEI + card cent-exact breakdown proof: Mercado Pago Split (preference + payment modes) with encrypted OAuth AAD & cross-tenant rejection", async () => {
    const logs: string[] = [];
    const infoSpy = vi.spyOn(console, "info").mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });

    try {
      // Pure integer decimal roundtrip sin deriva IEEE-754
      expect(centsToDecimalString(cents(0))).toBe("0.00");
      expect(centsToDecimalString(cents(5))).toBe("0.05");
      expect(centsToDecimalString(cents(1_999))).toBe("19.99");
      expect(centsToDecimalString(cents(10_440))).toBe("104.40");
      expect(decimalToCentsStrict(19.99)).toBe(cents(1_999));
      expect(decimalToCentsStrict("104.40")).toBe(cents(10_440));
      expect(decimalToCentsStrict(1094.8)).toBe(cents(109_480));
      expect(decimalToCentsStrict("12.345")).toBeNull();
      expect(decimalToCentsStrict(-10)).toBeNull();

      const nowMs = Date.parse("2026-12-10T18:00:00.000Z");
      const store = createCheckoutStore();
      const orgA = buildOrg({ slug: "org-mp-a" });
      const orgB = buildOrg({ slug: "org-mp-b" });
      store.upsertOrganization(orgA);
      store.upsertOrganization(orgB);
      store.upsertPaymentAccount(await buildMpAccount(orgA.id));

      const mpCaptured: Array<{
        readonly url: string;
        readonly authHeader: string;
        readonly idemKey: string;
        readonly body: Record<string, unknown>;
      }> = [];

      const app = createApp(
        {
          store,
          oauthEncryptionKeyOverride: TEST_OAUTH_MASTER_KEY,
          now: () => nowMs,
          mpFetchImpl: async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            const headers = new Headers(init?.headers);
            const parsedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            mpCaptured.push({
              url,
              authHeader: headers.get("Authorization") ?? "",
              idemKey: headers.get("X-Idempotency-Key") ?? "",
              body: parsedBody,
            });
            if (url.endsWith("/checkout/preferences")) {
              return Response.json({
                id: "pref_mp_split_001",
                init_point: "https://www.mercadopago.com.mx/checkout/v1/redirect?pref_id=pref_mp_split_001",
              });
            }
            return Response.json({
              id: 987654321,
              status: "pending",
            });
          },
        },
        () => nowMs,
      );

      const items = [
        {
          releaseId: generateUuidV7(nowMs),
          ticketTypeId: generateUuidV7(nowMs),
          name: "General Fase 1",
          kind: "general" as const,
          qty: 2,
          unitPriceCents: cents(95_000),
        },
      ];
      const expectedMp = calculateOrderBreakdown({
        items: items.map((i) => ({ kind: i.kind, unitPriceCents: i.unitPriceCents, quantity: i.qty })),
        method: "mp_wallet",
        feeBearer: "buyer",
      });

      // Modo 1: Checkout Pro preference (`marketplace_fee` cent-exact)
      const holdPrefId = generateUuidV7(nowMs);
      await store.registerHold({
        holdId: holdPrefId,
        holdToken: "hold-mp-pref-01",
        sessionId: "sess_mp_pref_01",
        orderCode: "EV-MP0001",
        eventId: generateUuidV7(nowMs),
        eventSlug: "nocturna-fest",
        eventTitle: "Nocturna Fest",
        organizationId: orgA.id,
        expiresAtMs: nowMs + 600_000,
        items,
      });

      const resPref = await app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-mp-pref-0001",
            "X-Hold-Token": "hold-mp-pref-01",
            "X-Session-Id": "sess_mp_pref_01",
          },
          body: JSON.stringify({
            holdId: holdPrefId,
            paymentMethod: "mercadopago",
            buyerEmail: "mp.buyer@example.com",
            buyerName: "Luis Gómez",
            mpMode: "preference",
          }),
        }),
        BASE_ENV,
      );

      expect(resPref.status).toBe(201);
      const prefDto = (await resPref.json()) as CheckoutSessionResponseDto;
      expect(prefDto.gateway).toBe("mercadopago");
      expect(prefDto.mpPreferenceId).toBe("pref_mp_split_001");
      expect(prefDto.breakdown.buyerTotalCents).toBe(toSafeNumber(expectedMp.buyerTotalCents));
      expect(prefDto.breakdown.applicationFeeCents).toBe(toSafeNumber(expectedMp.applicationFeeCents));

      const prefReq = mpCaptured[0]!;
      expect(prefReq.url).toBe("https://api.mercadopago.com/checkout/preferences");
      expect(prefReq.authHeader).toBe(`Bearer ${TEST_MP_ACCESS_TOKEN}`);
      expect(prefReq.idemKey).toBe(`order:${prefDto.orderId}:attempt:1`);
      expect(decimalToCentsStrict(prefReq.body.marketplace_fee)).toBe(expectedMp.applicationFeeCents);
      expect(prefReq.body.external_reference).toBe(prefDto.orderId);

      // Modo 2: Direct Payments API (`application_fee` + `transaction_amount` cent-exact)
      const holdPayId = generateUuidV7(nowMs);
      await store.registerHold({
        holdId: holdPayId,
        holdToken: "hold-mp-pay-01",
        sessionId: "sess_mp_pay_01",
        orderCode: "EV-MP0002",
        eventId: generateUuidV7(nowMs),
        eventSlug: "nocturna-fest",
        eventTitle: "Nocturna Fest",
        organizationId: orgA.id,
        expiresAtMs: nowMs + 600_000,
        items,
      });

      const resPay = await app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-mp-pay-0001",
            "X-Hold-Token": "hold-mp-pay-01",
            "X-Session-Id": "sess_mp_pay_01",
          },
          body: JSON.stringify({
            holdId: holdPayId,
            paymentMethod: "mercadopago",
            buyerEmail: "mp.direct@example.com",
            buyerName: "Sofía Ruiz",
            mpMode: "payment",
          }),
        }),
        BASE_ENV,
      );

      expect(resPay.status).toBe(201);
      const payDto = (await resPay.json()) as CheckoutSessionResponseDto;
      expect(payDto.providerPaymentId).toBe("987654321");

      const payReq = mpCaptured[1]!;
      expect(payReq.url).toBe("https://api.mercadopago.com/v1/payments");
      expect(payReq.authHeader).toBe(`Bearer ${TEST_MP_ACCESS_TOKEN}`);
      expect(payReq.idemKey).toBe(`order:${payDto.orderId}:attempt:1`);
      expect(decimalToCentsStrict(payReq.body.application_fee)).toBe(expectedMp.applicationFeeCents);
      expect(decimalToCentsStrict(payReq.body.transaction_amount)).toBe(expectedMp.buyerTotalCents);

      // Cross-tenant ciphertext swap: usar ciphertext cifrado para orgA dentro de orgB -> AAD falla!
      const orgAAccount = store.getPaymentAccount(orgA.id, "mercadopago")!;
      await expect(
        createMercadoPagoSplitCheckout({
          organizationId: orgB.id,
          oauthTokensEnc: orgAAccount.oauthTokensEnc,
          encryptionMasterKey: TEST_OAUTH_MASTER_KEY,
          orderId: generateUuidV7(nowMs),
          orderCode: "EV-SWAP01",
          eventId: generateUuidV7(nowMs),
          eventTitle: "Swap Test",
          buyerTotalCents: expectedMp.buyerTotalCents,
          applicationFeeCents: expectedMp.applicationFeeCents,
          buyerEmail: "swap@example.com",
          buyerName: "Swap Test",
          idempotencyKey: "order:swap-test:attempt:1",
          nowMs,
        }),
      ).rejects.toMatchObject({
        name: "MercadoPagoAdapterError",
        code: "MP_OAUTH_DECRYPT_FAILED",
      });

      // Zero leaks del token OAuth descifrado ni PII en logs
      const joinedLogs = logs.join("\n");
      expect(joinedLogs).not.toContain(TEST_MP_ACCESS_TOKEN);
      expect(joinedLogs).not.toContain(TEST_OAUTH_MASTER_KEY);
      expect(joinedLogs).not.toContain("mp.buyer@example.com");
      expect(joinedLogs).not.toContain("mp.direct@example.com");
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("@rf05-checkout guards: Tier 1 403 TIER_PAYMENTS_LOCKED, free event $0 auto-paid, 409 HOLD_EXPIRED, 422 FEE_CALCULATION_MISMATCH, and adapter validation errors", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const nowMs = Date.parse("2026-12-10T18:00:00.000Z");
      const store = createCheckoutStore();
      const paidEvents: OrderPaidEvent[] = [];
      let gatewayFetchCalls = 0;

      const tier1Org = buildOrg({
        slug: "tier1-promoter",
        trustTier: "tier_1",
        kycStatus: "none",
      });
      const tier2StripeOnlyOrg = buildOrg({
        slug: "tier2-stripe-only",
        trustTier: "tier_2",
        kycStatus: "verified",
      });
      store.upsertOrganization(tier1Org);
      store.upsertOrganization(tier2StripeOnlyOrg);
      store.upsertPaymentAccount(buildStripeAccount(tier2StripeOnlyOrg.id, { speiEnabled: false }));

      const app = createApp(
        {
          store,
          stripeSecretKeyOverride: TEST_STRIPE_KEY,
          oauthEncryptionKeyOverride: TEST_OAUTH_MASTER_KEY,
          now: () => nowMs,
          onOrderPaid: (ev) => {
            paidEvents.push(ev);
          },
          stripeFetchImpl: async () => {
            gatewayFetchCalls += 1;
            return Response.json({});
          },
          mpFetchImpl: async () => {
            gatewayFetchCalls += 1;
            return Response.json({});
          },
        },
        () => nowMs,
      );

      // 1. Tier 1 intentando pago -> 403 TIER_PAYMENTS_LOCKED (sin llamar pasarela)
      const tier1PaidHoldId = generateUuidV7(nowMs);
      await store.registerHold({
        holdId: tier1PaidHoldId,
        holdToken: "hold-t1-paid",
        sessionId: "sess_t1_paid",
        orderCode: "EV-T1PAID",
        eventId: generateUuidV7(nowMs),
        eventSlug: "evento-t1",
        eventTitle: "Evento T1",
        organizationId: tier1Org.id,
        expiresAtMs: nowMs + 600_000,
        items: [
          {
            releaseId: generateUuidV7(nowMs),
            ticketTypeId: generateUuidV7(nowMs),
            name: "General",
            kind: "general",
            qty: 1,
            unitPriceCents: cents(50_000),
          },
        ],
      });

      const resTier1Paid = await app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-t1-paid-0001",
            "X-Hold-Token": "hold-t1-paid",
            "X-Session-Id": "sess_t1_paid",
          },
          body: JSON.stringify({
            holdId: tier1PaidHoldId,
            paymentMethod: "card",
            buyerEmail: "buyer@example.com",
            buyerName: "Comprador",
          }),
        }),
        BASE_ENV,
      );
      expect(resTier1Paid.status).toBe(403);
      const t1Err = apiErrorEnvelopeSchema.parse(await resTier1Paid.json());
      expect(t1Err.error.code).toBe("TIER_PAYMENTS_LOCKED");
      expect(gatewayFetchCalls).toBe(0);

      // 2. Tier 2 con Stripe sin SPEI intentando SPEI o Mercado Pago no conectado -> 403 TIER_PAYMENTS_LOCKED
      const t2HoldId = generateUuidV7(nowMs);
      await store.registerHold({
        holdId: t2HoldId,
        holdToken: "hold-t2-missing-gw",
        sessionId: "sess_t2_missing_gw",
        orderCode: "EV-T2NOGW",
        eventId: generateUuidV7(nowMs),
        eventSlug: "evento-t2",
        eventTitle: "Evento T2",
        organizationId: tier2StripeOnlyOrg.id,
        expiresAtMs: nowMs + 600_000,
        items: [
          {
            releaseId: generateUuidV7(nowMs),
            ticketTypeId: generateUuidV7(nowMs),
            name: "General",
            kind: "general",
            qty: 1,
            unitPriceCents: cents(100_000),
          },
        ],
      });

      const resSpeiLocked = await app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-t2-spei-locked",
            "X-Hold-Token": "hold-t2-missing-gw",
            "X-Session-Id": "sess_t2_missing_gw",
          },
          body: JSON.stringify({
            holdId: t2HoldId,
            paymentMethod: "spei",
            buyerEmail: "buyer@example.com",
            buyerName: "Comprador",
          }),
        }),
        BASE_ENV,
      );
      expect(resSpeiLocked.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await resSpeiLocked.json()).error.code).toBe(
        "TIER_PAYMENTS_LOCKED",
      );

      const resMpLocked = await app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-t2-mp-locked",
            "X-Hold-Token": "hold-t2-missing-gw",
            "X-Session-Id": "sess_t2_missing_gw",
          },
          body: JSON.stringify({
            holdId: t2HoldId,
            paymentMethod: "mercadopago",
            buyerEmail: "buyer@example.com",
            buyerName: "Comprador",
          }),
        }),
        BASE_ENV,
      );
      expect(resMpLocked.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await resMpLocked.json()).error.code).toBe(
        "TIER_PAYMENTS_LOCKED",
      );

      // 3. expectedTotalCents manipulado -> 422 FEE_CALCULATION_MISMATCH
      const resMismatch = await app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-t2-fee-mismatch",
            "X-Hold-Token": "hold-t2-missing-gw",
            "X-Session-Id": "sess_t2_missing_gw",
          },
          body: JSON.stringify({
            holdId: t2HoldId,
            paymentMethod: "card",
            buyerEmail: "buyer@example.com",
            buyerName: "Comprador",
            expectedTotalCents: 100,
          }),
        }),
        BASE_ENV,
      );
      expect(resMismatch.status).toBe(422);
      expect(apiErrorEnvelopeSchema.parse(await resMismatch.json()).error.code).toBe(
        "FEE_CALCULATION_MISMATCH",
      );

      // 4. Evento gratuito ($0) en Tier 1 -> confirma paid sin tocar pasarela + invoca onOrderPaid 1 vez
      const freeHoldId = generateUuidV7(nowMs);
      await store.registerHold({
        holdId: freeHoldId,
        holdToken: "hold-free-t1",
        sessionId: "sess_free_t1",
        orderCode: "EV-FREE01",
        eventId: generateUuidV7(nowMs),
        eventSlug: "meetup-gratis",
        eventTitle: "Meetup Gratuito",
        organizationId: tier1Org.id,
        expiresAtMs: nowMs + 600_000,
        items: [
          {
            releaseId: generateUuidV7(nowMs),
            ticketTypeId: generateUuidV7(nowMs),
            name: "Registro Gratuito",
            kind: "cortesia",
            qty: 2,
            unitPriceCents: ZERO_CENTS,
          },
        ],
      });

      const resFree = await app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-free-t1-0001",
            "X-Hold-Token": "hold-free-t1",
            "X-Session-Id": "sess_free_t1",
          },
          body: JSON.stringify({
            holdId: freeHoldId,
            paymentMethod: "free",
            buyerEmail: "guest@example.com",
            buyerName: "Invitado",
          }),
        }),
        BASE_ENV,
      );
      expect(resFree.status).toBe(201);
      const freeDto = (await resFree.json()) as CheckoutSessionResponseDto;
      expect(freeDto.status).toBe("paid");
      expect(freeDto.gateway).toBe("free");
      expect(freeDto.freeFulfilled).toBe(true);
      expect(freeDto.breakdown.buyerTotalCents).toBe(0);
      expect(gatewayFetchCalls).toBe(0);
      expect(paidEvents).toHaveLength(1);
      expect(paidEvents[0]!.orderId).toBe(freeDto.orderId);

      // 5. Hold expirado -> 409 HOLD_EXPIRED
      const expiredHoldId = generateUuidV7(nowMs);
      await store.registerHold({
        holdId: expiredHoldId,
        holdToken: "hold-expired-01",
        sessionId: "sess_expired_01",
        orderCode: "EV-EXP001",
        eventId: generateUuidV7(nowMs),
        eventSlug: "evento-exp",
        eventTitle: "Evento Expirado",
        organizationId: tier2StripeOnlyOrg.id,
        expiresAtMs: nowMs - 1,
        items: [
          {
            releaseId: generateUuidV7(nowMs),
            ticketTypeId: generateUuidV7(nowMs),
            name: "General",
            kind: "general",
            qty: 1,
            unitPriceCents: cents(50_000),
          },
        ],
      });

      const resExpired = await app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-expired-0001",
            "X-Hold-Token": "hold-expired-01",
            "X-Session-Id": "sess_expired_01",
          },
          body: JSON.stringify({
            holdId: expiredHoldId,
            paymentMethod: "card",
            buyerEmail: "late@example.com",
            buyerName: "Tarde",
          }),
        }),
        BASE_ENV,
      );
      expect(resExpired.status).toBe(409);
      expect(apiErrorEnvelopeSchema.parse(await resExpired.json()).error.code).toBe("HOLD_EXPIRED");

      // 6. Errores de validación de adaptadores tipados
      await expect(
        createStripePaymentIntent({
          secretKey: "",
          stripeAccountId: "acct_1Valid001",
          paymentMethod: "card",
          amountCents: cents(10_000),
          applicationFeeCents: cents(500),
          idempotencyKey: "idem-key-valid-01",
          orderId: generateUuidV7(nowMs),
          orderCode: "EV-ERR1",
          eventId: generateUuidV7(nowMs),
          organizationId: tier2StripeOnlyOrg.id,
          buyerEmail: "a@b.com",
        }),
      ).rejects.toBeInstanceOf(StripeAdapterError);

      await expect(
        createMercadoPagoSplitCheckout({
          organizationId: tier2StripeOnlyOrg.id,
          oauthTokensEnc: null,
          encryptionMasterKey: TEST_OAUTH_MASTER_KEY,
          orderId: generateUuidV7(nowMs),
          orderCode: "EV-ERR2",
          eventId: generateUuidV7(nowMs),
          eventTitle: "Err",
          buyerTotalCents: cents(10_000),
          applicationFeeCents: cents(500),
          buyerEmail: "a@b.com",
          buyerName: "A",
          idempotencyKey: "idem-key-valid-02",
        }),
      ).rejects.toBeInstanceOf(MercadoPagoAdapterError);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("@rf05-checkout concurrency & anti-IDOR: Promise.all Idempotency-Key single charge, same-hold dual-key race blocked, and GET /orders/:orderId 403/404", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const nowMs = Date.parse("2026-12-10T18:00:00.000Z");
      const store = createCheckoutStore();
      const org = buildOrg({ trustTier: "tier_3" });
      store.upsertOrganization(org);
      store.upsertPaymentAccount(buildStripeAccount(org.id));

      let stripeCalls = 0;
      const app = createApp(
        {
          store,
          stripeSecretKeyOverride: TEST_STRIPE_KEY,
          now: () => nowMs,
          stripeFetchImpl: async (_url, init) => {
            stripeCalls += 1;
            // Latencia artificial para forzar solapamiento real entre los 5 requests concurrentes
            await new Promise((resolve) => setTimeout(resolve, 25));
            const form = new URLSearchParams(String(init?.body ?? ""));
            return Response.json({
              id: `pi_race_${stripeCalls}`,
              client_secret: `pi_race_${stripeCalls}_secret`,
              status: "requires_payment_method",
              amount: Number(form.get("amount")),
              currency: "mxn",
            });
          },
        },
        () => nowMs,
      );

      const holdId = generateUuidV7(nowMs);
      await store.registerHold({
        holdId,
        holdToken: "hold-token-race-01",
        sessionId: "sess_race_owner_01",
        orderCode: "EV-RACE01",
        eventId: generateUuidV7(nowMs),
        eventSlug: "race-event",
        eventTitle: "Race Event",
        organizationId: org.id,
        expiresAtMs: nowMs + 600_000,
        items: [
          {
            releaseId: generateUuidV7(nowMs),
            ticketTypeId: generateUuidV7(nowMs),
            name: "General",
            kind: "general",
            qty: 1,
            unitPriceCents: cents(80_000),
          },
        ],
      });

      const makeReq = (idemKey: string, overrides?: { holdToken?: string; sessionId?: string; email?: string }) =>
        app.fetch(
          new Request("https://api.eventos.now/api/v1/checkout/sessions", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": idemKey,
              "X-Hold-Token": overrides?.holdToken ?? "hold-token-race-01",
              "X-Session-Id": overrides?.sessionId ?? "sess_race_owner_01",
            },
            body: JSON.stringify({
              holdId,
              paymentMethod: "card",
              buyerEmail: overrides?.email ?? "owner@example.com",
              buyerName: "Owner",
            }),
          }),
          BASE_ENV,
        );

      // 1. Ráfaga concurrente de 5 requests idénticos con la misma Idempotency-Key -> EXACTAMENTE 1 llamada a Stripe
      const burst = await Promise.all(
        Array.from({ length: 5 }, () => makeReq("idem-concurrent-burst-001")),
      );
      expect(burst.every((r) => r.status === 201)).toBe(true);
      expect(stripeCalls).toBe(1);

      const payloads = (await Promise.all(
        burst.map((r) => r.json()),
      )) as CheckoutSessionResponseDto[];
      const distinctOrderIds = new Set(payloads.map((p) => p.orderId));
      expect(distinctOrderIds.size).toBe(1);
      const replayedHeaders = burst.filter((r) => r.headers.get("Idempotent-Replayed") === "true");
      expect(replayedHeaders.length).toBe(4);

      const createdOrder = payloads[0]!;

      // 2. Reutilizar misma Idempotency-Key con payload distinto o holdToken distinto -> 409 IDEMPOTENCY_KEY_CONFLICT
      const conflictPayload = await makeReq("idem-concurrent-burst-001", {
        email: "other@example.com",
      });
      expect(conflictPayload.status).toBe(409);
      expect(apiErrorEnvelopeSchema.parse(await conflictPayload.json()).error.code).toBe(
        "IDEMPOTENCY_KEY_CONFLICT",
      );

      const conflictToken = await makeReq("idem-concurrent-burst-001", {
        holdToken: "wrong-hold-token",
      });
      expect(conflictToken.status).toBe(409);
      expect(apiErrorEnvelopeSchema.parse(await conflictToken.json()).error.code).toBe(
        "IDEMPOTENCY_KEY_CONFLICT",
      );

      // 3. Mismo hold con distinta Idempotency-Key concurrente (2do hold fresco) -> solo 1 gana, 0 doble cobro
      const holdRace2Id = generateUuidV7(nowMs);
      await store.registerHold({
        holdId: holdRace2Id,
        holdToken: "hold-token-race-02",
        sessionId: "sess_race_owner_02",
        orderCode: "EV-RACE02",
        eventId: generateUuidV7(nowMs),
        eventSlug: "race-event",
        eventTitle: "Race Event",
        organizationId: org.id,
        expiresAtMs: nowMs + 600_000,
        items: [
          {
            releaseId: generateUuidV7(nowMs),
            ticketTypeId: generateUuidV7(nowMs),
            name: "General",
            kind: "general",
            qty: 1,
            unitPriceCents: cents(80_000),
          },
        ],
      });

      const stripeCallsBeforeDualKey = stripeCalls;
      const dualKeyBurst = await Promise.all([
        app.fetch(
          new Request("https://api.eventos.now/api/v1/checkout/sessions", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": "idem-dual-key-alpha-01",
              "X-Hold-Token": "hold-token-race-02",
              "X-Session-Id": "sess_race_owner_02",
            },
            body: JSON.stringify({
              holdId: holdRace2Id,
              paymentMethod: "card",
              buyerEmail: "dual@example.com",
              buyerName: "Dual",
            }),
          }),
          BASE_ENV,
        ),
        app.fetch(
          new Request("https://api.eventos.now/api/v1/checkout/sessions", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": "idem-dual-key-beta-02",
              "X-Hold-Token": "hold-token-race-02",
              "X-Session-Id": "sess_race_owner_02",
            },
            body: JSON.stringify({
              holdId: holdRace2Id,
              paymentMethod: "card",
              buyerEmail: "dual@example.com",
              buyerName: "Dual",
            }),
          }),
          BASE_ENV,
        ),
      ]);
      const statuses = dualKeyBurst.map((r) => r.status).sort();
      expect(statuses).toEqual([201, 409]);
      expect(stripeCalls).toBe(stripeCallsBeforeDualKey + 1);

      // 4. Anti-IDOR en POST /checkout/sessions (holdToken incorrecto -> 403 HOLD_ACCESS_DENIED)
      const holdIdorId = generateUuidV7(nowMs);
      await store.registerHold({
        holdId: holdIdorId,
        holdToken: "secret-owner-hold-token",
        sessionId: "sess_idor_owner",
        orderCode: "EV-IDOR01",
        eventId: generateUuidV7(nowMs),
        eventSlug: "race-event",
        eventTitle: "Race Event",
        organizationId: org.id,
        expiresAtMs: nowMs + 600_000,
        items: [
          {
            releaseId: generateUuidV7(nowMs),
            ticketTypeId: generateUuidV7(nowMs),
            name: "General",
            kind: "general",
            qty: 1,
            unitPriceCents: cents(50_000),
          },
        ],
      });

      const resIdorHold = await app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-idor-attempt-001",
            "X-Hold-Token": "attacker-forged-token",
            "X-Session-Id": "sess_idor_owner",
          },
          body: JSON.stringify({
            holdId: holdIdorId,
            paymentMethod: "card",
            buyerEmail: "attacker@example.com",
            buyerName: "Attacker",
          }),
        }),
        BASE_ENV,
      );
      expect(resIdorHold.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await resIdorHold.json()).error.code).toBe(
        "HOLD_ACCESS_DENIED",
      );

      // 5. AUD1-08 Anti-enumeración en GET /api/v1/orders/:orderId:
      //    sin headers, token inválido, X-Session-Id sin X-Order-Token e inexistente -> TODOS responden uniforme 404 ORDER_NOT_FOUND;
      //    solo X-Order-Token (256-bit) válido autoriza 200.
      const noAuthOrder = await app.fetch(
        new Request(`https://api.eventos.now/api/v1/orders/${createdOrder.orderId}`),
        BASE_ENV,
      );
      expect(noAuthOrder.status).toBe(404);
      expect(apiErrorEnvelopeSchema.parse(await noAuthOrder.json()).error.code).toBe(
        "ORDER_NOT_FOUND",
      );

      const wrongTokenOrder = await app.fetch(
        new Request(`https://api.eventos.now/api/v1/orders/${createdOrder.orderId}`, {
          headers: { "X-Order-Token": "wrong-order-access-token" },
        }),
        BASE_ENV,
      );
      expect(wrongTokenOrder.status).toBe(404);
      expect(apiErrorEnvelopeSchema.parse(await wrongTokenOrder.json()).error.code).toBe(
        "ORDER_NOT_FOUND",
      );

      const sessionOnlyOrder = await app.fetch(
        new Request(`https://api.eventos.now/api/v1/orders/${createdOrder.orderId}`, {
          headers: { "X-Session-Id": "sess_race_owner_01" },
        }),
        BASE_ENV,
      );
      expect(sessionOnlyOrder.status).toBe(404);
      expect(apiErrorEnvelopeSchema.parse(await sessionOnlyOrder.json()).error.code).toBe(
        "ORDER_NOT_FOUND",
      );

      const unknownOrder = await app.fetch(
        new Request(`https://api.eventos.now/api/v1/orders/${generateUuidV7(nowMs)}`, {
          headers: { "X-Order-Token": createdOrder.orderAccessToken },
        }),
        BASE_ENV,
      );
      expect(unknownOrder.status).toBe(404);
      expect(apiErrorEnvelopeSchema.parse(await unknownOrder.json()).error.code).toBe(
        "ORDER_NOT_FOUND",
      );

      const validByToken = await app.fetch(
        new Request(`https://api.eventos.now/api/v1/orders/${createdOrder.orderId}`, {
          headers: { "X-Order-Token": createdOrder.orderAccessToken },
        }),
        BASE_ENV,
      );
      expect(validByToken.status).toBe(200);
      const validDetail = (await validByToken.json()) as OrderDetailDto;
      expect(validDetail.orderId).toBe(createdOrder.orderId);
      expect(validDetail.ticketsReady).toBe(false);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("AUD1-03, AUD1-04, AUD1-05 & AUD2-04: rejects stripeCustomerId (400), blocks disconnected onboarding account without stale fallback (403), locks hold to converting during gateway await, caps SPEI TTL, and keeps free-order retries bound to same orderId", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const nowMs = Date.parse("2026-12-10T18:00:00.000Z");
      const store = createCheckoutStore();
      const onboardingStore = createOnboardingStore();
      const org = buildOrg({ trustTier: "tier_3" });
      onboardingStore.createOrganization(org);
      const stripeAcct = buildStripeAccount(org.id);
      // Sembrar cuenta en AMBOS stores y luego desconectarla en onboardingStore
      onboardingStore.upsertPaymentAccount(stripeAcct);
      store.upsertPaymentAccount(stripeAcct);

      let observedHoldStatusDuringGateway: string | undefined;
      let failFirstFreeOrder = true;
      const seenFreeOrderIds: string[] = [];

      const app = createApp(
        {
          store,
          onboardingStore,
          stripeSecretKeyOverride: TEST_STRIPE_KEY,
          now: () => nowMs,
          onOrderPaid: async (ev) => {
            if (ev.gateway === "free") {
              seenFreeOrderIds.push(ev.orderId);
              if (failFirstFreeOrder) {
                failFirstFreeOrder = false;
                throw new Error("Simulated transient WORKFLOWS_SVC outage after free materialization");
              }
            }
          },
          stripeFetchImpl: async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if (url.endsWith("/v1/customers")) {
              return Response.json({ id: "cus_AutoCreated02" }, { status: 200 });
            }
            const form = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
            const holdRef = form.get("metadata[order_code]");
            if (holdRef === "EV-CONV01") {
              observedHoldStatusDuringGateway = store.getHold(convertingHoldId)?.status;
            }
            return Response.json(
              {
                id: "pi_spei_cap_01",
                client_secret: "pi_spei_cap_01_secret",
                status: "requires_action",
                amount: Number(form.get("amount")),
                currency: "mxn",
                next_action: {
                  display_bank_transfer_instructions: {
                    amount_remaining: Number(form.get("amount")),
                    currency: "mxn",
                    reference: "EV-SPEI-CAP",
                    financial_addresses: [{ type: "spei", spei: { clabe: TEST_CLABE, bank_name: "STP" } }],
                  },
                },
              },
              { status: 200 },
            );
          },
        },
        () => nowMs,
      );

      // 1. AUD1-04: buyer-supplied stripeCustomerId is rejected with 400 VALIDATION_ERROR
      const convertingHoldId = generateUuidV7(nowMs);
      await store.registerHold({
        holdId: convertingHoldId,
        holdToken: "hold-token-conv-01",
        sessionId: "sess_conv_01",
        orderCode: "EV-CONV01",
        eventId: generateUuidV7(nowMs),
        eventSlug: "solaris-sessions",
        eventTitle: "Solaris Sessions",
        organizationId: org.id,
        expiresAtMs: nowMs + 600_000,
        items: [
          {
            releaseId: generateUuidV7(nowMs),
            ticketTypeId: generateUuidV7(nowMs),
            name: "General",
            kind: "general",
            qty: 1,
            unitPriceCents: cents(95_000),
          },
        ],
      });

      const forgedCusRes = await app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-forged-cus-0001",
            "X-Hold-Token": "hold-token-conv-01",
            "X-Session-Id": "sess_conv_01",
          },
          body: JSON.stringify({
            holdId: convertingHoldId,
            paymentMethod: "spei",
            buyerEmail: "attacker@example.com",
            buyerName: "Attacker",
            stripeCustomerId: "cus_VictimCustomer99",
          }),
        }),
        BASE_ENV,
      );
      expect(forgedCusRes.status).toBe(400);
      expect(apiErrorEnvelopeSchema.parse(await forgedCusRes.json()).error.code).toBe(
        "VALIDATION_ERROR",
      );

      // 2. AUD2-04: hold transitions synchronously to "converting" during Stripe await, and SPEI TTL caps to hold TTL (600s) when extendHold is unavailable
      const speiCappedRes = await app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-spei-capped-0001",
            "X-Hold-Token": "hold-token-conv-01",
            "X-Session-Id": "sess_conv_01",
          },
          body: JSON.stringify({
            holdId: convertingHoldId,
            paymentMethod: "spei",
            buyerEmail: "buyer@example.com",
            buyerName: "Buyer Cap",
            speiExpirationSeconds: 3_600,
          }),
        }),
        BASE_ENV,
      );
      expect(speiCappedRes.status).toBe(201);
      expect(observedHoldStatusDuringGateway).toBe("converting");
      const speiCappedDto = (await speiCappedRes.json()) as CheckoutSessionResponseDto;
      expect(speiCappedDto.expiresAt).toBe(new Date(nowMs + 600_000).toISOString());

      // 3. AUD1-03: Deleting payment account in onboardingStore blocks checkout (403 TIER_PAYMENTS_LOCKED)
      //    even if a stale copy remained in checkoutStore!
      onboardingStore.deletePaymentAccount(org.id, "stripe_connect");
      const holdAfterDisconnect = generateUuidV7(nowMs + 1);
      await store.registerHold({
        holdId: holdAfterDisconnect,
        holdToken: "hold-token-disc-01",
        sessionId: "sess_disc_01",
        orderCode: "EV-DISC01",
        eventId: generateUuidV7(nowMs),
        eventSlug: "solaris-sessions",
        eventTitle: "Solaris Sessions",
        organizationId: org.id,
        expiresAtMs: nowMs + 600_000,
        items: [
          {
            releaseId: generateUuidV7(nowMs),
            ticketTypeId: generateUuidV7(nowMs),
            name: "General",
            kind: "general",
            qty: 1,
            unitPriceCents: cents(95_000),
          },
        ],
      });
      const disconnectedRes = await app.fetch(
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-disconnected-0001",
            "X-Hold-Token": "hold-token-disc-01",
            "X-Session-Id": "sess_disc_01",
          },
          body: JSON.stringify({
            holdId: holdAfterDisconnect,
            paymentMethod: "card",
            buyerEmail: "buyer@example.com",
            buyerName: "Buyer Disconnected",
          }),
        }),
        BASE_ENV,
      );
      expect(disconnectedRes.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await disconnectedRes.json()).error.code).toBe(
        "TIER_PAYMENTS_LOCKED",
      );
      // Rollback from "converting" -> "active" when blocked before gateway creation
      expect(store.getHold(holdAfterDisconnect)?.status).toBe("active");

      // 4. AUD1-05: Free checkout transient onOrderPaid error does NOT reactivate hold; retry with same Idempotency-Key reuses same orderId
      const freeHoldId = generateUuidV7(nowMs + 2);
      await store.registerHold({
        holdId: freeHoldId,
        holdToken: "hold-token-free-retry-01",
        sessionId: "sess_free_retry_01",
        orderCode: "EV-FREE99",
        eventId: generateUuidV7(nowMs),
        eventSlug: "solaris-sessions",
        eventTitle: "Solaris Sessions",
        organizationId: org.id,
        expiresAtMs: nowMs + 600_000,
        items: [
          {
            releaseId: generateUuidV7(nowMs),
            ticketTypeId: generateUuidV7(nowMs),
            name: "Cortesía",
            kind: "cortesia",
            qty: 1,
            unitPriceCents: ZERO_CENTS,
          },
        ],
      });
      const freeReqInit = (): Request =>
        new Request("https://api.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-free-retry-0001",
            "X-Hold-Token": "hold-token-free-retry-01",
            "X-Session-Id": "sess_free_retry_01",
          },
          body: JSON.stringify({
            holdId: freeHoldId,
            paymentMethod: "free",
            buyerEmail: "free.retry@example.com",
            buyerName: "Free Retry",
          }),
        });
      const firstFreeFail = await app.fetch(freeReqInit(), BASE_ENV);
      expect(firstFreeFail.status).toBe(500);
      // Hold stays "converted" (NEVER reverted to "active" after materialization started)
      expect(store.getHold(freeHoldId)?.status).toBe("converted");

      const secondFreeOk = await app.fetch(freeReqInit(), BASE_ENV);
      expect(secondFreeOk.status).toBe(201);
      const secondFreeDto = (await secondFreeOk.json()) as CheckoutSessionResponseDto;
      expect(seenFreeOrderIds).toHaveLength(2);
      expect(seenFreeOrderIds[0]).toBe(seenFreeOrderIds[1]);
      expect(secondFreeDto.orderId).toBe(seenFreeOrderIds[0]);
    } finally {
      infoSpy.mockRestore();
    }
  });
});
