import { desc, eq, sql } from "drizzle-orm";
import { withRlsContext, type AnyEventosPgDb } from "../client";
import { checkinLogs, orderItems, orders, tickets } from "../schema/commerce";
import { events, ticketTypes, waitlistEntries } from "../schema/events";
import { extractExecuteRows, readBooleanField } from "./row-utils";

export interface CreatePgPendingOrderInput {
  readonly id: string;
  readonly orderCode: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly buyerUserId: string;
  readonly buyerName: string;
  readonly buyerEmail: string;
  readonly buyerPhoneE164?: string | null;
  readonly holdToken?: string | null;
  readonly status: "pending" | "awaiting_spei";
  readonly gateway: "stripe_connect" | "mercadopago" | "free" | "box_office";
  readonly paymentMethod?: "card" | "apple_pay" | "google_pay" | "spei" | "mp_wallet" | "oxxo" | "cash" | "free" | null;
  readonly gatewayIntentId?: string | null;
  readonly ticketSubtotalCents: bigint;
  readonly discountCents: bigint;
  readonly platformFeeCents: bigint;
  readonly platformVatCents: bigint;
  readonly gatewayFeeCents: bigint;
  readonly gatewayVatCents: bigint;
  readonly buyerTotalCents: bigint;
  readonly organizerNetCents: bigint;
  readonly rpLinkId?: string | null;
  readonly promoCodeId?: string | null;
  readonly analyticsEventId: string;
  readonly expiresAt?: Date | null;
  readonly items: readonly {
    readonly id: string;
    readonly ticketTypeId: string;
    readonly ticketReleaseId: string;
    readonly inventoryUnitId?: string | null;
    readonly quantity: number;
    readonly unitPriceCents: bigint;
    readonly lineSubtotalCents: bigint;
    readonly lineFeeCents: bigint;
  }[];
}

export async function createPendingOrderWithItemsPg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId?: string | null },
  input: CreatePgPendingOrderInput,
): Promise<{ readonly orderId: string; readonly orderCode: string }> {
  return withRlsContext(writeDb, ctx, async (tx) => {
    await tx.insert(orders).values({
      id: input.id,
      orderCode: input.orderCode,
      eventId: input.eventId,
      organizationId: input.organizationId,
      buyerUserId: input.buyerUserId,
      buyerName: input.buyerName,
      buyerEmail: input.buyerEmail.toLowerCase(),
      buyerPhoneE164: input.buyerPhoneE164 ?? null,
      holdToken: input.holdToken ?? null,
      status: input.status,
      gateway: input.gateway,
      paymentMethod: input.paymentMethod ?? null,
      gatewayIntentId: input.gatewayIntentId ?? null,
      ticketSubtotalCents: input.ticketSubtotalCents,
      discountCents: input.discountCents,
      platformFeeCents: input.platformFeeCents,
      platformVatCents: input.platformVatCents,
      gatewayFeeCents: input.gatewayFeeCents,
      gatewayVatCents: input.gatewayVatCents,
      buyerTotalCents: input.buyerTotalCents,
      organizerNetCents: input.organizerNetCents,
      rpLinkId: input.rpLinkId ?? null,
      promoCodeId: input.promoCodeId ?? null,
      analyticsEventId: input.analyticsEventId,
      expiresAt: input.expiresAt ?? null,
    });

    for (const item of input.items) {
      await tx.insert(orderItems).values({
        id: item.id,
        orderId: input.id,
        ticketTypeId: item.ticketTypeId,
        ticketReleaseId: item.ticketReleaseId,
        inventoryUnitId: item.inventoryUnitId ?? null,
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
        lineSubtotalCents: item.lineSubtotalCents,
        lineFeeCents: item.lineFeeCents,
      });
    }

    return { orderId: input.id, orderCode: input.orderCode };
  });
}

export async function claimWebhookEventPg(
  writeDb: AnyEventosPgDb,
  input: {
    readonly id: string;
    readonly provider: "stripe" | "mercadopago" | "whatsapp";
    readonly externalEventId: string;
    readonly eventType: string;
  },
): Promise<boolean> {
  return withRlsContext(writeDb, {}, async (tx) => {
    const raw = await tx.execute(sql`
      SELECT app_private.claim_webhook_event(
        ${input.id}::uuid,
        ${input.provider},
        ${input.externalEventId},
        ${input.eventType}
      ) AS claimed
    `);
    const row = extractExecuteRows(raw)[0];
    return row ? readBooleanField(row, "claimed") : false;
  });
}

