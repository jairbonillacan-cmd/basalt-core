import { and, desc, eq, sql } from "drizzle-orm";
import { withRlsContext, type AnyEventosPgDb } from "../client";
import { checkinLogs, orderItems, orders, tickets } from "../schema/commerce";
import { events, ticketTypes, waitlistEntries } from "../schema/events";
import {
  extractExecuteRows,
  readBigIntField,
  readBooleanField,
  readIntField,
  readIsoDateField,
  readNullableStringArrayField,
  readNullableStringField,
  readStringField,
} from "./row-utils";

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

export async function settleFreeOrderPg(
  writeDb: AnyEventosPgDb,
  orderId: string,
  paidAtIso: string,
): Promise<boolean> {
  return withRlsContext(writeDb, {}, async (tx) => {
    const raw = await tx.execute(sql`
      SELECT app_private.settle_free_order(${orderId}::uuid, ${paidAtIso}::timestamptz) AS settled
    `);
    const row = extractExecuteRows(raw)[0];
    return row ? readBooleanField(row, "settled") : false;
  });
}

export async function issueTicketForPaidOrderPg(
  writeDb: AnyEventosPgDb,
  input: {
    readonly id: string;
    readonly orderId: string;
    readonly orderItemId: string;
    readonly eventId: string;
    readonly organizationId: string;
    readonly ticketTypeId: string;
    readonly ownerUserId: string;
    readonly inventoryUnitId?: string | null;
    readonly serialCode: string;
    readonly holderName: string;
    readonly qrKeyVersion: number;
    readonly qrNonce: Uint8Array;
    readonly qrSignature: Uint8Array;
  },
): Promise<boolean> {
  return withRlsContext(writeDb, {}, async (tx) => {
    const raw = await tx.execute(sql`
      SELECT app_private.issue_ticket_for_paid_order(
        ${input.id}::uuid,
        ${input.orderId}::uuid,
        ${input.orderItemId}::uuid,
        ${input.eventId}::uuid,
        ${input.organizationId}::uuid,
        ${input.ticketTypeId}::uuid,
        ${input.ownerUserId}::uuid,
        ${input.serialCode},
        ${input.holderName},
        ${input.qrKeyVersion}::smallint,
        ${input.qrNonce},
        ${input.qrSignature},
        ${input.inventoryUnitId ?? null}::uuid
      ) AS issued
    `);
    const row = extractExecuteRows(raw)[0];
    return row ? readBooleanField(row, "issued") : false;
  });
}

export async function getPaidOrderItemsForFulfillmentPg(
  writeDb: AnyEventosPgDb,
  orderId: string,
): Promise<
  readonly {
    readonly orderItemId: string;
    readonly ticketTypeId: string;
    readonly ticketReleaseId: string;
    readonly inventoryUnitId: string | null;
    readonly quantity: number;
  }[]
> {
  return withRlsContext(writeDb, {}, async (tx) => {
    const raw = await tx.execute(sql`
      SELECT order_item_id, ticket_type_id, ticket_release_id, inventory_unit_id, quantity
      FROM app_private.get_paid_order_items_for_fulfillment(${orderId}::uuid)
    `);
    return extractExecuteRows(raw).map((row) => ({
      orderItemId: readStringField(row, "order_item_id"),
      ticketTypeId: readStringField(row, "ticket_type_id"),
      ticketReleaseId: readStringField(row, "ticket_release_id"),
      inventoryUnitId: readNullableStringField(row, "inventory_unit_id"),
      quantity: readIntField(row, "quantity"),
    }));
  });
}

export async function revokeOrderTicketsFromWebhookPg(
  writeDb: AnyEventosPgDb,
  input: {
    readonly webhookId: string;
    readonly provider: "stripe" | "mercadopago";
    readonly externalEventId: string;
    readonly eventType: string;
    readonly orderId: string;
    readonly targetStatus: "disputed" | "refunded";
    readonly occurredAtIso: string;
  },
): Promise<{
  readonly newlyClaimed: boolean;
  readonly orderUpdated: boolean;
  readonly revokedTicketsCount: number;
}> {
  return withRlsContext(writeDb, {}, async (tx) => {
    const raw = await tx.execute(sql`
      SELECT newly_claimed, order_updated, revoked_tickets_count
      FROM app_private.revoke_order_tickets_from_webhook(
        ${input.webhookId}::uuid,
        ${input.provider},
        ${input.externalEventId},
        ${input.eventType},
        ${input.orderId}::uuid,
        ${input.targetStatus},
        ${input.occurredAtIso}::timestamptz
      )
    `);
    const row = extractExecuteRows(raw)[0];
    if (!row) {
      return { newlyClaimed: false, orderUpdated: false, revokedTicketsCount: 0 };
    }
    return {
      newlyClaimed: readBooleanField(row, "newly_claimed"),
      orderUpdated: readBooleanField(row, "order_updated"),
      revokedTicketsCount: readIntField(row, "revoked_tickets_count"),
    };
  });
}

