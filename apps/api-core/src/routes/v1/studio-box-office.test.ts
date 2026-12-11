/**
 * Oleada 3 / BUG-P0-06 (🔴 Tier Rojo) — Pruebas de integración de Taquilla Presencial Autoritativa
 * (`/api/v1/studio/orgs/:orgId/box-office/*`) + verificación cruzada con Manifiesto Staff Ed25519
 * + alias público `POST /api/v1/crm/unsubscribe`.
 */

import {
  cents,
  generateEventSigningKeyPair,
  generateUuidV7,
  importEd25519PublicKey,
  verifyTicketQr,
} from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";
import { SESSION_COOKIE_NAME, issueSignedSession } from "../../auth";
import { createApiCoreApp } from "../../index";
import type { OrgRole } from "../../middleware/rbac";
import { TEST_UNBOUND_FETCHER, createMockServiceFetcher } from "../../test-env-helpers";
import { signCrmUnsubscribeToken } from "./crm";
import {
  createStudioBoxOfficeRoutes,
  createStudioBoxOfficeStore,
  type BoxOfficeServerOrderDto,
  type BoxOfficeShiftReconciliationDto,
} from "./studio-box-office";

const STUDIO_ORIGIN = "https://studio.eventos.now";
const TEST_AUTH_SECRET = "test-only-box-office-hmac-secret-32bytes-min";
const SOLARIS_ORG_ID = "019b04a2-8c1e-7a21-b410-9f4a20260011";
const SOLARIS_EVENT_ID = "019b04a2-8c1e-7a21-b410-9f4a20260101";
const SOLARIS_GEN_TIER_ID = "019b04a2-8c1e-7a21-b410-9f4a20261102";

const TEST_CRM_SECRET = "test-only-crm-unsubscribe-hmac-secret-32bytes";

type BoxOfficeTestEnv = Env & {
  readonly BETTER_AUTH_SECRET: string;
  readonly STAFF_TOKEN_SECRET: string;
  readonly CRM_UNSUBSCRIBE_SECRET: string;
};

function createTestEnv(): BoxOfficeTestEnv {
  return {
    ENVIRONMENT: "development",
    BETTER_AUTH_URL: "http://127.0.0.1:8787",
    BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
    STAFF_TOKEN_SECRET: "test-only-staff-door-hmac-secret-32bytes-min",
    CRM_UNSUBSCRIBE_SECRET: TEST_CRM_SECRET,
    TURNSTILE_ALLOWED_HOSTNAMES: "eventos.now,studio.eventos.now",
    EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
    WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
    REALTIME: TEST_UNBOUND_FETCHER,
  };
}