export async function settleOrderFromWebhookPg(
  writeDb: AnyEventosPgDb,
  input: {
    readonly orderId: string;
    readonly provider: "stripe" | "mercadopago";
    readonly externalEventId: string;
    readonly gatewayIntentId: string;
    readonly paidAtIso: string;
  },
): Promise<boolean> {
  return withRlsContext(writeDb, {}, async (tx) => {
    const raw = await tx.execute(sql`
      SELECT app_private.mark_order_paid_from_webhook(
        ${input.orderId}::uuid,
        ${input.provider},
        ${input.externalEventId},
        ${input.gatewayIntentId},
        ${input.paidAtIso}::timestamptz
      ) AS settled
    `);
    const row = extractExecuteRows(raw)[0];
    return row ? readBooleanField(row, "settled") : false;
  });
}

export async function claimAndSettleOrderWebhookPg(
  writeDb: AnyEventosPgDb,
  input: {
    readonly webhookId: string;
    readonly provider: "stripe" | "mercadopago";
    readonly externalEventId: string;
    readonly eventType: string;
    readonly orderId: string;
    readonly gatewayIntentId: string;
    readonly paidAtIso: string;
  },
): Promise<{ readonly newlyClaimed: boolean; readonly settled: boolean }> {
  return withRlsContext(writeDb, {}, async (tx) => {
    const raw = await tx.execute(sql`
      SELECT newly_claimed, settled
      FROM app_private.claim_and_settle_order_webhook(
        ${input.webhookId}::uuid,
        ${input.provider},
        ${input.externalEventId},
        ${input.eventType},
        ${input.orderId}::uuid,
        ${input.gatewayIntentId},
        ${input.paidAtIso}::timestamptz
      )
    `);
    const row = extractExecuteRows(raw)[0];
    if (!row) return { newlyClaimed: false, settled: false };
    return {
      newlyClaimed: readBooleanField(row, "newly_claimed"),
      settled: readBooleanField(row, "settled"),
    };
  });
}

export async function issueTicketsForOrderPg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId: string },
  ticketInputs: readonly {
    readonly id: string;
    readonly orderId: string;
    readonly orderItemId: string;
    readonly eventId: string;
    readonly ticketTypeId: string;
    readonly ownerUserId: string;
    readonly inventoryUnitId?: string | null;
    readonly serialCode: string;
    readonly holderName: string;
    readonly qrKeyVersion: number;
    readonly qrNonce: Uint8Array;
    readonly qrSignature: Uint8Array;
  }[],
): Promise<void> {
  await withRlsContext(writeDb, ctx, async (tx) => {
    for (const item of ticketInputs) {
      await tx.insert(tickets).values({
        id: item.id,
        orderId: item.orderId,
        orderItemId: item.orderItemId,
        eventId: item.eventId,
        organizationId: ctx.orgId,
        ticketTypeId: item.ticketTypeId,
        ownerUserId: item.ownerUserId,
        inventoryUnitId: item.inventoryUnitId ?? null,
        serialCode: item.serialCode,
        holderName: item.holderName,
        qrKeyVersion: item.qrKeyVersion,
        qrNonce: item.qrNonce,
        qrSignature: item.qrSignature,
      });
    }
  });
}

export async function listTicketsByOwnerPg(
  writeDb: AnyEventosPgDb,
  userId: string,
): Promise<
  readonly {
    readonly ticketId: string;
    readonly orderId: string;
    readonly eventId: string;
    readonly eventSlug: string;
    readonly eventTitle: string;
    readonly startsAtIso: string;
    readonly serialCode: string;
    readonly holderName: string;
    readonly tierName: string;
    readonly status: string;
    readonly qrKeyVersion: number;
    readonly createdAtIso: string;
  }[]
