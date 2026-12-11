import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import {
  calculateOrderBreakdown,
  cents,
  generateEventSigningKeyPair,
  generateUuidV7,
  signTicketQr,
} from "@eventos/ticketing-domain";
import { eq, sql } from "drizzle-orm";
import { drizzle as drizzlePglite, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withRlsContext } from "./client";
import { MIGRATIONS_DIR, readMigrationJournal } from "./migrate";
import { createPaidBoxOfficeOrderPg, voidBoxOfficeOrderPg } from "./repositories/commerce";
import * as schema from "./schema/index";

type TestDb = PgliteDatabase<typeof schema>;

function extractPgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const obj = err as { code?: unknown; cause?: unknown };
  if (typeof obj.code === "string") return obj.code;
  if (obj.cause) return extractPgErrorCode(obj.cause);
  return undefined;
}

async function expectPgErrorCode(promise: Promise<unknown>, expectedCode: string): Promise<void> {
  try {
    await promise;
    expect.unreachable(`Se esperaba error PostgreSQL SQLSTATE ${expectedCode}, pero la operación tuvo éxito.`);
  } catch (err) {
    expect(extractPgErrorCode(err)).toBe(expectedCode);
  }
}

describe("packages/db — Real PostgreSQL 17 Migrations, Anti-Oversell & Multi-Tenant RLS Proof", () => {
  let pglite: PGlite;
  let db: TestDb;
  let pgVersion = "";

  // Fixture IDs compartidos entre pruebas
  const ownerA = generateUuidV7();
  const adminA = generateUuidV7();
  const financeA = generateUuidV7();
  const gateSupA = generateUuidV7();
  const ownerB = generateUuidV7();
  const dualUser = generateUuidV7();
  const buyerUser = generateUuidV7();

  const orgA = generateUuidV7();
  const orgB = generateUuidV7();
  const venueA = generateUuidV7();
  const venueB = generateUuidV7();
  const seatMapA = generateUuidV7();
  const eventAPublished = generateUuidV7();
  const eventADraft = generateUuidV7();
  const eventBPublished = generateUuidV7();
  const eventBDraft = generateUuidV7();

  const typeAGeneral = generateUuidV7();
  const typeATable = generateUuidV7();
  const typeBGeneral = generateUuidV7();
  const releaseA = generateUuidV7();
  const releaseB = generateUuidV7();

  const orderA = generateUuidV7();
  const orderB = generateUuidV7();
  const orderItemA = generateUuidV7();
  const orderItemB = generateUuidV7();
  const ticketA = generateUuidV7();
  const ticketB = generateUuidV7();
  const walletA = generateUuidV7();
  const walletB = generateUuidV7();
  const ledgerEntryA = generateUuidV7();
  const ledgerEntryB = generateUuidV7();

  beforeAll(async () => {
    pglite = new PGlite({ extensions: { citext } });
    db = drizzlePglite(pglite, { schema });

    const verRes = await pglite.query<{ version: string }>("SELECT version()");
    pgVersion = verRes.rows[0]?.version ?? "";

    // 1. Aplicar migraciones oficiales de Drizzle (0000_initial_schema + 0001_rls_and_roles)
    await migratePglite(db, { migrationsFolder: MIGRATIONS_DIR });

    // Sembrar fixture realista multi-tenant con llaves Ed25519 reales y cálculo financiero exacto
    const kpA = await generateEventSigningKeyPair();
    const kpB = await generateEventSigningKeyPair();
    const signedA = await signTicketQr({
      ticketId: ticketA,
      eventId: eventAPublished,
      keyVersion: 1,
      privateKey: kpA.privateKey,
    });
    const signedB = await signTicketQr({
      ticketId: ticketB,
      eventId: eventBPublished,
      keyVersion: 1,
      privateKey: kpB.privateKey,
    });
    const breakdownA = calculateOrderBreakdown({
      items: [{ kind: "general", unitPriceCents: cents(100_000), quantity: 1 }],
      method: "spei",
    });
    const breakdownB = calculateOrderBreakdown({
      items: [{ kind: "general", unitPriceCents: cents(50_000), quantity: 1 }],
      method: "card",
    });

    await db.insert(schema.users).values([
      { id: ownerA, email: "owner-a@eventos.now", emailVerified: true, fullName: "Owner Org A" },
      { id: adminA, email: "admin-a@eventos.now", emailVerified: true, fullName: "Admin Org A" },
      { id: financeA, email: "finance-a@eventos.now", emailVerified: true, fullName: "Finance Org A" },
      { id: gateSupA, email: "gate-a@eventos.now", emailVerified: true, fullName: "Gate Sup Org A" },
      { id: ownerB, email: "owner-b@eventos.now", emailVerified: true, fullName: "Owner Org B" },
      { id: dualUser, email: "dual@eventos.now", emailVerified: true, fullName: "Dual Org Member" },
      { id: buyerUser, email: "sofia@eventos.now", emailVerified: true, fullName: "Sofía Mendoza" },
    ]);

    await db.insert(schema.organizations).values([
      {
        id: orgA,
        slug: "productora-alfa",
        displayName: "Productora Alfa",
        rfc: "PAL240101AB1",
        kycProviderRef: "kyc_secret_ref_a",
        metaCapiTokenEnc: new Uint8Array([1, 2, 3, 4]),
        tiktokCapiTokenEnc: new Uint8Array([5, 6, 7, 8]),
        trustTier: "tier_2",
        kycStatus: "verified",
      },
      { id: orgB, slug: "productora-beta", displayName: "Productora Beta", trustTier: "tier_2", kycStatus: "verified" },
    ]);

    await db.insert(schema.organizationMembers).values([
      { id: generateUuidV7(), organizationId: orgA, userId: ownerA, role: "owner" },
      { id: generateUuidV7(), organizationId: orgA, userId: adminA, role: "admin" },
      { id: generateUuidV7(), organizationId: orgA, userId: financeA, role: "finance" },
      { id: generateUuidV7(), organizationId: orgA, userId: gateSupA, role: "gate_supervisor" },
      { id: generateUuidV7(), organizationId: orgB, userId: ownerB, role: "owner" },
      { id: generateUuidV7(), organizationId: orgA, userId: dualUser, role: "owner" },
      { id: generateUuidV7(), organizationId: orgB, userId: dualUser, role: "owner" },
    ]);

    await db.insert(schema.paymentAccounts).values([
      {
        id: generateUuidV7(),
        organizationId: orgA,
        provider: "stripe_connect",
        externalAccountId: "acct_test_org_a",
        chargesEnabled: true,
        payoutsEnabled: true,
        speiEnabled: true,
      },
      {
        id: generateUuidV7(),
        organizationId: orgB,
        provider: "stripe_connect",
        externalAccountId: "acct_test_org_b",
        chargesEnabled: true,
        payoutsEnabled: true,
        speiEnabled: true,
      },
    ]);

    await db.insert(schema.venues).values([
      {
        id: venueA,
        organizationId: orgA,
        name: "Foro Alfa CDMX",
        citySlug: "cdmx",
        cityLabel: "Ciudad de México",
        addressLine: "Av. Reforma 100",
      },
      {
        id: venueB,
        organizationId: orgB,
        name: "Terraza Beta MTY",
        citySlug: "monterrey",
        cityLabel: "Monterrey",
        addressLine: "Av. San Pedro 200",
      },
    ]);

    await db.insert(schema.seatMaps).values([
      {
        id: seatMapA,
        organizationId: orgA,
        venueId: venueA,
        name: "Layout VIP Principal",
        canvasWidth: 1200,
        canvasHeight: 800,
      },
    ]);

    const startsAt = new Date("2027-02-15T03:00:00.000Z");
    const endsAt = new Date("2027-02-15T09:00:00.000Z");

    await db.insert(schema.events).values([
      {
        id: eventAPublished,
        organizationId: orgA,
        venueId: venueA,
        seatMapId: seatMapA,
        slug: "alfa-live-cdmx",
        title: "Alfa Live CDMX",
        categorySlug: "musica",
        citySlug: "cdmx",
        startsAt,
        endsAt,
        status: "published",
        qrPublicKeyB64: kpA.publicKeySpkiB64Url,
        qrPrivateKeyEnc: kpA.privateKeyPkcs8Bytes,
      },
      {
        id: eventADraft,
        organizationId: orgA,
        venueId: venueA,
        slug: "alfa-secret-draft",
        title: "Alfa Secret Draft",
        categorySlug: "musica",
        citySlug: "cdmx",
        startsAt,
        endsAt,
        status: "draft",
        qrPublicKeyB64: kpA.publicKeySpkiB64Url,
        qrPrivateKeyEnc: kpA.privateKeyPkcs8Bytes,
      },
      {
        id: eventBPublished,
        organizationId: orgB,
        venueId: venueB,
        slug: "beta-live-mty",
        title: "Beta Live Monterrey",
        categorySlug: "festivales",
        citySlug: "monterrey",
        startsAt,
        endsAt,
        status: "published",
        qrPublicKeyB64: kpB.publicKeySpkiB64Url,
        qrPrivateKeyEnc: kpB.privateKeyPkcs8Bytes,
      },
      {
        id: eventBDraft,
        organizationId: orgB,
        venueId: venueB,
        slug: "beta-secret-draft",
        title: "Beta Secret Draft",
        categorySlug: "festivales",
        citySlug: "monterrey",
        startsAt,
        endsAt,
        status: "draft",
        qrPublicKeyB64: kpB.publicKeySpkiB64Url,
        qrPrivateKeyEnc: kpB.privateKeyPkcs8Bytes,
      },
    ]);

    await db.insert(schema.ticketTypes).values([
      {
        id: typeAGeneral,
        eventId: eventAPublished,
        organizationId: orgA,
        kind: "general",
        name: "General Fase 1",
        allowResale: true,
      },
      { id: typeATable, eventId: eventAPublished, organizationId: orgA, kind: "table", name: "Mesa VIP" },
      { id: typeBGeneral, eventId: eventBPublished, organizationId: orgB, kind: "general", name: "General Beta" },
    ]);

    await db.insert(schema.ticketReleases).values([
      {
        id: releaseA,
        ticketTypeId: typeAGeneral,
        eventId: eventAPublished,
        organizationId: orgA,
        name: "Early Bird",
        priceCents: 100_000n,
        capacity: 10,
        soldCount: 7,
        heldCount: 3,
      },
      {
        id: releaseB,
        ticketTypeId: typeBGeneral,
        eventId: eventBPublished,
        organizationId: orgB,
        name: "Fase 1 Beta",
        priceCents: 50_000n,
        capacity: 50,
        soldCount: 1,
        heldCount: 0,
      },
    ]);

    await db.insert(schema.promoCodes).values([
      {
        id: generateUuidV7(),
        eventId: eventAPublished,
        organizationId: orgA,
        code: "ALFA10",
        discountType: "percent_bps",
        discountValue: 1000n,
        maxRedemptions: 5,
      },
      {
        id: generateUuidV7(),
        eventId: eventBPublished,
        organizationId: orgB,
        code: "BETA10",
        discountType: "percent_bps",
        discountValue: 1000n,
        maxRedemptions: 5,
      },
    ]);

    await db.insert(schema.staffAccessCodes).values([
      {
        id: generateUuidV7(),
        eventId: eventAPublished,
        organizationId: orgA,
        codeHash: "hash_staff_a",
        label: "Puerta Principal A",
        scope: "door_only",
        validFrom: startsAt,
        validUntil: endsAt,
        createdBy: ownerA,
      },
      {
        id: generateUuidV7(),
        eventId: eventBPublished,
        organizationId: orgB,
        codeHash: "hash_staff_b",
        label: "Puerta Principal B",
        scope: "door_only",
        validFrom: startsAt,
        validUntil: endsAt,
        createdBy: ownerB,
      },
    ]);

    await db.insert(schema.orders).values([
      {
        id: orderA,
        orderCode: "EVN-ALFA-0001",
        eventId: eventAPublished,
        organizationId: orgA,
        buyerUserId: buyerUser,
        buyerName: "Sofía Mendoza",
        buyerEmail: "sofia@eventos.now",
        status: "paid",
        gateway: "stripe_connect",
        paymentMethod: "spei",
        ticketSubtotalCents: breakdownA.ticketSubtotalCents,
        discountCents: breakdownA.discountCents,
        platformFeeCents: breakdownA.platformFeeCents,
        platformVatCents: breakdownA.platformVatCents,
        gatewayFeeCents: breakdownA.gatewayFeeCents,
        gatewayVatCents: breakdownA.gatewayVatCents,
        buyerTotalCents: breakdownA.buyerTotalCents,
        organizerNetCents: breakdownA.organizerNetCents,
        analyticsEventId: generateUuidV7(),
      },
      {
        id: orderB,
        orderCode: "EVN-BETA-0001",
        eventId: eventBPublished,
        organizationId: orgB,
        buyerUserId: ownerB,
        buyerName: "Owner Org B",
        buyerEmail: "owner-b@eventos.now",
        status: "paid",
        gateway: "stripe_connect",
        paymentMethod: "card",
        ticketSubtotalCents: breakdownB.ticketSubtotalCents,
        discountCents: breakdownB.discountCents,
        platformFeeCents: breakdownB.platformFeeCents,
        platformVatCents: breakdownB.platformVatCents,
        gatewayFeeCents: breakdownB.gatewayFeeCents,
        gatewayVatCents: breakdownB.gatewayVatCents,
        buyerTotalCents: breakdownB.buyerTotalCents,
        organizerNetCents: breakdownB.organizerNetCents,
        analyticsEventId: generateUuidV7(),
      },
    ]);

    await db.insert(schema.orderItems).values([
      {
        id: orderItemA,
        orderId: orderA,
        ticketTypeId: typeAGeneral,
        ticketReleaseId: releaseA,
        quantity: 1,
        unitPriceCents: 100_000n,
        lineSubtotalCents: 100_000n,
        lineFeeCents: breakdownA.platformFeeCents,
      },
      {
        id: orderItemB,
        orderId: orderB,
        ticketTypeId: typeBGeneral,
        ticketReleaseId: releaseB,
        quantity: 1,
        unitPriceCents: 50_000n,
        lineSubtotalCents: 50_000n,
        lineFeeCents: breakdownB.platformFeeCents,
      },
    ]);

    await db.insert(schema.tickets).values([
      {
        id: ticketA,
        orderId: orderA,
        orderItemId: orderItemA,
        eventId: eventAPublished,
        organizationId: orgA,
        ticketTypeId: typeAGeneral,
        ownerUserId: buyerUser,
        serialCode: "EVN-TKT-A1",
        holderName: "Sofía Mendoza",
        qrKeyVersion: 1,
        qrNonce: signedA.nonceBytes,
        qrSignature: signedA.signatureBytes,
      },
      {
        id: ticketB,
        orderId: orderB,
        orderItemId: orderItemB,
        eventId: eventBPublished,
        organizationId: orgB,
        ticketTypeId: typeBGeneral,
        ownerUserId: ownerB,
        serialCode: "EVN-TKT-B1",
        holderName: "Owner Org B",
        qrKeyVersion: 1,
        qrNonce: signedB.nonceBytes,
        qrSignature: signedB.signatureBytes,
      },
    ]);

    await db.insert(schema.payoutRecords).values([
      {
        id: generateUuidV7(),
        orderId: orderA,
        organizationId: orgA,
        provider: "stripe_connect",
        grossCents: breakdownA.buyerTotalCents,
        platformFeeCents: breakdownA.platformFeeCents,
        taxVatCents: breakdownA.platformVatCents,
        netOrganizerCents: breakdownA.organizerNetCents,
        status: "settled_direct",
      },
      {
        id: generateUuidV7(),
        orderId: orderB,
        organizationId: orgB,
        provider: "stripe_connect",
        grossCents: breakdownB.buyerTotalCents,
        platformFeeCents: breakdownB.platformFeeCents,
        taxVatCents: breakdownB.platformVatCents,
        netOrganizerCents: breakdownB.organizerNetCents,
        status: "settled_direct",
      },
    ]);

    await db.insert(schema.cashlessWallets).values([
      {
        id: walletA,
        ticketId: ticketA,
        eventId: eventAPublished,
        organizationId: orgA,
        cachedBalanceCents: 50_000n,
      },
      {
        id: walletB,
        ticketId: ticketB,
        eventId: eventBPublished,
        organizationId: orgB,
        cachedBalanceCents: 30_000n,
      },
    ]);

    await db.insert(schema.cashlessLedgerEntries).values([
      {
        id: ledgerEntryA,
        walletId: walletA,
        eventId: eventAPublished,
        entryType: "topup_online",
        amountCents: 50_000n,
        idempotencyKey: "topup-a-1",
      },
      {
        id: ledgerEntryB,
        walletId: walletB,
        eventId: eventBPublished,
        entryType: "topup_online",
        amountCents: 30_000n,
        idempotencyKey: "topup-b-1",
      },
    ]);

    await db.insert(schema.waitlistEntries).values([
      {
        id: generateUuidV7(),
        eventId: eventAPublished,
        email: "waitlist-a@eventos.now",
        claimTokenHash: "secret_claim_hash_a",
      },
      {
        id: generateUuidV7(),
        eventId: eventBPublished,
        email: "waitlist-b@eventos.now",
        claimTokenHash: "secret_claim_hash_b",
      },
    ]);

    await db.insert(schema.auditLogs).values([
      {
        id: generateUuidV7(),
        organizationId: orgA,
        actorUserId: ownerA,
        action: "event.published",
        entityType: "event",
        entityId: eventAPublished,
      },
      {
        id: generateUuidV7(),
        organizationId: orgB,
        actorUserId: ownerB,
        action: "event.published",
        entityType: "event",
        entityId: eventBPublished,
      },
    ]);
  });

  afterAll(async () => {
    await pglite.close();
  });

  it("1. verifies real PostgreSQL 17 engine, all 29 tables, least-privilege role, and migration idempotency", async () => {
    expect(pgVersion).toMatch(/^PostgreSQL 1[78]\./);

    const tablesRes = await pglite.query<{ tablename: string; rowsecurity: boolean }>(
      "SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    );
    expect(tablesRes.rows.length).toBe(29);
    // 100% (29/29) de las tablas en public tienen RLS habilitado (supabase skill #5)
    expect(tablesRes.rows.every((r) => r.rowsecurity === true)).toBe(true);

    const roleRes = await pglite.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
      "SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'app_runtime_role'",
    );
    expect(roleRes.rows).toEqual([
      { rolname: "app_runtime_role", rolsuper: false, rolbypassrls: false },
    ]);

    // Re-running migrations is 100% idempotent
    await migratePglite(db, { migrationsFolder: MIGRATIONS_DIR });
    expect(readMigrationJournal().map((e) => e.tag)).toEqual([
      "0000_initial_schema",
      "0001_rls_and_roles",
      "0002_rls_hardening",
      "0003_auth_and_webhook_rpcs",
      "0004_cron_operations_rpcs",
      "0005_box_office_rls_finance_tickets",
    ]);
  });

  it("2. enforces CHECK oversell rejection (SQLSTATE 23514) on ticket_releases", async () => {
    // releaseA tiene capacity = 10, sold = 7, held = 3 -> +1 held DEBE fallar con 23514
    await expectPgErrorCode(
      db
        .update(schema.ticketReleases)
        .set({ heldCount: 4 })
        .where(eq(schema.ticketReleases.id, releaseA)),
      "23514",
    );

    // sold_count negativo DEBE fallar con 23514
    await expectPgErrorCode(
      db
        .update(schema.ticketReleases)
        .set({ soldCount: -1 })
        .where(eq(schema.ticketReleases.id, releaseA)),
      "23514",
    );

    const [current] = await db
      .select()
      .from(schema.ticketReleases)
      .where(eq(schema.ticketReleases.id, releaseA));
    expect(current?.soldCount).toBe(7);
    expect(current?.heldCount).toBe(3);
  });

  it("3. enforces UNIQUE NULLS NOT DISTINCT (SQLSTATE 23505) for VIP tables with row_label IS NULL", async () => {
    const unit1 = generateUuidV7();
    const unit2 = generateUuidV7();
    const unitDup = generateUuidV7();

    await db.insert(schema.inventoryUnits).values({
      id: unit1,
      eventId: eventAPublished,
      ticketTypeId: typeATable,
      seatMapId: seatMapA,
      unitKind: "table",
      sectionCode: "VIP-TERRACE",
      rowLabel: null,
      unitLabel: "M-01",
      posX: 120,
      posY: 240,
    });

    // Duplicar mesa VIP con row_label = NULL DEBE fallar por UNIQUE NULLS NOT DISTINCT (23505)
    await expectPgErrorCode(
      db.insert(schema.inventoryUnits).values({
        id: unitDup,
        eventId: eventAPublished,
        ticketTypeId: typeATable,
        seatMapId: seatMapA,
        unitKind: "table",
        sectionCode: "VIP-TERRACE",
        rowLabel: null,
        unitLabel: "M-01",
        posX: 140,
        posY: 240,
      }),
      "23505",
    );

    // Mesa distinta con row_label = NULL sí entra
    await db.insert(schema.inventoryUnits).values({
      id: unit2,
      eventId: eventAPublished,
      ticketTypeId: typeATable,
      seatMapId: seatMapA,
      unitKind: "table",
      sectionCode: "VIP-TERRACE",
      rowLabel: null,
      unitLabel: "M-02",
      posX: 200,
      posY: 240,
    });

    // 4. Invariante física parcial uniq_active_seat_lock (SQLSTATE 23505)
    const lock1 = generateUuidV7();
    const expiresAt = new Date(Date.now() + 600_000);
    await db.insert(schema.seatLocks).values({
      id: lock1,
      eventId: eventAPublished,
      inventoryUnitId: unit1,
      holdToken: generateUuidV7(),
      sessionId: "sess-1",
      expiresAt,
    });

    // Segundo lock activo sobre el mismo unit1 DEBE fallar con 23505
    await expectPgErrorCode(
      db.insert(schema.seatLocks).values({
        id: generateUuidV7(),
        eventId: eventAPublished,
        inventoryUnitId: unit1,
        holdToken: generateUuidV7(),
        sessionId: "sess-2",
        expiresAt,
      }),
      "23505",
    );

    // Al liberar lock1 (`released_at IS NOT NULL`), nuevo lock sí se permite
    await db
      .update(schema.seatLocks)
      .set({ releasedAt: new Date() })
      .where(eq(schema.seatLocks.id, lock1));
    await db.insert(schema.seatLocks).values({
      id: generateUuidV7(),
      eventId: eventAPublished,
      inventoryUnitId: unit1,
      holdToken: generateUuidV7(),
      sessionId: "sess-2",
      expiresAt,
    });
  });

  it("4. enforces physical accounting conservation, resale cap, cashless non-negative, webhook idempotency & CITEXT", async () => {
    // Orden con conservación monetaria rota (+1 centavo) DEBE fallar con 23514
    await expectPgErrorCode(
      db.insert(schema.orders).values({
        id: generateUuidV7(),
        orderCode: "EVN-BROKEN-01",
        eventId: eventAPublished,
        organizationId: orgA,
        buyerUserId: buyerUser,
        buyerName: "Bad Order",
        buyerEmail: "bad@eventos.now",
        status: "pending",
        gateway: "stripe_connect",
        paymentMethod: "card",
        ticketSubtotalCents: 100_000n,
        discountCents: 0n,
        platformFeeCents: 5_500n,
        platformVatCents: 880n,
        gatewayFeeCents: 3_900n,
        gatewayVatCents: 624n,
        buyerTotalCents: 110_905n, // +1c desbalanceado
        organizerNetCents: 100_000n,
        analyticsEventId: generateUuidV7(),
      }),
      "23514",
    );

    // Reventa por encima de max_allowed_cents DEBE fallar con 23514
    await expectPgErrorCode(
      db.insert(schema.resaleListings).values({
        id: generateUuidV7(),
        ticketId: ticketA,
        eventId: eventAPublished,
        sellerUserId: buyerUser,
        faceValueCents: 100_000n,
        askingPriceCents: 115_000n,
        maxAllowedCents: 110_000n,
      }),
      "23514",
    );

    // Cashless negativo DEBE fallar con 23514
    await expectPgErrorCode(
      db
        .update(schema.cashlessWallets)
        .set({ cachedBalanceCents: -1n })
        .where(eq(schema.cashlessWallets.id, walletA)),
      "23514",
    );

    // Idempotencia Cashless duplicada DEBE fallar con 23505
    await expectPgErrorCode(
      db.insert(schema.cashlessLedgerEntries).values({
        id: generateUuidV7(),
        walletId: walletA,
        eventId: eventAPublished,
        entryType: "topup_online",
        amountCents: 50_000n,
        idempotencyKey: "topup-a-1",
      }),
      "23505",
    );

    // Idempotencia Webhooks duplicada DEBE fallar con 23505
    await db.insert(schema.webhookEvents).values({
      id: generateUuidV7(),
      provider: "stripe",
      externalEventId: "evt_12345",
      eventType: "payment_intent.succeeded",
    });
    await expectPgErrorCode(
      db.insert(schema.webhookEvents).values({
        id: generateUuidV7(),
        provider: "stripe",
        externalEventId: "evt_12345",
        eventType: "payment_intent.succeeded",
      }),
      "23505",
    );

    // CITEXT unicidad case-insensitive en users.email DEBE fallar con 23505
    await expectPgErrorCode(
      db.insert(schema.users).values({
        id: generateUuidV7(),
        email: "SOFIA@EVENTOS.NOW",
        fullName: "Duplicado Case",
      }),
      "23505",
    );
  });

  it("5. proves strict orgA vs orgB 0-row RLS isolation across every multi-tenant table + blocks cross-org mutations", async () => {
    await withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
      // orgA ve su draft y nunca ve el draft de orgB (0 filas) — proyectando columnas seguras (sin qr_private_key_enc)
      const orgBDrafts = await tx
        .select({ id: schema.events.id, status: schema.events.status })
        .from(schema.events)
        .where(eq(schema.events.id, eventBDraft));
      expect(orgBDrafts).toHaveLength(0);

      const orgADrafts = await tx
        .select({ id: schema.events.id, status: schema.events.status })
        .from(schema.events)
        .where(eq(schema.events.id, eventADraft));
      expect(orgADrafts).toHaveLength(1);

      // 0 filas de orgB en TODAS las tablas sensibles multi-tenant (incl. order_items, waitlist, seat_locks)
      expect(await tx.select().from(schema.orders).where(eq(schema.orders.organizationId, orgB))).toHaveLength(0);
      expect(await tx.select().from(schema.orderItems).where(eq(schema.orderItems.orderId, orderB))).toHaveLength(0);
      expect(await tx.select().from(schema.tickets).where(eq(schema.tickets.organizationId, orgB))).toHaveLength(0);
      expect(await tx.select().from(schema.paymentAccounts).where(eq(schema.paymentAccounts.organizationId, orgB))).toHaveLength(0);
      expect(await tx.select().from(schema.payoutRecords).where(eq(schema.payoutRecords.organizationId, orgB))).toHaveLength(0);
      expect(await tx.select().from(schema.cashlessWallets).where(eq(schema.cashlessWallets.organizationId, orgB))).toHaveLength(0);
      expect(await tx.select().from(schema.cashlessLedgerEntries).where(eq(schema.cashlessLedgerEntries.id, ledgerEntryB))).toHaveLength(0);
      expect(await tx.select().from(schema.auditLogs).where(eq(schema.auditLogs.organizationId, orgB))).toHaveLength(0);
      expect(await tx.select().from(schema.promoCodes).where(eq(schema.promoCodes.organizationId, orgB))).toHaveLength(0);
      expect(await tx.select().from(schema.staffAccessCodes).where(eq(schema.staffAccessCodes.organizationId, orgB))).toHaveLength(0);
      expect(await tx.select().from(schema.waitlistEntries).where(eq(schema.waitlistEntries.eventId, eventBPublished))).toHaveLength(0);
      expect(await tx.select().from(schema.waitlistEntries).where(eq(schema.waitlistEntries.eventId, eventAPublished))).toHaveLength(1);
      // users PII aislado al usuario actual (ownerA no puede dumpear otros usuarios)
      expect(await tx.select().from(schema.users)).toHaveLength(1);

      // orgA SÍ ve sus propias filas
      expect(await tx.select().from(schema.orders).where(eq(schema.orders.organizationId, orgA))).toHaveLength(1);
      expect(await tx.select().from(schema.paymentAccounts).where(eq(schema.paymentAccounts.organizationId, orgA))).toHaveLength(1);
      expect(await tx.select().from(schema.auditLogs).where(eq(schema.auditLogs.organizationId, orgA))).toHaveLength(1);

      // UPDATE sobre evento publicado de orgB afecta 0 filas
      const updatedOrgB = await tx
        .update(schema.events)
        .set({ title: "Hijacked Title" })
        .where(eq(schema.events.id, eventBPublished))
        .returning({ id: schema.events.id });
      expect(updatedOrgB).toHaveLength(0);
    });

    // Intentar reasignar organization_id de orgA -> orgB DEBE ser bloqueado por WITH CHECK (42501)
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx
          .update(schema.events)
          .set({ organizationId: orgB })
          .where(eq(schema.events.id, eventADraft));
      }),
      "42501",
    );

    // Intentar insertar cuenta de pago en orgB siendo ownerA DEBE ser bloqueado (42501)
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.paymentAccounts).values({
          id: generateUuidV7(),
          organizationId: orgB,
          provider: "mercadopago",
          externalAccountId: "mp_hijack",
        });
      }),
      "42501",
    );

    // Suplantar app.current_org_id = orgB siendo ownerA sigue viendo 0 filas de orgB
    await withRlsContext(db, { userId: ownerA, orgId: orgB }, async (tx) => {
      expect(await tx.select().from(schema.paymentAccounts)).toHaveLength(0);
      expect(await tx.select().from(schema.orders)).toHaveLength(0);
    });
  });

  it("6. enforces intra-org RBAC (owner/finance/admin/gate), dual-org scoping, buyer wallet, anon storefront & append-only immutability", async () => {
    // adminA NO puede ver payment_accounts (solo owner y finance)
    await withRlsContext(db, { userId: adminA, orgId: orgA }, async (tx) => {
      expect(await tx.select().from(schema.paymentAccounts)).toHaveLength(0);
      expect(await tx.select().from(schema.payoutRecords)).toHaveLength(0);
      expect(await tx.select().from(schema.auditLogs)).toHaveLength(1);
    });

    // financeA SÍ puede leer payment_accounts, pero UPDATE devuelve 0 filas (solo owner escribe)
    await withRlsContext(db, { userId: financeA, orgId: orgA }, async (tx) => {
      expect(await tx.select().from(schema.paymentAccounts)).toHaveLength(1);
      const mutated = await tx
        .update(schema.paymentAccounts)
        .set({ speiEnabled: false })
        .where(eq(schema.paymentAccounts.organizationId, orgA))
        .returning({ id: schema.paymentAccounts.id });
      expect(mutated).toHaveLength(0);
    });

    // gateSupA NO ve audit_logs ni payment_accounts, pero SÍ ve staff_access_codes
    await withRlsContext(db, { userId: gateSupA, orgId: orgA }, async (tx) => {
      expect(await tx.select().from(schema.auditLogs)).toHaveLength(0);
      expect(await tx.select().from(schema.paymentAccounts)).toHaveLength(0);
      expect(await tx.select().from(schema.staffAccessCodes)).toHaveLength(1);
    });

    // Usuario dual (miembro de orgA Y orgB) acotado a orgA solo ve orgA (0 filas de orgB)
    await withRlsContext(db, { userId: dualUser, orgId: orgA }, async (tx) => {
      const accts = await tx.select().from(schema.paymentAccounts);
      expect(accts).toHaveLength(1);
      expect(accts[0]?.organizationId).toBe(orgA);
    });

    // Comprador ve solo SU orden, SU boleto, SU wallet y SU ledger; 0 datos de orgB/drafts/pagos
    await withRlsContext(db, { userId: buyerUser }, async (tx) => {
      const myOrders = await tx.select().from(schema.orders);
      expect(myOrders.map((o) => o.id)).toEqual([orderA]);
      const myTickets = await tx.select().from(schema.tickets);
      expect(myTickets.map((t) => t.id)).toEqual([ticketA]);
      const myWallets = await tx.select().from(schema.cashlessWallets);
      expect(myWallets.map((w) => w.id)).toEqual([walletA]);
      const myLedger = await tx.select().from(schema.cashlessLedgerEntries);
      expect(myLedger.map((l) => l.id)).toEqual([ledgerEntryA]);
      expect(await tx.select().from(schema.paymentAccounts)).toHaveLength(0);
      expect(await tx.select().from(schema.auditLogs)).toHaveLength(0);
    });

    // Storefront anónimo ve SOLO eventos publicados (2), 0 drafts, 0 órdenes, 0 pagos
    await withRlsContext(db, {}, async (tx) => {
      const visibleEvents = await tx.select({ id: schema.events.id, status: schema.events.status }).from(schema.events);
      expect(visibleEvents).toHaveLength(2);
      expect(visibleEvents.every((e) => e.status === "published")).toBe(true);
      expect(await tx.select().from(schema.orders)).toHaveLength(0);
      expect(await tx.select().from(schema.tickets)).toHaveLength(0);
      expect(await tx.select().from(schema.paymentAccounts)).toHaveLength(0);
      expect(await tx.select().from(schema.promoCodes)).toHaveLength(0);
      expect(await tx.select().from(schema.staffAccessCodes)).toHaveLength(0);
      expect(await tx.select().from(schema.waitlistEntries)).toHaveLength(0);
      expect(await tx.select().from(schema.seatLocks)).toHaveLength(0);
      expect(await tx.select().from(schema.users)).toHaveLength(0);
    });

    // webhook_events: denegado completamente a app_runtime_role (solo ingestión interna privilegiada)
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.select().from(schema.webhookEvents);
      }),
      "42501",
    );

    // Inmutabilidad física append-only: ni siquiera ownerA puede UPDATE o DELETE audit_logs / cashless_ledger_entries
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.execute(sql`DELETE FROM public.audit_logs`);
      }),
      "42501",
    );
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.execute(sql`UPDATE public.cashless_ledger_entries SET amount_cents = 1`);
      }),
      "42501",
    );

    // Garantía transaction-local (Hyperdrive pooling): el contexto RLS se resetea al terminar la tx
    const leakedRes = await pglite.query<{ u: string | null }>(
      "SELECT current_setting('app.current_user_id', true) AS u",
    );
    expect(leakedRes.rows[0]?.u ?? "").toBe("");
  });

  it("7. blocks privilege escalation, column-level secret exfiltration, resale/order_items tampering & gate seat_lock deletion", async () => {
    // P0 #1: adminA NO puede escalar a owner, borrar ownerA ni insertar miembros en orgA
    await withRlsContext(db, { userId: adminA, orgId: orgA }, async (tx) => {
      const escalated = await tx
        .update(schema.organizationMembers)
        .set({ role: "owner" })
        .where(eq(schema.organizationMembers.userId, adminA))
        .returning({ id: schema.organizationMembers.id });
      expect(escalated).toHaveLength(0);

      const deletedOwner = await tx
        .delete(schema.organizationMembers)
        .where(eq(schema.organizationMembers.userId, ownerA))
        .returning({ id: schema.organizationMembers.id });
      expect(deletedOwner).toHaveLength(0);
    });

    await expectPgErrorCode(
      withRlsContext(db, { userId: adminA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.organizationMembers).values({
          id: generateUuidV7(),
          organizationId: orgA,
          userId: ownerB,
          role: "owner",
        });
      }),
      "42501",
    );

    // Bootstrap seguro de nueva organización bajo app_runtime_role vía SECURITY DEFINER
    const newOrgId = generateUuidV7();
    const newMemberId = generateUuidV7();
    await withRlsContext(db, { userId: buyerUser }, async (tx) => {
      await tx.execute(
        sql`SELECT app_private.create_organization_with_owner(${newOrgId}::uuid, 'nueva-org-rls', 'Nueva Org RLS', ${newMemberId}::uuid)`,
      );
      const createdOrg = await tx
        .select({ id: schema.organizations.id, slug: schema.organizations.slug })
        .from(schema.organizations)
        .where(eq(schema.organizations.id, newOrgId));
      expect(createdOrg).toHaveLength(1);
    });

    // Anónimo NO puede invocar bootstrap de organización (42501)
    await expectPgErrorCode(
      withRlsContext(db, {}, async (tx) => {
        await tx.execute(
          sql`SELECT app_private.create_organization_with_owner(${generateUuidV7()}::uuid, 'anon-org-rls', 'Anon Org', ${generateUuidV7()}::uuid)`,
        );
      }),
      "42501",
    );

    // P0 #2: column-level SELECT bloquea qr_private_key_enc y secretos CAPI/KYC/RFC incluso para anónimo y ownerA
    await expectPgErrorCode(
      withRlsContext(db, {}, async (tx) => {
        await tx.select({ k: schema.events.qrPrivateKeyEnc }).from(schema.events);
      }),
      "42501",
    );
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.select({ k: schema.events.qrPrivateKeyEnc }).from(schema.events);
      }),
      "42501",
    );
    for (const secretCol of [
      schema.organizations.rfc,
      schema.organizations.kycProviderRef,
      schema.organizations.metaCapiTokenEnc,
      schema.organizations.tiktokCapiTokenEnc,
    ]) {
      await expectPgErrorCode(
        withRlsContext(db, {}, async (tx) => {
          await tx.select({ s: secretCol }).from(schema.organizations);
        }),
        "42501",
      );
    }
    // Columnas públicas seguras SÍ funcionan para storefront anónimo
    await withRlsContext(db, {}, async (tx) => {
      const publicOrgs = await tx
        .select({ id: schema.organizations.id, slug: schema.organizations.slug })
        .from(schema.organizations)
        .where(eq(schema.organizations.id, orgA));
      expect(publicOrgs).toHaveLength(1);
    });

    // P0 #3a: atacante NO puede publicar resale_listing sobre boleto ajeno (ticketA de buyerUser)
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerB }, async (tx) => {
        await tx.insert(schema.resaleListings).values({
          id: generateUuidV7(),
          ticketId: ticketA,
          eventId: eventAPublished,
          sellerUserId: ownerB,
          faceValueCents: 100_000n,
          askingPriceCents: 100_000n,
          maxAllowedCents: 110_000n,
        });
      }),
      "42501",
    );

    // Propietario legítimo (buyerUser) SÍ puede listar su boleto válido, pero NO puede reasignarlo a ticketB
    const legitListingId = generateUuidV7();
    await withRlsContext(db, { userId: buyerUser }, async (tx) => {
      await tx.insert(schema.resaleListings).values({
        id: legitListingId,
        ticketId: ticketA,
        eventId: eventAPublished,
        sellerUserId: buyerUser,
        faceValueCents: 100_000n,
        askingPriceCents: 105_000n,
        maxAllowedCents: 110_000n,
      });
    });
    await expectPgErrorCode(
      withRlsContext(db, { userId: buyerUser }, async (tx) => {
        await tx
          .update(schema.resaleListings)
          .set({ ticketId: ticketB })
          .where(eq(schema.resaleListings.id, legitListingId));
      }),
      "42501",
    );

    // P0 #3b: buyerUser y gateSupA NO pueden inyectar order_items en orden pagada (orderA.status = 'paid')
    await expectPgErrorCode(
      withRlsContext(db, { userId: buyerUser }, async (tx) => {
        await tx.insert(schema.orderItems).values({
          id: generateUuidV7(),
          orderId: orderA,
          ticketTypeId: typeAGeneral,
          ticketReleaseId: releaseA,
          quantity: 1,
          unitPriceCents: 0n,
          lineSubtotalCents: 0n,
          lineFeeCents: 0n,
        });
      }),
      "42501",
    );
    await expectPgErrorCode(
      withRlsContext(db, { userId: gateSupA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.orderItems).values({
          id: generateUuidV7(),
          orderId: orderA,
          ticketTypeId: typeAGeneral,
          ticketReleaseId: releaseA,
          quantity: 1,
          unitPriceCents: 0n,
          lineSubtotalCents: 0n,
          lineFeeCents: 0n,
        });
      }),
      "42501",
    );

    // Comprador SÍ puede insertar order_items en SU propia orden en estado 'pending'
    const pendingOrderId = generateUuidV7();
    await withRlsContext(db, { userId: buyerUser }, async (tx) => {
      await tx.insert(schema.orders).values({
        id: pendingOrderId,
        orderCode: "EVN-PEND-0001",
        eventId: eventAPublished,
        organizationId: orgA,
        buyerUserId: buyerUser,
        buyerName: "Sofía Mendoza",
        buyerEmail: "sofia@eventos.now",
        status: "pending",
        gateway: "stripe_connect",
        paymentMethod: "spei",
        ticketSubtotalCents: 100_000n,
        discountCents: 0n,
        platformFeeCents: 5_500n,
        platformVatCents: 880n,
        gatewayFeeCents: 0n,
        gatewayVatCents: 0n,
        buyerTotalCents: 106_380n,
        organizerNetCents: 100_000n,
        analyticsEventId: generateUuidV7(),
      });
      await tx.insert(schema.orderItems).values({
        id: generateUuidV7(),
        orderId: pendingOrderId,
        ticketTypeId: typeAGeneral,
        ticketReleaseId: releaseA,
        quantity: 1,
        unitPriceCents: 100_000n,
        lineSubtotalCents: 100_000n,
        lineFeeCents: 5_500n,
      });
    });

    // P2: gateSupA puede LEER seat_locks de orgA, pero NO borrarlos ni modificarlos
    await withRlsContext(db, { userId: gateSupA, orgId: orgA }, async (tx) => {
      const locks = await tx.select({ id: schema.seatLocks.id }).from(schema.seatLocks);
      expect(locks.length).toBeGreaterThanOrEqual(1);
      const deleted = await tx
        .delete(schema.seatLocks)
        .returning({ id: schema.seatLocks.id });
      expect(deleted).toHaveLength(0);
    });
  });

  it("8. AUD3-01: blocks cross-tenant/cross-event write injection via RLS WITH CHECK (42501) AND composite FKs (23503)", async () => {
    const seatMapB = generateUuidV7();
    await db.insert(schema.seatMaps).values({
      id: seatMapB,
      organizationId: orgB,
      venueId: venueB,
      name: "Layout Beta Privado",
      canvasWidth: 1000,
      canvasHeight: 700,
    });

    const kp = await generateEventSigningKeyPair();
    const startsAt = new Date("2027-05-01T03:00:00.000Z");
    const endsAt = new Date("2027-05-01T09:00:00.000Z");

    // -------------------------------------------------------------------------
    // A. Capa RLS WITH CHECK (app_runtime_role como ownerA en orgA -> SQLSTATE 42501)
    // -------------------------------------------------------------------------
    // 1. events con venueId de orgB
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.events).values({
          id: generateUuidV7(),
          organizationId: orgA,
          venueId: venueB,
          slug: "cross-tenant-venue-evt",
          title: "Cross Tenant Venue",
          categorySlug: "musica",
          citySlug: "cdmx",
          startsAt,
          endsAt,
          qrPublicKeyB64: kp.publicKeySpkiB64Url,
          qrPrivateKeyEnc: kp.privateKeyPkcs8Bytes,
        });
      }),
      "42501",
    );

    // 2. events con seatMapId de orgB
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.events).values({
          id: generateUuidV7(),
          organizationId: orgA,
          venueId: venueA,
          seatMapId: seatMapB,
          slug: "cross-tenant-seatmap-evt",
          title: "Cross Tenant SeatMap",
          categorySlug: "musica",
          citySlug: "cdmx",
          startsAt,
          endsAt,
          qrPublicKeyB64: kp.publicKeySpkiB64Url,
          qrPrivateKeyEnc: kp.privateKeyPkcs8Bytes,
        });
      }),
      "42501",
    );

    // 3. seat_maps con venueId de orgB
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.seatMaps).values({
          id: generateUuidV7(),
          organizationId: orgA,
          venueId: venueB,
          name: "Cross Tenant Map",
          canvasWidth: 800,
          canvasHeight: 600,
        });
      }),
      "42501",
    );

    // 4. ticket_types con eventId de orgB
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.ticketTypes).values({
          id: generateUuidV7(),
          organizationId: orgA,
          eventId: eventBPublished,
          kind: "general",
          name: "Injected Type",
        });
      }),
      "42501",
    );

    // 5. ticket_releases con ticketTypeId de orgB (mismo eventA) y con eventId de orgB
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.ticketReleases).values({
          id: generateUuidV7(),
          organizationId: orgA,
          eventId: eventAPublished,
          ticketTypeId: typeBGeneral,
          name: "Injected Release Type",
          priceCents: 10_000n,
          capacity: 10,
        });
      }),
      "42501",
    );
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.ticketReleases).values({
          id: generateUuidV7(),
          organizationId: orgA,
          eventId: eventBPublished,
          ticketTypeId: typeAGeneral,
          name: "Injected Release Event",
          priceCents: 10_000n,
          capacity: 10,
        });
      }),
      "42501",
    );

    // 6. rp_links, promo_codes y staff_access_codes con eventId de orgB
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.rpLinks).values({
          id: generateUuidV7(),
          organizationId: orgA,
          eventId: eventBPublished,
          code: "inject_rp_b",
          displayName: "Injected RP",
        });
      }),
      "42501",
    );
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.promoCodes).values({
          id: generateUuidV7(),
          organizationId: orgA,
          eventId: eventBPublished,
          code: "INJECTB",
          discountType: "percent_bps",
          discountValue: 500n,
        });
      }),
      "42501",
    );
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.staffAccessCodes).values({
          id: generateUuidV7(),
          organizationId: orgA,
          eventId: eventBPublished,
          codeHash: "hash_inject_b",
          label: "Injected Door",
          scope: "door_only",
          validFrom: startsAt,
          validUntil: endsAt,
          createdBy: ownerA,
        });
      }),
      "42501",
    );

    // 7. orders (org branch) con eventId de orgB
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.orders).values({
          id: generateUuidV7(),
          orderCode: "EVN-INJ-ORD1",
          eventId: eventBPublished,
          organizationId: orgA,
          buyerUserId: buyerUser,
          buyerName: "Injected Buyer",
          buyerEmail: "sofia@eventos.now",
          status: "pending",
          gateway: "box_office",
          paymentMethod: "cash",
          ticketSubtotalCents: 10_000n,
          discountCents: 0n,
          platformFeeCents: 0n,
          platformVatCents: 0n,
          gatewayFeeCents: 0n,
          gatewayVatCents: 0n,
          buyerTotalCents: 10_000n,
          organizerNetCents: 10_000n,
          analyticsEventId: generateUuidV7(),
        });
      }),
      "42501",
    );

    // 8. tickets con eventId de orgB
    const signedInject = await signTicketQr({
      ticketId: generateUuidV7(),
      eventId: eventBPublished,
      keyVersion: 1,
      privateKey: kp.privateKey,
    });
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.tickets).values({
          id: generateUuidV7(),
          orderId: orderA,
          orderItemId: orderItemA,
          eventId: eventBPublished,
          organizationId: orgA,
          ticketTypeId: typeAGeneral,
          ownerUserId: buyerUser,
          serialCode: "EVN-INJ-TKT1",
          holderName: "Injected Holder",
          qrKeyVersion: 1,
          qrNonce: signedInject.nonceBytes,
          qrSignature: signedInject.signatureBytes,
        });
      }),
      "42501",
    );

    // 9. payout_records con orderId de orgB
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.payoutRecords).values({
          id: generateUuidV7(),
          orderId: orderB,
          organizationId: orgA,
          provider: "stripe_connect",
          grossCents: 53_480n,
          platformFeeCents: 3_000n,
          taxVatCents: 480n,
          netOrganizerCents: 50_000n,
          status: "settled_direct",
        });
      }),
      "42501",
    );

    // 10. cashless_wallets con eventId de orgB y ticketId de orgB
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.cashlessWallets).values({
          id: generateUuidV7(),
          ticketId: ticketB,
          eventId: eventBPublished,
          organizationId: orgA,
          cachedBalanceCents: 0n,
        });
      }),
      "42501",
    );

    // 11. cashless_ledger_entries con walletId de orgA pero eventId de orgB
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.cashlessLedgerEntries).values({
          id: generateUuidV7(),
          walletId: walletA,
          eventId: eventBPublished,
          entryType: "topup_box",
          amountCents: 1_000n,
          idempotencyKey: "cross-event-ledger-rls",
        });
      }),
      "42501",
    );

    // -------------------------------------------------------------------------
    // B. Capa física FKs compuestas (incluso sin RLS -> SQLSTATE 23503)
    // -------------------------------------------------------------------------
    await expectPgErrorCode(
      db.insert(schema.seatMaps).values({
        id: generateUuidV7(),
        organizationId: orgA,
        venueId: venueB,
        name: "FK Broken SeatMap",
        canvasWidth: 800,
        canvasHeight: 600,
      }),
      "23503",
    );
    await expectPgErrorCode(
      db.insert(schema.events).values({
        id: generateUuidV7(),
        organizationId: orgA,
        venueId: venueB,
        slug: "fk-broken-venue-evt",
        title: "FK Broken Venue",
        categorySlug: "musica",
        citySlug: "cdmx",
        startsAt,
        endsAt,
        qrPublicKeyB64: kp.publicKeySpkiB64Url,
        qrPrivateKeyEnc: kp.privateKeyPkcs8Bytes,
      }),
      "23503",
    );
    await expectPgErrorCode(
      db.insert(schema.events).values({
        id: generateUuidV7(),
        organizationId: orgA,
        venueId: venueA,
        seatMapId: seatMapB,
        slug: "fk-broken-seatmap-evt",
        title: "FK Broken SeatMap",
        categorySlug: "musica",
        citySlug: "cdmx",
        startsAt,
        endsAt,
        qrPublicKeyB64: kp.publicKeySpkiB64Url,
        qrPrivateKeyEnc: kp.privateKeyPkcs8Bytes,
      }),
      "23503",
    );
    await expectPgErrorCode(
      db.insert(schema.ticketTypes).values({
        id: generateUuidV7(),
        organizationId: orgA,
        eventId: eventBPublished,
        kind: "general",
        name: "FK Broken Type",
      }),
      "23503",
    );
    await expectPgErrorCode(
      db.insert(schema.ticketReleases).values({
        id: generateUuidV7(),
        organizationId: orgA,
        eventId: eventAPublished,
        ticketTypeId: typeBGeneral,
        name: "FK Broken Release",
        priceCents: 10_000n,
        capacity: 10,
      }),
      "23503",
    );
    await expectPgErrorCode(
      db.insert(schema.promoCodes).values({
        id: generateUuidV7(),
        organizationId: orgA,
        eventId: eventBPublished,
        code: "FKBROKEN",
        discountType: "percent_bps",
        discountValue: 500n,
      }),
      "23503",
    );
    await expectPgErrorCode(
      db.insert(schema.orders).values({
        id: generateUuidV7(),
        orderCode: "EVN-FK-BROKEN",
        eventId: eventBPublished,
        organizationId: orgA,
        buyerUserId: buyerUser,
        buyerName: "FK Broken Order",
        buyerEmail: "sofia@eventos.now",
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
      }),
      "23503",
    );
    await expectPgErrorCode(
      db.insert(schema.payoutRecords).values({
        id: generateUuidV7(),
        orderId: orderB,
        organizationId: orgA,
        provider: "stripe_connect",
        grossCents: 53_480n,
        platformFeeCents: 3_000n,
        taxVatCents: 480n,
        netOrganizerCents: 50_000n,
        status: "settled_direct",
      }),
      "23503",
    );
    const ticketBWithoutWallet = generateUuidV7();
    const signedB2 = await signTicketQr({
      ticketId: ticketBWithoutWallet,
      eventId: eventBPublished,
      keyVersion: 1,
      privateKey: kp.privateKey,
    });
    await db.insert(schema.tickets).values({
      id: ticketBWithoutWallet,
      orderId: orderB,
      orderItemId: orderItemB,
      eventId: eventBPublished,
      organizationId: orgB,
      ticketTypeId: typeBGeneral,
      ownerUserId: ownerB,
      serialCode: "EVN-TKT-B2",
      holderName: "Owner Org B 2",
      qrKeyVersion: 1,
      qrNonce: signedB2.nonceBytes,
      qrSignature: signedB2.signatureBytes,
    });
    await expectPgErrorCode(
      db.insert(schema.cashlessWallets).values({
        id: generateUuidV7(),
        ticketId: ticketBWithoutWallet,
        eventId: eventAPublished,
        organizationId: orgA,
        cachedBalanceCents: 0n,
      }),
      "23503",
    );
    await expectPgErrorCode(
      db.insert(schema.cashlessLedgerEntries).values({
        id: generateUuidV7(),
        walletId: walletA,
        eventId: eventBPublished,
        entryType: "topup_online",
        amountCents: 5_000n,
        idempotencyKey: "fk-broken-ledger",
      }),
      "23503",
    );

    // Verificar MATCH SIMPLE (seat_map_id NULL permitido) + ON DELETE SET NULL (seat_map_id) PG15+
    const tempMapId = generateUuidV7();
    const tempEventId = generateUuidV7();
    await db.insert(schema.seatMaps).values({
      id: tempMapId,
      organizationId: orgA,
      venueId: venueA,
      name: "Mapa Temporal Deletable",
      canvasWidth: 640,
      canvasHeight: 480,
    });
    await db.insert(schema.events).values({
      id: tempEventId,
      organizationId: orgA,
      venueId: venueA,
      seatMapId: tempMapId,
      slug: "temp-set-null-seatmap",
      title: "Temp Set Null SeatMap",
      categorySlug: "musica",
      citySlug: "cdmx",
      startsAt,
      endsAt,
      qrPublicKeyB64: kp.publicKeySpkiB64Url,
      qrPrivateKeyEnc: kp.privateKeyPkcs8Bytes,
    });
    await db.delete(schema.seatMaps).where(eq(schema.seatMaps.id, tempMapId));
    const [afterDelete] = await db
      .select({ seatMapId: schema.events.seatMapId, organizationId: schema.events.organizationId })
      .from(schema.events)
      .where(eq(schema.events.id, tempEventId));
    expect(afterDelete?.seatMapId).toBeNull();
    expect(afterDelete?.organizationId).toBe(orgA);
  });

  it("9. AUD3-02: enforces column-level UPDATE/INSERT grants (blocks KYC/tier self-escalation, fee zeroing, QR key overwrite & resale cap bypass)", async () => {
    // 1. Direct INSERT into organizations as app_runtime_role DEBE fallar con 42501
    await expectPgErrorCode(
      withRlsContext(db, { userId: buyerUser }, async (tx) => {
        await tx.insert(schema.organizations).values({
          id: generateUuidV7(),
          slug: "rogue-tier3-org",
          displayName: "Rogue Tier 3",
          trustTier: "tier_3",
          kycStatus: "verified",
          openSalesLimitCents: 999_999_999n,
        });
      }),
      "42501",
    );

    // Bootstrap oficial vía SECURITY DEFINER fuerza defaults tier_1 / kyc_status='none' / open_sales_limit_cents=0
    const safeOrgId = generateUuidV7();
    await withRlsContext(db, { userId: buyerUser }, async (tx) => {
      await tx.execute(
        sql`SELECT app_private.create_organization_with_owner(${safeOrgId}::uuid, 'safe-bootstrap-org', 'Safe Bootstrap Org', ${generateUuidV7()}::uuid)`,
      );
      const [created] = await tx
        .select({
          trustTier: schema.organizations.trustTier,
          kycStatus: schema.organizations.kycStatus,
          openSalesLimitCents: schema.organizations.openSalesLimitCents,
        })
        .from(schema.organizations)
        .where(eq(schema.organizations.id, safeOrgId));
      expect(created).toEqual({
        trustTier: "tier_1",
        kycStatus: "none",
        openSalesLimitCents: 0n,
      });
    });

    // 2. organizations: ownerA NO puede auto-escalar trust_tier, kyc_status, kyc_provider_ref, open_sales_limit_cents ni created_at (42501)
    for (const forbiddenPatch of [
      { trustTier: "tier_3" },
      { kycStatus: "verified" },
      { kycProviderRef: "forged_kyc_ref" },
      { openSalesLimitCents: 999_999_999n },
      { createdAt: new Date("2020-01-01T00:00:00.000Z") },
    ]) {
      await expectPgErrorCode(
        withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
          await tx
            .update(schema.organizations)
            .set(forbiddenPatch)
            .where(eq(schema.organizations.id, orgA));
        }),
        "42501",
      );
    }
    // Columnas seguras de organizations SÍ se pueden editar
    await withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
      const updated = await tx
        .update(schema.organizations)
        .set({ bio: "Productora verificada CDMX" })
        .where(eq(schema.organizations.id, orgA))
        .returning({ bio: schema.organizations.bio });
      expect(updated[0]?.bio).toBe("Productora verificada CDMX");
    });

    // 3. events: ownerA NO puede poner a cero platform_* fees ni sobrescribir llaves QR / organization_id / created_at (42501)
    const rogueKp = await generateEventSigningKeyPair();
    for (const forbiddenEventPatch of [
      { platformTicketBps: 0 },
      { platformTicketFixedCents: 0n },
      { platformTableBps: 0 },
      { platformTableFixedCents: 0n },
      { qrPrivateKeyEnc: rogueKp.privateKeyPkcs8Bytes },
      { qrPublicKeyB64: rogueKp.publicKeySpkiB64Url },
      { qrKeyVersion: 99 },
      { trendingScore: 99999 },
      { organizationId: orgB },
      { createdAt: new Date("2020-01-01T00:00:00.000Z") },
    ]) {
      await expectPgErrorCode(
        withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
          await tx
            .update(schema.events)
            .set(forbiddenEventPatch)
            .where(eq(schema.events.id, eventADraft));
        }),
        "42501",
      );
    }
    // Tampoco puede forjar platform_ticket_bps = 0 al crear un evento nuevo
    const startsAt = new Date("2027-06-01T03:00:00.000Z");
    const endsAt = new Date("2027-06-01T09:00:00.000Z");
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
        await tx.insert(schema.events).values({
          id: generateUuidV7(),
          organizationId: orgA,
          venueId: venueA,
          slug: "zero-fee-forged-evt",
          title: "Zero Fee Forged",
          categorySlug: "musica",
          citySlug: "cdmx",
          startsAt,
          endsAt,
          platformTicketBps: 0,
          qrPublicKeyB64: rogueKp.publicKeySpkiB64Url,
          qrPrivateKeyEnc: rogueKp.privateKeyPkcs8Bytes,
        });
      }),
      "42501",
    );
    // Creación y edición legítima de eventos SÍ funcionan con defaults canónicos de comisión
    const legitEventId = generateUuidV7();
    await withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
      await tx.insert(schema.events).values({
        id: legitEventId,
        organizationId: orgA,
        venueId: venueA,
        slug: "legit-runtime-evt",
        title: "Legit Runtime Event",
        categorySlug: "musica",
        citySlug: "cdmx",
        startsAt,
        endsAt,
        qrPublicKeyB64: rogueKp.publicKeySpkiB64Url,
        qrPrivateKeyEnc: rogueKp.privateKeyPkcs8Bytes,
      });
      const updated = await tx
        .update(schema.events)
        .set({ title: "Legit Runtime Event v2" })
        .where(eq(schema.events.id, legitEventId))
        .returning({
          title: schema.events.title,
          platformTicketBps: schema.events.platformTicketBps,
          platformTicketFixedCents: schema.events.platformTicketFixedCents,
        });
      expect(updated[0]).toEqual({
        title: "Legit Runtime Event v2",
        platformTicketBps: 500,
        platformTicketFixedCents: 500n,
      });
    });

    // 4. users: buyerUser NO puede auto-verificar email_verified / phone_verified ni alterar is_shadow_guest / created_at (42501)
    for (const forbiddenUserPatch of [
      { emailVerified: false },
      { phoneVerified: true },
      { isShadowGuest: true },
      { createdAt: new Date("2020-01-01T00:00:00.000Z") },
    ]) {
      await expectPgErrorCode(
        withRlsContext(db, { userId: buyerUser }, async (tx) => {
          await tx
            .update(schema.users)
            .set(forbiddenUserPatch)
            .where(eq(schema.users.id, buyerUser));
        }),
        "42501",
      );
    }
    // Edición de perfil seguro (full_name / locale) SÍ funciona
    await withRlsContext(db, { userId: buyerUser }, async (tx) => {
      const updated = await tx
        .update(schema.users)
        .set({ fullName: "Sofía Mendoza R." })
        .where(eq(schema.users.id, buyerUser))
        .returning({ fullName: schema.users.fullName });
      expect(updated[0]?.fullName).toBe("Sofía Mendoza R.");
    });

    // 5. resale_listings: vendedor NO puede subir max_allowed_cents ni tocar face_value_cents/buyer_order_id/seller_user_id/event_id/ticket_id (42501)
    const [existingListing] = await db
      .select({ id: schema.resaleListings.id })
      .from(schema.resaleListings)
      .where(eq(schema.resaleListings.ticketId, ticketA));
    if (!existingListing) {
      throw new Error("Expected existing resale listing for ticketA");
    }
    const listingId = existingListing.id;

    for (const forbiddenResalePatch of [
      { maxAllowedCents: 500_000n },
      { faceValueCents: 500_000n },
      { buyerOrderId: orderA },
      { sellerUserId: ownerA },
      { eventId: eventBPublished },
      { ticketId: ticketB },
      { createdAt: new Date("2020-01-01T00:00:00.000Z") },
    ]) {
      await expectPgErrorCode(
        withRlsContext(db, { userId: buyerUser }, async (tx) => {
          await tx
            .update(schema.resaleListings)
            .set(forbiddenResalePatch)
            .where(eq(schema.resaleListings.id, listingId));
        }),
        "42501",
      );
    }
    // Ajustar asking_price_cents dentro del tope SÍ funciona; exceder el tope falla con 23514
    await withRlsContext(db, { userId: buyerUser }, async (tx) => {
      const updated = await tx
        .update(schema.resaleListings)
        .set({ askingPriceCents: 108_000n })
        .where(eq(schema.resaleListings.id, listingId))
        .returning({ askingPriceCents: schema.resaleListings.askingPriceCents });
      expect(updated[0]?.askingPriceCents).toBe(108_000n);
    });
    await expectPgErrorCode(
      withRlsContext(db, { userId: buyerUser }, async (tx) => {
        await tx
          .update(schema.resaleListings)
          .set({ askingPriceCents: 120_000n })
          .where(eq(schema.resaleListings.id, listingId));
      }),
      "23514",
    );

    // RE-AUD-03: vendedor NO puede falsificar status='sold' en UPDATE, ni inflar face_value_cents en INSERT,
    // ni listar un ticket_type con allow_resale=false (42501)
    await expectPgErrorCode(
      withRlsContext(db, { userId: buyerUser }, async (tx) => {
        await tx
          .update(schema.resaleListings)
          .set({ status: "sold" })
          .where(eq(schema.resaleListings.id, listingId));
      }),
      "42501",
    );
    await expectPgErrorCode(
      withRlsContext(db, { userId: buyerUser }, async (tx) => {
        await tx.insert(schema.resaleListings).values({
          id: generateUuidV7(),
          ticketId: ticketA,
          eventId: eventAPublished,
          sellerUserId: buyerUser,
          faceValueCents: 10_000_000n,
          askingPriceCents: 11_000_000n,
          maxAllowedCents: 11_000_000n,
        });
      }),
      "42501",
    );
    await expectPgErrorCode(
      withRlsContext(db, { userId: ownerB }, async (tx) => {
        await tx.insert(schema.resaleListings).values({
          id: generateUuidV7(),
          ticketId: ticketB,
          eventId: eventBPublished,
          sellerUserId: ownerB,
          faceValueCents: 50_000n,
          askingPriceCents: 50_000n,
          maxAllowedCents: 55_000n,
        });
      }),
      "42501",
    );
  });

  it("10. AUD3-03: blocks forged status='paid' buyer orders & forged status='notified'/token unauthenticated waitlist inserts (42501)", async () => {
    const baseBuyerOrder = {
      eventId: eventAPublished,
      organizationId: orgA,
      buyerUserId: buyerUser,
      buyerName: "Sofía Mendoza",
      buyerEmail: "sofia@eventos.now",
      gateway: "stripe_connect",
      paymentMethod: "spei",
      ticketSubtotalCents: 100_000n,
      discountCents: 0n,
      platformFeeCents: 5_500n,
      platformVatCents: 880n,
      gatewayFeeCents: 0n,
      gatewayVatCents: 0n,
      buyerTotalCents: 106_380n,
      organizerNetCents: 100_000n,
    };

    // 1. Comprador NO puede insertar orden directamente con status = 'paid' (42501)
    await expectPgErrorCode(
      withRlsContext(db, { userId: buyerUser }, async (tx) => {
        await tx.insert(schema.orders).values({
          ...baseBuyerOrder,
          id: generateUuidV7(),
          orderCode: "EVN-FORGED-PAID",
          status: "paid",
          analyticsEventId: generateUuidV7(),
        });
      }),
      "42501",
    );

    // 2. Comprador NO puede insertar orden 'pending' con paid_at falsificado (42501)
    await expectPgErrorCode(
      withRlsContext(db, { userId: buyerUser }, async (tx) => {
        await tx.insert(schema.orders).values({
          ...baseBuyerOrder,
          id: generateUuidV7(),
          orderCode: "EVN-FORGED-PAIDAT",
          status: "pending",
          paidAt: new Date(),
          analyticsEventId: generateUuidV7(),
        });
      }),
      "42501",
    );

    // 3. Comprador NO puede insertar orden sobre evento en estado 'draft' (42501)
    await expectPgErrorCode(
      withRlsContext(db, { userId: buyerUser }, async (tx) => {
        await tx.insert(schema.orders).values({
          ...baseBuyerOrder,
          id: generateUuidV7(),
          orderCode: "EVN-FORGED-DRAFT",
          eventId: eventADraft,
          status: "pending",
          analyticsEventId: generateUuidV7(),
        });
      }),
      "42501",
    );

    // 4. Comprador NO puede insertar orden con organizationId desalineado del evento (42501)
    await expectPgErrorCode(
      withRlsContext(db, { userId: buyerUser }, async (tx) => {
        await tx.insert(schema.orders).values({
          ...baseBuyerOrder,
          id: generateUuidV7(),
          orderCode: "EVN-FORGED-ORG",
          organizationId: orgB,
          status: "pending",
          analyticsEventId: generateUuidV7(),
        });
      }),
      "42501",
    );

    // Comprador SÍ puede crear orden legítima en estado 'awaiting_spei' sobre evento publicado
    const legitSpeiOrderId = generateUuidV7();
    await withRlsContext(db, { userId: buyerUser }, async (tx) => {
      await tx.insert(schema.orders).values({
        ...baseBuyerOrder,
        id: legitSpeiOrderId,
        orderCode: "EVN-SPEI-LEGIT",
        status: "awaiting_spei",
        analyticsEventId: generateUuidV7(),
      });
    });

    // Comprador NO puede inyectar order_items de otro evento/org (releaseB) en su orden pendiente de eventA (42501)
    await expectPgErrorCode(
      withRlsContext(db, { userId: buyerUser }, async (tx) => {
        await tx.insert(schema.orderItems).values({
          id: generateUuidV7(),
          orderId: legitSpeiOrderId,
          ticketTypeId: typeBGeneral,
          ticketReleaseId: releaseB,
          quantity: 1,
          unitPriceCents: 50_000n,
          lineSubtotalCents: 50_000n,
          lineFeeCents: 3_000n,
        });
      }),
      "42501",
    );

    // 5. Storefront anónimo NO puede forjar waitlist_entries con status='notified', claim_token_hash, notified_at o expires_at (42501)
    await expectPgErrorCode(
      withRlsContext(db, {}, async (tx) => {
        await tx.insert(schema.waitlistEntries).values({
          id: generateUuidV7(),
          eventId: eventAPublished,
          email: "forged-notified@eventos.now",
          status: "notified",
        });
      }),
      "42501",
    );
    await expectPgErrorCode(
      withRlsContext(db, {}, async (tx) => {
        await tx.insert(schema.waitlistEntries).values({
          id: generateUuidV7(),
          eventId: eventAPublished,
          email: "forged-token@eventos.now",
          status: "waiting",
          claimTokenHash: "forged_claim_token_hash",
        });
      }),
      "42501",
    );
    await expectPgErrorCode(
      withRlsContext(db, {}, async (tx) => {
        await tx.insert(schema.waitlistEntries).values({
          id: generateUuidV7(),
          eventId: eventAPublished,
          email: "forged-notified-at@eventos.now",
          status: "waiting",
          notifiedAt: new Date(),
        });
      }),
      "42501",
    );
    await expectPgErrorCode(
      withRlsContext(db, {}, async (tx) => {
        await tx.insert(schema.waitlistEntries).values({
          id: generateUuidV7(),
          eventId: eventAPublished,
          email: "forged-expires-at@eventos.now",
          status: "waiting",
          expiresAt: new Date(Date.now() + 600_000),
        });
      }),
      "42501",
    );
    await expectPgErrorCode(
      withRlsContext(db, {}, async (tx) => {
        await tx.insert(schema.waitlistEntries).values({
          id: generateUuidV7(),
          eventId: eventAPublished,
          ticketTypeId: typeBGeneral,
          email: "forged-cross-event-type@eventos.now",
          status: "waiting",
        });
      }),
      "42501",
    );

    // Registro anónimo legítimo en waitlist (status='waiting', campos de notificación NULL) SÍ funciona
    await withRlsContext(db, {}, async (tx) => {
      await tx.insert(schema.waitlistEntries).values({
        id: generateUuidV7(),
        eventId: eventAPublished,
        ticketTypeId: typeAGeneral,
        email: "fan-legit-waitlist@eventos.now",
        desiredQty: 2,
      });
    });
  });

  it("11. enforces Box Office PG17 RLS: finance revokes both order and tickets atomically, cross-org fails closed", async () => {
    const boOrderId = generateUuidV7();
    const boItemId = generateUuidV7();
    const boTicketId = generateUuidV7();
    const walkupUserId = generateUuidV7();
    const kpBo = await generateEventSigningKeyPair();
    const signedBo = await signTicketQr({
      ticketId: boTicketId,
      eventId: eventAPublished,
      keyVersion: 1,
      privateKey: kpBo.privateKey,
    });

    await db.insert(schema.users).values({
      id: walkupUserId,
      email: `walkup-${boOrderId}@boxoffice.invalid`,
      emailVerified: false,
      fullName: "Walkup Buyer",
      isShadowGuest: true,
    });

    // Owner emite orden de taquilla en PG17 bajo RLS
    await createPaidBoxOfficeOrderPg(
      db,
      { userId: ownerA, orgId: orgA },
      {
        orderId: boOrderId,
        orderCode: `BO-2026-${boOrderId.slice(-6).toUpperCase()}`,
        eventId: eventAPublished,
        walkupBuyerUserId: walkupUserId,
        buyerName: "Walkup Buyer",
        buyerEmail: `walkup-${boOrderId}@boxoffice.invalid`,
        paymentMethod: "cash",
        totalCents: 95_000n,
        analyticsEventId: generateUuidV7(),
        issuedAt: new Date(),
        items: [
          {
            id: boItemId,
            ticketTypeId: typeAGeneral,
            ticketReleaseId: releaseA,
            quantity: 1,
            unitPriceCents: 95_000n,
            lineSubtotalCents: 95_000n,
          },
        ],
        tickets: [
          {
            id: boTicketId,
            orderItemId: boItemId,
            ticketTypeId: typeAGeneral,
            serialCode: `BO-SER-${boTicketId.slice(-6).toUpperCase()}`,
            holderName: "Walkup Buyer",
            qrKeyVersion: 1,
            qrNonce: signedBo.nonceBytes,
            qrSignature: signedBo.signatureBytes,
          },
        ],
      },
    );

    // Cross-org (`ownerB`) NO puede anular orden de `orgA` (fail-closed)
    await expect(
      voidBoxOfficeOrderPg(
        db,
        { userId: ownerB, orgId: orgA },
        { orderId: boOrderId, voidedAt: new Date() },
      ),
    ).rejects.toThrow("BOX_OFFICE_VOID_ORDER_NOT_UPDATED");

    // Rol `financeA` en `orgA` SÍ revoca atómicamente orden -> 'refunded' Y ticket -> 'revoked' (NEW-HIGH-1)
    const voided = await voidBoxOfficeOrderPg(
      db,
      { userId: financeA, orgId: orgA },
      { orderId: boOrderId, voidedAt: new Date() },
    );
    expect(voided.orderUpdated).toBe(true);
    expect(voided.revokedTicketsCount).toBe(1);

    await withRlsContext(db, { userId: ownerA, orgId: orgA }, async (tx) => {
      const [ord] = await tx
        .select({ status: schema.orders.status })
        .from(schema.orders)
        .where(eq(schema.orders.id, boOrderId));
      const [tkt] = await tx
        .select({ status: schema.tickets.status })
        .from(schema.tickets)
        .where(eq(schema.tickets.id, boTicketId));
      expect(ord?.status).toBe("refunded");
      expect(tkt?.status).toBe("revoked");
    });
  });
});
