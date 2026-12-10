/**
 * F1-005 (🔴 Tier Rojo) — Suite de invariantes `@rf02-holds` para eventos, fases auto-advance,
 * promociones 2x1 + códigos promo, carrito mixto mesa + general, holds 10m y anti-IDOR.
 *
 * Pruebas obligatorias cubiertas:
 * 1. `mixed cart table+general breakdown proof` (cent-exact con @eventos/ticketing-domain, 2x1 + promo code, auto-advance Fase 1 -> Fase 2)
 * 2. `Turnstile replay 403 proof` (integrado en POST /api/v1/holds: sin token, inválido, replayed, prod localhost -> 403)
 * 3. `10m DO alarm release proof` (TTL 600_000ms, alarma libera inventario exacto, 0 oversell concurrente, anti-IDOR 403/404)
 */

import {
  apiErrorEnvelopeSchema,
  basisPoints,
  calculateOrderBreakdown,
  cents,
  generateUuidV7,
  roundBps,
  toSafeNumber,
} from "@eventos/ticketing-domain";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { TEST_UNBOUND_FETCHER, createMockServiceFetcher } from "../../test-env-helpers";
import { InMemoryTurnstileReplayStore, type TurnstileAppEnv } from "../../middleware/turnstile";
import {
  DEFAULT_EVENT_CATALOG,
  HOLD_TTL_MS,
  HOLD_TTL_SECONDS,
  InMemoryInventoryCoordinatorAdapter,
  createHoldsRoutes,
  type EventCatalogDefinition,
  type EventDetailDto,
  type HoldResponseDto,
  type HoldsRuntimeController,
  type InventoryCoordinatorAdapter,
  type VerifyQueuePassFn,
} from "./holds";
import { createCheckoutStore } from "./checkout";

const TEST_SECRET = "holds-test-turnstile-secret-never-logged-1234";

const BASE_ENV: Env = {
  ENVIRONMENT: "development",
  BETTER_AUTH_URL: "http://127.0.0.1:8787",
  TURNSTILE_ALLOWED_HOSTNAMES: "eventos.now,studio.eventos.now",
  EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
  WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
  REALTIME: TEST_UNBOUND_FETCHER,
};

function createTestHarness(options?: {
  readonly events?: readonly EventCatalogDefinition[];
  readonly initialNowMs?: number;
  readonly environmentOverride?: string;
  readonly allowedHostnamesOverride?: string;
  readonly siteverifyHostname?: string;
  readonly siteverifyAction?: string;
  readonly siteverifySuccess?: boolean;
}) {
  let currentNowMs = options?.initialNowMs ?? Date.parse("2026-12-10T18:00:00.000Z");
  const now = () => currentNowMs;
  const advanceMs = (deltaMs: number) => {
    currentNowMs += deltaMs;
  };

  const events = options?.events ?? DEFAULT_EVENT_CATALOG;
  const inventoryAdapter = new InMemoryInventoryCoordinatorAdapter({
    events,
    now,
  });
  const replayStore = new InMemoryTurnstileReplayStore();

  const app = new Hono<TurnstileAppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", generateUuidV7(currentNowMs));
    await next();
  });

  app.route(
    "/api/v1",
    createHoldsRoutes({
      events,
      inventoryAdapter,
      turnstileReplayStore: replayStore,
      turnstileSecretOverride: TEST_SECRET,
      turnstileEnvironmentOverride: options?.environmentOverride ?? "production",
      turnstileAllowedHostnamesOverride:
        options?.allowedHostnamesOverride ?? "eventos.now,studio.eventos.now",
      turnstileFetchImpl: async () =>
        Response.json({
          success: options?.siteverifySuccess ?? true,
          action: options?.siteverifyAction ?? "hold_create",
          hostname: options?.siteverifyHostname ?? "eventos.now",
        }),
      now,
    }),
  );

  return { app, inventoryAdapter, now, advanceMs };
}