> {
  return withRlsContext(writeDb, { userId }, async (tx) => {
    const rows = await tx
      .select({
        ticketId: tickets.id,
        orderId: tickets.orderId,
        eventId: tickets.eventId,
        eventSlug: events.slug,
        eventTitle: events.title,
        startsAt: events.startsAt,
        serialCode: tickets.serialCode,
        holderName: tickets.holderName,
        tierName: ticketTypes.name,
        status: tickets.status,
        qrKeyVersion: tickets.qrKeyVersion,
        createdAt: tickets.createdAt,
      })
      .from(tickets)
      .innerJoin(events, eq(events.id, tickets.eventId))
      .innerJoin(ticketTypes, eq(ticketTypes.id, tickets.ticketTypeId))
      .where(eq(tickets.ownerUserId, userId))
      .orderBy(desc(tickets.createdAt));

    return rows.map((r) => ({
      ticketId: r.ticketId,
      orderId: r.orderId,
      eventId: r.eventId,
      eventSlug: r.eventSlug,
      eventTitle: r.eventTitle,
      startsAtIso: r.startsAt.toISOString(),
      serialCode: r.serialCode,
      holderName: r.holderName,
      tierName: r.tierName,
      status: r.status,
      qrKeyVersion: r.qrKeyVersion,
      createdAtIso: r.createdAt.toISOString(),
    }));
  });
}

export async function listOrdersByOrgPg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId: string },
  limit = 100,
): Promise<
  readonly {
    readonly id: string;
    readonly orderCode: string;
    readonly eventId: string;
    readonly buyerName: string;
    readonly buyerEmail: string;
    readonly status: string;
    readonly gateway: string;
    readonly paymentMethod: string | null;
    readonly buyerTotalCents: bigint;
    readonly organizerNetCents: bigint;
    readonly createdAtIso: string;
  }[]
> {
  const safeLimit = Math.min(Math.max(limit, 1), 250);
  return withRlsContext(writeDb, ctx, async (tx) => {
    const rows = await tx
      .select({
        id: orders.id,
        orderCode: orders.orderCode,
        eventId: orders.eventId,
        buyerName: orders.buyerName,
        buyerEmail: orders.buyerEmail,
        status: orders.status,
        gateway: orders.gateway,
        paymentMethod: orders.paymentMethod,
        buyerTotalCents: orders.buyerTotalCents,
        organizerNetCents: orders.organizerNetCents,
        createdAt: orders.createdAt,
      })
      .from(orders)
      .where(eq(orders.organizationId, ctx.orgId))
      .orderBy(desc(orders.createdAt))
      .limit(safeLimit);

    return rows.map((r) => ({
      id: r.id,
      orderCode: r.orderCode,
      eventId: r.eventId,
      buyerName: r.buyerName,
      buyerEmail: r.buyerEmail,
      status: r.status,
      gateway: r.gateway,
      paymentMethod: r.paymentMethod,
      buyerTotalCents: r.buyerTotalCents,
      organizerNetCents: r.organizerNetCents,
      createdAtIso: r.createdAt.toISOString(),
    }));
  });
}

export async function createWaitlistEntryPg(
  writeDb: AnyEventosPgDb,
  input: {
    readonly id: string;
    readonly eventId: string;
    readonly ticketTypeId?: string | null;
    readonly email: string;
    readonly phoneE164?: string | null;
    readonly desiredQty: number;
  },
): Promise<{ readonly id: string }> {
  return withRlsContext(writeDb, {}, async (tx) => {
    await tx.insert(waitlistEntries).values({
      id: input.id,
      eventId: input.eventId,
      ticketTypeId: input.ticketTypeId ?? null,
      email: input.email.toLowerCase(),
      phoneE164: input.phoneE164 ?? null,
      desiredQty: input.desiredQty,
      status: "waiting",
    });
    return { id: input.id };
  });
}

export async function recordCheckinLogPg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId: string },
  input: {
    readonly id: string;
    readonly ticketId: string;
    readonly eventId: string;
    readonly deviceId: string;
    readonly staffCodeId?: string | null;
    readonly result: "accepted" | "duplicate" | "revoked" | "invalid_sig" | "wrong_event";
    readonly scannedAtDevice: Date;
    readonly offlineMode: boolean;
  },
): Promise<void> {
  await withRlsContext(writeDb, ctx, async (tx) => {
    await tx.insert(checkinLogs).values({
      id: input.id,
      ticketId: input.ticketId,
      eventId: input.eventId,
      deviceId: input.deviceId,
      staffCodeId: input.staffCodeId ?? null,
      result: input.result,
      scannedAtDevice: input.scannedAtDevice,
      offlineMode: input.offlineMode,
    });
  });
}
