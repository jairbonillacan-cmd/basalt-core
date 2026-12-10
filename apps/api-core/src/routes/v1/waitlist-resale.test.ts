/**
 * F2-005 (🔴 Tier Rojo) — Suite workerd `@rf07-transfer-resale` para Waitlist FIFO,
 * Transferencia 1-a-1 con rotación Ed25519 y Reventa Oficial Face-Value Cap
 * (`apps/api-core/src/routes/v1/waitlist-resale.ts`).
 */

import {
  apiErrorEnvelopeSchema,
  cents,
  generateEventSigningKeyPair,
  generateUuidV7,
  signTicketQr,
  verifyTicketQr,
  type EventSigningKeyPair,
} from "@eventos/ticketing-domain";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { TEST_UNBOUND_FETCHER } from "../../test-env-helpers";
import {
  InMemoryAuthStore,
  SESSION_COOKIE_NAME,
  createAuthService,
  issueSignedSession,
  type AuthAppEnv,
} from "../../auth";
import type { OrgRole } from "../../auth/types";
import { createStaffStore } from "./staff";
import {
  RESALE_RESERVATION_TTL_MS,
  TRANSFER_INVITE_TTL_MS,
  WAITLIST_CLAIM_TTL_MS,
  createWaitlistResaleRoutes,
  createWaitlistResaleStore,
  type EventSigningKeyMaterial,
  type PublicResaleListingDto,
  type ResalePurchaseResponseDto,
  type StoredManagedTicket,
  type TicketNonceRevokedEvent,
  type WaitlistNotifyBatchItem,
  type WaitlistResaleController,
  type WaitlistResaleEventSeed,
  type WaitlistResaleRoutesOptions,
  type WaitlistResaleStore,
  type WaitlistResaleTicketSeed,
} from "./waitlist-resale";
import { createWalletsStore } from "./wallets";

const TEST_AUTH_SECRET = "test-only-waitlist-resale-hmac-secret-32bytes-key";
const PROD_ORIGIN = "https://eventos.now";
const STUDIO_ORIGIN = "https://studio.eventos.now";

function createTestEnv(
  environment: "development" | "production" = "production",
  extra?: Record<string, unknown>,
): Env {
  const base: Env = {
    ENVIRONMENT: environment as "development",
    BETTER_AUTH_URL: "http://127.0.0.1:8787",
    TURNSTILE_ALLOWED_HOSTNAMES: "eventos.now,studio.eventos.now",
    EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
    WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
    REALTIME: TEST_UNBOUND_FETCHER,
  };
  return extra ? Object.assign(base, extra) : base;
}

interface TestUserSession {
  readonly userId: string;
  readonly email: string;
  readonly fullName: string;
  readonly cookie: string;
}

async function createWaitlistResaleHarness(opts?: {
  readonly omitEventKeyPair?: boolean | undefined;
  readonly omitWaitlistCallback?: boolean | undefined;
  readonly resaleMaxCapBps?: number | undefined;
  readonly turnstile?: WaitlistResaleRoutesOptions["turnstile"];
  readonly resolveEventSigningKey?:
    | ((eventId: string, env: Env | undefined) => Promise<EventSigningKeyMaterial | null>)
    | undefined;
}) {
  const authStore = new InMemoryAuthStore();
  const waitlistStore: WaitlistResaleStore = createWaitlistResaleStore();
  const staffStore = createStaffStore();
  const walletsStore = createWalletsStore();

  let nowMs = Date.parse("2026-12-10T18:00:00.000Z");
  const authService = createAuthService({
    store: authStore,
    authSecretOverride: TEST_AUTH_SECRET,
    environmentOverride: "production",
    now: () => nowMs,
  });

  const dispatchedWaitlistBatches: Array<readonly WaitlistNotifyBatchItem[]> = [];
  const revocationEvents: TicketNonceRevokedEvent[] = [];
  let controller: WaitlistResaleController | null = null;

  const routeOptions: WaitlistResaleRoutesOptions = {
    authService,
    store: waitlistStore,
    onControllerReady: (ctrl) => {
      controller = ctrl;
    },
    resolveEventSigningKey: opts?.resolveEventSigningKey,
    ...(opts?.turnstile !== undefined ? { turnstile: opts.turnstile } : {}),
    ...(opts?.omitWaitlistCallback
      ? {}
      : {
          onWaitlistBatchReady: (items) => {
            dispatchedWaitlistBatches.push(items);
          },
        }),
    onTicketNonceRevoked: (ev) => {
      revocationEvents.push(ev);
      staffStore.revokeTicketNonce(ev.eventId, ev.oldQrNonceB64Url, ev.reason, ev.revokedAtMs);
      staffStore.upsertTicket(
        ev.eventId,
        {
          ticketId: ev.newTicketId,
          qrNonce: ev.newQrNonceB64Url,
          ticketTypeKind: ev.ticketTypeKind,
          holderName: ev.newHolderName,
          seatLabel: ev.seatLabel,
          status: "valid",
        },
        ev.revokedAtMs,
      );
      walletsStore.revokeTicket(ev.oldTicketId, ev.walletRevokeReason, ev.revokedAtMs);
    },
    now: () => nowMs,
  };

  const app = new Hono<AuthAppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", generateUuidV7(nowMs));
    await next();
  });
  app.route("/api/v1", createWaitlistResaleRoutes(routeOptions));

  const orgAId = generateUuidV7(nowMs);
  const orgBId = generateUuidV7(nowMs + 1);
  authStore.upsertOrganization({
    id: orgAId,
    slug: "solaris-collective",
    displayName: "Solaris Collective",
    trustTier: "tier_3",
  });
  authStore.upsertOrganization({
    id: orgBId,
    slug: "otra-productora",
    displayName: "Otra Productora",
    trustTier: "tier_2",
  });

  const eventAKeyPair: EventSigningKeyPair = await generateEventSigningKeyPair();
  const eventBKeyPair: EventSigningKeyPair = await generateEventSigningKeyPair();
  const eventAId = generateUuidV7(nowMs + 2);
  const eventBId = generateUuidV7(nowMs + 3);

  const eventASeed: WaitlistResaleEventSeed = {
    eventId: eventAId,
    organizationId: orgAId,
    slug: "solaris-sessions-qro",
    title: "Solaris Sessions · Vinícola El Marqués",
    resaleMaxCapBps: opts?.resaleMaxCapBps ?? 10_000,
    allowResale: true,
    allowTransfer: true,
    keyVersion: 1,
    ...(opts?.omitEventKeyPair ? {} : { signingKeyPair: eventAKeyPair }),
  };
  waitlistStore.registerEvent(eventASeed);
  waitlistStore.registerEvent({
    eventId: eventBId,
    organizationId: orgBId,
    slug: "noche-electronica-cdmx",
    title: "Noche Electrónica CDMX",
    resaleMaxCapBps: 10_000,
    allowResale: true,
    allowTransfer: true,
    keyVersion: 1,
    signingKeyPair: eventBKeyPair,
  });

  staffStore.registerEvent({
    eventId: eventAId,
    organizationId: orgAId,
    eventTitle: "Solaris Sessions · Vinícola El Marqués",
    activeKeyVersion: 1,
    publicKeysByVersion: { 1: eventAKeyPair.publicKeySpkiB64Url },
  });

  async function createUserSession(
    email: string,
    fullName: string,
    options?: {
      readonly emailVerified?: boolean | undefined;
      readonly isShadowGuest?: boolean | undefined;
      readonly orgMembership?: { readonly orgId: string; readonly role: OrgRole } | undefined;
    },
  ): Promise<TestUserSession> {
    nowMs += 10;
    const userId = generateUuidV7(nowMs);
    const iso = new Date(nowMs).toISOString();
    const user = authStore.createUser({
      id: userId,
      email,
      emailVerified: options?.emailVerified ?? true,
      phoneE164: null,
      phoneVerified: false,
      fullName,
      avatarUrl: null,
      isShadowGuest: options?.isShadowGuest ?? false,
      locale: "es-MX",
      createdAt: iso,
      updatedAt: iso,
    });
    if (options?.orgMembership) {
      authStore.upsertMembership({
        id: generateUuidV7(nowMs + 1),
        organizationId: options.orgMembership.orgId,
        userId,
        role: options.orgMembership.role,
        createdAt: iso,
      });
    }
    const issued = await issueSignedSession({
      store: authStore,
      user,
      authMethod: "passkey",
      emailVerifiedAtAuth: options?.emailVerified ?? true,
      stepUpVerified: true,
      ipAddress: "127.0.0.1",
      userAgent: "vitest-waitlist-resale",
      nowMs,
      config: {
        authSecret: TEST_AUTH_SECRET,
        environment: "production",
        sessionTtlSeconds: 60 * 60 * 72,
      },
    });
    return {
      userId,
      email,
      fullName,
      cookie: `${SESSION_COOKIE_NAME}=${issued.rawToken}`,
    };
  }

  async function seedSignedTicket(input: {
    readonly owner: TestUserSession;
    readonly faceValueCents: number;
    readonly eventId?: string | undefined;
    readonly organizationId?: string | undefined;
    readonly keyPair?: EventSigningKeyPair | undefined;
    readonly status?: WaitlistResaleTicketSeed["status"];
    readonly tierName?: string | undefined;
    readonly seatLabel?: string | null | undefined;
  }): Promise<StoredManagedTicket> {
    nowMs += 5;
    const ticketId = generateUuidV7(nowMs);
    const orderId = generateUuidV7(nowMs + 1);
    const targetEventId = input.eventId ?? eventAId;
    const targetOrgId = input.organizationId ?? orgAId;
    const kp = input.keyPair ?? eventAKeyPair;

    const signed = await signTicketQr({
      ticketId,
      eventId: targetEventId,
      keyVersion: 1,
      privateKey: kp.privateKey,
    });

    const seed: WaitlistResaleTicketSeed = {
      ticketId,
      orderId,
      eventId: targetEventId,
      organizationId: targetOrgId,
      ownerUserId: input.owner.userId,
      ownerEmail: input.owner.email,
      holderName: input.owner.fullName,
      ticketTypeKind: "general",
      tierName: input.tierName ?? "General Fase 2",
      seatLabel: input.seatLabel ?? "A-12",
      faceValueCents: cents(input.faceValueCents),
      keyVersion: 1,
      qrNonceB64Url: signed.nonceB64Url,
      qrPayload: signed.payload,
      status: input.status ?? "valid",
      createdAtMs: nowMs,
    };

    const ticket = waitlistStore.seedTicket(seed);
    staffStore.upsertTicket(
      targetEventId,
      {
        ticketId: ticket.ticketId,
        qrNonce: ticket.qrNonceB64Url,
        ticketTypeKind: ticket.ticketTypeKind,
        holderName: ticket.holderName,
        seatLabel: ticket.seatLabel,
        status: ticket.status === "revoked" ? "revoked" : "valid",
      },
      nowMs,
    );
    walletsStore.upsertTicket({
      ticketId: ticket.ticketId,
      orderId: ticket.orderId,
      orderCode: "EV-RF07-01",
      eventId: ticket.eventId,
      organizationId: ticket.organizationId,
      ownerUserId: ticket.ownerUserId,
      eventTitle: "Solaris Sessions · Vinícola El Marqués",
      venueName: "Vinícola El Marqués",
      eventDateLabel: "SÁB 18 ABR · 18:00",
      startsAtIso: "2027-04-19T00:00:00.000Z",
      holderName: ticket.holderName,
      tierName: ticket.tierName,
      seatLabel: ticket.seatLabel,
      qrPayload: ticket.qrPayload,
      updatedAtMs: nowMs,
    });
    return ticket;
  }

  return {
    app,
    controller: controller!,
    waitlistStore,
    staffStore,
    walletsStore,
    orgAId,
    orgBId,
    eventAId,
    eventBId,
    eventAKeyPair,
    eventBKeyPair,
    dispatchedWaitlistBatches,
    revocationEvents,
    createUserSession,
    seedSignedTicket,
    advanceMs(delta: number) {
      nowMs += delta;
    },
    getNowMs: () => nowMs,
  };
}