describe("apps/api-core/src/routes/v1/holds - @rf02-holds Events, Auto-Advance, Promos & 10m Holds", () => {
  it("@rf02-holds mixed cart table+general breakdown proof: cent-exact @eventos/ticketing-domain math, 2x1 + promo code, and Phase 1 -> Phase 2 auto-advance", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      // Fixture con Fase 1 de capacidad=2 que se agota y dispara auto-advance a Fase 2 + Mesa VIP + 2x1 + promos
      const eventId = generateUuidV7();
      const genTypeId = generateUuidV7();
      const phase1Id = generateUuidV7();
      const phase2Id = generateUuidV7();
      const tableTypeId = generateUuidV7();
      const tableRelId = generateUuidV7();

      const customEvent: EventCatalogDefinition = {
        ...DEFAULT_EVENT_CATALOG[0]!,
        id: eventId,
        slug: "prueba-fases-mixto-mx",
        ticketTypes: [
          {
            id: genTypeId,
            name: "Acceso General",
            kind: "general",
            description: "Fases automáticas con 2x1 en Fase 2",
            seatsPerUnit: 1,
            sortOrder: 0,
            releases: [
              {
                id: phase1Id,
                ticketTypeId: genTypeId,
                name: "General Fase 1",
                priceCents: 75_000,
                capacity: 2,
                initialSoldCount: 0,
                minPerOrder: 1,
                maxPerOrder: 4,
                sortOrder: 0,
                autoAdvance: true,
                promo2x1: false,
                startsAt: "2026-12-01T00:00:00Z",
                endsAt: "2026-12-15T00:00:00Z",
                note: "Early Bird",
              },
              {
                id: phase2Id,
                ticketTypeId: genTypeId,
                name: "General Fase 2",
                priceCents: 95_000,
                capacity: 20,
                initialSoldCount: 0,
                minPerOrder: 1,
                maxPerOrder: 8,
                sortOrder: 1,
                autoAdvance: false,
                promo2x1: true,
                startsAt: "2026-12-16T00:00:00Z", // futuro: solo abre antes gracias a autoAdvance
                endsAt: "2026-12-20T00:00:00Z",
                note: "2x1 en pares",
              },
            ],
          },
          {
            id: tableTypeId,
            name: "Mesa VIP (6 personas)",
            kind: "table",
            description: "Mesa VIP",
            seatsPerUnit: 6,
            sortOrder: 1,
            releases: [
              {
                id: tableRelId,
                ticketTypeId: tableTypeId,
                name: "Mesa VIP Fase Unica",
                priceCents: 1_000_000,
                capacity: 5,
                initialSoldCount: 0,
                minPerOrder: 1,
                maxPerOrder: 2,
                sortOrder: 0,
                autoAdvance: false,
                promo2x1: false,
                startsAt: null,
                endsAt: "2026-12-20T00:00:00Z",
                note: "Mesa 6 pax",
              },
            ],
          },
        ],
        promoCodes: [
          {
            code: "NOCHE10",
            discountType: "percent_bps",
            discountValue: 1_000n, // 10%
            appliesToTypeIds: null,
            minPurchaseCents: cents(50_000),
            maxRedemptions: 10,
            startsAt: "2026-12-01T00:00:00Z",
            endsAt: "2026-12-31T00:00:00Z",
            isActive: true,
            label: "10% OFF",
          },
          {
            code: "MEGA99999",
            discountType: "fixed_cents",
            discountValue: 50_000_000n, // mayor al subtotal: debe toparse sin quedar negativo
            appliesToTypeIds: null,
            minPurchaseCents: cents(0),
            maxRedemptions: 2,
            startsAt: null,
            endsAt: null,
            isActive: true,
            label: "Descuento tope",
          },
        ],
      };

      const { app } = createTestHarness({ events: [customEvent] });

      // 1. Inicialmente Fase 1 está activa (available=2) y Fase 2 está scheduled
      const beforeRes = await app.request(
        "https://api.eventos.now/api/v1/events/prueba-fases-mixto-mx",
        {},
        BASE_ENV,
      );
      expect(beforeRes.status).toBe(200);
      expect(beforeRes.headers.get("Set-Cookie")).toBeNull();
      expect(beforeRes.headers.get("Cache-Tag")).toBe("event:prueba-fases-mixto-mx");
      const beforeBody = (await beforeRes.json()) as EventDetailDto;
      expect(beforeBody.ticketTypes[0]?.activeReleaseId).toBe(phase1Id);
      expect(beforeBody.ticketTypes[0]?.phases[0]?.status).toBe("active");
      expect(beforeBody.ticketTypes[0]?.phases[1]?.status).toBe("scheduled");

      // Intentar comprar Fase 2 mientras Fase 1 sigue activa -> 409 PHASE_NOT_ACTIVE
      const prematurePhase2 = await app.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_valid_token_premature_phase2_0001",
            "Idempotency-Key": generateUuidV7(),
          },
          body: JSON.stringify({
            eventId,
            items: [{ releaseId: phase2Id, qty: 2 }],
          }),
        },
        BASE_ENV,
      );
      expect(prematurePhase2.status).toBe(409);
      expect(apiErrorEnvelopeSchema.parse(await prematurePhase2.json()).error.code).toBe(
        "PHASE_NOT_ACTIVE",
      );

      // 2. Agotar los 2 lugares de Fase 1 -> dispara auto-advance inmediato a Fase 2!
      const drainPhase1 = await app.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_valid_token_drain_phase1_0002",
            "Idempotency-Key": generateUuidV7(),
          },
          body: JSON.stringify({
            eventId,
            items: [{ releaseId: phase1Id, qty: 2 }],
          }),
        },
        BASE_ENV,
      );
      expect(drainPhase1.status).toBe(201);

      const afterRes = await app.request(
        "https://api.eventos.now/api/v1/events/prueba-fases-mixto-mx",
        {},
        BASE_ENV,
      );
      expect(afterRes.status).toBe(200);
      const afterBody = (await afterRes.json()) as EventDetailDto;
      expect(afterBody.ticketTypes[0]?.phases[0]?.status).toBe("sold_out");
      expect(afterBody.ticketTypes[0]?.phases[0]?.available).toBe(0);
      expect(afterBody.ticketTypes[0]?.activeReleaseId).toBe(phase2Id);
      expect(afterBody.ticketTypes[0]?.phases[1]?.status).toBe("active");
      expect(afterBody.ticketTypes[0]?.phases[1]?.autoAdvanced).toBe(true);

      // 3. Carrito mixto: 1x Mesa VIP ($10,000) + 2x General Fase 2 ($950 c/u, 2x1 -> -$950) + promo NOCHE10 (10%)
      const mixedRes = await app.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_valid_token_mixed_cart_0003",
            "Idempotency-Key": generateUuidV7(),
            "X-Session-Id": "buyer-mixed-cart-session",
          },
          body: JSON.stringify({
            eventId,
            items: [
              { releaseId: tableRelId, qty: 1 },
              { releaseId: phase2Id, qty: 2 },
            ],
            promoCode: "noche10",
            method: "spei",
          }),
        },
        BASE_ENV,
      );
      expect(mixedRes.status).toBe(201);
      const hold = (await mixedRes.json()) as HoldResponseDto;

      // Verificar al centavo contra cálculo de referencia puro con @eventos/ticketing-domain
      const expectedSubtotal = cents(1_000_000 + 2 * 95_000); // 1_190_000
      const expected2x1 = cents(95_000); // 1 gratis por cada par
      const after2x1 = cents(1_190_000 - 95_000); // 1_095_000
      const expectedPromoCode = roundBps(after2x1, basisPoints(1_000)); // 109_500
      const expectedTotalDiscount = cents(95_000 + 109_500); // 204_500

      const refSpei = calculateOrderBreakdown({
        items: [
          { kind: "table", unitPriceCents: cents(1_000_000), quantity: 1 },
          { kind: "general", unitPriceCents: cents(95_000), quantity: 2 },
        ],
        method: "spei",
        feeBearer: "buyer",
        discountCents: expectedTotalDiscount,
      });
      const refCard = calculateOrderBreakdown({
        items: [
          { kind: "table", unitPriceCents: cents(1_000_000), quantity: 1 },
          { kind: "general", unitPriceCents: cents(95_000), quantity: 2 },
        ],
        method: "card",
        feeBearer: "buyer",
        discountCents: expectedTotalDiscount,
      });

      expect(hold.ttlSeconds).toBe(HOLD_TTL_SECONDS);
      expect(hold.ttlMs).toBe(HOLD_TTL_MS);
      expect(hold.promo.promo2x1Applied).toBe(true);
      expect(hold.promo.promo2x1DiscountCents).toBe(toSafeNumber(expected2x1));
      expect(hold.promo.promoCode).toBe("NOCHE10");
      expect(hold.promo.promoCodeDiscountCents).toBe(toSafeNumber(expectedPromoCode));
      expect(hold.promo.totalDiscountCents).toBe(toSafeNumber(expectedTotalDiscount));

      // Identidad cent-exact para SPEI y Tarjeta
      expect(hold.breakdown.spei.ticketSubtotalCents).toBe(toSafeNumber(expectedSubtotal));
      expect(hold.breakdown.spei.netTicketCents).toBe(toSafeNumber(refSpei.netTicketCents));
      expect(hold.breakdown.spei.platformFeeCents).toBe(toSafeNumber(refSpei.platformFeeCents));
      expect(hold.breakdown.spei.platformVatCents).toBe(toSafeNumber(refSpei.platformVatCents));
      expect(hold.breakdown.spei.gatewayFeeCents).toBe(toSafeNumber(refSpei.gatewayFeeCents));
      expect(hold.breakdown.spei.gatewayVatCents).toBe(toSafeNumber(refSpei.gatewayVatCents));
      expect(hold.breakdown.spei.buyerTotalCents).toBe(toSafeNumber(refSpei.buyerTotalCents));
      expect(hold.breakdown.spei.organizerNetCents).toBe(toSafeNumber(refSpei.organizerNetCents));
      expect(hold.breakdown.spei.speiSavingsCents).toBe(toSafeNumber(refSpei.speiSavingsCents));
      expect(hold.breakdown.spei.speiSavingsCents).toBeGreaterThan(0);

      expect(hold.breakdown.card.buyerTotalCents).toBe(toSafeNumber(refCard.buyerTotalCents));
      expect(hold.breakdown.card.buyerTotalCents - hold.breakdown.spei.buyerTotalCents).toBe(
        hold.breakdown.spei.speiSavingsCents,
      );

      // Invariante contable: buyerTotal === organizerNet + platformFee + platformVat + gatewayFee + gatewayVat
      const speiCheck =
        hold.breakdown.spei.organizerNetCents +
        hold.breakdown.spei.platformFeeCents +
        hold.breakdown.spei.platformVatCents +
        hold.breakdown.spei.gatewayFeeCents +
        hold.breakdown.spei.gatewayVatCents;
      expect(hold.breakdown.spei.buyerTotalCents).toBe(speiCheck);

      // 4. Código con monto fijo mayor al subtotal jamás produce total negativo (`discount <= subtotal`, total = 0)
      const cappedRes = await app.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_valid_token_capped_promo_0004",
            "Idempotency-Key": generateUuidV7(),
          },
          body: JSON.stringify({
            eventId,
            items: [{ releaseId: phase2Id, qty: 1 }],
            promoCode: "MEGA99999",
          }),
        },
        BASE_ENV,
      );
      expect(cappedRes.status).toBe(201);
      const cappedHold = (await cappedRes.json()) as HoldResponseDto;
      expect(cappedHold.promo.totalDiscountCents).toBe(95_000);
      expect(cappedHold.breakdown.selected.netTicketCents).toBe(0);
      expect(cappedHold.breakdown.selected.buyerTotalCents).toBe(0);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("@rf02-holds Turnstile replay 403 proof on POST /api/v1/holds: blocks missing, replayed, and prod localhost tokens", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const solaris = DEFAULT_EVENT_CATALOG[0]!;
      const phase2Id = solaris.ticketTypes[0]!.releases[1]!.id;
      const { app } = createTestHarness();

      // 1. Sin token Turnstile -> 403 TURNSTILE_VERIFICATION_FAILED
      const noTokenRes = await app.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": generateUuidV7(),
          },
          body: JSON.stringify({
            eventId: solaris.id,
            items: [{ releaseId: phase2Id, qty: 1 }],
          }),
        },
        BASE_ENV,
      );
      expect(noTokenRes.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await noTokenRes.json()).error.code).toBe(
        "TURNSTILE_VERIFICATION_FAILED",
      );

      // 2. Token válido 1a vez -> 201; replay del mismo token -> 403 TURNSTILE_TOKEN_REPLAYED
      const reusedToken = "cf_turnstile_holds_single_use_token_9001";
      const firstOk = await app.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": reusedToken,
            "Idempotency-Key": generateUuidV7(),
          },
          body: JSON.stringify({
            eventId: solaris.id,
            items: [{ releaseId: phase2Id, qty: 1 }],
          }),
        },
        BASE_ENV,
      );
      expect(firstOk.status).toBe(201);

      const secondReplay = await app.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": reusedToken,
            "Idempotency-Key": generateUuidV7(),
          },
          body: JSON.stringify({
            eventId: solaris.id,
            items: [{ releaseId: phase2Id, qty: 1 }],
          }),
        },
        BASE_ENV,
      );
      expect(secondReplay.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await secondReplay.json()).error.code).toBe(
        "TURNSTILE_TOKEN_REPLAYED",
      );

      // 3. Hostname `localhost` en entorno `production` -> 403 TURNSTILE_VERIFICATION_FAILED
      const { app: prodLocalApp } = createTestHarness({
        environmentOverride: "production",
        allowedHostnamesOverride: "eventos.now,localhost,127.0.0.1",
        siteverifyHostname: "localhost",
      });
      const prodLocalRes = await prodLocalApp.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_turnstile_localhost_in_prod_9002",
            "Idempotency-Key": generateUuidV7(),
          },
          body: JSON.stringify({
            eventId: solaris.id,
            items: [{ releaseId: phase2Id, qty: 1 }],
          }),
        },
        BASE_ENV,
      );
      expect(prodLocalRes.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await prodLocalRes.json()).error.code).toBe(
        "TURNSTILE_VERIFICATION_FAILED",
      );
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("@rf02-holds 10m DO alarm release proof: 600_000ms TTL, alarm restores stock, 0 oversell under concurrency, and anti-IDOR 403/404", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const eventId = generateUuidV7();
      const typeId = generateUuidV7();
      const relId = generateUuidV7();
      const t0 = Date.parse("2026-12-10T20:00:00.000Z");

      const raceEvent: EventCatalogDefinition = {
        ...DEFAULT_EVENT_CATALOG[0]!,
        id: eventId,
        slug: "drop-concurrencia-10m",
        ticketTypes: [
          {
            id: typeId,
            name: "General Drop",
            kind: "general",
            description: "Capacidad estricta de 10 lugares",
            seatsPerUnit: 1,
            sortOrder: 0,
            releases: [
              {
                id: relId,
                ticketTypeId: typeId,
                name: "Drop Fase 1",
                priceCents: 50_000,
                capacity: 10,
                initialSoldCount: 0,
                minPerOrder: 1,
                maxPerOrder: 4,
                sortOrder: 0,
                autoAdvance: false,
                promo2x1: false,
                startsAt: null,
                endsAt: "2026-12-20T00:00:00Z",
                note: "Cupo limitado",
              },
            ],
          },
        ],
        promoCodes: [],
      };

      const { app, inventoryAdapter, advanceMs } = createTestHarness({
        events: [raceEvent],
        initialNowMs: t0,
      });

      // 1. 40 solicitudes concurrentes (`Promise.all`) compitiendo por capacidad=10 -> exactamente 10 ganadoras, 30 con 409 HOLD_SOLD_OUT, 0 oversell
      const concurrent = await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          app.request(
            "https://api.eventos.now/api/v1/holds",
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-Turnstile-Token": `cf_turnstile_drop_token_${String(i).padStart(6, "0")}`,
                "Idempotency-Key": generateUuidV7(t0 + i),
                "X-Session-Id": `drop-buyer-session-${i}`,
              },
              body: JSON.stringify({
                eventId,
                items: [{ releaseId: relId, qty: 1 }],
              }),
            },
            BASE_ENV,
          ),
        ),
      );

      const created = concurrent.filter((r) => r.status === 201);
      const soldOut = concurrent.filter((r) => r.status === 409);
      expect(created).toHaveLength(10);
      expect(soldOut).toHaveLength(30);

      const firstHold = (await created[0]!.json()) as HoldResponseDto;
      expect(firstHold.ttlSeconds).toBe(600);
      expect(firstHold.ttlMs).toBe(600_000);
      expect(Date.parse(firstHold.expiresAt) - t0).toBe(600_000);

      // Verificar alarma programada exactamente en t0 + 600_000ms y 0 stock disponible
      const snapFull = await inventoryAdapter.getAvailability(eventId);
      expect(snapFull.activeHoldsCount).toBe(10);
      expect(snapFull.releases[0]?.heldCount).toBe(10);
      expect(snapFull.releases[0]?.remaining).toBe(0);
      expect(snapFull.nextAlarmAtMs).toBe(t0 + 600_000);

      // 2. Anti-IDOR en GET y DELETE /api/v1/holds/:holdId
      // 2a. Sin X-Hold-Token -> 403 HOLD_ACCESS_DENIED
      const noTokenGet = await app.request(
        `https://api.eventos.now/api/v1/holds/${firstHold.holdId}`,
        { headers: { "X-Session-Id": firstHold.sessionId } },
        BASE_ENV,
      );
      expect(noTokenGet.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await noTokenGet.json()).error.code).toBe(
        "HOLD_ACCESS_DENIED",
      );

      // 2b. Tercero con token falso intentando borrar el hold ajeno -> 403 HOLD_ACCESS_DENIED
      const attackerDelete = await app.request(
        `https://api.eventos.now/api/v1/holds/${firstHold.holdId}`,
        {
          method: "DELETE",
          headers: {
            "X-Hold-Token": "forged_attacker_hold_token_000000000000",
            "X-Session-Id": "attacker-session-id",
          },
        },
        BASE_ENV,
      );
      expect(attackerDelete.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await attackerDelete.json()).error.code).toBe(
        "HOLD_ACCESS_DENIED",
      );

      // 2c. Mismo holdToken pero sessionId de otro usuario -> 403 HOLD_ACCESS_DENIED
      const wrongSessionDelete = await app.request(
        `https://api.eventos.now/api/v1/holds/${firstHold.holdId}`,
        {
          method: "DELETE",
          headers: {
            "X-Hold-Token": firstHold.holdToken!,
            "X-Session-Id": "other-user-session-id",
          },
        },
        BASE_ENV,
      );
      expect(wrongSessionDelete.status).toBe(403);

      // 2d. Hold inexistente con token presente -> 404 HOLD_NOT_FOUND
      const missingHoldGet = await app.request(
        `https://api.eventos.now/api/v1/holds/${generateUuidV7()}`,
        {
          headers: { "X-Hold-Token": "any_valid_looking_token_value_1234" },
        },
        BASE_ENV,
      );
      expect(missingHoldGet.status).toBe(404);
      expect(apiErrorEnvelopeSchema.parse(await missingHoldGet.json()).error.code).toBe(
        "HOLD_NOT_FOUND",
      );

      // 2e. Propietario legítimo consulta GET -> 200 (sin re-exponer holdToken) y libera 1 hold con DELETE -> 204
      const ownerGet = await app.request(
        `https://api.eventos.now/api/v1/holds/${firstHold.holdId}`,
        {
          headers: {
            "X-Hold-Token": firstHold.holdToken!,
            "X-Session-Id": firstHold.sessionId,
          },
        },
        BASE_ENV,
      );
      expect(ownerGet.status).toBe(200);
      const ownerGetBody = (await ownerGet.json()) as HoldResponseDto;
      expect(ownerGetBody.status).toBe("active");
      expect(ownerGetBody.holdToken).toBeUndefined();

      const ownerDelete = await app.request(
        `https://api.eventos.now/api/v1/holds/${firstHold.holdId}`,
        {
          method: "DELETE",
          headers: {
            "X-Hold-Token": firstHold.holdToken!,
            "X-Session-Id": firstHold.sessionId,
          },
        },
        BASE_ENV,
      );
      expect(ownerDelete.status).toBe(204);

      const snapAfterManualRelease = await inventoryAdapter.getAvailability(eventId);
      expect(snapAfterManualRelease.activeHoldsCount).toBe(9);
      expect(snapAfterManualRelease.releases[0]?.heldCount).toBe(9);
      expect(snapAfterManualRelease.releases[0]?.remaining).toBe(1);

      // 3. Avanzar reloj 9m 59s -> los 9 holds restantes siguen activos
      advanceMs(599_000);
      const alarmEarly = await inventoryAdapter.runAlarm(eventId);
      expect(alarmEarly.expiredHoldTokens).toHaveLength(0);
      expect((await inventoryAdapter.getAvailability(eventId)).releases[0]?.remaining).toBe(1);

      // 4. Avanzar +1s (= 10m exactos = 600_000ms) -> DO Alarm libera los 9 holds vencidos y restaura capacidad=10!
      advanceMs(1_000);
      const alarmExpired = await inventoryAdapter.runAlarm(eventId);
      expect(alarmExpired.expiredHoldTokens).toHaveLength(9);

      const snapRestored = await inventoryAdapter.getAvailability(eventId);
      expect(snapRestored.activeHoldsCount).toBe(0);
      expect(snapRestored.releases[0]?.heldCount).toBe(0);
      expect(snapRestored.releases[0]?.remaining).toBe(10);
      expect(snapRestored.nextAlarmAtMs).toBeNull();

      // Verificar que un hold vencido reporta status="expired" en GET propietario
      const secondHold = (await created[1]!.json()) as HoldResponseDto;
      const expiredGet = await app.request(
        `https://api.eventos.now/api/v1/holds/${secondHold.holdId}`,
        {
          headers: {
            "X-Hold-Token": secondHold.holdToken!,
            "X-Session-Id": secondHold.sessionId,
          },
        },
        BASE_ENV,
      );
      expect(expiredGet.status).toBe(200);
      const expiredBody = (await expiredGet.json()) as HoldResponseDto;
      expect(expiredBody.status).toBe("expired");
      expect(expiredBody.remainingSeconds).toBe(0);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("@rf02-holds enforces Idempotency-Key replay safety, conflict 409, and mixed-cart disabled 400", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const solaris = DEFAULT_EVENT_CATALOG[0]!;
      const phase2Id = solaris.ticketTypes[0]!.releases[1]!.id;
      const tableRelId = solaris.ticketTypes[1]!.releases[0]!.id;

      const { app, inventoryAdapter } = createTestHarness();
      const idemKey = generateUuidV7();
      const sessionId = "idempotent-buyer-session-01";

      // 1. Primera solicitud reserva 2 boletos
      const first = await app.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_turnstile_idem_token_0001",
            "Idempotency-Key": idemKey,
            "X-Session-Id": sessionId,
          },
          body: JSON.stringify({
            eventId: solaris.id,
            items: [{ releaseId: phase2Id, qty: 2 }],
          }),
        },
        BASE_ENV,
      );
      expect(first.status).toBe(201);
      const firstBody = (await first.json()) as HoldResponseDto;

      // 2. Reintento con nueva aserción Turnstile + misma Idempotency-Key + mismo payload + misma sesión -> no descuenta stock doble
      const retry = await app.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_turnstile_idem_token_0002",
            "Idempotency-Key": idemKey,
            "X-Session-Id": sessionId,
          },
          body: JSON.stringify({
            eventId: solaris.id,
            items: [{ releaseId: phase2Id, qty: 2 }],
          }),
        },
        BASE_ENV,
      );
      expect(retry.status).toBe(201);
      expect(retry.headers.get("Idempotent-Replayed")).toBe("true");
      const retryBody = (await retry.json()) as HoldResponseDto;
      expect(retryBody.holdId).toBe(firstBody.holdId);

      const snap = await inventoryAdapter.getAvailability(solaris.id);
      expect(snap.releases.find((r) => r.releaseId === phase2Id)?.heldCount).toBe(2);

      // 3. Reutilizar misma Idempotency-Key con otro payload -> 409 IDEMPOTENCY_KEY_CONFLICT
      const conflict = await app.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_turnstile_idem_token_0003",
            "Idempotency-Key": idemKey,
            "X-Session-Id": sessionId,
          },
          body: JSON.stringify({
            eventId: solaris.id,
            items: [{ releaseId: phase2Id, qty: 4 }],
          }),
        },
        BASE_ENV,
      );
      expect(conflict.status).toBe(409);
      expect(apiErrorEnvelopeSchema.parse(await conflict.json()).error.code).toBe(
        "IDEMPOTENCY_KEY_CONFLICT",
      );

      // 4. Evento con `allowMixedCart: false` rechaza mesa + general con 400 MIXED_CART_DISABLED
      const noMixEvent: EventCatalogDefinition = {
        ...solaris,
        allowMixedCart: false,
      };
      const { app: noMixApp } = createTestHarness({ events: [noMixEvent] });
      const mixRejected = await noMixApp.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_turnstile_nomix_token_0004",
            "Idempotency-Key": generateUuidV7(),
          },
          body: JSON.stringify({
            eventId: noMixEvent.id,
            items: [
              { releaseId: phase2Id, qty: 1 },
              { releaseId: tableRelId, qty: 1 },
            ],
          }),
        },
        BASE_ENV,
      );
      expect(mixRejected.status).toBe(400);
      expect(apiErrorEnvelopeSchema.parse(await mixRejected.json()).error.code).toBe(
        "MIXED_CART_DISABLED",
      );
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("@rf02-holds auto-advances Phase 1 -> Phase 2 when endsAt passes, enforces promo maxRedemptions cap & restores on release, and serves all catalog slugs", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const eventId = generateUuidV7();
      const typeId = generateUuidV7();
      const phase1Id = generateUuidV7();
      const phase2Id = generateUuidV7();
      const t0 = Date.parse("2026-12-10T10:00:00.000Z");

      const timedEvent: EventCatalogDefinition = {
        ...DEFAULT_EVENT_CATALOG[0]!,
        id: eventId,
        slug: "auto-advance-por-tiempo-mx",
        ticketTypes: [
          {
            id: typeId,
            name: "General",
            kind: "general",
            description: "Fases por ventana de tiempo",
            seatsPerUnit: 1,
            sortOrder: 0,
            releases: [
              {
                id: phase1Id,
                ticketTypeId: typeId,
                name: "Fase 1",
                priceCents: 60_000,
                capacity: 50,
                initialSoldCount: 0,
                minPerOrder: 1,
                maxPerOrder: 4,
                sortOrder: 0,
                autoAdvance: true,
                promo2x1: false,
                startsAt: "2026-12-01T00:00:00.000Z",
                endsAt: "2026-12-10T12:00:00.000Z", // vence en +2 horas aunque queden boletos
                note: "Cierra 12:00 UTC",
              },
              {
                id: phase2Id,
                ticketTypeId: typeId,
                name: "Fase 2",
                priceCents: 85_000,
                capacity: 50,
                initialSoldCount: 0,
                minPerOrder: 1,
                maxPerOrder: 4,
                sortOrder: 1,
                autoAdvance: false,
                promo2x1: false,
                startsAt: "2026-12-10T12:00:00.000Z",
                endsAt: "2026-12-20T00:00:00.000Z",
                note: "Siguiente fase",
              },
            ],
          },
        ],
        promoCodes: [
          {
            code: "UNICO1",
            discountType: "fixed_cents",
            discountValue: 10_000n,
            appliesToTypeIds: null,
            minPurchaseCents: cents(50_000),
            maxRedemptions: 1,
            startsAt: "2026-12-01T00:00:00.000Z",
            endsAt: "2026-12-30T00:00:00.000Z",
            isActive: true,
            label: "Cupón único",
          },
        ],
      };

      const { app, advanceMs } = createTestHarness({
        events: [timedEvent, ...DEFAULT_EVENT_CATALOG],
        initialNowMs: t0,
      });

      // 1. Antes de endsAt: Fase 1 activa; después de pasar endsAt (+2h): Fase 1 ended y Fase 2 activa
      const before = (await (
        await app.request("https://api.eventos.now/api/v1/events/auto-advance-por-tiempo-mx", {}, BASE_ENV)
      ).json()) as EventDetailDto;
      expect(before.ticketTypes[0]?.activeReleaseId).toBe(phase1Id);

      advanceMs(2 * 60 * 60 * 1_000);
      const after = (await (
        await app.request("https://api.eventos.now/api/v1/events/auto-advance-por-tiempo-mx", {}, BASE_ENV)
      ).json()) as EventDetailDto;
      expect(after.ticketTypes[0]?.phases[0]?.status).toBe("ended");
      expect(after.ticketTypes[0]?.activeReleaseId).toBe(phase2Id);
      expect(after.ticketTypes[0]?.phases[1]?.status).toBe("active");
      expect(after.ticketTypes[0]?.phases[1]?.autoAdvanced).toBe(true);

      // 2. Promo code maxRedemptions=1: 1er uso -> 201; 2do uso -> 409 PROMO_LIMIT_REACHED; liberar hold -> vuelve a permitir!
      const hold1Res = await app.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_turnstile_promo_cap_0001",
            "Idempotency-Key": generateUuidV7(),
            "X-Session-Id": "promo-session-1",
          },
          body: JSON.stringify({
            eventId,
            items: [{ releaseId: phase2Id, qty: 1 }],
            promoCode: "UNICO1",
          }),
        },
        BASE_ENV,
      );
      expect(hold1Res.status).toBe(201);
      const hold1 = (await hold1Res.json()) as HoldResponseDto;

      const hold2Blocked = await app.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_turnstile_promo_cap_0002",
            "Idempotency-Key": generateUuidV7(),
            "X-Session-Id": "promo-session-2",
          },
          body: JSON.stringify({
            eventId,
            items: [{ releaseId: phase2Id, qty: 1 }],
            promoCode: "UNICO1",
          }),
        },
        BASE_ENV,
      );
      expect(hold2Blocked.status).toBe(409);
      expect(apiErrorEnvelopeSchema.parse(await hold2Blocked.json()).error.code).toBe(
        "PROMO_LIMIT_REACHED",
      );

      // Liberar hold1 devuelve el cupo del cupón
      const delRes = await app.request(
        `https://api.eventos.now/api/v1/holds/${hold1.holdId}`,
        {
          method: "DELETE",
          headers: {
            "X-Hold-Token": hold1.holdToken!,
            "X-Session-Id": hold1.sessionId,
          },
        },
        BASE_ENV,
      );
      expect(delRes.status).toBe(204);

      const hold3Ok = await app.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_turnstile_promo_cap_0003",
            "Idempotency-Key": generateUuidV7(),
            "X-Session-Id": "promo-session-3",
          },
          body: JSON.stringify({
            eventId,
            items: [{ releaseId: phase2Id, qty: 1 }],
            promoCode: "UNICO1",
          }),
        },
        BASE_ENV,
      );
      expect(hold3Ok.status).toBe(201);

      // 3. Otros eventos del catálogo y 404 real en slug inexistente
      const otherCat = await app.request(
        "https://api.eventos.now/api/v1/events/stand-up-sin-filtro-gira-norte",
        {},
        BASE_ENV,
      );
      expect(otherCat.status).toBe(200);

      const missingSlug = await app.request(
        "https://api.eventos.now/api/v1/events/evento-que-no-existe-2026",
        {},
        BASE_ENV,
      );
      expect(missingSlug.status).toBe(404);
      expect(apiErrorEnvelopeSchema.parse(await missingSlug.json()).error.code).toBe(
        "EVENT_NOT_FOUND",
      );
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("@rf02-holds deduplicates concurrent Idempotency-Key bursts (anti-TOCTOU) and rolls back promo quota when DO createHold throws", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const eventId = generateUuidV7();
      const typeId = generateUuidV7();
      const relId = generateUuidV7();
      const t0 = Date.parse("2026-12-10T21:00:00.000Z");

      const raceEvent: EventCatalogDefinition = {
        ...DEFAULT_EVENT_CATALOG[0]!,
        id: eventId,
        slug: "idempotencia-toctou-rollback",
        ticketTypes: [
          {
            id: typeId,
            name: "General",
            kind: "general",
            description: "Prueba TOCTOU",
            seatsPerUnit: 1,
            sortOrder: 0,
            releases: [
              {
                id: relId,
                ticketTypeId: typeId,
                name: "Fase Unica",
                priceCents: 60_000,
                capacity: 20,
                initialSoldCount: 0,
                minPerOrder: 1,
                maxPerOrder: 4,
                sortOrder: 0,
                autoAdvance: false,
                promo2x1: false,
                startsAt: null,
                endsAt: "2026-12-20T00:00:00.000Z",
                note: "Cupo 20",
              },
            ],
          },
        ],
        promoCodes: [
          {
            code: "UNICO1",
            discountType: "fixed_cents",
            discountValue: 10_000n,
            appliesToTypeIds: null,
            minPurchaseCents: cents(50_000),
            maxRedemptions: 1,
            startsAt: null,
            endsAt: "2026-12-30T00:00:00.000Z",
            isActive: true,
            label: "Cupón único",
          },
        ],
      };

      const backing = new InMemoryInventoryCoordinatorAdapter({
        events: [raceEvent],
        now: () => t0,
      });

      let createHoldCalls = 0;
      let throwNextCreateHold = false;
      const delayTick = () => new Promise<void>((resolve) => setTimeout(resolve, 15));

      const asyncAdapter: InventoryCoordinatorAdapter = {
        async getAvailability(evId) {
          await delayTick();
          return backing.getAvailability(evId);
        },
        async createHold(input) {
          createHoldCalls += 1;
          await delayTick();
          if (throwNextCreateHold) {
            throwNextCreateHold = false;
            throw new Error("DO_RPC_TRANSIENT_FAILURE");
          }
          return backing.createHold(input);
        },
        async releaseHold(evId, token) {
          return backing.releaseHold(evId, token);
        },
      };

      const app = new Hono<TurnstileAppEnv>();
      app.use("*", async (c, next) => {
        c.set("requestId", generateUuidV7(t0));
        await next();
      });
      app.route(
        "/api/v1",
        createHoldsRoutes({
          events: [raceEvent],
          inventoryAdapter: asyncAdapter,
          turnstileReplayStore: new InMemoryTurnstileReplayStore(),
          turnstileSecretOverride: TEST_SECRET,
          turnstileEnvironmentOverride: "production",
          turnstileAllowedHostnamesOverride: "eventos.now",
          turnstileFetchImpl: async () =>
            Response.json({
              success: true,
              action: "hold_create",
              hostname: "eventos.now",
            }),
          now: () => t0,
        }),
      );

      // 1. Si adapter.createHold lanza excepción RPC, el cupo promo UNICO1 NO se filtra y permite reintento limpio
      throwNextCreateHold = true;
      const failedRpcRes = await app.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_turnstile_rpc_fail_token_0001",
            "Idempotency-Key": generateUuidV7(t0),
            "X-Session-Id": "session-rpc-retry",
          },
          body: JSON.stringify({
            eventId,
            items: [{ releaseId: relId, qty: 1 }],
            promoCode: "UNICO1",
          }),
        },
        BASE_ENV,
      );
      expect(failedRpcRes.status).toBe(503);
      expect(apiErrorEnvelopeSchema.parse(await failedRpcRes.json()).error.code).toBe(
        "INVENTORY_UNAVAILABLE",
      );

      // 2. Ráfaga concurrente (`Promise.all`) con la MISMA Idempotency-Key + mismo payload + UNICO1 (maxRedemptions=1)
      //    + 1 solicitud concurrente en conflicto con distinto qty
      createHoldCalls = 0;
      const sharedIdemKey = generateUuidV7(t0 + 1);
      const sharedSession = "session-toctou-race";

      const [sameResponses, conflicting] = await Promise.all([
        Promise.all(
          Array.from({ length: 5 }, (_, idx) =>
            app.request(
              "https://api.eventos.now/api/v1/holds",
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "X-Turnstile-Token": `cf_turnstile_toctou_same_000${idx}`,
                  "Idempotency-Key": sharedIdemKey,
                  "X-Session-Id": sharedSession,
                },
                body: JSON.stringify({
                  eventId,
                  items: [{ releaseId: relId, qty: 2 }],
                  promoCode: "UNICO1",
                }),
              },
              BASE_ENV,
            ),
          ),
        ),
        app.request(
          "https://api.eventos.now/api/v1/holds",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Turnstile-Token": "cf_turnstile_toctou_conflict_9999",
              "Idempotency-Key": sharedIdemKey,
              "X-Session-Id": sharedSession,
            },
            body: JSON.stringify({
              eventId,
              items: [{ releaseId: relId, qty: 3 }], // payload distinto con misma llave en vuelo
              promoCode: "UNICO1",
            }),
          },
          BASE_ENV,
        ),
      ]);

      expect(sameResponses).toHaveLength(5);
      expect(sameResponses.every((r) => r.status === 201)).toBe(true);
      const bodies = (await Promise.all(
        sameResponses.map((r) => r.json()),
      )) as HoldResponseDto[];
      const distinctHoldIds = new Set(bodies.map((b) => b.holdId));
      expect(distinctHoldIds.size).toBe(1);
      expect(createHoldCalls).toBe(1);

      // Stock descontado exactamente UNA vez (2 unidades, no 10)
      const snap = await backing.getAvailability(eventId);
      expect(snap.releases[0]?.heldCount).toBe(2);
      expect(snap.releases[0]?.remaining).toBe(18);

      // La solicitud concurrente con payload distinto recibe 409 IDEMPOTENCY_KEY_CONFLICT
      expect(conflicting.status).toBe(409);
      expect(apiErrorEnvelopeSchema.parse(await conflicting.json()).error.code).toBe(
        "IDEMPOTENCY_KEY_CONFLICT",
      );
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("AUD2-07 & AUD2-04: enforces X-Queue-Pass when waitingRoomActive=true (403/503/201), blocks DELETE during converting, and extends hold TTL via extendHold", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const t0 = Date.parse("2026-12-10T21:00:00.000Z");
      const now = () => t0;
      const wrEvent: EventCatalogDefinition = {
        ...DEFAULT_EVENT_CATALOG[0]!,
        id: generateUuidV7(t0),
        slug: "solaris-waiting-room-drop",
        waitingRoomActive: true,
      };
      const phase2Id = wrEvent.ticketTypes[0]!.releases[1]!.id;

      // 1. Without verifier -> fail-closed 503 QUEUE_PASS_VERIFIER_UNAVAILABLE
      const noVerifierApp = new Hono<TurnstileAppEnv>();
      noVerifierApp.route(
        "/api/v1",
        createHoldsRoutes({
          events: [wrEvent],
          turnstileSecretOverride: TEST_SECRET,
          turnstileEnvironmentOverride: "production",
          turnstileFetchImpl: async () =>
            Response.json({ success: true, action: "hold_create", hostname: "eventos.now" }),
          now,
        }),
      );

      // GET availability reflects waitingRoomActive: true
      const availRes = await noVerifierApp.request(
        "https://api.eventos.now/api/v1/events/solaris-waiting-room-drop/availability",
        {},
        BASE_ENV,
      );
      expect(availRes.status).toBe(200);
      expect(((await availRes.json()) as { waitingRoomActive: boolean }).waitingRoomActive).toBe(
        true,
      );

      // Missing X-Queue-Pass -> 403 QUEUE_PASS_REQUIRED
      const missingPass = await noVerifierApp.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_wr_missing_pass_0001",
            "Idempotency-Key": generateUuidV7(t0 + 1),
            "X-Session-Id": "sess-wr-01",
          },
          body: JSON.stringify({ eventId: wrEvent.id, items: [{ releaseId: phase2Id, qty: 1 }] }),
        },
        BASE_ENV,
      );
      expect(missingPass.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await missingPass.json()).error.code).toBe(
        "QUEUE_PASS_REQUIRED",
      );

      // Present X-Queue-Pass but no verifier bound -> 503 QUEUE_PASS_VERIFIER_UNAVAILABLE
      const noVerifierRes = await noVerifierApp.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_wr_no_verifier_0002",
            "Idempotency-Key": generateUuidV7(t0 + 2),
            "X-Session-Id": "sess-wr-01",
            "X-Queue-Pass": "qp_some_token_01",
          },
          body: JSON.stringify({ eventId: wrEvent.id, items: [{ releaseId: phase2Id, qty: 1 }] }),
        },
        BASE_ENV,
      );
      expect(noVerifierRes.status).toBe(503);
      expect(apiErrorEnvelopeSchema.parse(await noVerifierRes.json()).error.code).toBe(
        "QUEUE_PASS_VERIFIER_UNAVAILABLE",
      );

      // 2. With verifier: invalid -> 403 QUEUE_PASS_INVALID, valid -> 201, replay -> 403 QUEUE_PASS_REPLAYED
      const usedPasses = new Set<string>();
      const verifyQueuePass: VerifyQueuePassFn = async ({ eventId, sessionId, token }) => {
        if (eventId !== wrEvent.id || sessionId !== "sess-wr-02" || token !== "qp_valid_once_01") {
          return {
            ok: false,
            code: "QUEUE_PASS_INVALID",
            message: "Pase de fila virtual inválido.",
          };
        }
        if (usedPasses.has(token)) {
          return {
            ok: false,
            code: "QUEUE_PASS_REPLAYED",
            message: "El pase de fila virtual ya fue consumido.",
          };
        }
        usedPasses.add(token);
        return { ok: true, status: 200 };
      };

      const checkoutStore = createCheckoutStore();
      let holdsCtrl: HoldsRuntimeController | null = null;
      const wrApp = new Hono<TurnstileAppEnv>();
      wrApp.route(
        "/api/v1",
        createHoldsRoutes({
          events: [wrEvent],
          checkoutStore,
          verifyQueuePass,
          onControllerReady: (ctrl) => {
            holdsCtrl = ctrl;
          },
          turnstileSecretOverride: TEST_SECRET,
          turnstileEnvironmentOverride: "production",
          turnstileFetchImpl: async () =>
            Response.json({ success: true, action: "hold_create", hostname: "eventos.now" }),
          now,
        }),
      );

      const invalidPassRes = await wrApp.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_wr_invalid_pass_0003",
            "Idempotency-Key": generateUuidV7(t0 + 3),
            "X-Session-Id": "sess-wr-02",
            "X-Queue-Pass": "qp_forged_token",
          },
          body: JSON.stringify({ eventId: wrEvent.id, items: [{ releaseId: phase2Id, qty: 1 }] }),
        },
        BASE_ENV,
      );
      expect(invalidPassRes.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await invalidPassRes.json()).error.code).toBe(
        "QUEUE_PASS_INVALID",
      );

      const validPassRes = await wrApp.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_wr_valid_pass_0004",
            "Idempotency-Key": generateUuidV7(t0 + 4),
            "X-Session-Id": "sess-wr-02",
            "X-Queue-Pass": "qp_valid_once_01",
          },
          body: JSON.stringify({ eventId: wrEvent.id, items: [{ releaseId: phase2Id, qty: 1 }] }),
        },
        BASE_ENV,
      );
      expect(validPassRes.status).toBe(201);
      const createdHold = (await validPassRes.json()) as HoldResponseDto;

      const replayedPassRes = await wrApp.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_wr_replay_pass_0005",
            "Idempotency-Key": generateUuidV7(t0 + 5),
            "X-Session-Id": "sess-wr-02",
            "X-Queue-Pass": "qp_valid_once_01",
          },
          body: JSON.stringify({ eventId: wrEvent.id, items: [{ releaseId: phase2Id, qty: 1 }] }),
        },
        BASE_ENV,
      );
      expect(replayedPassRes.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await replayedPassRes.json()).error.code).toBe(
        "QUEUE_PASS_REPLAYED",
      );

      // 3. AUD2-04: extendHold extends TTL on active hold, and DELETE /holds/:holdId rejects when checkoutStore hold is "converting"
      const extended = await holdsCtrl!.extendHold(createdHold.holdId, 1_800, BASE_ENV);
      expect(extended.extended).toBe(true);
      expect(extended.expiresAtMs).toBe(t0 + 1_800_000);

      checkoutStore.markHoldStatus(createdHold.holdId, "converting");
      const deleteWhileConverting = await wrApp.request(
        `https://api.eventos.now/api/v1/holds/${createdHold.holdId}`,
        {
          method: "DELETE",
          headers: {
            "X-Hold-Token": createdHold.holdToken!,
            "X-Session-Id": createdHold.sessionId,
          },
        },
        BASE_ENV,
      );
      expect(deleteWhileConverting.status).toBe(409);
      expect(apiErrorEnvelopeSchema.parse(await deleteWhileConverting.json()).error.code).toBe(
        "HOLD_ALREADY_CONVERTED",
      );

      // 4. Finding #3 Ratchet: env.REALTIME.verifyQueuePass receives exact VerifyQueuePassRpcInput
      //    field names (`expectedEventId`, `expectedSessionId`, `token`) and normalizes `reason`-only errors & 503.
      const observedRpcCalls: Array<Record<string, unknown>> = [];
      const realtimeRpcEnv = {
        ...BASE_ENV,
        REALTIME: createMockServiceFetcher({
          async verifyQueuePass(args: Record<string, unknown>) {
            observedRpcCalls.push(args);
            if (
              typeof args["expectedEventId"] !== "string" ||
              typeof args["expectedSessionId"] !== "string" ||
              typeof args["token"] !== "string"
            ) {
              return {
                ok: false,
                status: 403,
                code: "QUEUE_PASS_INVALID",
                reason: "invalid_expected_event_id",
              };
            }
            if (args["token"] === "qp_rpc_replayed") {
              return {
                ok: false,
                status: 403,
                code: "QUEUE_PASS_REPLAYED",
                reason: "jti_already_consumed",
              };
            }
            if (args["token"] === "qp_rpc_503") {
              return {
                ok: false,
                status: 503,
                code: "QUEUE_PASS_VERIFIER_UNAVAILABLE",
                reason: "secret_missing",
              };
            }
            return { ok: true, status: 200 };
          },
        }),
      };
      const rpcBoundApp = new Hono<TurnstileAppEnv>();
      rpcBoundApp.route(
        "/api/v1",
        createHoldsRoutes({
          events: [wrEvent],
          turnstileSecretOverride: TEST_SECRET,
          turnstileEnvironmentOverride: "production",
          turnstileFetchImpl: async () =>
            Response.json({ success: true, action: "hold_create", hostname: "eventos.now" }),
          now,
        }),
      );
      const rpcReplayed = await rpcBoundApp.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_wr_rpc_replayed_01",
            "Idempotency-Key": generateUuidV7(t0 + 10),
            "X-Session-Id": "sess-wr-rpc-01",
            "X-Queue-Pass": "qp_rpc_replayed",
          },
          body: JSON.stringify({ eventId: wrEvent.id, items: [{ releaseId: phase2Id, qty: 1 }] }),
        },
        realtimeRpcEnv,
      );
      expect(rpcReplayed.status).toBe(403);
      const rpcReplayedErr = apiErrorEnvelopeSchema.parse(await rpcReplayed.json());
      expect(rpcReplayedErr.error.code).toBe("QUEUE_PASS_REPLAYED");
      expect(rpcReplayedErr.error.message).toBe("jti_already_consumed");
      expect(observedRpcCalls[0]).toEqual({
        token: "qp_rpc_replayed",
        expectedEventId: wrEvent.id,
        expectedSessionId: "sess-wr-rpc-01",
      });

      const rpc503 = await rpcBoundApp.request(
        "https://api.eventos.now/api/v1/holds",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_wr_rpc_503_01",
            "Idempotency-Key": generateUuidV7(t0 + 11),
            "X-Session-Id": "sess-wr-rpc-01",
            "X-Queue-Pass": "qp_rpc_503",
          },
          body: JSON.stringify({ eventId: wrEvent.id, items: [{ releaseId: phase2Id, qty: 1 }] }),
        },
        realtimeRpcEnv,
      );
      expect(rpc503.status).toBe(503);
      expect(apiErrorEnvelopeSchema.parse(await rpc503.json()).error.code).toBe(
        "QUEUE_PASS_VERIFIER_UNAVAILABLE",
      );
    } finally {
      infoSpy.mockRestore();
    }
  });
});