export async function expireOverdueSpeiOrdersPg(
  writeDb: AnyEventosPgDb,
  nowIso: string,
  batchLimit = 500,
): Promise<{ readonly expiredCount: number; readonly expiredOrderIds: readonly string[] }> {
  const safeLimit = Math.min(Math.max(Math.trunc(batchLimit), 1), 2000);
  return withRlsContext(writeDb, {}, async (tx) => {
    const raw = await tx.execute(sql`
      SELECT expired_count, expired_order_ids
      FROM app_private.expire_overdue_spei_orders(${nowIso}::timestamptz, ${safeLimit}::integer)
    `);
    const row = extractExecuteRows(raw)[0];
    if (!row) return { expiredCount: 0, expiredOrderIds: [] };
    return {
      expiredCount: readIntField(row, "expired_count"),
      expiredOrderIds: readNullableStringArrayField(row, "expired_order_ids") ?? [],
    };
  });
}

export interface PgReconciliationMetrics {
  readonly windowStartIso: string;
  readonly windowEndIso: string;
  readonly paidOrders24h: number;
  readonly paidGrossCents24h: bigint;
  readonly awaitingSpeiOpen: number;
  readonly expiredOrders24h: number;
  readonly refundedOrders24h: number;
  readonly disputedOrders24h: number;
  readonly validTicketsTotal: number;
  readonly revokedTicketsTotal: number;
  readonly webhookEvents24h: number;
}

export async function collectReconciliationMetricsPg(
  writeDb: AnyEventosPgDb,
  nowIso: string,
): Promise<PgReconciliationMetrics> {
  return withRlsContext(writeDb, {}, async (tx) => {
    const raw = await tx.execute(sql`
      SELECT
        window_start,
        window_end,
        paid_orders_24h,
        paid_gross_cents_24h,
        awaiting_spei_open,
        expired_orders_24h,
        refunded_orders_24h,
        disputed_orders_24h,
        valid_tickets_total,
        revoked_tickets_total,
        webhook_events_24h
      FROM app_private.collect_reconciliation_metrics(${nowIso}::timestamptz)
    `);
    const row = extractExecuteRows(raw)[0];
    if (!row) {
      throw new Error("app_private.collect_reconciliation_metrics returned no rows.");
    }
    return {
      windowStartIso: readIsoDateField(row, "window_start"),
      windowEndIso: readIsoDateField(row, "window_end"),
      paidOrders24h: readIntField(row, "paid_orders_24h"),
      paidGrossCents24h: readBigIntField(row, "paid_gross_cents_24h"),
      awaitingSpeiOpen: readIntField(row, "awaiting_spei_open"),
      expiredOrders24h: readIntField(row, "expired_orders_24h"),
      refundedOrders24h: readIntField(row, "refunded_orders_24h"),
      disputedOrders24h: readIntField(row, "disputed_orders_24h"),
      validTicketsTotal: readIntField(row, "valid_tickets_total"),
      revokedTicketsTotal: readIntField(row, "revoked_tickets_total"),
      webhookEvents24h: readIntField(row, "webhook_events_24h"),
    };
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
    readonly unitPriceCents: bigint;
    readonly status: string;
    readonly qrKeyVersion: number;
    readonly qrNonce: Uint8Array;
    readonly qrSignature: Uint8Array;
    readonly createdAtIso: string;
    readonly updatedAtIso: string;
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
        unitPriceCents: orderItems.unitPriceCents,
        status: tickets.status,
        qrKeyVersion: tickets.qrKeyVersion,
        qrNonce: tickets.qrNonce,
        qrSignature: tickets.qrSignature,
        createdAt: tickets.createdAt,
        updatedAt: tickets.updatedAt,
      })
      .from(tickets)
      .innerJoin(events, eq(events.id, tickets.eventId))
      .innerJoin(ticketTypes, eq(ticketTypes.id, tickets.ticketTypeId))
      .leftJoin(orderItems, eq(orderItems.id, tickets.orderItemId))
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
      unitPriceCents: r.unitPriceCents ?? 0n,
      status: r.status,
      qrKeyVersion: r.qrKeyVersion,
      qrNonce: r.qrNonce,
      qrSignature: r.qrSignature,
      createdAtIso: r.createdAt.toISOString(),
      updatedAtIso: r.updatedAt.toISOString(),
    }));
  });
}