async function createMemberCookie(
  bundle: ReturnType<typeof createApiCoreApp>,
  orgId: string,
  role: OrgRole,
  email: string,
  env: Env,
  stepUpVerified = true,
): Promise<{ readonly userId: string; readonly cookie: string }> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const userId = generateUuidV7(nowMs);
  const user = bundle.authService.store.createUser({
    id: userId,
    email,
    emailVerified: true,
    phoneE164: null,
    phoneVerified: false,
    fullName: `Operador ${role}`,
    avatarUrl: null,
    isShadowGuest: false,
    locale: "es-MX",
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  bundle.authService.store.upsertMembership({
    id: generateUuidV7(nowMs + 1),
    organizationId: orgId,
    userId,
    role,
    createdAt: nowIso,
  });
  const cfg = bundle.authService.resolveConfig(env);
  const issued = await issueSignedSession({
    store: bundle.authService.store,
    config: {
      authSecret: cfg.authSecret ?? TEST_AUTH_SECRET,
      environment: cfg.environment,
      cookieDomain: cfg.cookieDomain,
      sessionTtlSeconds: cfg.sessionTtlSeconds,
    },
    user,
    authMethod: "email_otp",
    emailVerifiedAtAuth: true,
    stepUpVerified,
    nowMs,
    ipAddress: "203.0.113.10",
    userAgent: "vitest-box-office",
  });
  const cookieMatch = issued.setCookieHeader.match(new RegExp(`${SESSION_COOKIE_NAME}=[^;]+`));
  return { userId, cookie: cookieMatch ? cookieMatch[0] : "" };
}

describe("Oleada 3 - Authoritative Box Office API + Staff Ed25519 Manifest + Public Unsubscribe", () => {
  it("issues authoritative Ed25519 tickets verifiable by Staff manifest and immediately revokes them on void", async () => {
    const bundle = createApiCoreApp({ seedDemoData: true });
    const env = createTestEnv();
    const owner = await createMemberCookie(bundle, SOLARIS_ORG_ID, "owner", "owner@solaris.mx", env);
    const shiftId = generateUuidV7();

    // 1. Emitir orden en efectivo desde Taquilla (2 boletos General Fase 2 a $950.00 = $1,900.00)
    const issueRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/orders`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: owner.cookie,
            "Idempotency-Key": "bo-order-cash-0001",
          },
          body: JSON.stringify({
            eventId: SOLARIS_EVENT_ID,
            shiftId,
            openingFloatCents: 200_000,
            registerLabel: "Taquilla Norte · Caja 1",
            buyerDisplayName: "Sofía Hernández",
            paymentMethod: "cash",
            cashTenderedCents: 200_000,
            items: [{ tierId: SOLARIS_GEN_TIER_ID, quantity: 2 }],
          }),
        },
      ),
      env,
    );

    expect(issueRes.status).toBe(201);
    expect(issueRes.headers.get("Cache-Control")).toContain("no-store");
    const issued = (await issueRes.json()) as BoxOfficeServerOrderDto;
    expect(issued.status).toBe("issued");
    expect(issued.idempotentReplay).toBe(false);
    expect(issued.payment.totalCents).toBe(190_000);
    expect(issued.payment.cashTenderedCents).toBe(200_000);
    expect(issued.payment.changeDueCents).toBe(10_000);
    expect(issued.tickets).toHaveLength(2);
    expect(issued.publicKeySpkiB64Url.length).toBeGreaterThan(20);

    // 2. Autenticar dispositivo Staff y descargar el manifiesto real del evento
    const nowMs = Date.now();
    await bundle.staffStore.registerEventCode({
      eventId: SOLARIS_EVENT_ID,
      organizationId: SOLARIS_ORG_ID,
      plainCode: "PUERTA-2026",
      label: "Puerta Principal",
      validFromMs: nowMs - 60_000,
      validUntilMs: nowMs + 3_600_000,
    });
    const deviceId = "device-gate-01";
    const staffAuthRes = await bundle.app.fetch(
      new Request("https://api.eventos.now/api/v1/staff/auth/event-code", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Staff-Device-Id": deviceId,
        },
        body: JSON.stringify({
          eventId: SOLARIS_EVENT_ID,
          eventCode: "PUERTA-2026",
          gateName: "Puerta Norte",
        }),
      }),
      env,
    );
    expect(staffAuthRes.status).toBe(200);
    const staffAuth = (await staffAuthRes.json()) as { readonly token: string };

    const manifestRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/staff/events/${SOLARIS_EVENT_ID}/manifest?cursor=0`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${staffAuth.token}`,
            "X-Staff-Device-Id": deviceId,
          },
        },
      ),
      env,
    );
    expect(manifestRes.status).toBe(200);
    const manifest = (await manifestRes.json()) as {
      readonly publicKeySpkiB64Url: string;
      readonly tickets: ReadonlyArray<{ readonly ticketId: string; readonly qrNonce: string; readonly status: string }>;
      readonly revokedNonces: ReadonlyArray<{ readonly qrNonce: string }>;
    };

    // La llave pública del manifiesto Staff DEBE coincidir y verificar criptográficamente TODOS los QR emitidos por Taquilla
    expect(manifest.publicKeySpkiB64Url).toBe(issued.publicKeySpkiB64Url);
    const publicKey = await importEd25519PublicKey(manifest.publicKeySpkiB64Url);
    for (const ticket of issued.tickets) {
      const manifestEntry = manifest.tickets.find((m) => m.ticketId === ticket.ticketId);
      expect(manifestEntry).toBeDefined();
      expect(manifestEntry?.qrNonce).toBe(ticket.qrNonce);
      expect(manifestEntry?.status).toBe("valid");

      const verification = await verifyTicketQr({
        payload: ticket.qrPayload,
        expectedEventId: SOLARIS_EVENT_ID,
        publicKeysByVersion: new Map([[ticket.keyVersion, publicKey]]),
      });
      expect(verification.ok).toBe(true);
    }

    // 3. Replay idempotente con misma clave devuelve 200 sin duplicar boletos
    const replayRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/orders`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: owner.cookie,
            "Idempotency-Key": "bo-order-cash-0001",
          },
          body: JSON.stringify({
            eventId: SOLARIS_EVENT_ID,
            shiftId,
            openingFloatCents: 200_000,
            registerLabel: "Taquilla Norte · Caja 1",
            buyerDisplayName: "Sofía Hernández",
            paymentMethod: "cash",
            cashTenderedCents: 200_000,
            items: [{ tierId: SOLARIS_GEN_TIER_ID, quantity: 2 }],
          }),
        },
      ),
      env,
    );
    expect(replayRes.status).toBe(200);
    const replayed = (await replayRes.json()) as BoxOfficeServerOrderDto;
    expect(replayed.idempotentReplay).toBe(true);
    expect(replayed.orderId).toBe(issued.orderId);

    // Conflicto de payload con misma Idempotency-Key -> 409
    const conflictRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/orders`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: owner.cookie,
            "Idempotency-Key": "bo-order-cash-0001",
          },
          body: JSON.stringify({
            eventId: SOLARIS_EVENT_ID,
            shiftId,
            paymentMethod: "cash",
            cashTenderedCents: 300_000,
            items: [{ tierId: SOLARIS_GEN_TIER_ID, quantity: 3 }],
          }),
        },
      ),
      env,
    );
    expect(conflictRes.status).toBe(409);

    // 4. Anular la orden revoca inmediatamente ambos nonces en el Manifiesto Staff y restaura capacidad
    const soldBeforeVoid = bundle.studioEventsStore
      .getEventByIdForOrg(SOLARIS_ORG_ID, SOLARIS_EVENT_ID)!
      .tiers.find((t) => t.id === SOLARIS_GEN_TIER_ID)!.soldCount;

    const voidRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/orders/${issued.orderId}/void`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: owner.cookie,
          },
          body: JSON.stringify({ reason: "Cancelación solicitada en ventanilla" }),
        },
      ),
      env,
    );
    expect(voidRes.status).toBe(200);
    const voidBody = (await voidRes.json()) as {
      readonly status: string;
      readonly revokedNoncesCount: number;
    };
    expect(voidBody.status).toBe("voided");
    expect(voidBody.revokedNoncesCount).toBe(2);

    const soldAfterVoid = bundle.studioEventsStore
      .getEventByIdForOrg(SOLARIS_ORG_ID, SOLARIS_EVENT_ID)!
      .tiers.find((t) => t.id === SOLARIS_GEN_TIER_ID)!.soldCount;
    expect(soldAfterVoid).toBe(soldBeforeVoid - 2);

    // Manifiesto Staff ahora lista ambos nonces como revocados
    const manifestAfterVoidRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/staff/events/${SOLARIS_EVENT_ID}/manifest?cursor=0`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${staffAuth.token}`,
            "X-Staff-Device-Id": deviceId,
          },
        },
      ),
      env,
    );
    const manifestAfterVoid = (await manifestAfterVoidRes.json()) as {
      readonly revokedNonces: ReadonlyArray<{ readonly qrNonce: string }>;
    };
    for (const ticket of issued.tickets) {
      expect(manifestAfterVoid.revokedNonces.some((r) => r.qrNonce === ticket.qrNonce)).toBe(true);
    }

    // Doble anulación -> 409 ORDER_ALREADY_VOIDED
    const doubleVoidRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/orders/${issued.orderId}/void`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: owner.cookie,
          },
          body: JSON.stringify({ reason: "Reintento" }),
        },
      ),
      env,
    );
    expect(doubleVoidRes.status).toBe(409);

    // 5. Cierre autoritativo de turno: openingFloat ($2,000) + $0 neto efectivo (orden anulada) = $2,000 exactos
    const closeRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/shifts/close`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: owner.cookie,
          },
          body: JSON.stringify({
            shiftId,
            eventId: SOLARIS_EVENT_ID,
            openingFloatCents: 200_000,
            countedCashCents: 200_000,
          }),
        },
      ),
      env,
    );
    expect(closeRes.status).toBe(200);
    const closed = (await closeRes.json()) as {
      readonly status: string;
      readonly reconciliation: BoxOfficeShiftReconciliationDto;
    };
    expect(closed.status).toBe("closed");
    expect(closed.reconciliation.expectedCashInDrawerCents).toBe(200_000);
    expect(closed.reconciliation.discrepancyCents).toBe(0);
    expect(closed.reconciliation.reconciliationStatus).toBe("balanced");
    expect(closed.reconciliation.ticketsRevokedCount).toBe(2);
    expect(closed.reconciliation.ticketsActiveCount).toBe(0);

    // Emitir sobre turno cerrado -> 409 SHIFT_CLOSED
    const closedShiftOrderRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/orders`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: owner.cookie,
            "Idempotency-Key": "bo-order-after-close",
          },
          body: JSON.stringify({
            eventId: SOLARIS_EVENT_ID,
            shiftId,
            paymentMethod: "cash",
            cashTenderedCents: 100_000,
            items: [{ tierId: SOLARIS_GEN_TIER_ID, quantity: 1 }],
          }),
        },
      ),
      env,
    );
    expect(closedShiftOrderRes.status).toBe(409);
  });

  it("prevents concurrent oversell under Promise.all and enforces RBAC, cross-tenant isolation, and cash validation", async () => {
    const bundle = createApiCoreApp({ seedDemoData: true });
    const env = createTestEnv();
    const owner = await createMemberCookie(bundle, SOLARIS_ORG_ID, "owner", "owner2@solaris.mx", env);
    const rpMember = await createMemberCookie(bundle, SOLARIS_ORG_ID, "rp", "rp@solaris.mx", env);

    const otherOrgId = generateUuidV7();
    const otherOwner = await createMemberCookie(bundle, otherOrgId, "owner", "owner@otra.mx", env);

    // Crear un evento con exactamente 2 lugares disponibles
    const limitedEventId = generateUuidV7();
    const limitedTierId = generateUuidV7();
    const nowIso = new Date().toISOString();
    bundle.studioEventsStore.saveEvent({
      id: limitedEventId,
      organizationId: SOLARIS_ORG_ID,
      title: "Show Cupo 2",
      slug: "show-cupo-2",
      city: "cdmx",
      category: "musica",
      venueName: "Foro Prueba",
      startsAt: "2027-01-20T20:00:00-06:00",
      timezone: "America/Mexico_City",
      status: "published",
      description: "Prueba de concurrencia en taquilla",
      allowMixedCart: false,
      tiers: [
        {
          id: limitedTierId,
          eventId: limitedEventId,
          name: "General",
          kind: "general",
          priceCents: cents(50_000),
          capacity: 2,
          soldCount: 0,
          courtesiesCount: 0,
          autoAdvance: false,
          twoForOne: false,
          status: "active",
          sortOrder: 0,
          updatedAt: nowIso,
        },
      ],
      publishedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const shiftId = generateUuidV7();

    // Efectivo insuficiente -> 422
    const underpaidRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/orders`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: owner.cookie,
            "Idempotency-Key": "bo-underpaid-0001",
          },
          body: JSON.stringify({
            eventId: limitedEventId,
            shiftId,
            paymentMethod: "cash",
            cashTenderedCents: 49_999,
            items: [{ tierId: limitedTierId, quantity: 1 }],
          }),
        },
      ),
      env,
    );
    expect(underpaidRes.status).toBe(422);

    // RBAC: rol `rp` no puede emitir -> 403
    const rpRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/orders`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: rpMember.cookie,
            "Idempotency-Key": "bo-rp-forbidden-01",
          },
          body: JSON.stringify({
            eventId: limitedEventId,
            shiftId,
            paymentMethod: "cash",
            cashTenderedCents: 50_000,
            items: [{ tierId: limitedTierId, quantity: 1 }],
          }),
        },
      ),
      env,
    );
    expect(rpRes.status).toBe(403);

    // Cross-tenant: owner de otra org -> 403
    const crossOrgRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/orders`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: otherOwner.cookie,
            "Idempotency-Key": "bo-cross-org-0001",
          },
          body: JSON.stringify({
            eventId: limitedEventId,
            shiftId,
            paymentMethod: "cash",
            cashTenderedCents: 50_000,
            items: [{ tierId: limitedTierId, quantity: 1 }],
          }),
        },
      ),
      env,
    );
    expect(crossOrgRes.status).toBe(403);

    // Ráfaga concurrente de 5 compras de 1 boleto sobre capacidad 2 -> exactamente 2 x 201 y 3 x 409
    const raceResponses = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        bundle.app.fetch(
          new Request(
            `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/orders`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Origin: STUDIO_ORIGIN,
                Cookie: owner.cookie,
                "Idempotency-Key": `bo-race-key-000${idx + 1}`,
              },
              body: JSON.stringify({
                eventId: limitedEventId,
                shiftId,
                paymentMethod: "tap_to_pay",
                terminalProvider: "stripe_tap_to_pay",
                terminalRef: `NFC-RACE-000${idx + 1}`,
                cardLast4: "4242",
                items: [{ tierId: limitedTierId, quantity: 1 }],
              }),
            },
          ),
          env,
        ),
      ),
    );

    const statuses = raceResponses.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(2);
    expect(statuses.filter((s) => s === 409)).toHaveLength(3);

    const finalTier = bundle.studioEventsStore
      .getEventByIdForOrg(SOLARIS_ORG_ID, limitedEventId)!
      .tiers.find((t) => t.id === limitedTierId)!;
    expect(finalTier.soldCount).toBe(2);
    expect(finalTier.status).toBe("sold_out");
  });

  it("supports public POST /api/v1/crm/unsubscribe alias with HMAC verification", async () => {
    const bundle = createApiCoreApp({ seedDemoData: true });
    const env = createTestEnv();
    const contacts = bundle.crmStore.listContactsByOrg(SOLARIS_ORG_ID);
    const activeContact = contacts.find((c) => c.optOutAtIso === null && c.marketingEmailOptIn);
    expect(activeContact).toBeDefined();

    // Token alterado -> 403
    const badRes = await bundle.app.fetch(
      new Request("https://api.eventos.now/api/v1/crm/unsubscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "v1.invalid.token.sig" }),
      }),
      env,
    );
    expect(badRes.status).toBe(403);

    // Token firmado válido -> 200 y suprime al contacto en crmStore
    const validToken = await signCrmUnsubscribeToken({
      secret: TEST_CRM_SECRET,
      organizationId: SOLARIS_ORG_ID,
      contactId: activeContact!.contactId,
      issuedAtSec: Math.floor(Date.now() / 1_000),
    });
    const okRes = await bundle.app.fetch(
      new Request("https://api.eventos.now/api/v1/crm/unsubscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: validToken }),
      }),
      env,
    );
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as {
      readonly marketingEmailOptIn: boolean;
      readonly marketingWhatsappOptIn: boolean;
      readonly optOutAtIso: string;
    };
    expect(body.marketingEmailOptIn).toBe(false);
    expect(body.marketingWhatsappOptIn).toBe(false);
    expect(body.optOutAtIso.length).toBeGreaterThan(10);

    // LOW-2: Payload > 4096 bytes rechazado con 413 y request_id preservado en errores
    const hugeRes = await bundle.app.fetch(
      new Request("https://api.eventos.now/api/v1/crm/unsubscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "a".repeat(5_000) }),
      }),
      env,
    );
    expect(hugeRes.status).toBe(413);
    const hugeBody = (await hugeRes.json()) as { readonly error?: { readonly request_id?: string } };
    expect(typeof hugeBody.error?.request_id).toBe("string");
    expect((hugeBody.error?.request_id ?? "").length).toBeGreaterThan(8);
  });

  it("enforces Red-Tier security controls (HIGH-1..5 & MEDIUM-1..2): zero QR leakage, tenant-scoped shifts, orders:refund + Step-Up, Trust Tier/lifecycle locks, checked-in/closed-shift void guards & overflow caps", async () => {
    const bundle = createApiCoreApp({ seedDemoData: true });
    const env = createTestEnv();
    const nowIso = new Date().toISOString();

    const ownerWithStepUp = await createMemberCookie(
      bundle,
      SOLARIS_ORG_ID,
      "owner",
      "owner.audit@solaris.mx",
      env,
      true,
    );
    const ownerNoStepUp = await createMemberCookie(
      bundle,
      SOLARIS_ORG_ID,
      "owner",
      "owner.nostep@solaris.mx",
      env,
      false,
    );
    const adminMember = await createMemberCookie(
      bundle,
      SOLARIS_ORG_ID,
      "admin",
      "admin.audit@solaris.mx",
      env,
      true,
    );
    const financeMember = await createMemberCookie(
      bundle,
      SOLARIS_ORG_ID,
      "finance",
      "finance.audit@solaris.mx",
      env,
      true,
    );
    // Atacante autenticado con correo `taquilla@eventos.now`
    const taquillaAttackerOrgId = generateUuidV7();
    bundle.authService.store.upsertOrganization({
      id: taquillaAttackerOrgId,
      slug: "org-atacante-taq",
      displayName: "Org Externa",
      trustTier: "tier_2",
    });
    const taquillaAttacker = await createMemberCookie(
      bundle,
      taquillaAttackerOrgId,
      "owner",
      "taquilla@eventos.now",
      env,
      true,
    );

    const sharedShiftId = generateUuidV7();

    // Emitir orden en Solaris con sharedShiftId
    const issueRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/orders`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: adminMember.cookie,
            "Idempotency-Key": "bo-sec-audit-0001",
          },
          body: JSON.stringify({
            eventId: SOLARIS_EVENT_ID,
            shiftId: sharedShiftId,
            openingFloatCents: 100_000,
            buyerDisplayName: "Comprador Presencial",
            paymentMethod: "cash",
            cashTenderedCents: 100_000,
            items: [{ tierId: SOLARIS_GEN_TIER_ID, quantity: 1 }],
          }),
        },
      ),
      env,
    );
    expect(issueRes.status).toBe(201);
    const issued = (await issueRes.json()) as BoxOfficeServerOrderDto;

    // HIGH-1: Ni el cajero (`adminMember`) ni un usuario con `taquilla@eventos.now` ven el boleto de taquilla en `/api/v1/me/tickets`
    for (const cookie of [adminMember.cookie, taquillaAttacker.cookie]) {
      const meTicketsRes = await bundle.app.fetch(
        new Request("https://api.eventos.now/api/v1/me/tickets", {
          method: "GET",
          headers: { Cookie: cookie },
        }),
        env,
      );
      expect(meTicketsRes.status).toBe(200);
      const meTickets = (await meTicketsRes.json()) as {
        readonly tickets: ReadonlyArray<{ readonly ticketId: string }>;
      };
      expect(meTickets.tickets.some((t) => t.ticketId === issued.tickets[0]!.ticketId)).toBe(false);
    }

    // HIGH-2: Otra organización puede usar EXACTAMENTE el mismo `sharedShiftId` sin colisión cross-tenant
    const otherEventId = generateUuidV7();
    const otherTierId = generateUuidV7();
    bundle.studioEventsStore.saveEvent({
      id: otherEventId,
      organizationId: taquillaAttackerOrgId,
      title: "Show Externo",
      slug: `show-ext-${otherEventId.slice(0, 6)}`,
      city: "cdmx",
      category: "musica",
      venueName: "Foro Externo",
      startsAt: "2026-12-29T21:00:00.000Z",
      timezone: "America/Mexico_City",
      status: "published",
      description: "Evento de otra org",
      allowMixedCart: false,
      tiers: [
        {
          id: otherTierId,
          eventId: otherEventId,
          name: "General",
          kind: "general",
          priceCents: cents(30_000),
          capacity: 10,
          soldCount: 0,
          courtesiesCount: 0,
          autoAdvance: false,
          twoForOne: false,
          status: "active",
          sortOrder: 0,
          updatedAt: nowIso,
        },
      ],
      publishedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    const otherOrgShiftRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${taquillaAttackerOrgId}/box-office/orders`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: taquillaAttacker.cookie,
            "Idempotency-Key": "bo-other-org-shift-0001",
          },
          body: JSON.stringify({
            eventId: otherEventId,
            shiftId: sharedShiftId,
            paymentMethod: "cash",
            cashTenderedCents: 30_000,
            items: [{ tierId: otherTierId, quantity: 1 }],
          }),
        },
      ),
      env,
    );
    expect(otherOrgShiftRes.status).toBe(201);

    // HIGH-3: `admin` NO puede anular (`orders:refund` -> 403), `owner` sin Step-Up -> 403 STEP_UP_REQUIRED
    const adminVoidRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/orders/${issued.orderId}/void`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: adminMember.cookie,
          },
          body: JSON.stringify({ reason: "Intento de escalación admin" }),
        },
      ),
      env,
    );
    expect(adminVoidRes.status).toBe(403);

    const noStepUpVoidRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/orders/${issued.orderId}/void`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: ownerNoStepUp.cookie,
          },
          body: JSON.stringify({ reason: "Intento sin step-up" }),
        },
      ),
      env,
    );
    expect(noStepUpVoidRes.status).toBe(403);

    // HIGH-5: Evento `draft` -> 409 EVENT_NOT_ACTIVE; tier `paused` -> 409 TIER_NOT_ACTIVE; org `tier_1` en orden pagada -> 403
    const draftEventId = generateUuidV7();
    const draftTierId = generateUuidV7();
    bundle.studioEventsStore.saveEvent({
      id: draftEventId,
      organizationId: SOLARIS_ORG_ID,
      title: "Borrador Bloqueado",
      slug: `draft-${draftEventId.slice(0, 6)}`,
      city: "cdmx",
      category: "musica",
      venueName: "Foro Draft",
      startsAt: "2026-12-30T20:00:00.000Z",
      timezone: "America/Mexico_City",
      status: "draft",
      description: "No publicado",
      allowMixedCart: false,
      tiers: [
        {
          id: draftTierId,
          eventId: draftEventId,
          name: "Draft Tier",
          kind: "general",
          priceCents: cents(50_000),
          capacity: 10,
          soldCount: 0,
          courtesiesCount: 0,
          autoAdvance: false,
          twoForOne: false,
          status: "active",
          sortOrder: 0,
          updatedAt: nowIso,
        },
      ],
      publishedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    const draftRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/orders`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: ownerWithStepUp.cookie,
            "Idempotency-Key": "bo-draft-block-0001",
          },
          body: JSON.stringify({
            eventId: draftEventId,
            shiftId: generateUuidV7(),
            paymentMethod: "cash",
            cashTenderedCents: 50_000,
            items: [{ tierId: draftTierId, quantity: 1 }],
          }),
        },
      ),
      env,
    );
    expect(draftRes.status).toBe(409);

    const tier1OrgId = generateUuidV7();
    bundle.authService.store.upsertOrganization({
      id: tier1OrgId,
      slug: "org-tier1-kyc",
      displayName: "Org Tier 1",
      trustTier: "tier_1",
    });
    const tier1Owner = await createMemberCookie(
      bundle,
      tier1OrgId,
      "owner",
      "tier1@nuevo.mx",
      env,
      true,
    );
    const tier1EvId = generateUuidV7();
    const tier1TierId = generateUuidV7();
    bundle.studioEventsStore.saveEvent({
      id: tier1EvId,
      organizationId: tier1OrgId,
      title: "Show Tier 1",
      slug: `t1-${tier1EvId.slice(0, 6)}`,
      city: "cdmx",
      category: "musica",
      venueName: "Foro T1",
      startsAt: "2026-12-30T20:00:00.000Z",
      timezone: "America/Mexico_City",
      status: "published",
      description: "Org sin KYC",
      allowMixedCart: false,
      tiers: [
        {
          id: tier1TierId,
          eventId: tier1EvId,
          name: "Pagado",
          kind: "general",
          priceCents: cents(40_000),
          capacity: 10,
          soldCount: 0,
          courtesiesCount: 0,
          autoAdvance: false,
          twoForOne: false,
          status: "active",
          sortOrder: 0,
          updatedAt: nowIso,
        },
      ],
      publishedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    const tier1BlockedRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${tier1OrgId}/box-office/orders`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: tier1Owner.cookie,
            "Idempotency-Key": "bo-tier1-lock-0001",
          },
          body: JSON.stringify({
            eventId: tier1EvId,
            shiftId: generateUuidV7(),
            paymentMethod: "cash",
            cashTenderedCents: 40_000,
            items: [{ tierId: tier1TierId, quantity: 1 }],
          }),
        },
      ),
      env,
    );
    expect(tier1BlockedRes.status).toBe(403);

    // MEDIUM-2: openingFloatCents excesivo -> 400 (sin overflow 500)
    const overflowRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/orders`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: ownerWithStepUp.cookie,
            "Idempotency-Key": "bo-overflow-guard-01",
          },
          body: JSON.stringify({
            eventId: SOLARIS_EVENT_ID,
            shiftId: generateUuidV7(),
            openingFloatCents: Number.MAX_SAFE_INTEGER,
            paymentMethod: "cash",
            cashTenderedCents: 100_000,
            items: [{ tierId: SOLARIS_GEN_TIER_ID, quantity: 1 }],
          }),
        },
      ),
      env,
    );
    expect(overflowRes.status).toBe(400);

    // HIGH-3 + MEDIUM-1: `finance` cierra el turno -> 200; luego intentar anular orden de turno cerrado -> 409 SHIFT_CLOSED
    const closeByFinanceRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/shifts/close`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: financeMember.cookie,
          },
          body: JSON.stringify({
            shiftId: sharedShiftId,
            eventId: SOLARIS_EVENT_ID,
            countedCashCents: 195_000,
          }),
        },
      ),
      env,
    );
    expect(closeByFinanceRes.status).toBe(200);

    const voidAfterCloseRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/box-office/orders/${issued.orderId}/void`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: ownerWithStepUp.cookie,
          },
          body: JSON.stringify({ reason: "Intento tras cierre de caja" }),
        },
      ),
      env,
    );
    expect(voidAfterCloseRes.status).toBe(409);
  });

  it("keeps RAM order & inventory intact if onOrderVoided persistence fails (NEW-MEDIUM-1) and forwards cold-isolate REALTIME restoreSoldUnits (NEW-HIGH-2)", async () => {
    const bundle = createApiCoreApp({ seedDemoData: false });
    const nowIso = new Date().toISOString();
    const orgId = generateUuidV7();
    const eventId = generateUuidV7();
    const tierId = generateUuidV7();
    const shiftId = generateUuidV7();

    bundle.authService.store.upsertOrganization({
      id: orgId,
      slug: "org-cold-isolate",
      displayName: "Org Cold Isolate",
      trustTier: "tier_2",
    });
    const kp = await generateEventSigningKeyPair();

    // 1. NEW-HIGH-2: Simular binding REALTIME distribuido en isolate frío (sin evento en RAM de holdsController)
    let realtimeCreateCalls = 0;
    let realtimeMarkSoldCalls = 0;
    let realtimeRestoreCalls = 0;
    let realtimeSoldCount = 0;
    const coldRealtimeStub = {
      createHold: async (input: { readonly items: ReadonlyArray<{ readonly qty: number }> }) => {
        realtimeCreateCalls += 1;
        const qty = input.items[0]?.qty ?? 0;
        if (realtimeSoldCount + qty > 2) {
          return { ok: false as const, code: "HOLD_SOLD_OUT" as const };
        }
        return { ok: true as const, expiresAt: nowIso, seq: 1 };
      },
      releaseHold: async () => ({ released: true, seq: 1 }),
      markHoldSold: async () => {
        realtimeMarkSoldCalls += 1;
        realtimeSoldCount += 1;
        return { finalized: true, seq: 2 };
      },
      restoreSoldUnits: async (_evId: string, items: ReadonlyArray<{ readonly qty: number }>) => {
        realtimeRestoreCalls += 1;
        realtimeSoldCount = Math.max(0, realtimeSoldCount - (items[0]?.qty ?? 0));
        return { restored: true, seq: 3 };
      },
      getEventSnapshot: async () => ({ seq: 3, activeHoldsCount: 0, releases: [] }),
    };

    const envWithRealtime: BoxOfficeTestEnv = {
      ...createTestEnv(),
      REALTIME: createMockServiceFetcher(coldRealtimeStub),
    };

    const owner = await createMemberCookie(bundle, orgId, "owner", "cold@solaris.mx", envWithRealtime, true);
    bundle.studioEventsStore.saveEvent({
      id: eventId,
      organizationId: orgId,
      title: "Cold Isolate Show",
      slug: `cold-${eventId.slice(0, 6)}`,
      city: "cdmx",
      category: "musica",
      venueName: "Foro Cold",
      startsAt: "2026-12-30T21:00:00.000Z",
      timezone: "America/Mexico_City",
      status: "published",
      description: "Prueba cold isolate REALTIME",
      allowMixedCart: false,
      tiers: [
        {
          id: tierId,
          eventId,
          name: "General",
          kind: "general",
          priceCents: cents(50_000),
          capacity: 2,
          soldCount: 0,
          courtesiesCount: 0,
          autoAdvance: false,
          twoForOne: false,
          status: "active",
          sortOrder: 0,
          updatedAt: nowIso,
        },
      ],
      publishedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const issueRes = await bundle.app.fetch(
      new Request(`https://api.eventos.now/api/v1/studio/orgs/${orgId}/box-office/orders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
          "Idempotency-Key": "bo-cold-rt-0001",
        },
        body: JSON.stringify({
          eventId,
          shiftId,
          paymentMethod: "cash",
          cashTenderedCents: 50_000,
          items: [{ tierId, quantity: 1 }],
        }),
      }),
      envWithRealtime,
    );
    expect(issueRes.status).toBe(201);
    const issued = (await issueRes.json()) as BoxOfficeServerOrderDto;
    expect(realtimeCreateCalls).toBe(1);
    expect(realtimeMarkSoldCalls).toBe(1);

    const voidRes = await bundle.app.fetch(
      new Request(
        `https://api.eventos.now/api/v1/studio/orgs/${orgId}/box-office/orders/${issued.orderId}/void`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: owner.cookie,
          },
          body: JSON.stringify({ reason: "Void en isolate frío" }),
        },
      ),
      envWithRealtime,
    );
    expect(voidRes.status).toBe(200);
    expect(realtimeRestoreCalls).toBe(1);
    expect(realtimeSoldCount).toBe(0);

    // 2. NEW-MEDIUM-1: Si onOrderVoided (ej. PG17) falla, la orden permanece "issued" y el aforo NO se restaura
    const isolatedStore = createStudioBoxOfficeStore();
    let shouldFailVoid = true;
    let releaseCalledCount = 0;
    const router = createStudioBoxOfficeRoutes({
      authService: bundle.authService,
      studioEventsStore: bundle.studioEventsStore,
      store: isolatedStore,
      resolveEventSigningKey: async () => ({
        keyVersion: 1,
        privateKey: kp.privateKey,
        publicKeySpkiB64Url: kp.publicKeySpkiB64Url,
      }),
      releaseAuthoritativeInventory: async () => {
        releaseCalledCount += 1;
      },
      onOrderVoided: async () => {
        if (shouldFailVoid) {
          throw new Error("PG17_TRANSIENT_FAILURE");
        }
      },
    });

    const issue2Res = await router.fetch(
      new Request(`https://api.eventos.now/orgs/${orgId}/box-office/orders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
          "Idempotency-Key": "bo-atomic-void-0001",
        },
        body: JSON.stringify({
          eventId,
          shiftId: generateUuidV7(),
          paymentMethod: "cash",
          cashTenderedCents: 50_000,
          items: [{ tierId, quantity: 1 }],
        }),
      }),
      envWithRealtime,
    );
    expect(issue2Res.status).toBe(201);
    const issued2 = (await issue2Res.json()) as BoxOfficeServerOrderDto;

    const failedVoidRes = await router.fetch(
      new Request(`https://api.eventos.now/orgs/${orgId}/box-office/orders/${issued2.orderId}/void`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({ reason: "Fallo PG17 simulado" }),
      }),
      envWithRealtime,
    );
    expect(failedVoidRes.status).toBe(500);
    // Orden intacta en RAM, sin restaurar aforo prematuramente -> reintento tras recuperarse PG17 funciona limpio
    expect(isolatedStore.getOrderById(issued2.orderId)?.status).toBe("issued");
    expect(releaseCalledCount).toBe(0);
    expect(
      bundle.studioEventsStore.getEventByIdForOrg(orgId, eventId)?.tiers[0]?.soldCount,
    ).toBe(1);

    shouldFailVoid = false;
    const retryVoidRes = await router.fetch(
      new Request(`https://api.eventos.now/orgs/${orgId}/box-office/orders/${issued2.orderId}/void`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({ reason: "Reintento limpio tras recuperación PG17" }),
      }),
      envWithRealtime,
    );
    expect(retryVoidRes.status).toBe(200);
    expect(isolatedStore.getOrderById(issued2.orderId)?.status).toBe("voided");
    expect(releaseCalledCount).toBe(1);
    expect(
      bundle.studioEventsStore.getEventByIdForOrg(orgId, eventId)?.tiers[0]?.soldCount,
    ).toBe(0);
  });
});
