import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import {
  calculateOrderBreakdown,
  cents,
  formatTicketQrPayload,
  generateEventSigningKeyPair,
  generateUuidV7,
  signTicketQr,
  verifyTicketQr,
} from "@eventos/ticketing-domain";
import { sql } from "drizzle-orm";
import { drizzle as drizzlePglite, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR } from "../migrate";
import * as schema from "../schema/index";
import {
  claimAndSettleOrderWebhookPg,
  claimWebhookEventPg,
  collectReconciliationMetricsPg,
  createAuthSessionPg,
  createEventWithCatalogPg,
  createOrganizationWithOwnerPg,
  createPendingOrderWithItemsPg,
  createPromoCodePg,
  createRpLinkPg,
  createVenuePg,
  createWaitlistEntryPg,
  deletePaymentAccountPg,
  expireOverdueSpeiOrdersPg,
  getActiveRpLinkByCodePg,
  getOrganizationBySlugPg,
  getPaidOrderItemsForFulfillmentPg,
  getPublicEventBySlugPg,
  issueTicketForPaidOrderPg,
  issueTicketsForOrderPg,
  listAuditLogsByOrgPg,
  listOrgEventsPg,
  listOrdersByOrgPg,
  listPaymentAccountsByOrgPg,
  listPublicCatalogEventsPg,
  listTicketsByOwnerPg,
  listUserMembershipsPg,
  lookupPasskeyByCredentialIdPg,
  lookupPasskeyWithUserByCredentialIdPg,
  reconcileShadowGuestPg,
  recordCheckinLogPg,
  resolveSessionByTokenHashPg,
  revokeAuthSessionPg,
  revokeOrderTicketsFromWebhookPg,
  savePasskeyPg,
  settleFreeOrderPg,
  settleOrderFromWebhookPg,
  updateOrganizationProfilePg,
  updatePasskeyCounterPg,
  upsertAuthAccountPg,
  upsertPaymentAccountPg,
  upsertUserAccountPg,
} from "./index";

type TestDb = PgliteDatabase<typeof schema>;

function getPgCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const record = err as { code?: unknown; cause?: unknown };
  if (typeof record.code === "string") return record.code;
  if (record.cause) return getPgCode(record.cause);
  return undefined;
}