export async function createPaidBoxOfficeOrderPg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId: string },
  input: {
    readonly orderId: string;
    readonly orderCode: string;
    readonly eventId: string;
    readonly walkupBuyerUserId: string;
    readonly buyerName: string;
    readonly buyerEmail: string;
    readonly paymentMethod: "cash" | "card";
    readonly totalCents: bigint;
    readonly analyticsEventId: string;
    readonly issuedAt: Date;
    readonly items: readonly {
      readonly id: string;
      readonly ticketTypeId: string;
      readonly ticketReleaseId: string;
      readonly quantity: number;
      readonly unitPriceCents: bigint;
      readonly lineSubtotalCents: bigint;
    }[];
    readonly tickets: readonly {
      readonly id: string;
      readonly orderItemId: string;
      readonly ticketTypeId: string;
      readonly serialCode: string;
      readonly holderName: string;
      readonly qrKeyVersion: number;
      readonly qrNonce: Uint8Array;
      readonly qrSignature: Uint8Array;
    }[];
  },
): Promise<void> {
  await withRlsContext(writeDb, ctx, async (tx) => {
    await tx.insert(orders).values({
      id: input.orderId,
      orderCode: input.orderCode,
      eventId: input.eventId,
      organizationId: ctx.orgId,
      buyerUserId: input.walkupBuyerUserId,
      buyerName: input.buyerName,
      buyerEmail: input.buyerEmail,
      status: "pending",
      gateway: "box_office",
      paymentMethod: input.paymentMethod,
      ticketSubtotalCents: input.totalCents,
      discountCents: 0n,
      platformFeeCents: 0n,
      platformVatCents: 0n,
      gatewayFeeCents: 0n,
      gatewayVatCents: 0n,
      buyerTotalCents: input.totalCents,
      organizerNetCents: input.totalCents,
      analyticsEventId: input.analyticsEventId,
    });

    if (input.items.length > 0) {
      await tx.insert(orderItems).values(
        input.items.map((item) => ({
          id: item.id,
          orderId: input.orderId,
          ticketTypeId: item.ticketTypeId,
          ticketReleaseId: item.ticketReleaseId,
          quantity: item.quantity,
          unitPriceCents: item.unitPriceCents,
          lineSubtotalCents: item.lineSubtotalCents,
          lineFeeCents: 0n,
        })),
      );
    }

    await tx
      .update(orders)
      .set({
        status: "paid",
        paidAt: input.issuedAt,
        updatedAt: input.issuedAt,
      })
      .where(and(eq(orders.id, input.orderId), eq(orders.organizationId, ctx.orgId)));

    for (const ticket of input.tickets) {
      await tx.insert(tickets).values({
        id: ticket.id,
        orderId: input.orderId,
        orderItemId: ticket.orderItemId,
        eventId: input.eventId,
        organizationId: ctx.orgId,
        ticketTypeId: ticket.ticketTypeId,
        ownerUserId: input.walkupBuyerUserId,
        serialCode: ticket.serialCode,
        holderName: ticket.holderName,
        qrKeyVersion: ticket.qrKeyVersion,
        qrNonce: ticket.qrNonce,
        qrSignature: ticket.qrSignature,
      });
    }
  });
}

export async function voidBoxOfficeOrderPg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId: string },
  input: { readonly orderId: string; readonly voidedAt: Date },
): Promise<{ readonly orderUpdated: boolean; readonly revokedTicketsCount: number }> {
  return withRlsContext(writeDb, ctx, async (tx) => {
    const existingTickets = await tx
      .select({ id: tickets.id })
      .from(tickets)
      .where(and(eq(tickets.orderId, input.orderId), eq(tickets.organizationId, ctx.orgId)));

    const updatedOrders = await tx
      .update(orders)
      .set({
        status: "refunded",
        updatedAt: input.voidedAt,
      })
      .where(and(eq(orders.id, input.orderId), eq(orders.organizationId, ctx.orgId)))
      .returning({ id: orders.id });

    if (updatedOrders.length !== 1) {
      throw new Error(
        `BOX_OFFICE_VOID_ORDER_NOT_UPDATED: order ${input.orderId} in org ${ctx.orgId} rejected by RLS or missing.`,
      );
    }

    const updatedTickets = await tx
      .update(tickets)
      .set({
        status: "revoked",
        updatedAt: input.voidedAt,
      })
      .where(and(eq(tickets.orderId, input.orderId), eq(tickets.organizationId, ctx.orgId)))
      .returning({ id: tickets.id });

    if (updatedTickets.length !== existingTickets.length) {
      throw new Error(
        `BOX_OFFICE_VOID_TICKETS_MISMATCH: expected ${existingTickets.length} revoked ticket(s), updated ${updatedTickets.length}.`,
      );
    }

    return {
      orderUpdated: true,
      revokedTicketsCount: updatedTickets.length,
    };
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