describe("@rf07-transfer-resale - F2-005 Waitlist FIFO, Transfer 1-a-1 Ed25519 & Official Resale Face-Value Cap (workerd)", () => {
  it("@rf07-transfer-resale old QR revoked after transfer/resale proof: 1-to-1 transfer rotates Ed25519 QR, revokes old nonce in staff & wallet, and supports sender cancellation", async () => {
    const h = await createWaitlistResaleHarness();
    const env = createTestEnv("production");
    const seller = await h.createUserSession("sofia.titular@example.com", "Sofía Morales");
    const recipient = await h.createUserSession("diego.nuevo@example.com", "Diego Ramírez");
    const ticket = await h.seedSignedTicket({ owner: seller, faceValueCents: 120_000 });

    const oldQrPayload = ticket.qrPayload;
    const oldQrNonce = ticket.qrNonceB64Url;

    // Verificar que el QR original es criptográficamente válido ANTES de transferir
    const pubKeys = h.waitlistStore.getEventPublicKeys(h.eventAId);
    const initialVerify = await verifyTicketQr({
      payload: oldQrPayload,
      expectedEventId: h.eventAId,
      publicKeysByVersion: pubKeys,
    });
    expect(initialVerify.ok).toBe(true);
    expect(h.waitlistStore.isNonceRevoked(h.eventAId, oldQrNonce)).toBe(false);

    // 1. Iniciar transferencia 1-a-1 -> 201 y boleto bloqueado en "transfer_pending"
    const initRes = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/${ticket.ticketId}/transfer`,
      {
        method: "POST",
        headers: {
          Cookie: seller.cookie,
          Origin: PROD_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          recipientEmail: "  DIEGO.NUEVO@example.com ",
          recipientName: "Diego Ramírez",
        }),
      },
      env,
    );
    expect(initRes.status).toBe(201);
    const initBody = (await initRes.json()) as {
      transferId: string;
      status: string;
      ticketStatus: string;
      acceptToken: string;
      expiresAtIso: string;
    };
    expect(initBody.status).toBe("pending");
    expect(initBody.ticketStatus).toBe("transfer_pending");
    expect(initBody.acceptToken).toMatch(/^trf1\./);
    expect(Date.parse(initBody.expiresAtIso) - h.getNowMs()).toBe(TRANSFER_INVITE_TTL_MS);

    // Mientras está en "transfer_pending", no se puede revender ni re-transferir (409)
    const doubleTransferRes = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/${ticket.ticketId}/transfer`,
      {
        method: "POST",
        headers: {
          Cookie: seller.cookie,
          Origin: PROD_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ recipientEmail: "tercero@example.com" }),
      },
      env,
    );
    expect(doubleTransferRes.status).toBe(409);

    // 2. Destinatario verificado acepta la transferencia -> rotación Ed25519 + revocación inmediata del QR antiguo
    const acceptRes = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/transfers/${initBody.transferId}/accept`,
      {
        method: "POST",
        headers: {
          Cookie: recipient.cookie,
          Origin: PROD_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ acceptToken: initBody.acceptToken }),
      },
      env,
    );
    expect(acceptRes.status).toBe(200);
    const acceptBody = (await acceptRes.json()) as {
      transferId: string;
      status: string;
      oldTicketId: string;
      newTicketId: string;
      qrNonce: string;
      qrPayload: string;
      oldQrNonceRevoked: boolean;
    };
    expect(acceptBody.status).toBe("accepted");
    expect(acceptBody.oldTicketId).toBe(ticket.ticketId);
    expect(acceptBody.newTicketId).not.toBe(ticket.ticketId);
    expect(acceptBody.qrNonce).not.toBe(oldQrNonce);
    expect(acceptBody.oldQrNonceRevoked).toBe(true);

    // 3. Prueba criptográfica real Ed25519 del NUEVO QR
    const newVerify = await verifyTicketQr({
      payload: acceptBody.qrPayload,
      expectedEventId: h.eventAId,
      publicKeysByVersion: pubKeys,
    });
    expect(newVerify.ok).toBe(true);
    if (newVerify.ok) {
      expect(newVerify.ticketId).toBe(acceptBody.newTicketId);
      expect(newVerify.nonceB64Url).toBe(acceptBody.qrNonce);
    }

    // 4. Prueba de revocación INMEDIATA del QR antiguo (store + staff puerta + wallet)
    expect(h.waitlistStore.isNonceRevoked(h.eventAId, oldQrNonce)).toBe(true);
    expect(h.waitlistStore.isNonceRevoked(h.eventAId, acceptBody.qrNonce)).toBe(false);
    expect(h.revocationEvents).toHaveLength(1);
    expect(h.revocationEvents[0]?.oldQrNonceB64Url).toBe(oldQrNonce);
    expect(h.revocationEvents[0]?.reason).toBe("transfer");

    // Escanear el QR antiguo en Staff devuelve REVOKED_TICKET al instante
    const oldScan = h.staffStore.processOfflineScan({
      eventId: h.eventAId,
      scanId: generateUuidV7(),
      ticketId: ticket.ticketId,
      qrNonce: oldQrNonce,
      deviceId: "gate-device-01",
      gateName: "Puerta Norte",
      scannedAtMs: h.getNowMs(),
      offlineMode: false,
      nowMs: h.getNowMs(),
    });
    expect(oldScan.ok).toBe(true);
    if (oldScan.ok) {
      expect(oldScan.result.status).toBe("REVOKED_TICKET");
    }

    // Escanear el NUEVO QR en Staff devuelve ACCEPTED
    const newScan = h.staffStore.processOfflineScan({
      eventId: h.eventAId,
      scanId: generateUuidV7(),
      ticketId: acceptBody.newTicketId,
      qrNonce: acceptBody.qrNonce,
      deviceId: "gate-device-01",
      gateName: "Puerta Norte",
      scannedAtMs: h.getNowMs() + 50,
      offlineMode: false,
      nowMs: h.getNowMs() + 50,
    });
    expect(newScan.ok).toBe(true);
    if (newScan.ok) {
      expect(newScan.result.status).toBe("ACCEPTED");
    }

    // Wallet antiguo marcado como "transferred" (voided en Apple Wallet / INACTIVE en Google Wallet)
    expect(h.walletsStore.getTicketById(ticket.ticketId)?.status).toBe("transferred");

    // Re-aceptar transferencia ya aceptada -> 409
    const replayAccept = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/transfers/${initBody.transferId}/accept`,
      {
        method: "POST",
        headers: {
          Cookie: recipient.cookie,
          Origin: PROD_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ acceptToken: initBody.acceptToken }),
      },
      env,
    );
    expect(replayAccept.status).toBe(409);

    // 5. Cancelación de transferencia pendiente por remitente (`DELETE /tickets/:id/transfer`)
    const ticket2 = await h.seedSignedTicket({ owner: seller, faceValueCents: 95_000 });
    const init2 = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/${ticket2.ticketId}/transfer`,
      {
        method: "POST",
        headers: {
          Cookie: seller.cookie,
          Origin: PROD_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ recipientEmail: recipient.email }),
      },
      env,
    );
    expect(init2.status).toBe(201);
    const init2Body = (await init2.json()) as { transferId: string; acceptToken: string };

    const cancelRes = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/${ticket2.ticketId}/transfer`,
      {
        method: "DELETE",
        headers: { Cookie: seller.cookie, Origin: PROD_ORIGIN },
      },
      env,
    );
    expect(cancelRes.status).toBe(200);
    expect(h.waitlistStore.getTicketById(ticket2.ticketId)?.status).toBe("valid");

    // Intentar aceptar tras cancelación -> 409
    const acceptCancelled = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/transfers/${init2Body.transferId}/accept`,
      {
        method: "POST",
        headers: {
          Cookie: recipient.cookie,
          Origin: PROD_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ acceptToken: init2Body.acceptToken }),
      },
      env,
    );
    expect(acceptCancelled.status).toBe(409);
  });

  it("@rf07-transfer-resale old QR revoked after transfer/resale proof: official resale handles 5-buyer Promise.all race (1x 200, 4x 409), rotates Ed25519 QR, hides seller PII, and honors Idempotency-Key", async () => {
    const h = await createWaitlistResaleHarness();
    const env = createTestEnv("production");
    const seller = await h.createUserSession("vendedor.privado@example.com", "Carlos Vendedor");
    const buyers = await Promise.all([
      h.createUserSession("comprador1@example.com", "Ana Uno"),
      h.createUserSession("comprador2@example.com", "Beto Dos"),
      h.createUserSession("comprador3@example.com", "Ceci Tres"),
      h.createUserSession("comprador4@example.com", "Dani Cuatro"),
      h.createUserSession("comprador5@example.com", "Elena Cinco"),
    ]);

    const ticket = await h.seedSignedTicket({
      owner: seller,
      faceValueCents: 150_000,
      tierName: "Preferente",
      seatLabel: "Fila B · 08",
    });
    const oldQrNonce = ticket.qrNonceB64Url;

    // 1. Publicar boleto en reventa oficial exactamente al face-value ($1,500.00 MXN)
    const listRes = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/${ticket.ticketId}/resale`,
      {
        method: "POST",
        headers: {
          Cookie: seller.cookie,
          Origin: PROD_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ askingPriceCents: 150_000 }),
      },
      env,
    );
    expect(listRes.status).toBe(201);
    const listBody = (await listRes.json()) as { listingId: string; status: string };
    expect(listBody.status).toBe("active");

    // 2. GET público sin cookies ni PII del vendedor
    const publicRes = await h.app.request(
      `https://api.eventos.now/api/v1/events/${h.eventAId}/resale`,
      {},
      env,
    );
    expect(publicRes.status).toBe(200);
    const publicText = await publicRes.text();
    expect(publicText).not.toContain(seller.email);
    expect(publicText).not.toContain(seller.userId);
    expect(publicText).not.toContain(seller.fullName);
    const publicJson = JSON.parse(publicText) as {
      eventId: string;
      listings: readonly PublicResaleListingDto[];
    };
    expect(publicJson.listings).toEqual([
      {
        listingId: listBody.listingId,
        tierName: "Preferente",
        seatLabel: "Fila B · 08",
        faceValueCents: 150_000,
        askingPriceCents: 150_000,
        status: "active",
      },
    ]);

    // 3. AUD1-01 / AUD2-01 (Fase 1): Carrera Promise.all de 5 compradores simultáneos -> 1x 202 pending_payment, 4x 409
    //    Fase 1 NUNCA firma QR, NUNCA revoca boleto del vendedor y NUNCA retorna qrPayload!
    const raceResponses = await Promise.all(
      buyers.map((buyer, idx) =>
        h.app.request(
          `https://api.eventos.now/api/v1/resale/${listBody.listingId}/purchase`,
          {
            method: "POST",
            headers: {
              Cookie: buyer.cookie,
              Origin: PROD_ORIGIN,
              "Idempotency-Key": `resale-race-buyer-${idx + 1}-key-0001`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ expectedAskingPriceCents: 150_000, paymentMethod: "spei" }),
          },
          env,
        ),
      ),
    );

    const statuses = raceResponses.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses).toEqual([202, 409, 409, 409, 409]);

    const winnerIdx = raceResponses.findIndex((r) => r.status === 202);
    expect(winnerIdx).toBeGreaterThanOrEqual(0);
    const winnerBuyer = buyers[winnerIdx]!;
    const winnerRawText = await raceResponses[winnerIdx]!.text();
    const winnerBody = JSON.parse(winnerRawText) as ResalePurchaseResponseDto;

    expect(winnerBody.status).toBe("pending_payment");
    expect(winnerBody.buyerUserId).toBe(winnerBuyer.userId);
    expect(winnerBody.listingId).toBe(listBody.listingId);
    expect(winnerBody.askingPriceCents).toBe(150_000);
    expect(winnerBody.idempotentReplay).toBe(false);
    expect(winnerRawText).not.toContain("qrPayload");
    expect(winnerRawText).not.toContain("qrNonce");
    // Boleto del vendedor sigue en "listed_for_resale" y su QR NO ha sido revocado antes del webhook
    expect(h.waitlistStore.getTicketById(ticket.ticketId)?.status).toBe("listed_for_resale");
    expect(h.waitlistStore.isNonceRevoked(h.eventAId, oldQrNonce)).toBe(false);
    expect(h.waitlistStore.getResaleListingById(listBody.listingId)?.status).toBe("reserved");
    expect(h.revocationEvents).toHaveLength(0);

    // Los 4 perdedores reciben 409 RESALE_LISTING_NOT_AVAILABLE con RFC 9457 válido
    for (let i = 0; i < raceResponses.length; i += 1) {
      if (i === winnerIdx) continue;
      const errJson: unknown = await raceResponses[i]!.json();
      expect(apiErrorEnvelopeSchema.safeParse(errJson).success).toBe(true);
      expect((errJson as { error: { code: string } }).error.code).toBe(
        "RESALE_LISTING_NOT_AVAILABLE",
      );
    }

    // 4. AUD1-01 / AUD2-01 (Fase 2): Monto manipulado en webhook -> 422 AMOUNT_MISMATCH sin revocar boleto
    const tamperedSettlement = await h.controller.completeResalePurchaseFromWebhook({
      resaleOrderId: winnerBody.resaleOrderId,
      receivedAmountCents: cents(149_999),
      currency: "MXN",
      paidAtMs: h.getNowMs(),
      env,
    });
    expect(tamperedSettlement.ok).toBe(false);
    if (!tamperedSettlement.ok) {
      expect(tamperedSettlement.status).toBe(422);
      expect(tamperedSettlement.code).toBe("AMOUNT_MISMATCH");
    }
    expect(h.waitlistStore.isNonceRevoked(h.eventAId, oldQrNonce)).toBe(false);

    // Liquidación verificada desde webhook: ahora SÍ rota Ed25519, revoca QR antiguo y marca listing "sold"
    const settled = await h.controller.completeResalePurchaseFromWebhook({
      resaleOrderId: winnerBody.resaleOrderId,
      receivedAmountCents: cents(150_000),
      currency: "MXN",
      paidAtMs: h.getNowMs(),
      env,
    });
    expect(settled.ok).toBe(true);
    if (!settled.ok) throw new Error("Expected resale settlement to succeed");
    expect(settled.status).toBe("sold");
    expect(settled.oldTicketId).toBe(ticket.ticketId);
    expect(settled.newTicketId).not.toBe(ticket.ticketId);
    expect(settled.qrNonce).not.toBe(oldQrNonce);
    expect(settled.oldQrNonceRevoked).toBe(true);
    expect(h.waitlistStore.getTicketById(ticket.ticketId)?.status).toBe("revoked");
    expect(h.waitlistStore.getResaleListingById(listBody.listingId)?.status).toBe("sold");

    const pubKeys = h.waitlistStore.getEventPublicKeys(h.eventAId);
    const verifiedNew = await verifyTicketQr({
      payload: settled.qrPayload,
      expectedEventId: h.eventAId,
      publicKeysByVersion: pubKeys,
    });
    expect(verifiedNew.ok).toBe(true);
    if (verifiedNew.ok) {
      expect(verifiedNew.ticketId).toBe(settled.newTicketId);
      expect(verifiedNew.nonceB64Url).toBe(settled.qrNonce);
    }

    expect(h.waitlistStore.isNonceRevoked(h.eventAId, oldQrNonce)).toBe(true);
    const oldScan = h.staffStore.processOfflineScan({
      eventId: h.eventAId,
      scanId: generateUuidV7(),
      ticketId: ticket.ticketId,
      qrNonce: oldQrNonce,
      deviceId: "gate-device-02",
      gateName: "Puerta VIP",
      scannedAtMs: h.getNowMs(),
      offlineMode: false,
      nowMs: h.getNowMs(),
    });
    expect(oldScan.ok).toBe(true);
    if (oldScan.ok) {
      expect(oldScan.result.status).toBe("REVOKED_TICKET");
    }
    expect(h.walletsStore.getTicketById(ticket.ticketId)?.status).toBe("transferred");

    // 5. Replay idempotente con misma Idempotency-Key -> 202 idempotentReplay: true con mismo resaleOrderId
    const replayRes = await h.app.request(
      `https://api.eventos.now/api/v1/resale/${listBody.listingId}/purchase`,
      {
        method: "POST",
        headers: {
          Cookie: winnerBuyer.cookie,
          Origin: PROD_ORIGIN,
          "Idempotency-Key": `resale-race-buyer-${winnerIdx + 1}-key-0001`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expectedAskingPriceCents: 150_000, paymentMethod: "spei" }),
      },
      env,
    );
    expect(replayRes.status).toBe(202);
    const replayBody = (await replayRes.json()) as ResalePurchaseResponseDto;
    expect(replayBody.idempotentReplay).toBe(true);
    expect(replayBody.resaleOrderId).toBe(winnerBody.resaleOrderId);

    // Misma Idempotency-Key con payload distinto -> 409
    const mismatchIdem = await h.app.request(
      `https://api.eventos.now/api/v1/resale/${listBody.listingId}/purchase`,
      {
        method: "POST",
        headers: {
          Cookie: winnerBuyer.cookie,
          Origin: PROD_ORIGIN,
          "Idempotency-Key": `resale-race-buyer-${winnerIdx + 1}-key-0001`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expectedAskingPriceCents: 150_000, paymentMethod: "card" }),
      },
      env,
    );
    expect(mismatchIdem.status).toBe(409);

    // Catálogo público ya no lista el boleto vendido
    const afterPublic = (await (
      await h.app.request(`https://api.eventos.now/api/v1/events/${h.eventAId}/resale`, {}, env)
    ).json()) as { listings: readonly PublicResaleListingDto[] };
    expect(afterPublic.listings).toHaveLength(0);

    // 6. Vendedor puede retirar un listado activo (`DELETE /resale/:listingId`) -> boleto vuelve a "valid"
    const ticket2 = await h.seedSignedTicket({ owner: seller, faceValueCents: 80_000 });
    const list2 = (await (
      await h.app.request(
        `https://api.eventos.now/api/v1/tickets/${ticket2.ticketId}/resale`,
        {
          method: "POST",
          headers: {
            Cookie: seller.cookie,
            Origin: PROD_ORIGIN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ askingPriceCents: 75_000 }),
        },
        env,
      )
    ).json()) as { listingId: string };
    const delRes = await h.app.request(
      `https://api.eventos.now/api/v1/resale/${list2.listingId}`,
      {
        method: "DELETE",
        headers: { Cookie: seller.cookie, Origin: PROD_ORIGIN },
      },
      env,
    );
    expect(delRes.status).toBe(200);
    expect(h.waitlistStore.getTicketById(ticket2.ticketId)?.status).toBe("valid");
  });

  it("@rf07-transfer-resale CHECK asking_price <= max_allowed_cents test: strictly enforces face-value cap in Cents BIGINT, rejects overpricing (+1c), 0, negatives, floats, free tickets, and custom event capBps", async () => {
    const h = await createWaitlistResaleHarness();
    const env = createTestEnv("production");
    const owner = await h.createUserSession("owner.cap@example.com", "Lucía Tope");

    // 1. Casos borde y propiedad sobre múltiples valores nominales
    const faceValues = [2_000, 50_000, 95_000, 199_999, 500_000];
    for (const faceValue of faceValues) {
      const tkt = await h.seedSignedTicket({ owner, faceValueCents: faceValue });

      // Sobreprecio de +1 centavo -> SIEMPRE 422 RESALE_FACE_VALUE_CAP_EXCEEDED
      const overBy1 = await h.app.request(
        `https://api.eventos.now/api/v1/tickets/${tkt.ticketId}/resale`,
        {
          method: "POST",
          headers: {
            Cookie: owner.cookie,
            Origin: PROD_ORIGIN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ askingPriceCents: faceValue + 1 }),
        },
        env,
      );
      expect(overBy1.status).toBe(422);
      const overErr = (await overBy1.json()) as { error: { code: string } };
      expect(overErr.error.code).toBe("RESALE_FACE_VALUE_CAP_EXCEEDED");

      // Exactamente faceValueCents -> 201 Created
      const exactCap = await h.app.request(
        `https://api.eventos.now/api/v1/tickets/${tkt.ticketId}/resale`,
        {
          method: "POST",
          headers: {
            Cookie: owner.cookie,
            Origin: PROD_ORIGIN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ askingPriceCents: faceValue }),
        },
        env,
      );
      expect(exactCap.status).toBe(201);
      const exactBody = (await exactCap.json()) as {
        askingPriceCents: number;
        maxAllowedCents: number;
        faceValueCents: number;
      };
      expect(exactBody.askingPriceCents).toBe(faceValue);
      expect(exactBody.maxAllowedCents).toBe(faceValue);
      expect(exactBody.askingPriceCents).toBeLessThanOrEqual(exactBody.maxAllowedCents);
    }

    // 2. Rechazo de 0, negativos, floats y tipos inválidos
    const edgeTicket = await h.seedSignedTicket({ owner, faceValueCents: 100_000 });
    const invalidCases: ReadonlyArray<{ readonly value: unknown; readonly expected: readonly number[] }> = [
      { value: 0, expected: [400, 422] },
      { value: -1, expected: [400, 422] },
      { value: -50_000, expected: [400, 422] },
      { value: 999.5, expected: [400, 422] },
      { value: 100_000.01, expected: [400, 422] },
      { value: "100000", expected: [400] },
      { value: null, expected: [400] },
    ];
    for (const tc of invalidCases) {
      const res = await h.app.request(
        `https://api.eventos.now/api/v1/tickets/${edgeTicket.ticketId}/resale`,
        {
          method: "POST",
          headers: {
            Cookie: owner.cookie,
            Origin: PROD_ORIGIN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ askingPriceCents: tc.value }),
        },
        env,
      );
      expect(tc.expected).toContain(res.status);
    }

    // 3. Boleto cortesía ($0) prohibido en reventa -> 422
    const freeTicket = await h.seedSignedTicket({ owner, faceValueCents: 0 });
    const freeRes = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/${freeTicket.ticketId}/resale`,
      {
        method: "POST",
        headers: {
          Cookie: owner.cookie,
          Origin: PROD_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ askingPriceCents: 5_000 }),
      },
      env,
    );
    expect(freeRes.status).toBe(422);

    // 4. Tope configurable del evento <= 10_000 bps (85% = 8_500 bps sobre 100_000c = 85_000c)
    const cappedHarness = await createWaitlistResaleHarness({ resaleMaxCapBps: 8_500 });
    const cappedOwner = await cappedHarness.createUserSession("capped@example.com", "Titular Cap");
    const cappedTicket = await cappedHarness.seedSignedTicket({
      owner: cappedOwner,
      faceValueCents: 100_000,
    });
    const overEventCap = await cappedHarness.app.request(
      `https://api.eventos.now/api/v1/tickets/${cappedTicket.ticketId}/resale`,
      {
        method: "POST",
        headers: {
          Cookie: cappedOwner.cookie,
          Origin: PROD_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ askingPriceCents: 85_001 }),
      },
      env,
    );
    expect(overEventCap.status).toBe(422);
    expect(((await overEventCap.json()) as { error: { code: string } }).error.code).toBe(
      "RESALE_FACE_VALUE_CAP_EXCEEDED",
    );

    const okEventCap = await cappedHarness.app.request(
      `https://api.eventos.now/api/v1/tickets/${cappedTicket.ticketId}/resale`,
      {
        method: "POST",
        headers: {
          Cookie: cappedOwner.cookie,
          Origin: PROD_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ askingPriceCents: 85_000 }),
      },
      env,
    );
    expect(okEventCap.status).toBe(201);

    // 5. Defensa en profundidad en store: prohibido cap > 10_000 bps o listing > maxAllowedCents
    expect(() =>
      h.waitlistStore.registerEvent({
        eventId: generateUuidV7(),
        organizationId: h.orgAId,
        slug: "illegal-markup-event",
        title: "Illegal Markup",
        resaleMaxCapBps: 10_001,
      }),
    ).toThrow(RangeError);
    expect(() =>
      h.waitlistStore.createResaleListing({
        listingId: generateUuidV7(),
        ticket: edgeTicket,
        askingPriceCents: cents(100_001),
        maxAllowedCents: cents(100_000),
        nowMs: h.getNowMs(),
      }),
    ).toThrow("RESALE_FACE_VALUE_CAP_EXCEEDED");
  });

  it("@rf07-transfer-resale Waitlist FIFO: idempotent join, strict FIFO notify-next, cross-org 403, hashed 30m claim single-use/expiry/tampering", async () => {
    const h = await createWaitlistResaleHarness({ turnstile: { enforce: false } });
    const queuedMessages: Array<{ readonly body: WaitlistNotifyBatchItem }> = [];
    const env = createTestEnv("production", {
      WAITLIST_QUEUE: {
        async sendBatch(messages: readonly { readonly body: WaitlistNotifyBatchItem }[]) {
          queuedMessages.push(...messages);
        },
      },
    });

    const orgAOwner = await h.createUserSession("owner.a@example.com", "Owner Org A", {
      orgMembership: { orgId: h.orgAId, role: "owner" },
    });
    const orgAGateSup = await h.createUserSession("gate.a@example.com", "Gate Org A", {
      orgMembership: { orgId: h.orgAId, role: "gate_supervisor" },
    });
    const orgBOwner = await h.createUserSession("owner.b@example.com", "Owner Org B", {
      orgMembership: { orgId: h.orgBId, role: "owner" },
    });

    const releaseId = generateUuidV7();

    // 1. Tres fans se anotan en orden estricto FIFO
    const join1 = await h.app.request(
      `https://api.eventos.now/api/v1/events/${h.eventAId}/waitlist`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "Fan.Primero@Example.com", qty: 2, releaseId, fullName: "Fan Uno" }),
      },
      env,
    );
    expect(join1.status).toBe(201);
    const join1Body = (await join1.json()) as {
      entryId: string;
      sequence: number;
      position: number;
      idempotent: boolean;
    };
    expect(join1Body.sequence).toBe(1);
    expect(join1Body.position).toBe(1);
    expect(join1Body.idempotent).toBe(false);

    h.advanceMs(200);
    const join2 = await h.app.request(
      `https://api.eventos.now/api/v1/events/${h.eventAId}/waitlist`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "fan.segundo@example.com", qty: 1, releaseId }),
      },
      env,
    );
    expect(join2.status).toBe(201);
    const join2Body = (await join2.json()) as { entryId: string; sequence: number; position: number };
    expect(join2Body.sequence).toBe(2);
    expect(join2Body.position).toBe(2);

    h.advanceMs(200);
    const join3Text = await (
      await h.app.request(
        `https://api.eventos.now/api/v1/events/${h.eventAId}/waitlist`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "fan.tercero@example.com", qty: 6, releaseId }),
        },
        env,
      )
    ).text();
    // No filtra correos ni entradas de otros usuarios
    expect(join3Text).not.toContain("fan.primero@example.com");
    expect(join3Text).not.toContain("fan.segundo@example.com");

    // Re-join idempotente del Fan 1 con distinto casing -> 200 misma entrada y posición
    const join1Replay = await h.app.request(
      `https://api.eventos.now/api/v1/events/${h.eventAId}/waitlist`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "  fan.primero@example.com ", qty: 2, releaseId }),
      },
      env,
    );
    expect(join1Replay.status).toBe(200);
    const join1ReplayBody = (await join1Replay.json()) as {
      entryId: string;
      sequence: number;
      position: number;
      idempotent: boolean;
    };
    expect(join1ReplayBody.entryId).toBe(join1Body.entryId);
    expect(join1ReplayBody.sequence).toBe(1);
    expect(join1ReplayBody.idempotent).toBe(true);

    // Validación qty fuera de 1..6 -> 400
    const badQty = await h.app.request(
      `https://api.eventos.now/api/v1/events/${h.eventAId}/waitlist`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "fan.bad@example.com", qty: 7, releaseId }),
      },
      env,
    );
    expect(badQty.status).toBe(400);

    // 2. Protección RBAC + cross-org 403 en notify-next
    const crossOrg1 = await h.app.request(
      `https://api.eventos.now/api/v1/studio/orgs/${h.orgAId}/events/${h.eventAId}/waitlist/notify-next`,
      {
        method: "POST",
        headers: {
          Cookie: orgBOwner.cookie,
          Origin: STUDIO_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ count: 2, releaseId }),
      },
      env,
    );
    expect(crossOrg1.status).toBe(403);

    // Owner de Org B usando su propia orgId en la URL pero apuntando al eventId de Org A -> 403
    const crossOrg2 = await h.app.request(
      `https://api.eventos.now/api/v1/studio/orgs/${h.orgBId}/events/${h.eventAId}/waitlist/notify-next`,
      {
        method: "POST",
        headers: {
          Cookie: orgBOwner.cookie,
          Origin: STUDIO_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ count: 2, releaseId }),
      },
      env,
    );
    expect(crossOrg2.status).toBe(403);

    // Rol sin permiso `events:write` (`gate_supervisor`) -> 403
    const lowRole = await h.app.request(
      `https://api.eventos.now/api/v1/studio/orgs/${h.orgAId}/events/${h.eventAId}/waitlist/notify-next`,
      {
        method: "POST",
        headers: {
          Cookie: orgAGateSup.cookie,
          Origin: STUDIO_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ count: 2, releaseId }),
      },
      env,
    );
    expect(lowRole.status).toBe(403);

    // 3. Owner Org A notifica a los siguientes 2 en estricto orden FIFO
    const notifyRes = await h.app.request(
      `https://api.eventos.now/api/v1/studio/orgs/${h.orgAId}/events/${h.eventAId}/waitlist/notify-next`,
      {
        method: "POST",
        headers: {
          Cookie: orgAOwner.cookie,
          Origin: STUDIO_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ count: 2, releaseId }),
      },
      env,
    );
    expect(notifyRes.status).toBe(200);
    const notifyText = await notifyRes.text();
    expect(notifyText).not.toContain("fan.primero@example.com");
    expect(notifyText).not.toContain("wlc1.");

    expect(h.dispatchedWaitlistBatches).toHaveLength(1);
    expect(queuedMessages).toHaveLength(2);
    const batch = h.dispatchedWaitlistBatches[0]!;
    expect(batch).toHaveLength(2);
    expect(batch[0]?.entryId).toBe(join1Body.entryId);
    expect(batch[0]?.fifoPosition).toBe(1);
    expect(batch[1]?.entryId).toBe(join2Body.entryId);
    expect(batch[1]?.fifoPosition).toBe(2);

    // Verificar que el store guarda SOLO hash SHA-256 (nunca el token plano)
    const storedEntry1 = h.waitlistStore.getWaitlistEntryById(join1Body.entryId)!;
    expect(storedEntry1.claimTokenHash).toBeTruthy();
    expect(storedEntry1.claimTokenHash).not.toBe(batch[0]!.claimToken);
    expect(storedEntry1.claimTokenHash).not.toContain("wlc1.");

    const token1 = batch[0]!.claimToken;
    const token2 = batch[1]!.claimToken;

    // 4. Seguridad del claim link: manipulado, cross-event y entryId mismatch -> 403 WAITLIST_CLAIM_INVALID
    const tampered = await h.app.request(
      `https://api.eventos.now/api/v1/events/${h.eventAId}/waitlist/claim`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claimToken: `${token1.slice(0, -1)}${token1.endsWith("A") ? "B" : "A"}` }),
      },
      env,
    );
    expect(tampered.status).toBe(403);
    expect(((await tampered.json()) as { error: { code: string } }).error.code).toBe(
      "WAITLIST_CLAIM_INVALID",
    );

    const crossEventClaim = await h.app.request(
      `https://api.eventos.now/api/v1/events/${h.eventBId}/waitlist/claim`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claimToken: token1 }),
      },
      env,
    );
    expect(crossEventClaim.status).toBe(403);

    const wrongEntryClaim = await h.app.request(
      `https://api.eventos.now/api/v1/events/${h.eventAId}/waitlist/claim`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claimToken: token1, entryId: join2Body.entryId }),
      },
      env,
    );
    expect(wrongEntryClaim.status).toBe(403);

    // 5. Canje single-use atómico bajo carrera Promise.all -> exactamente 1x 200 y 1x 409 WAITLIST_CLAIM_ALREADY_USED
    const [claimA, claimB] = await Promise.all([
      h.app.request(
        `https://api.eventos.now/api/v1/events/${h.eventAId}/waitlist/claim`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ claimToken: token1, entryId: join1Body.entryId }),
        },
        env,
      ),
      h.app.request(
        `https://api.eventos.now/api/v1/events/${h.eventAId}/waitlist/claim`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ claimToken: token1, entryId: join1Body.entryId }),
        },
        env,
      ),
    ]);
    expect([claimA.status, claimB.status].sort((a, b) => a - b)).toEqual([200, 409]);
    const conflictClaim = claimA.status === 409 ? claimA : claimB;
    expect(((await conflictClaim.json()) as { error: { code: string } }).error.code).toBe(
      "WAITLIST_CLAIM_ALREADY_USED",
    );

    // 6. Expiración exacta a 30m (1_800_000ms) -> 410 WAITLIST_CLAIM_EXPIRED
    h.advanceMs(WAITLIST_CLAIM_TTL_MS);
    const expiredClaim = await h.app.request(
      `https://api.eventos.now/api/v1/events/${h.eventAId}/waitlist/claim`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claimToken: token2 }),
      },
      env,
    );
    expect(expiredClaim.status).toBe(410);
    expect(((await expiredClaim.json()) as { error: { code: string } }).error.code).toBe(
      "WAITLIST_CLAIM_EXPIRED",
    );
  });

  it("@rf07-transfer-resale enforces exhaustive anti-IDOR, invalid ticket states, self-transfer/self-purchase guards, fail-closed signing key in prod, and zero PII/tokens in logs", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const h = await createWaitlistResaleHarness();
      const env = createTestEnv("production");

      const owner = await h.createUserSession("titular.real@example.com", "Titular Real");
      const attacker = await h.createUserSession("atacante.idor@example.com", "Atacante IDOR");
      const recipient = await h.createUserSession("destino.valido@example.com", "Destino Válido");
      const unverified = await h.createUserSession("destino.valido@example.com", "Sin Verificar", {
        emailVerified: false,
      });

      const validTicket = await h.seedSignedTicket({ owner, faceValueCents: 100_000 });

      // Anti-IDOR: atacante intenta transferir boleto ajeno -> 403 TICKET_NOT_OWNED
      const idorTransfer = await h.app.request(
        `https://api.eventos.now/api/v1/tickets/${validTicket.ticketId}/transfer`,
        {
          method: "POST",
          headers: {
            Cookie: attacker.cookie,
            Origin: PROD_ORIGIN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ recipientEmail: attacker.email }),
        },
        env,
      );
      expect(idorTransfer.status).toBe(403);
      expect(((await idorTransfer.json()) as { error: { code: string } }).error.code).toBe(
        "TICKET_NOT_OWNED",
      );

      // Anti-IDOR: atacante intenta revender boleto ajeno -> 403 TICKET_NOT_OWNED
      const idorResale = await h.app.request(
        `https://api.eventos.now/api/v1/tickets/${validTicket.ticketId}/resale`,
        {
          method: "POST",
          headers: {
            Cookie: attacker.cookie,
            Origin: PROD_ORIGIN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ askingPriceCents: 90_000 }),
        },
        env,
      );
      expect(idorResale.status).toBe(403);

      // Auto-transferencia al mismo dueño -> 400 SELF_TRANSFER_FORBIDDEN
      const selfTransfer = await h.app.request(
        `https://api.eventos.now/api/v1/tickets/${validTicket.ticketId}/transfer`,
        {
          method: "POST",
          headers: {
            Cookie: owner.cookie,
            Origin: PROD_ORIGIN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ recipientEmail: owner.email.toUpperCase() }),
        },
        env,
      );
      expect(selfTransfer.status).toBe(400);
      expect(((await selfTransfer.json()) as { error: { code: string } }).error.code).toBe(
        "SELF_TRANSFER_FORBIDDEN",
      );

      // Estados inválidos rechazados con 409 en transferencia y reventa
      for (const badStatus of ["checked_in", "revoked", "refunded", "listed_for_resale"] as const) {
        const badTkt = await h.seedSignedTicket({
          owner,
          faceValueCents: 100_000,
          status: badStatus,
        });
        const tRes = await h.app.request(
          `https://api.eventos.now/api/v1/tickets/${badTkt.ticketId}/transfer`,
          {
            method: "POST",
            headers: {
              Cookie: owner.cookie,
              Origin: PROD_ORIGIN,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ recipientEmail: recipient.email }),
          },
          env,
        );
        expect(tRes.status).toBe(409);

        const rRes = await h.app.request(
          `https://api.eventos.now/api/v1/tickets/${badTkt.ticketId}/resale`,
          {
            method: "POST",
            headers: {
              Cookie: owner.cookie,
              Origin: PROD_ORIGIN,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ askingPriceCents: 90_000 }),
          },
          env,
        );
        expect(rRes.status).toBe(409);
      }

      // Transferencia válida: atacante intenta cancelar (403) o aceptar con otro email (403 TRANSFER_RECIPIENT_MISMATCH)
      const initTransfer = (await (
        await h.app.request(
          `https://api.eventos.now/api/v1/tickets/${validTicket.ticketId}/transfer`,
          {
            method: "POST",
            headers: {
              Cookie: owner.cookie,
              Origin: PROD_ORIGIN,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ recipientEmail: recipient.email }),
          },
          env,
        )
      ).json()) as { transferId: string; acceptToken: string };

      const idorCancelTransfer = await h.app.request(
        `https://api.eventos.now/api/v1/tickets/${validTicket.ticketId}/transfer`,
        {
          method: "DELETE",
          headers: { Cookie: attacker.cookie, Origin: PROD_ORIGIN },
        },
        env,
      );
      expect(idorCancelTransfer.status).toBe(403);

      const wrongRecipientAccept = await h.app.request(
        `https://api.eventos.now/api/v1/tickets/transfers/${initTransfer.transferId}/accept`,
        {
          method: "POST",
          headers: {
            Cookie: attacker.cookie,
            Origin: PROD_ORIGIN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ acceptToken: initTransfer.acceptToken }),
        },
        env,
      );
      expect(wrongRecipientAccept.status).toBe(403);
      expect(
        ((await wrongRecipientAccept.json()) as { error: { code: string } }).error.code,
      ).toBe("TRANSFER_RECIPIENT_MISMATCH");

      // Usuario con correo sin verificar -> 403
      const unverifiedAccept = await h.app.request(
        `https://api.eventos.now/api/v1/tickets/transfers/${initTransfer.transferId}/accept`,
        {
          method: "POST",
          headers: {
            Cookie: unverified.cookie,
            Origin: PROD_ORIGIN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ acceptToken: initTransfer.acceptToken }),
        },
        env,
      );
      expect(unverifiedAccept.status).toBe(403);

      // Destinatario correcto con token manipulado -> 403 TRANSFER_TOKEN_INVALID
      const badTokenAccept = await h.app.request(
        `https://api.eventos.now/api/v1/tickets/transfers/${initTransfer.transferId}/accept`,
        {
          method: "POST",
          headers: {
            Cookie: recipient.cookie,
            Origin: PROD_ORIGIN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ acceptToken: `${initTransfer.acceptToken}X` }),
        },
        env,
      );
      expect(badTokenAccept.status).toBe(403);
      expect(((await badTokenAccept.json()) as { error: { code: string } }).error.code).toBe(
        "TRANSFER_TOKEN_INVALID",
      );

      // Expiración 24h de transferencia -> 410 TRANSFER_EXPIRED y boleto desbloqueado a "valid"
      h.advanceMs(TRANSFER_INVITE_TTL_MS);
      const expiredAccept = await h.app.request(
        `https://api.eventos.now/api/v1/tickets/transfers/${initTransfer.transferId}/accept`,
        {
          method: "POST",
          headers: {
            Cookie: recipient.cookie,
            Origin: PROD_ORIGIN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ acceptToken: initTransfer.acceptToken }),
        },
        env,
      );
      expect(expiredAccept.status).toBe(410);
      expect(h.waitlistStore.getTicketById(validTicket.ticketId)?.status).toBe("valid");

      // Reventa: auto-compra 400 SELF_PURCHASE_FORBIDDEN + cancelación IDOR 403
      const list = (await (
        await h.app.request(
          `https://api.eventos.now/api/v1/tickets/${validTicket.ticketId}/resale`,
          {
            method: "POST",
            headers: {
              Cookie: owner.cookie,
              Origin: PROD_ORIGIN,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ askingPriceCents: 95_000 }),
          },
          env,
        )
      ).json()) as { listingId: string };

      const selfBuy = await h.app.request(
        `https://api.eventos.now/api/v1/resale/${list.listingId}/purchase`,
        {
          method: "POST",
          headers: {
            Cookie: owner.cookie,
            Origin: PROD_ORIGIN,
            "Idempotency-Key": "self-purchase-test-001",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
        env,
      );
      expect(selfBuy.status).toBe(400);
      expect(((await selfBuy.json()) as { error: { code: string } }).error.code).toBe(
        "SELF_PURCHASE_FORBIDDEN",
      );

      const idorCancelListing = await h.app.request(
        `https://api.eventos.now/api/v1/resale/${list.listingId}`,
        {
          method: "DELETE",
          headers: { Cookie: attacker.cookie, Origin: PROD_ORIGIN },
        },
        env,
      );
      expect(idorCancelListing.status).toBe(403);

      // Fail-closed en producción sin llave Ed25519 configurada:
      // Fase 1 reserva (202 pending_payment), Fase 2 webhook falla cerrado 503 SIGNING_KEY_UNAVAILABLE sin revocar boleto;
      // y releaseResaleReservation / expiración TTL devuelve listing a "active"!
      const noKeyHarness = await createWaitlistResaleHarness({ omitEventKeyPair: true });
      const nkOwner = await noKeyHarness.createUserSession("nk.owner@example.com", "NK Owner");
      const nkBuyer = await noKeyHarness.createUserSession("nk.buyer@example.com", "NK Buyer");
      const nkTicket = await noKeyHarness.seedSignedTicket({ owner: nkOwner, faceValueCents: 50_000 });
      const nkList = (await (
        await noKeyHarness.app.request(
          `https://api.eventos.now/api/v1/tickets/${nkTicket.ticketId}/resale`,
          {
            method: "POST",
            headers: {
              Cookie: nkOwner.cookie,
              Origin: PROD_ORIGIN,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ askingPriceCents: 50_000 }),
          },
          env,
        )
      ).json()) as { listingId: string };
      const nkBuy = await noKeyHarness.app.request(
        `https://api.eventos.now/api/v1/resale/${nkList.listingId}/purchase`,
        {
          method: "POST",
          headers: {
            Cookie: nkBuyer.cookie,
            Origin: PROD_ORIGIN,
            "Idempotency-Key": "nk-prod-failclosed-001",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
        env,
      );
      expect(nkBuy.status).toBe(202);
      const nkPending = (await nkBuy.json()) as ResalePurchaseResponseDto;
      const nkSettle = await noKeyHarness.controller.completeResalePurchaseFromWebhook({
        resaleOrderId: nkPending.resaleOrderId,
        receivedAmountCents: cents(50_000),
        currency: "MXN",
        env,
      });
      expect(nkSettle.ok).toBe(false);
      if (!nkSettle.ok) {
        expect(nkSettle.status).toBe(503);
        expect(nkSettle.code).toBe("SIGNING_KEY_UNAVAILABLE");
      }
      expect(noKeyHarness.waitlistStore.getTicketById(nkTicket.ticketId)?.status).toBe(
        "listed_for_resale",
      );
      // Liberar reserva por fallo de pago -> listing vuelve a "active"
      const released = noKeyHarness.controller.releaseResaleReservation({
        resaleOrderId: nkPending.resaleOrderId,
        reason: "payment_failed",
      });
      expect(released.released).toBe(true);
      expect(noKeyHarness.waitlistStore.getResaleListingById(nkList.listingId)?.status).toBe(
        "active",
      );

      // Re-reservar y dejar expirar TTL (10m) -> auto-liberación al consultar catálogo público!
      const nkBuy2 = await noKeyHarness.app.request(
        `https://api.eventos.now/api/v1/resale/${nkList.listingId}/purchase`,
        {
          method: "POST",
          headers: {
            Cookie: nkBuyer.cookie,
            Origin: PROD_ORIGIN,
            "Idempotency-Key": "nk-prod-expiry-002",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
        env,
      );
      expect(nkBuy2.status).toBe(202);
      expect(noKeyHarness.waitlistStore.getResaleListingById(nkList.listingId)?.status).toBe(
        "reserved",
      );
      noKeyHarness.advanceMs(RESALE_RESERVATION_TTL_MS + 1_000);
      const afterExpirePublic = (await (
        await noKeyHarness.app.request(
          `https://api.eventos.now/api/v1/events/${noKeyHarness.eventAId}/resale`,
          {},
          env,
        )
      ).json()) as { listings: readonly PublicResaleListingDto[] };
      expect(afterExpirePublic.listings.some((l) => l.listingId === nkList.listingId)).toBe(true);
      expect(noKeyHarness.waitlistStore.getResaleListingById(nkList.listingId)?.status).toBe(
        "active",
      );

      // AUD2-02: markTicketCheckedIn y revokeTicket cancelan flujos activos y bloquean transfer/resale
      noKeyHarness.waitlistStore.markTicketCheckedIn(nkTicket.ticketId, noKeyHarness.getNowMs());
      expect(noKeyHarness.waitlistStore.getTicketById(nkTicket.ticketId)?.status).toBe("checked_in");
      expect(noKeyHarness.waitlistStore.getResaleListingById(nkList.listingId)?.status).toBe(
        "cancelled",
      );

      // Auditoría de logs: CERO PII, CERO tokens planos, CERO qrPayload/qrNonce
      const allLogs = [...infoSpy.mock.calls, ...warnSpy.mock.calls]
        .map((args) => args.map(String).join(" "))
        .join("\n");
      expect(allLogs).not.toContain(owner.email);
      expect(allLogs).not.toContain(attacker.email);
      expect(allLogs).not.toContain(recipient.email);
      expect(allLogs).not.toContain(initTransfer.acceptToken);
      expect(allLogs).not.toContain(validTicket.qrPayload);
      expect(allLogs).not.toContain(validTicket.qrNonceB64Url);
      expect(h.waitlistStore.listAuditLogs().length).toBeGreaterThan(0);
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("@rf07-transfer-resale enforces fail-closed Turnstile on waitlist join (production + omitted ENVIRONMENT + replay 403 + CF-Connecting-IP) and fail-closed 503 rollback when dispatch channel is unconfigured in production", async () => {
    const capturedRemoteIps: Array<string | null> = [];
    const turnstileFetchMock = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const formBody = typeof init?.body === "string" ? new URLSearchParams(init.body) : null;
      capturedRemoteIps.push(formBody?.get("remoteip") ?? null);
      return Response.json(
        {
          success: true,
          action: "waitlist_join",
          hostname: "eventos.now",
        },
        { status: 200 },
      );
    };

    // Opciones por defecto: SIN `enforce: false` y SIN `onWaitlistBatchReady`
    const h = await createWaitlistResaleHarness({
      omitWaitlistCallback: true,
      turnstile: {
        fetchImpl: turnstileFetchMock,
      },
    });

    const orgAOwner = await h.createUserSession("owner.fc@example.com", "Owner FailClosed", {
      orgMembership: { orgId: h.orgAId, role: "owner" },
    });

    const envProd = createTestEnv("production", {
      TURNSTILE_SECRET: "test-turnstile-secret-placeholder",
    });
    const envOmitted = createTestEnv("production", {
      TURNSTILE_SECRET: "test-turnstile-secret-placeholder",
    });
    Reflect.deleteProperty(envOmitted, "ENVIRONMENT");

    // 1. P1: Sin X-Turnstile-Token en production -> 403 TURNSTILE_VERIFICATION_FAILED
    const noTokenProd = await h.app.request(
      `https://api.eventos.now/api/v1/events/${h.eventAId}/waitlist`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "bot.prod@example.com", qty: 1 }),
      },
      envProd,
    );
    expect(noTokenProd.status).toBe(403);
    expect(((await noTokenProd.json()) as { error: { code: string } }).error.code).toBe(
      "TURNSTILE_VERIFICATION_FAILED",
    );

    // 2. P1: Sin X-Turnstile-Token con ENVIRONMENT omitido -> también falla cerrado 403
    const noTokenOmitted = await h.app.request(
      `https://api.eventos.now/api/v1/events/${h.eventAId}/waitlist`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "bot.omitted@example.com", qty: 1 }),
      },
      envOmitted,
    );
    expect(noTokenOmitted.status).toBe(403);
    expect(((await noTokenOmitted.json()) as { error: { code: string } }).error.code).toBe(
      "TURNSTILE_VERIFICATION_FAILED",
    );

    // 3. P1: Con token Turnstile válido y CF-Connecting-IP -> 201 y reenvía remoteip a siteverify
    const validTurnstileToken = "cf_turnstile_valid_token_waitlist_0001";
    const okJoin = await h.app.request(
      `https://api.eventos.now/api/v1/events/${h.eventAId}/waitlist`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Turnstile-Token": validTurnstileToken,
          "CF-Connecting-IP": "203.0.113.42",
        },
        body: JSON.stringify({ email: "fan.legitimo@example.com", qty: 2 }),
      },
      envProd,
    );
    expect(okJoin.status).toBe(201);
    const okJoinBody = (await okJoin.json()) as { entryId: string };
    expect(capturedRemoteIps).toEqual(["203.0.113.42"]);

    // 4. P1: Replay del mismo token Turnstile -> 403 TURNSTILE_TOKEN_REPLAYED
    const replayJoin = await h.app.request(
      `https://api.eventos.now/api/v1/events/${h.eventAId}/waitlist`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Turnstile-Token": validTurnstileToken,
          "CF-Connecting-IP": "203.0.113.42",
        },
        body: JSON.stringify({ email: "fan.replay@example.com", qty: 1 }),
      },
      envProd,
    );
    expect(replayJoin.status).toBe(403);
    expect(((await replayJoin.json()) as { error: { code: string } }).error.code).toBe(
      "TURNSTILE_TOKEN_REPLAYED",
    );

    // 5. P2: notify-next en production (y con ENVIRONMENT omitido) SIN WAITLIST_QUEUE ni onWaitlistBatchReady -> 503 + rollback a "waiting"
    for (const targetEnv of [envProd, envOmitted]) {
      const notifyUnconfigured = await h.app.request(
        `https://api.eventos.now/api/v1/studio/orgs/${h.orgAId}/events/${h.eventAId}/waitlist/notify-next`,
        {
          method: "POST",
          headers: {
            Cookie: orgAOwner.cookie,
            Origin: STUDIO_ORIGIN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ count: 1 }),
        },
        targetEnv,
      );
      expect(notifyUnconfigured.status).toBe(503);
      const errBody = (await notifyUnconfigured.json()) as {
        error: { code: string; retryable: boolean };
      };
      expect(errBody.error.code).toBe("WAITLIST_DISPATCH_UNAVAILABLE");
      expect(errBody.error.retryable).toBe(true);

      const entryAfterRollback = h.waitlistStore.getWaitlistEntryById(okJoinBody.entryId)!;
      expect(entryAfterRollback.status).toBe("waiting");
      expect(entryAfterRollback.claimTokenHash).toBeNull();
      expect(entryAfterRollback.notifiedAtMs).toBeNull();
      expect(entryAfterRollback.claimExpiresAtMs).toBeNull();
    }
  });
});