describe("packages/db/repositories — End-to-End PG17 Persistence & Red-Tier RLS Invariants", () => {
  let pglite: PGlite;
  let db: TestDb;

  beforeAll(async () => {
    pglite = new PGlite({ extensions: { citext } });
    db = drizzlePglite(pglite, { schema });
    await migratePglite(db, { migrationsFolder: MIGRATIONS_DIR });
  });

  afterAll(async () => {
    await pglite.close();
  });

  it("persists full organizer + public catalog + checkout + webhook + tickets lifecycle under strict RLS", async () => {
    const ownerId = generateUuidV7();
    const fanId = generateUuidV7();
    const otherUserId = generateUuidV7();
    const orgId = generateUuidV7();
    const orgMemberId = generateUuidV7();
    const venueId = generateUuidV7();
    const eventId = generateUuidV7();
    const ticketTypeId = generateUuidV7();
    const releaseId = generateUuidV7();

    // 1. Identity bootstrap & protection against shadow downgrade
    const owner = await upsertUserAccountPg(db, {
      id: ownerId,
      email: "Owner.Solaris@eventos.now",
      fullName: "Valentina Ríos",
      emailVerified: true,
      isShadowGuest: false,
    });
    expect(owner.id).toBe(ownerId);
    expect(owner.email).toBe("owner.solaris@eventos.now");
    expect(owner.emailVerified).toBe(true);

    // Shadow guest call for same email MUST NOT downgrade verified user OR disclose victim PII (HIGH-3 & RE-AUD-1)
    const shadowAttempt = await upsertUserAccountPg(db, {
      id: generateUuidV7(),
      email: "owner.solaris@eventos.now",
      fullName: "Shadow Overwrite Attempt",
      emailVerified: false,
      isShadowGuest: true,
    });
    expect(shadowAttempt.id).toBe(ownerId);
    // Response intentionally masks verified status, account type, and never discloses victim fullName/phoneE164
    expect(shadowAttempt.emailVerified).toBe(false);
    expect(shadowAttempt.isShadowGuest).toBe(true);
    expect(shadowAttempt.fullName).not.toBe("Valentina Ríos");
    expect(shadowAttempt.phoneE164).toBeNull();

    // RE-AUD-1 regression: shadow-guest-to-shadow-guest collision MUST NOT disclose existing shadow PII or mutate phone
    const shadowGuestId = generateUuidV7();
    const initialShadow = await upsertUserAccountPg(db, {
      id: shadowGuestId,
      email: "guest.victim@eventos.now",
      fullName: "Camila Real",
      emailVerified: false,
      isShadowGuest: true,
      phoneE164: "+525512345678",
    });
    expect(initialShadow.id).toBe(shadowGuestId);
    expect(initialShadow.isShadowGuest).toBe(true);

    const shadowProbe = await upsertUserAccountPg(db, {
      id: generateUuidV7(),
      email: "guest.victim@eventos.now",
      fullName: "Probe Guest",
      emailVerified: false,
      isShadowGuest: true,
      phoneE164: "+525599999999",
    });
    expect(shadowProbe.id).toBe(shadowGuestId);
    expect(shadowProbe.fullName).toBe("Probe Guest");
    expect(shadowProbe.fullName).not.toBe("Camila Real");
    expect(shadowProbe.phoneE164).toBeNull();
    expect(shadowProbe.emailVerified).toBe(false);
    expect(shadowProbe.isShadowGuest).toBe(true);

    // RE-AUD-1 regression: SQL NULL 3-valued-logic bypass MUST raise 42501 and never disclose victim PII
    let nullBypassErrCode: string | undefined;
    try {
      await db.execute(sql`
        SELECT * FROM app_private.upsert_user_account(
          ${generateUuidV7()}::uuid,
          'owner.solaris@eventos.now',
          'Null Bypass Probe',
          false,
          NULL::boolean,
          NULL::text
        )
      `);
    } catch (err) {
      nullBypassErrCode = getPgCode(err);
    }
    expect(nullBypassErrCode).toBe("42501");

    // RE-AUD-1 regression: inconsistent (emailVerified=true, isShadowGuest=true) MUST raise 22023
    let inconsistentStateErrCode: string | undefined;
    try {
      await upsertUserAccountPg(db, {
        id: generateUuidV7(),
        email: "inconsistent-shadow@eventos.now",
        fullName: "Bad State",
        emailVerified: true,
        isShadowGuest: true,
      });
    } catch (err) {
      inconsistentStateErrCode = getPgCode(err);
    }
    expect(inconsistentStateErrCode).toBe("22023");

    // HIGH-3 regression: non-shadow upsert with email_verified=false MUST raise 42501
    let unverifiedErrCode: string | undefined;
    try {
      await upsertUserAccountPg(db, {
        id: generateUuidV7(),
        email: "unverified-takeover@eventos.now",
        fullName: "Unverified Attacker",
        emailVerified: false,
        isShadowGuest: false,
      });
    } catch (err) {
      unverifiedErrCode = getPgCode(err);
    }
    expect(unverifiedErrCode).toBe("42501");

    // Auth session create -> resolve -> revoke
    const sessionId = generateUuidV7();
    const tokenHash = "a".repeat(64);
    await createAuthSessionPg(db, {
      id: sessionId,
      userId: ownerId,
      tokenHash,
      expiresAt: new Date("2030-01-01T00:00:00.000Z"),
    });
    const resolved = await resolveSessionByTokenHashPg(db, tokenHash, "2027-01-01T00:00:00.000Z");
    expect(resolved?.userId).toBe(ownerId);
    expect(resolved?.sessionId).toBe(sessionId);
    // Underlying DB row remained intact & verified after shadow guest collision
    expect(resolved?.fullName).toBe("Valentina Ríos");
    expect(resolved?.emailVerified).toBe(true);
    expect(resolved?.isShadowGuest).toBe(false);

    await upsertAuthAccountPg(db, {
      id: generateUuidV7(),
      userId: ownerId,
      providerId: "email_otp",
      accountId: "owner.solaris@eventos.now",
    });

    // Passkey persistence & lookup
    const credId = new Uint8Array(32).fill(7);
    const pubKey = new Uint8Array(65).fill(9);
    await savePasskeyPg(db, {
      id: generateUuidV7(),
      userId: ownerId,
      credentialId: credId,
      publicKey: pubKey,
      counter: 1n,
      deviceType: "multiDevice",
      backedUp: true,
      transports: ["internal", "hybrid"],
      name: "iPhone FaceID",
    });
    const foundPasskey = await lookupPasskeyByCredentialIdPg(db, credId);
    expect(foundPasskey?.userId).toBe(ownerId);
    expect(foundPasskey?.counter).toBe(1n);

    // MEDIUM-2: Cross-isolate passkey+user hydration + monotonic signCount enforcement
    const foundWithUser = await lookupPasskeyWithUserByCredentialIdPg(db, credId);
    expect(foundWithUser?.userId).toBe(ownerId);
    expect(foundWithUser?.userEmail).toBe("owner.solaris@eventos.now");
    expect(foundWithUser?.userEmailVerified).toBe(true);
    expect(await updatePasskeyCounterPg(db, credId, 5n)).toBe(true);
    expect(await updatePasskeyCounterPg(db, credId, 3n)).toBe(false);
    expect((await lookupPasskeyByCredentialIdPg(db, credId))?.counter).toBe(5n);

    // 2. Organization creation via SECURITY DEFINER + payment account
    const createdOrg = await createOrganizationWithOwnerPg(db, {
      userId: ownerId,
      organizationId: orgId,
      memberId: orgMemberId,
      slug: "solaris-pg-test",
      displayName: "Solaris Sessions PG",
    });
    expect(createdOrg.organizationId).toBe(orgId);

    const updatedOrg = await updateOrganizationProfilePg(
      db,
      { userId: ownerId, orgId },
      { bio: "Productora de vinícolas en Querétaro" },
    );
    expect(updatedOrg).toBe(true);

    await upsertPaymentAccountPg(
      db,
      { userId: ownerId, orgId },
      {
        id: generateUuidV7(),
        provider: "stripe_connect",
        externalAccountId: "acct_1PgRepoTest01",
        chargesEnabled: true,
        payoutsEnabled: true,
        speiEnabled: true,
      },
    );
    const paymentAccounts = await listPaymentAccountsByOrgPg(db, { userId: ownerId, orgId });
    expect(paymentAccounts).toHaveLength(1);
    expect(paymentAccounts[0]?.externalAccountId).toBe("acct_1PgRepoTest01");

    // LOW-4: Disconnect removes payment account from PG17 cleanly
    await upsertPaymentAccountPg(
      db,
      { userId: ownerId, orgId },
      {
        id: generateUuidV7(),
        provider: "mercadopago",
        externalAccountId: "mp_collector_pg_01",
        chargesEnabled: true,
        payoutsEnabled: true,
        speiEnabled: false,
      },
    );
    expect(await deletePaymentAccountPg(db, { userId: ownerId, orgId }, "mercadopago")).toBe(true);
    expect(await deletePaymentAccountPg(db, { userId: ownerId, orgId }, "mercadopago")).toBe(false);
    const afterDisconnect = await listPaymentAccountsByOrgPg(db, { userId: ownerId, orgId });
    expect(afterDisconnect).toHaveLength(1);
    expect(afterDisconnect[0]?.provider).toBe("stripe_connect");

    const publicOrg = await getOrganizationBySlugPg(db, "solaris-pg-test");
    expect(publicOrg?.displayName).toBe("Solaris Sessions PG");
    expect(publicOrg?.trustTier).toBe("tier_1");

    const memberships = await listUserMembershipsPg(db, ownerId);
    expect(memberships).toHaveLength(1);
    expect(memberships[0]?.role).toBe("owner");

    // 3. Venue + Published Event + Ticket Release + RP Link + Promo Code
    await createVenuePg(db, { userId: ownerId, orgId }, {
      id: venueId,
      name: "Vinícola El Marqués",
      citySlug: "queretaro",
      cityLabel: "Querétaro",
      addressLine: "Carretera 100 Km 12",
    });

    const kp = await generateEventSigningKeyPair();
    await createEventWithCatalogPg(db, { userId: ownerId, orgId }, {
      eventId,
      venueId,
      slug: "solaris-qro-live-pg",
      title: "Solaris Sessions Querétaro Live",
      subtitle: "Atardecer electrónico entre viñedos",
      categorySlug: "musica",
      citySlug: "queretaro",
      startsAt: new Date("2028-05-15T01:00:00.000Z"),
      endsAt: new Date("2028-05-15T09:00:00.000Z"),
      status: "published",
      qrPublicKeyB64: kp.publicKeySpkiB64Url,
      qrPrivateKeyEnc: new Uint8Array([1, 2, 3, 4]),
      auditLogId: generateUuidV7(),
      ticketTypes: [
        {
          id: ticketTypeId,
          kind: "general",
          name: "Acceso General",
          releases: [
            {
              id: releaseId,
              name: "Fase 1 Early",
              priceCents: 120_000n,
              capacity: 250,
            },
          ],
        },
      ],
    });

    const catalogRows = await listPublicCatalogEventsPg(db, {
      citySlug: "queretaro",
      nowMs: Date.parse("2027-06-01T12:00:00.000Z"),
    });
    expect(catalogRows.some((r) => r.slug === "solaris-qro-live-pg" && r.minPriceCents === 120_000n)).toBe(true);

    const detail = await getPublicEventBySlugPg(db, "solaris-qro-live-pg");
    expect(detail?.releases).toHaveLength(1);
    expect(detail?.releases[0]?.priceCents).toBe(120_000n);

    await createRpLinkPg(db, { userId: ownerId, orgId }, {
      id: generateUuidV7(),
      eventId,
      code: "rp_solaris_qro",
      displayName: "Diego RP",
      commissionBps: 500,
      commissionFixedCents: 0n,
    });
    const activeRp = await getActiveRpLinkByCodePg(db, "rp_solaris_qro");
    expect(activeRp?.eventId).toBe(eventId);

    await createPromoCodePg(db, { userId: ownerId, orgId }, {
      id: generateUuidV7(),
      eventId,
      code: "SOLARIS10",
      discountType: "percent_bps",
      discountValue: 1000n,
      maxRedemptions: 50,
    });

    // 4. Fan checkout (exact money conservation) + webhook claim & settle + ticket issue + check-in
    await upsertUserAccountPg(db, {
      id: fanId,
      email: "fan.qro@eventos.now",
      fullName: "Camila Mendoza",
      emailVerified: true,
      isShadowGuest: false,
    });

    const breakdown = calculateOrderBreakdown({
      items: [{ kind: "general", unitPriceCents: cents(120_000), quantity: 1 }],
      method: "spei",
      feeBearer: "buyer",
    });

    const orderId = generateUuidV7();
    const orderItemId = generateUuidV7();
    await createPendingOrderWithItemsPg(db, { userId: fanId }, {
      id: orderId,
      orderCode: "EVN-PG-0001",
      eventId,
      organizationId: orgId,
      buyerUserId: fanId,
      buyerName: "Camila Mendoza",
      buyerEmail: "fan.qro@eventos.now",
      status: "awaiting_spei",
      gateway: "stripe_connect",
      paymentMethod: "spei",
      gatewayIntentId: "pi_pg_test_001",
      ticketSubtotalCents: breakdown.ticketSubtotalCents,
      discountCents: breakdown.discountCents,
      platformFeeCents: breakdown.platformFeeCents,
      platformVatCents: breakdown.platformVatCents,
      gatewayFeeCents: breakdown.gatewayFeeCents,
      gatewayVatCents: breakdown.gatewayVatCents,
      buyerTotalCents: breakdown.buyerTotalCents,
      organizerNetCents: breakdown.organizerNetCents,
      analyticsEventId: generateUuidV7(),
      items: [
        {
          id: orderItemId,
          ticketTypeId,
          ticketReleaseId: releaseId,
          quantity: 1,
          unitPriceCents: 120_000n,
          lineSubtotalCents: 120_000n,
          lineFeeCents: breakdown.platformFeeCents,
        },
      ],
    });

    // Security invariant: settling without claiming a webhook_events row MUST FAIL (42501)
    let unclaimedErrCode: string | undefined;
    try {
      await settleOrderFromWebhookPg(db, {
        orderId,
        provider: "stripe",
        externalEventId: "evt_unclaimed_001",
        gatewayIntentId: "pi_pg_test_001",
        paidAtIso: "2027-06-01T12:05:00.000Z",
      });
    } catch (err) {
      unclaimedErrCode = getPgCode(err);
    }
    expect(unclaimedErrCode).toBe("42501");

    // Claim webhook event once -> true, replay -> false
    const firstClaim = await claimWebhookEventPg(db, {
      id: generateUuidV7(),
      provider: "stripe",
      externalEventId: "evt_stripe_pg_001",
      eventType: "payment_intent.succeeded",
    });
    const replayClaim = await claimWebhookEventPg(db, {
      id: generateUuidV7(),
      provider: "stripe",
      externalEventId: "evt_stripe_pg_001",
      eventType: "payment_intent.succeeded",
    });
    expect(firstClaim).toBe(true);
    expect(replayClaim).toBe(false);

    const settled = await settleOrderFromWebhookPg(db, {
      orderId,
      provider: "stripe",
      externalEventId: "evt_stripe_pg_001",
      gatewayIntentId: "pi_pg_test_001",
      paidAtIso: "2027-06-01T12:05:00.000Z",
    });
    expect(settled).toBe(true);

    // HIGH-4 regression: atomic claim_and_settle_order_webhook enforces event allowlist, gateway match, and idempotent replay
    const atomicOrderId = generateUuidV7();
    const atomicOrderItemId = generateUuidV7();
    await createPendingOrderWithItemsPg(db, { userId: fanId }, {
      id: atomicOrderId,
      orderCode: "EVN-PG-0002",
      eventId,
      organizationId: orgId,
      buyerUserId: fanId,
      buyerName: "Camila Mendoza",
      buyerEmail: "fan.qro@eventos.now",
      status: "pending",
      gateway: "stripe_connect",
      paymentMethod: "card",
      gatewayIntentId: "pi_pg_atomic_002",
      ticketSubtotalCents: breakdown.ticketSubtotalCents,
      discountCents: breakdown.discountCents,
      platformFeeCents: breakdown.platformFeeCents,
      platformVatCents: breakdown.platformVatCents,
      gatewayFeeCents: breakdown.gatewayFeeCents,
      gatewayVatCents: breakdown.gatewayVatCents,
      buyerTotalCents: breakdown.buyerTotalCents,
      organizerNetCents: breakdown.organizerNetCents,
      analyticsEventId: generateUuidV7(),
      items: [
        {
          id: atomicOrderItemId,
          ticketTypeId,
          ticketReleaseId: releaseId,
          quantity: 1,
          unitPriceCents: 120_000n,
          lineSubtotalCents: 120_000n,
          lineFeeCents: breakdown.platformFeeCents,
        },
      ],
    });

    let badEventTypeCode: string | undefined;
    try {
      await claimAndSettleOrderWebhookPg(db, {
        webhookId: generateUuidV7(),
        provider: "stripe",
        externalEventId: "evt_stripe_invalid_type",
        eventType: "payment_intent.created",
        orderId: atomicOrderId,
        gatewayIntentId: "pi_pg_atomic_002",
        paidAtIso: "2027-06-01T12:06:00.000Z",
      });
    } catch (err) {
      badEventTypeCode = getPgCode(err);
    }
    expect(badEventTypeCode).toBe("42501");

    // Wrong gateway provider (mercadopago trying to settle a stripe_connect order) MUST NOT settle
    const wrongGateway = await claimAndSettleOrderWebhookPg(db, {
      webhookId: generateUuidV7(),
      provider: "mercadopago",
      externalEventId: "evt_mp_wrong_gateway",
      eventType: "payment.approved",
      orderId: atomicOrderId,
      gatewayIntentId: "pi_pg_atomic_002",
      paidAtIso: "2027-06-01T12:06:10.000Z",
    });
    expect(wrongGateway).toEqual({ newlyClaimed: true, settled: false });

    // Valid atomic claim + settle succeeds once, then replay returns newlyClaimed=false, settled=false
    const atomicFirst = await claimAndSettleOrderWebhookPg(db, {
      webhookId: generateUuidV7(),
      provider: "stripe",
      externalEventId: "evt_stripe_atomic_002",
      eventType: "payment_intent.succeeded",
      orderId: atomicOrderId,
      gatewayIntentId: "pi_pg_atomic_002",
      paidAtIso: "2027-06-01T12:06:20.000Z",
    });
    expect(atomicFirst).toEqual({ newlyClaimed: true, settled: true });

    const atomicReplay = await claimAndSettleOrderWebhookPg(db, {
      webhookId: generateUuidV7(),
      provider: "stripe",
      externalEventId: "evt_stripe_atomic_002",
      eventType: "payment_intent.succeeded",
      orderId: atomicOrderId,
      gatewayIntentId: "pi_pg_atomic_002",
      paidAtIso: "2027-06-01T12:06:25.000Z",
    });
    expect(atomicReplay).toEqual({ newlyClaimed: false, settled: false });

    // Issue real Ed25519 ticket and query via fan wallet & org orders
    const ticketId = generateUuidV7();
    const signed = await signTicketQr({
      ticketId,
      eventId,
      keyVersion: 1,
      privateKey: kp.privateKey,
    });
    await issueTicketsForOrderPg(db, { userId: ownerId, orgId }, [
      {
        id: ticketId,
        orderId,
        orderItemId,
        eventId,
        ticketTypeId,
        ownerUserId: fanId,
        serialCode: "EVN-TKT-PG-001",
        holderName: "Camila Mendoza",
        qrKeyVersion: 1,
        qrNonce: signed.nonceBytes,
        qrSignature: signed.signatureBytes,
      },
    ]);

    const fanTickets = await listTicketsByOwnerPg(db, fanId);
    expect(fanTickets).toHaveLength(1);
    expect(fanTickets[0]?.serialCode).toBe("EVN-TKT-PG-001");
    // Reconstruct canonical Ed25519 QR payload directly from PG17 bytes and verify cryptographically
    const reconstructedQr = formatTicketQrPayload({
      ticketId: fanTickets[0]!.ticketId,
      eventId: fanTickets[0]!.eventId,
      keyVersion: fanTickets[0]!.qrKeyVersion,
      nonceBytes: fanTickets[0]!.qrNonce,
      signatureBytes: fanTickets[0]!.qrSignature,
    });
    expect(reconstructedQr).toBe(signed.payload);
    const verifiedFromPg = await verifyTicketQr({
      payload: reconstructedQr,
      expectedEventId: eventId,
      publicKeysByVersion: new Map([[1, kp.publicKey]]),
    });
    expect(verifiedFromPg.ok).toBe(true);

    // HIGH-5: Cold-isolate fulfillment order_items lookup works ONLY for paid orders
    const paidFulfillmentItems = await getPaidOrderItemsForFulfillmentPg(db, atomicOrderId);
    expect(paidFulfillmentItems).toHaveLength(1);
    expect(paidFulfillmentItems[0]?.orderItemId).toBe(atomicOrderItemId);
    expect(paidFulfillmentItems[0]?.ticketReleaseId).toBe(releaseId);

    // 0004 RPC: Webhook-context Ed25519 ticket issuance enforces paid order, quantity cap (23514), and idempotency
    const atomicTicketId = generateUuidV7();
    const atomicSigned = await signTicketQr({
      ticketId: atomicTicketId,
      eventId,
      keyVersion: 1,
      privateKey: kp.privateKey,
    });

    // MEDIUM-3: Forged inventoryUnitId mismatch MUST be rejected (42501)
    let mismatchUnitErr: string | undefined;
    try {
      await issueTicketForPaidOrderPg(db, {
        id: generateUuidV7(),
        orderId: atomicOrderId,
        orderItemId: atomicOrderItemId,
        eventId,
        organizationId: orgId,
        ticketTypeId,
        ownerUserId: fanId,
        inventoryUnitId: generateUuidV7(),
        serialCode: "EVN-TKT-FORGED-UNIT",
        holderName: "Camila Mendoza",
        qrKeyVersion: 1,
        qrNonce: atomicSigned.nonceBytes,
        qrSignature: atomicSigned.signatureBytes,
      });
    } catch (err) {
      mismatchUnitErr = getPgCode(err);
    }
    expect(mismatchUnitErr).toBe("42501");

    const issuedFirst = await issueTicketForPaidOrderPg(db, {
      id: atomicTicketId,
      orderId: atomicOrderId,
      orderItemId: atomicOrderItemId,
      eventId,
      organizationId: orgId,
      ticketTypeId,
      ownerUserId: fanId,
      serialCode: "EVN-TKT-PG-002",
      holderName: "Camila Mendoza",
      qrKeyVersion: 1,
      qrNonce: atomicSigned.nonceBytes,
      qrSignature: atomicSigned.signatureBytes,
    });
    expect(issuedFirst).toBe(true);

    // Idempotent replay with same ticket ID returns false without error
    const issuedReplay = await issueTicketForPaidOrderPg(db, {
      id: atomicTicketId,
      orderId: atomicOrderId,
      orderItemId: atomicOrderItemId,
      eventId,
      organizationId: orgId,
      ticketTypeId,
      ownerUserId: fanId,
      serialCode: "EVN-TKT-PG-002",
      holderName: "Camila Mendoza",
      qrKeyVersion: 1,
      qrNonce: atomicSigned.nonceBytes,
      qrSignature: atomicSigned.signatureBytes,
    });
    expect(issuedReplay).toBe(false);

    // Over-issuing beyond paid order_items.quantity (1) MUST raise 23514
    const extraTicketId = generateUuidV7();
    const extraSigned = await signTicketQr({
      ticketId: extraTicketId,
      eventId,
      keyVersion: 1,
      privateKey: kp.privateKey,
    });
    let overIssueErr: string | undefined;
    try {
      await issueTicketForPaidOrderPg(db, {
        id: extraTicketId,
        orderId: atomicOrderId,
        orderItemId: atomicOrderItemId,
        eventId,
        organizationId: orgId,
        ticketTypeId,
        ownerUserId: fanId,
        serialCode: "EVN-TKT-PG-OVER",
        holderName: "Camila Mendoza",
        qrKeyVersion: 1,
        qrNonce: extraSigned.nonceBytes,
        qrSignature: extraSigned.signatureBytes,
      });
    } catch (err) {
      overIssueErr = getPgCode(err);
    }
    expect(overIssueErr).toBe("23514");

    // 0004 RPC: Webhook dispute/refund revocation rejects invalid event types, wrong gateway, and revokes atomically once
    let badRevokeType: string | undefined;
    try {
      await revokeOrderTicketsFromWebhookPg(db, {
        webhookId: generateUuidV7(),
        provider: "stripe",
        externalEventId: "evt_bad_revoke_type",
        eventType: "payment_intent.succeeded",
        orderId: atomicOrderId,
        targetStatus: "refunded",
        occurredAtIso: "2027-06-01T12:10:00.000Z",
      });
    } catch (err) {
      badRevokeType = getPgCode(err);
    }
    expect(badRevokeType).toBe("42501");

    // HIGH-4: Event type must strictly match targetStatus (charge.refunded != disputed -> 42501)
    let mismatchedRevokeTarget: string | undefined;
    try {
      await revokeOrderTicketsFromWebhookPg(db, {
        webhookId: generateUuidV7(),
        provider: "stripe",
        externalEventId: "evt_mismatch_target",
        eventType: "charge.refunded",
        orderId: atomicOrderId,
        targetStatus: "disputed",
        occurredAtIso: "2027-06-01T12:10:05.000Z",
      });
    } catch (err) {
      mismatchedRevokeTarget = getPgCode(err);
    }
    expect(mismatchedRevokeTarget).toBe("42501");

    // HIGH-4: Wrong gateway does NOT claim or poison webhook_events
    const wrongProviderRevoke = await revokeOrderTicketsFromWebhookPg(db, {
      webhookId: generateUuidV7(),
      provider: "mercadopago",
      externalEventId: "evt_mp_wrong_revoke",
      eventType: "payment.refunded",
      orderId: atomicOrderId,
      targetStatus: "refunded",
      occurredAtIso: "2027-06-01T12:10:10.000Z",
    });
    expect(wrongProviderRevoke).toEqual({
      newlyClaimed: false,
      orderUpdated: false,
      revokedTicketsCount: 0,
    });

    const validRevoke = await revokeOrderTicketsFromWebhookPg(db, {
      webhookId: generateUuidV7(),
      provider: "stripe",
      externalEventId: "evt_stripe_refund_002",
      eventType: "charge.refunded",
      orderId: atomicOrderId,
      targetStatus: "refunded",
      occurredAtIso: "2027-06-01T12:10:20.000Z",
    });
    expect(validRevoke).toEqual({
      newlyClaimed: true,
      orderUpdated: true,
      revokedTicketsCount: 1,
    });

    // Replay returns newlyClaimed=false
    const replayRevoke = await revokeOrderTicketsFromWebhookPg(db, {
      webhookId: generateUuidV7(),
      provider: "stripe",
      externalEventId: "evt_stripe_refund_002",
      eventType: "charge.refunded",
      orderId: atomicOrderId,
      targetStatus: "refunded",
      occurredAtIso: "2027-06-01T12:10:25.000Z",
    });
    expect(replayRevoke).toEqual({
      newlyClaimed: false,
      orderUpdated: false,
      revokedTicketsCount: 0,
    });

    // 0004 Cron RPCs: Overdue SPEI expiration + 24h zero-PII reconciliation metrics
    const speiExpiredOrderId = generateUuidV7();
    const speiExpiredItemId = generateUuidV7();
    await createPendingOrderWithItemsPg(db, { userId: fanId }, {
      id: speiExpiredOrderId,
      orderCode: "EVN-PG-SPEI-EXP",
      eventId,
      organizationId: orgId,
      buyerUserId: fanId,
      buyerName: "Camila Mendoza",
      buyerEmail: "fan.qro@eventos.now",
      status: "awaiting_spei",
      gateway: "stripe_connect",
      paymentMethod: "spei",
      gatewayIntentId: "pi_pg_spei_exp_003",
      expiresAt: new Date("2027-06-01T12:15:00.000Z"),
      ticketSubtotalCents: breakdown.ticketSubtotalCents,
      discountCents: breakdown.discountCents,
      platformFeeCents: breakdown.platformFeeCents,
      platformVatCents: breakdown.platformVatCents,
      gatewayFeeCents: breakdown.gatewayFeeCents,
      gatewayVatCents: breakdown.gatewayVatCents,
      buyerTotalCents: breakdown.buyerTotalCents,
      organizerNetCents: breakdown.organizerNetCents,
      analyticsEventId: generateUuidV7(),
      items: [
        {
          id: speiExpiredItemId,
          ticketTypeId,
          ticketReleaseId: releaseId,
          quantity: 1,
          unitPriceCents: 120_000n,
          lineSubtotalCents: 120_000n,
          lineFeeCents: breakdown.platformFeeCents,
        },
      ],
    });

    // HIGH-5: Unpaid awaiting_spei order returns [] from getPaidOrderItemsForFulfillmentPg
    expect(await getPaidOrderItemsForFulfillmentPg(db, speiExpiredOrderId)).toEqual([]);

    // HIGH-4: Out-of-order revocation on an unpaid order returns newlyClaimed=false (zero claim poisoning)
    const prematureRevoke = await revokeOrderTicketsFromWebhookPg(db, {
      webhookId: generateUuidV7(),
      provider: "stripe",
      externalEventId: "evt_premature_unpaid_refund",
      eventType: "charge.refunded",
      orderId: speiExpiredOrderId,
      targetStatus: "refunded",
      occurredAtIso: "2027-06-01T12:10:30.000Z",
    });
    expect(prematureRevoke).toEqual({
      newlyClaimed: false,
      orderUpdated: false,
      revokedTicketsCount: 0,
    });

    // HIGH-1: settle_free_order MUST reject (42501) a forged $0 free order referencing a paid ticket_release!
    const forgedFreeOrderId = generateUuidV7();
    await createPendingOrderWithItemsPg(db, { userId: fanId }, {
      id: forgedFreeOrderId,
      orderCode: "EVN-PG-FORGED-FREE",
      eventId,
      organizationId: orgId,
      buyerUserId: fanId,
      buyerName: "Camila Mendoza",
      buyerEmail: "fan.qro@eventos.now",
      status: "pending",
      gateway: "free",
      paymentMethod: "free",
      ticketSubtotalCents: 0n,
      discountCents: 0n,
      platformFeeCents: 0n,
      platformVatCents: 0n,
      gatewayFeeCents: 0n,
      gatewayVatCents: 0n,
      buyerTotalCents: 0n,
      organizerNetCents: 0n,
      analyticsEventId: generateUuidV7(),
      items: [
        {
          id: generateUuidV7(),
          ticketTypeId,
          ticketReleaseId: releaseId,
          quantity: 1,
          unitPriceCents: 0n,
          lineSubtotalCents: 0n,
          lineFeeCents: 0n,
        },
      ],
    });
    let forgedFreeErr: string | undefined;
    try {
      await settleFreeOrderPg(db, forgedFreeOrderId, "2027-06-01T12:12:00.000Z");
    } catch (err) {
      forgedFreeErr = getPgCode(err);
    }
    expect(forgedFreeErr).toBe("42501");

    // Attempting to issue a ticket for an unpaid awaiting_spei order MUST fail (42501)
    let unpaidIssueErr: string | undefined;
    try {
      await issueTicketForPaidOrderPg(db, {
        id: generateUuidV7(),
        orderId: speiExpiredOrderId,
        orderItemId: speiExpiredItemId,
        eventId,
        organizationId: orgId,
        ticketTypeId,
        ownerUserId: fanId,
        serialCode: "EVN-TKT-UNPAID",
        holderName: "Camila Mendoza",
        qrKeyVersion: 1,
        qrNonce: extraSigned.nonceBytes,
        qrSignature: extraSigned.signatureBytes,
      });
    } catch (err) {
      unpaidIssueErr = getPgCode(err);
    }
    expect(unpaidIssueErr).toBe("42501");

    const speiCron = await expireOverdueSpeiOrdersPg(db, "2027-06-01T12:20:00.000Z");
    expect(speiCron.expiredCount).toBe(1);
    expect(speiCron.expiredOrderIds).toEqual([speiExpiredOrderId]);

    const recon = await collectReconciliationMetricsPg(db, "2027-06-01T12:30:00.000Z");
    expect(recon.paidOrders24h).toBe(1);
    expect(recon.paidGrossCents24h).toBe(breakdown.buyerTotalCents);
    expect(recon.awaitingSpeiOpen).toBe(0);
    expect(recon.expiredOrders24h).toBe(1);
    expect(recon.refundedOrders24h).toBe(1);
    expect(recon.validTicketsTotal).toBe(1);
    expect(recon.revokedTicketsTotal).toBe(1);

    const orgOrders = await listOrdersByOrgPg(db, { userId: ownerId, orgId });
    expect(orgOrders).toHaveLength(4);
    expect(orgOrders.filter((o) => o.status === "paid")).toHaveLength(1);
    expect(orgOrders.filter((o) => o.status === "refunded")).toHaveLength(1);
    expect(orgOrders.filter((o) => o.status === "expired")).toHaveLength(1);
    expect(orgOrders.filter((o) => o.status === "pending")).toHaveLength(1);

    await recordCheckinLogPg(db, { userId: ownerId, orgId }, {
      id: generateUuidV7(),
      ticketId,
      eventId,
      deviceId: "iphone-gate-1",
      result: "accepted",
      scannedAtDevice: new Date("2028-05-15T01:15:00.000Z"),
      offlineMode: true,
    });

    await createWaitlistEntryPg(db, {
      id: generateUuidV7(),
      eventId,
      ticketTypeId,
      email: "waitlist@eventos.now",
      desiredQty: 2,
    });

    const orgEvents = await listOrgEventsPg(db, { userId: ownerId, orgId });
    expect(orgEvents).toHaveLength(1);
    const logs = await listAuditLogsByOrgPg(db, { userId: ownerId, orgId });
    expect(logs.some((l) => l.action === "event.created")).toBe(true);

    // 5. Cross-tenant isolation proof & unauthorized shadow reconcile rejection
    await upsertUserAccountPg(db, {
      id: otherUserId,
      email: "outsider@eventos.now",
      fullName: "Outsider User",
      emailVerified: true,
      isShadowGuest: false,
    });
    const crossTenantOrders = await listOrdersByOrgPg(db, { userId: otherUserId, orgId });
    expect(crossTenantOrders).toHaveLength(0);
    const crossTenantTickets = await listTicketsByOwnerPg(db, otherUserId);
    expect(crossTenantTickets).toHaveLength(0);

    // Reconciling another email than caller's verified email MUST fail (42501)
    let reconcileErr: string | undefined;
    try {
      await reconcileShadowGuestPg(db, "fan.qro@eventos.now", otherUserId);
    } catch (err) {
      reconcileErr = getPgCode(err);
    }
    expect(reconcileErr).toBe("42501");

    // Revoke session -> resolve must return null
    await revokeAuthSessionPg(db, ownerId, sessionId);
    const revokedResolved = await resolveSessionByTokenHashPg(db, tokenHash, "2027-01-01T00:00:00.000Z");
    expect(revokedResolved).toBeNull();
  });
});
