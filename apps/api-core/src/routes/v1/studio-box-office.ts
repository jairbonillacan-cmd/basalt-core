/**
 * Oleada 3 / BUG-P0-06 (🔴 Tier Rojo) — API Autoritativa de Taquilla Presencial (Box Office)
 * y Corte de Turno (`/api/v1/studio/orgs/:orgId/box-office/*`).
 *
 * Garantías innegociables (AGENTS.md, ADR-006, ADR-007, ADR-010):
 * - RBAC estricto (`events:write` para emisión/anulación/corte; `orders:read` para consulta) +
 *   aislamiento cross-tenant (`403 RBAC_FORBIDDEN` / `404`) + CSRF `Origin` + `Cache-Control: private, no-store`.
 * - Aritmética 100% entera en centavos `Cents` (`BIGINT`), cero `float`, cero `Math.random()`.
 * - Precio unitario autoritativo desde servidor (`studioEventsStore`), jamás confiado del cliente.
 * - Reserva atómica síncrona de inventario ANTES de cualquier `await` criptográfico (cero oversell
 *   bajo ráfagas concurrentes `Promise.all`, con rollback determinista si falla la firma).
 * - Firma criptográfica Ed25519 real con la llave autoritativa del evento (`resolveEventSigningKey`),
 *   100 % verificable por `apps/mobile-staff` vía `GET /api/v1/staff/events/:eventId/manifest`.
 * - Anulación (`void`) con revocación INMEDIATA de todos los `qrNonce` en `staffStore` y restauración de aforo.
 * - Idempotencia estricta por `(orgId, Idempotency-Key)` + huella SHA-256 anti-TOCTOU.
 * - Registro inmutable en `audit_logs` sin PII cruda ni llaves privadas.
 */

import {
  ZERO_CENTS,
  addCents,
  cents,
  generateQrNonce,
  generateUuidV7,
  isValidUuid,
  signTicketQr,
  subCents,
  toSafeNumber,
  type Cents,
  type LineItemKind,
} from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { emitSafeAuditLog, sha256Base64Url } from "../../auth/crypto";
import type { AuthService } from "../../auth/service";
import { extractClientIp } from "../../auth/session";
import { authErrorResponse, parseStrictJsonObject, type AuthAppEnv } from "../../auth/types";
import { hasOrgPermission, requireOrgPermission } from "../../middleware/rbac";
import type { StudioEventRecord, StudioEventsStore } from "./studio-events";

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const CARD_LAST4_RE = /^\d{4}$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;

const MAX_ITEMS_PER_ORDER = 20;
const MAX_QTY_PER_LINE = 20;
const MAX_TOTAL_TICKETS_PER_ORDER = 50;
const MAX_OPENING_FLOAT_CENTS = 100_000_000; // $1,000,000.00 MXN
const MAX_CASH_TENDERED_CENTS = 1_000_000_000; // $10,000,000.00 MXN
const MAX_COUNTED_CASH_CENTS = 1_000_000_000; // $10,000,000.00 MXN
const MAX_ORDER_TOTAL_CENTS = 100_000_000n; // $1,000,000.00 MXN
const MAX_STORED_ORDERS = 10_000;
const MAX_STORED_SHIFTS = 2_000;
const MAX_STORED_IDEMPOTENCY = 10_000;
const MAX_STORED_AUDIT_LOGS = 10_000;

const CREATE_ORDER_BODY_KEYS = new Set<string>([
  "eventId",
  "shiftId",
  "openingFloatCents",
  "registerLabel",
  "buyerDisplayName",
  "items",
  "paymentMethod",
  "cashTenderedCents",
  "terminalProvider",
  "terminalRef",
  "cardLast4",
]);

const ORDER_ITEM_KEYS = new Set<string>(["tierId", "quantity"]);
const VOID_ORDER_BODY_KEYS = new Set<string>(["reason"]);
const CLOSE_SHIFT_BODY_KEYS = new Set<string>([
  "shiftId",
  "eventId",
  "openingFloatCents",
  "countedCashCents",
  "registerLabel",
  "note",
]);

export type BoxOfficeApiPaymentMethod = "cash" | "tap_to_pay";
export type BoxOfficeApiTerminalProvider = "stripe_tap_to_pay" | "mercadopago_point";

export interface BoxOfficeSigningKeyMaterial {
  readonly keyVersion: number;
  readonly privateKey: CryptoKey;
  readonly publicKeySpkiB64Url: string;
}

export interface BoxOfficeServerTicketDto {
  readonly ticketId: string;
  readonly eventId: string;
  readonly tierId: string;
  readonly tierName: string;
  readonly kind: LineItemKind;
  readonly seatOrUnitLabel: string;
  readonly holderName: string;
  readonly qrPayload: string;
  readonly qrNonce: string;
  readonly eventShortId: string;
  readonly keyVersion: number;
  readonly status: "valid" | "revoked";
}

export interface BoxOfficeServerOrderItemDto {
  readonly tierId: string;
  readonly tierName: string;
  readonly kind: LineItemKind;
  readonly quantity: number;
  readonly unitPriceCents: number;
  readonly lineSubtotalCents: number;
}

export interface BoxOfficeServerOrderDto {
  readonly orderId: string;
  readonly orderCode: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly shiftId: string;
  readonly buyerDisplayName: string;
  readonly status: "issued" | "voided";
  readonly payment: {
    readonly method: BoxOfficeApiPaymentMethod;
    readonly totalCents: number;
    readonly cashTenderedCents: number;
    readonly changeDueCents: number;
    readonly terminalProvider?: BoxOfficeApiTerminalProvider | undefined;
    readonly terminalRef?: string | undefined;
    readonly cardLast4?: string | undefined;
  };
  readonly items: readonly BoxOfficeServerOrderItemDto[];
  readonly tickets: readonly BoxOfficeServerTicketDto[];
  readonly keyVersion: number;
  readonly publicKeySpkiB64Url: string;
  readonly issuedAtIso: string;
  readonly voidedAtIso: string | null;
  readonly voidReason: string | null;
  readonly auditLogId: string;
  readonly idempotentReplay: boolean;
}

export interface BoxOfficeShiftReconciliationDto {
  readonly shiftId: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly registerLabel: string;
  readonly openingFloatCents: number;
  readonly cashGrossCents: number;
  readonly cashRefundsCents: number;
  readonly cashNetCents: number;
  readonly expectedCashInDrawerCents: number;
  readonly tapToPayGrossCents: number;
  readonly tapToPayRefundsCents: number;
  readonly tapToPayNetCents: number;
  readonly totalGrossSalesCents: number;
  readonly totalRefundsCents: number;
  readonly totalNetSalesCents: number;
  readonly ordersCount: number;
  readonly activeOrdersCount: number;
  readonly voidedOrdersCount: number;
  readonly ticketsIssuedCount: number;
  readonly ticketsRevokedCount: number;
  readonly ticketsActiveCount: number;
  readonly countedCashCents: number;
  readonly discrepancyCents: number;
  readonly discrepancyAbsCents: number;
  readonly reconciliationStatus: "balanced" | "over" | "short";
  readonly generatedAtIso: string;
}

export interface BoxOfficeAuditLogRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly shiftId: string;
  readonly actorUserId: string;
  readonly action: "box_office.order_issued" | "box_office.order_voided" | "box_office.shift_closed";
  readonly entityType: "box_office_order" | "box_office_shift";
  readonly entityId: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly occurredAtIso: string;
}

export interface BoxOfficeOrderIssuedHookEvent {
  readonly orderId: string;
  readonly orderCode: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly shiftId: string;
  readonly actorUserId: string;
  readonly buyerDisplayName: string;
  readonly paymentMethod: BoxOfficeApiPaymentMethod;
  readonly totalCents: Cents;
  readonly keyVersion: number;
  readonly publicKeySpkiB64Url: string;
  readonly issuedAtIso: string;
  readonly tickets: readonly BoxOfficeServerTicketDto[];
}

export interface BoxOfficeOrderVoidedHookEvent {
  readonly orderId: string;
  readonly orderCode: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly actorUserId: string;
  readonly reason: string;
  readonly voidedAtIso: string;
  readonly revokedTickets: ReadonlyArray<{
    readonly ticketId: string;
    readonly qrNonce: string;
  }>;
}

interface StoredBoxOfficeOrder {
  readonly orderId: string;
  readonly orderCode: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly shiftId: string;
  readonly buyerDisplayName: string;
  status: "issued" | "voided";
  readonly paymentMethod: BoxOfficeApiPaymentMethod;
  readonly totalCents: Cents;
  readonly cashTenderedCents: Cents;
  readonly changeDueCents: Cents;
  readonly terminalProvider?: BoxOfficeApiTerminalProvider | undefined;
  readonly terminalRef?: string | undefined;
  readonly cardLast4?: string | undefined;
  readonly items: readonly {
    readonly tierId: string;
    readonly tierName: string;
    readonly kind: LineItemKind;
    readonly quantity: number;
    readonly unitPriceCents: Cents;
    readonly lineSubtotalCents: Cents;
  }[];
  readonly tickets: Array<{
    readonly ticketId: string;
    readonly eventId: string;
    readonly tierId: string;
    readonly tierName: string;
    readonly kind: LineItemKind;
    readonly seatOrUnitLabel: string;
    readonly holderName: string;
    readonly qrPayload: string;
    readonly qrNonce: string;
    readonly eventShortId: string;
    readonly keyVersion: number;
    status: "valid" | "revoked";
  }>;
  readonly keyVersion: number;
  readonly publicKeySpkiB64Url: string;
  readonly issuedAtIso: string;
  voidedAtIso: string | null;
  voidReason: string | null;
  readonly auditLogId: string;
}

interface StoredBoxOfficeShift {
  readonly shiftId: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly registerLabel: string;
  readonly openingFloatCents: Cents;
  status: "open" | "closed";
  readonly openedAtIso: string;
  closedAtIso: string | null;
  reconciliation: BoxOfficeShiftReconciliationDto | null;
}

interface CompletedIdempotencyRecord {
  readonly fingerprint: string;
  readonly orderId: string;
}

export interface StudioBoxOfficeStore {
  getOrderById(orderId: string): StoredBoxOfficeOrder | null;
  saveOrder(order: StoredBoxOfficeOrder): StoredBoxOfficeOrder;
  listOrdersByShift(orgId: string, shiftId: string): readonly StoredBoxOfficeOrder[];
  getShiftById(orgId: string, shiftId: string): StoredBoxOfficeShift | null;
  saveShift(shift: StoredBoxOfficeShift): StoredBoxOfficeShift;
  markOrderVoidedExternally(
    orgId: string,
    orderId: string,
    reason: string,
    voidedAtIso: string,
  ): {
    readonly voided: boolean;
    readonly eventId?: string | undefined;
    readonly items?: ReadonlyArray<{ readonly tierId: string; readonly quantity: number }> | undefined;
  };
  appendAuditLog(entry: BoxOfficeAuditLogRecord): BoxOfficeAuditLogRecord;
  listAuditLogsByOrg(orgId: string): readonly BoxOfficeAuditLogRecord[];
}

export interface StudioBoxOfficeRoutesOptions {
  readonly authService: AuthService;
  readonly studioEventsStore: StudioEventsStore;
  readonly store?: StudioBoxOfficeStore | undefined;
  readonly resolveEventSigningKey: (
    eventId: string,
    env: Env | undefined,
  ) => Promise<BoxOfficeSigningKeyMaterial | null>;
  readonly assertOrgCanEmitPaidBoxOffice?:
    | ((
        orgId: string,
        orderTotalCents: Cents,
      ) =>
        | { readonly allowed: true }
        | {
            readonly allowed: false;
            readonly status: ContentfulStatusCode;
            readonly code: string;
            readonly message: string;
          })
    | undefined;
  readonly reserveAuthoritativeInventory?:
    | ((
        input: {
          readonly eventId: string;
          readonly orderId: string;
          readonly sessionId: string;
          readonly items: ReadonlyArray<{ readonly releaseId: string; readonly qty: number }>;
        },
        env: Env | undefined,
      ) => Promise<
        | { readonly ok: true }
        | { readonly ok: false; readonly code: "HOLD_SOLD_OUT" | "INVALID_HOLD_REQUEST" }
      >)
    | undefined;
  readonly releaseAuthoritativeInventory?:
    | ((
        input: {
          readonly eventId: string;
          readonly items: ReadonlyArray<{ readonly releaseId: string; readonly qty: number }>;
        },
        env: Env | undefined,
      ) => Promise<void>)
    | undefined;
  readonly isAnyTicketCheckedIn?:
    | ((eventId: string, ticketIds: readonly string[]) => boolean)
    | undefined;
  readonly onOrderIssued?:
    | ((event: BoxOfficeOrderIssuedHookEvent, env: Env | undefined) => void | Promise<void>)
    | undefined;
  readonly onOrderVoided?:
    | ((event: BoxOfficeOrderVoidedHookEvent, env: Env | undefined) => void | Promise<void>)
    | undefined;
  readonly now?: (() => number) | undefined;
}

function toSafeSignedNumber(value: bigint): number {
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  if (value > maxSafe || value < -maxSafe) {
    throw new RangeError("Signed cents value exceeds Number.MAX_SAFE_INTEGER.");
  }
  return Number(value);
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, max: number, key: K, value: V): void {
  if (!map.has(key) && map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function hasControlChars(raw: string): boolean {
  return CONTROL_CHAR_RE.test(raw);
}

function generateBoxOfficeOrderCode(nowMs: number): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  const year = new Date(nowMs).getUTCFullYear();
  return `BO-${year}-${hex.toUpperCase()}`;
}

function toOrderDto(order: StoredBoxOfficeOrder, idempotentReplay: boolean): BoxOfficeServerOrderDto {
  return {
    orderId: order.orderId,
    orderCode: order.orderCode,
    organizationId: order.organizationId,
    eventId: order.eventId,
    eventTitle: order.eventTitle,
    shiftId: order.shiftId,
    buyerDisplayName: order.buyerDisplayName,
    status: order.status,
    payment: {
      method: order.paymentMethod,
      totalCents: toSafeNumber(order.totalCents),
      cashTenderedCents: toSafeNumber(order.cashTenderedCents),
      changeDueCents: toSafeNumber(order.changeDueCents),
      ...(order.terminalProvider ? { terminalProvider: order.terminalProvider } : {}),
      ...(order.terminalRef ? { terminalRef: order.terminalRef } : {}),
      ...(order.cardLast4 ? { cardLast4: order.cardLast4 } : {}),
    },
    items: order.items.map((item) => ({
      tierId: item.tierId,
      tierName: item.tierName,
      kind: item.kind,
      quantity: item.quantity,
      unitPriceCents: toSafeNumber(item.unitPriceCents),
      lineSubtotalCents: toSafeNumber(item.lineSubtotalCents),
    })),
    tickets: order.tickets.map((t) => ({ ...t })),
    keyVersion: order.keyVersion,
    publicKeySpkiB64Url: order.publicKeySpkiB64Url,
    issuedAtIso: order.issuedAtIso,
    voidedAtIso: order.voidedAtIso,
    voidReason: order.voidReason,
    auditLogId: order.auditLogId,
    idempotentReplay,
  };
}

function computeAuthoritativeReconciliation(input: {
  readonly shift: StoredBoxOfficeShift;
  readonly orders: readonly StoredBoxOfficeOrder[];
  readonly countedCashCents: Cents;
  readonly generatedAtIso: string;
}): BoxOfficeShiftReconciliationDto {
  let cashGrossCents = ZERO_CENTS;
  let cashRefundsCents = ZERO_CENTS;
  let tapToPayGrossCents = ZERO_CENTS;
  let tapToPayRefundsCents = ZERO_CENTS;
  let activeOrdersCount = 0;
  let voidedOrdersCount = 0;
  let ticketsIssuedCount = 0;
  let ticketsRevokedCount = 0;

  for (const order of input.orders) {
    ticketsIssuedCount += order.tickets.length;
    if (order.paymentMethod === "cash") {
      cashGrossCents = addCents(cashGrossCents, order.totalCents);
      if (order.status === "voided") {
        cashRefundsCents = addCents(cashRefundsCents, order.totalCents);
      }
    } else {
      tapToPayGrossCents = addCents(tapToPayGrossCents, order.totalCents);
      if (order.status === "voided") {
        tapToPayRefundsCents = addCents(tapToPayRefundsCents, order.totalCents);
      }
    }

    if (order.status === "voided") {
      voidedOrdersCount += 1;
      ticketsRevokedCount += order.tickets.length;
    } else {
      activeOrdersCount += 1;
    }
  }

  const cashNetCents = subCents(cashGrossCents, cashRefundsCents);
  const tapToPayNetCents = subCents(tapToPayGrossCents, tapToPayRefundsCents);
  const expectedCashInDrawerCents = addCents(input.shift.openingFloatCents, cashNetCents);
  const totalGrossSalesCents = addCents(cashGrossCents, tapToPayGrossCents);
  const totalRefundsCents = addCents(cashRefundsCents, tapToPayRefundsCents);
  const totalNetSalesCents = subCents(totalGrossSalesCents, totalRefundsCents);

  const discrepancyBig = input.countedCashCents - expectedCashInDrawerCents;
  const discrepancyAbsCents = cents(discrepancyBig < 0n ? -discrepancyBig : discrepancyBig);
  const reconciliationStatus: "balanced" | "over" | "short" =
    discrepancyBig === 0n ? "balanced" : discrepancyBig > 0n ? "over" : "short";

  return {
    shiftId: input.shift.shiftId,
    organizationId: input.shift.organizationId,
    eventId: input.shift.eventId,
    registerLabel: input.shift.registerLabel,
    openingFloatCents: toSafeNumber(input.shift.openingFloatCents),
    cashGrossCents: toSafeNumber(cashGrossCents),
    cashRefundsCents: toSafeNumber(cashRefundsCents),
    cashNetCents: toSafeNumber(cashNetCents),
    expectedCashInDrawerCents: toSafeNumber(expectedCashInDrawerCents),
    tapToPayGrossCents: toSafeNumber(tapToPayGrossCents),
    tapToPayRefundsCents: toSafeNumber(tapToPayRefundsCents),
    tapToPayNetCents: toSafeNumber(tapToPayNetCents),
    totalGrossSalesCents: toSafeNumber(totalGrossSalesCents),
    totalRefundsCents: toSafeNumber(totalRefundsCents),
    totalNetSalesCents: toSafeNumber(totalNetSalesCents),
    ordersCount: input.orders.length,
    activeOrdersCount,
    voidedOrdersCount,
    ticketsIssuedCount,
    ticketsRevokedCount,
    ticketsActiveCount: Math.max(0, ticketsIssuedCount - ticketsRevokedCount),
    countedCashCents: toSafeNumber(input.countedCashCents),
    discrepancyCents: toSafeSignedNumber(discrepancyBig),
    discrepancyAbsCents: toSafeNumber(discrepancyAbsCents),
    reconciliationStatus,
    generatedAtIso: input.generatedAtIso,
  };
}

function shiftCompositeKey(orgId: string, shiftId: string): string {
  return `${orgId}:${shiftId}`;
}

export function createStudioBoxOfficeStore(): StudioBoxOfficeStore {
  const ordersById = new Map<string, StoredBoxOfficeOrder>();
  const shiftsByKey = new Map<string, StoredBoxOfficeShift>();
  const auditLogs: BoxOfficeAuditLogRecord[] = [];

  return {
    getOrderById(orderId) {
      return ordersById.get(orderId) ?? null;
    },
    saveOrder(order) {
      setBoundedMapEntry(ordersById, MAX_STORED_ORDERS, order.orderId, order);
      return order;
    },
    listOrdersByShift(orgId, shiftId) {
      const result: StoredBoxOfficeOrder[] = [];
      for (const order of ordersById.values()) {
        if (order.organizationId === orgId && order.shiftId === shiftId) {
          result.push(order);
        }
      }
      return result.sort((a, b) => b.issuedAtIso.localeCompare(a.issuedAtIso));
    },
    getShiftById(orgId, shiftId) {
      return shiftsByKey.get(shiftCompositeKey(orgId, shiftId)) ?? null;
    },
    saveShift(shift) {
      setBoundedMapEntry(
        shiftsByKey,
        MAX_STORED_SHIFTS,
        shiftCompositeKey(shift.organizationId, shift.shiftId),
        shift,
      );
      return shift;
    },
    markOrderVoidedExternally(orgId, orderId, reason, voidedAtIso) {
      const order = ordersById.get(orderId);
      if (!order || order.organizationId !== orgId || order.status === "voided") {
        return { voided: false };
      }
      order.status = "voided";
      order.voidedAtIso = voidedAtIso;
      order.voidReason = reason;
      for (const ticket of order.tickets) {
        ticket.status = "revoked";
      }
      return {
        voided: true,
        eventId: order.eventId,
        items: order.items.map((item) => ({ tierId: item.tierId, quantity: item.quantity })),
      };
    },
    appendAuditLog(entry) {
      auditLogs.unshift(entry);
      if (auditLogs.length > MAX_STORED_AUDIT_LOGS) {
        auditLogs.length = MAX_STORED_AUDIT_LOGS;
      }
      return entry;
    },
    listAuditLogsByOrg(orgId) {
      return auditLogs.filter((entry) => entry.organizationId === orgId);
    },
  };
}

function recordBoxOfficeAudit(input: {
  readonly c: Context<AuthAppEnv>;
  readonly store: StudioBoxOfficeStore;
  readonly authService: AuthService;
  readonly organizationId: string;
  readonly eventId: string;
  readonly shiftId: string;
  readonly actorUserId: string;
  readonly action: BoxOfficeAuditLogRecord["action"];
  readonly entityType: BoxOfficeAuditLogRecord["entityType"];
  readonly entityId: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly nowMs: number;
}): BoxOfficeAuditLogRecord {
  const occurredAtIso = new Date(input.nowMs).toISOString();
  const entry: BoxOfficeAuditLogRecord = {
    id: generateUuidV7(input.nowMs),
    organizationId: input.organizationId,
    eventId: input.eventId,
    shiftId: input.shiftId,
    actorUserId: input.actorUserId,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    metadata: input.metadata,
    occurredAtIso,
  };

  input.store.appendAuditLog(entry);
  input.authService.store.appendAuditLog({
    id: entry.id,
    organizationId: entry.organizationId,
    actorUserId: entry.actorUserId,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId,
    diffJson: entry.metadata,
    ipAddress: extractClientIp(
      input.c.req.raw,
      input.authService.resolveConfig(input.c.env).environment,
    ),
    createdAt: occurredAtIso,
  });

  emitSafeAuditLog({
    event: entry.action,
    outcome: "allow",
    requestId: input.c.get("requestId"),
    userId: input.actorUserId,
    organizationId: input.organizationId,
    timestamp: occurredAtIso,
  });

  return entry;
}

function applyTierDelta(
  event: StudioEventRecord,
  deltasByTierId: ReadonlyMap<string, number>,
  updatedAtIso: string,
): StudioEventRecord {
  return {
    ...event,
    updatedAt: updatedAtIso,
    tiers: event.tiers.map((tier) => {
      const delta = deltasByTierId.get(tier.id) ?? 0;
      if (delta === 0) return tier;
      const nextSold = Math.max(0, tier.soldCount + delta);
      const nextIssued = nextSold + tier.courtesiesCount;
      const nextStatus =
        nextIssued >= tier.capacity
          ? ("sold_out" as const)
          : tier.status === "sold_out"
            ? ("active" as const)
            : tier.status;
      return {
        ...tier,
        soldCount: nextSold,
        status: nextStatus,
        updatedAt: updatedAtIso,
      };
    }),
  };
}

export function createStudioBoxOfficeRoutes(
  options: StudioBoxOfficeRoutesOptions,
): Hono<AuthAppEnv> {
  const router = new Hono<AuthAppEnv>();
  const { authService, studioEventsStore } = options;
  const store = options.store ?? createStudioBoxOfficeStore();
  const nowFn = options.now ?? (() => authService.nowMs());

  const completedOrdersByIdem = new Map<string, CompletedIdempotencyRecord>();
  const inFlightIdemKeys = new Map<
    string,
    { readonly fingerprint: string; readonly promise: Promise<BoxOfficeServerOrderDto | null> }
  >();

  // 1. GET /orgs/:orgId/box-office/shifts/:shiftId — Consulta turno y órdenes autoritativas
  router.get(
    "/orgs/:orgId/box-office/shifts/:shiftId",
    requireOrgPermission(authService, { permission: "orders:read" }),
    (c) => {
      c.header("Cache-Control", "private, no-store");
      const orgId = c.req.param("orgId")!;
      const shiftId = c.req.param("shiftId")!;
      if (!isValidUuid(shiftId)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "shiftId UUID inválido.", false);
      }

      const shift = store.getShiftById(orgId, shiftId);
      if (!shift) {
        return authErrorResponse(c, 404, "SHIFT_NOT_FOUND", "Turno de taquilla no encontrado.", false);
      }

      const orders = store.listOrdersByShift(orgId, shiftId);
      const liveSnapshot = computeAuthoritativeReconciliation({
        shift,
        orders,
        countedCashCents: shift.openingFloatCents,
        generatedAtIso: new Date(nowFn()).toISOString(),
      });

      return c.json(
        {
          shift: {
            shiftId: shift.shiftId,
            organizationId: shift.organizationId,
            eventId: shift.eventId,
            registerLabel: shift.registerLabel,
            openingFloatCents: toSafeNumber(shift.openingFloatCents),
            status: shift.status,
            openedAtIso: shift.openedAtIso,
            closedAtIso: shift.closedAtIso,
            reconciliation: shift.reconciliation,
          },
          liveSnapshot,
          orders: orders.map((order) => toOrderDto(order, false)),
          auditLogs: store.listAuditLogsByOrg(orgId).filter((a) => a.shiftId === shiftId),
          request_id: c.get("requestId"),
        },
        200,
      );
    },
  );

  // 2. POST /orgs/:orgId/box-office/orders — Emisión autoritativa con Ed25519 + descuento atómico
  router.post(
    "/orgs/:orgId/box-office/orders",
    requireOrgPermission(authService, { permission: "events:write" }),
    async (c) => {
      c.header("Cache-Control", "private, no-store");
      const orgId = c.req.param("orgId")!;
      const actor = c.get("authUser");
      if (!actor) {
        return authErrorResponse(c, 401, "AUTH_REQUIRED", "Sesión autenticada requerida.", false);
      }

      const idempotencyKey = c.req.header("Idempotency-Key")?.trim() ?? "";
      if (!IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Cabecera Idempotency-Key obligatoria (8 a 128 caracteres).",
          false,
        );
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }

      const body = parseStrictJsonObject(rawBody, CREATE_ORDER_BODY_KEYS);
      if (!body) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Payload inválido o con campos no permitidos para emisión en taquilla.",
          false,
        );
      }

      const eventId = typeof body["eventId"] === "string" ? body["eventId"].trim() : "";
      if (!isValidUuid(eventId)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "eventId UUID inválido.", false);
      }

      const shiftId = typeof body["shiftId"] === "string" ? body["shiftId"].trim() : "";
      if (!isValidUuid(shiftId)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "shiftId UUID inválido.", false);
      }

      const rawOpeningFloat = body["openingFloatCents"];
      let openingFloatCents: Cents = ZERO_CENTS;
      if (rawOpeningFloat !== undefined) {
        if (
          typeof rawOpeningFloat !== "number" ||
          !Number.isSafeInteger(rawOpeningFloat) ||
          rawOpeningFloat < 0 ||
          rawOpeningFloat > MAX_OPENING_FLOAT_CENTS
        ) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            `openingFloatCents debe ser un entero entre 0 y ${MAX_OPENING_FLOAT_CENTS} (Cents).`,
            false,
          );
        }
        openingFloatCents = cents(rawOpeningFloat);
      }

      const registerLabel =
        typeof body["registerLabel"] === "string" && body["registerLabel"].trim().length > 0
          ? body["registerLabel"].trim()
          : "Taquilla Principal";
      if (registerLabel.length > 80 || hasControlChars(registerLabel)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "registerLabel inválido.", false);
      }

      const buyerDisplayNameRaw =
        typeof body["buyerDisplayName"] === "string" ? body["buyerDisplayName"].trim() : "";
      if (buyerDisplayNameRaw.length > 120 || hasControlChars(buyerDisplayNameRaw)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "buyerDisplayName inválido.", false);
      }
      const buyerDisplayName =
        buyerDisplayNameRaw.length > 0 ? buyerDisplayNameRaw : "Asistente Taquilla";

      const paymentMethod = body["paymentMethod"];
      if (paymentMethod !== "cash" && paymentMethod !== "tap_to_pay") {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "paymentMethod debe ser 'cash' o 'tap_to_pay'.",
          false,
        );
      }

      const rawItems = body["items"];
      if (
        !Array.isArray(rawItems) ||
        rawItems.length < 1 ||
        rawItems.length > MAX_ITEMS_PER_ORDER
      ) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "items debe incluir entre 1 y 20 localidades.",
          false,
        );
      }

      const requestedQtyByTier = new Map<string, number>();
      let totalRequestedTickets = 0;
      for (const rawItem of rawItems) {
        const itemObj = parseStrictJsonObject(rawItem, ORDER_ITEM_KEYS);
        if (!itemObj) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "Cada item debe contener únicamente tierId y quantity.",
            false,
          );
        }
        const tierId = typeof itemObj["tierId"] === "string" ? itemObj["tierId"].trim() : "";
        const qty = itemObj["quantity"];
        if (!isValidUuid(tierId)) {
          return authErrorResponse(c, 400, "VALIDATION_ERROR", "tierId UUID inválido.", false);
        }
        if (
          typeof qty !== "number" ||
          !Number.isSafeInteger(qty) ||
          qty < 1 ||
          qty > MAX_QTY_PER_LINE
        ) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            `quantity debe ser un entero entre 1 y ${MAX_QTY_PER_LINE}.`,
            false,
          );
        }
        const merged = (requestedQtyByTier.get(tierId) ?? 0) + qty;
        if (merged > MAX_QTY_PER_LINE) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            `Cantidad acumulada por fase excede ${MAX_QTY_PER_LINE}.`,
            false,
          );
        }
        requestedQtyByTier.set(tierId, merged);
        totalRequestedTickets += qty;
      }
      if (totalRequestedTickets > MAX_TOTAL_TICKETS_PER_ORDER) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          `Máximo ${MAX_TOTAL_TICKETS_PER_ORDER} boletos por orden en taquilla.`,
          false,
        );
      }

      // Validar campos específicos de método de pago
      let cashTenderedCents: Cents = ZERO_CENTS;
      let terminalProvider: BoxOfficeApiTerminalProvider | undefined;
      let terminalRef: string | undefined;
      let cardLast4: string | undefined;

      if (paymentMethod === "cash") {
        const rawCash = body["cashTenderedCents"];
        if (
          typeof rawCash !== "number" ||
          !Number.isSafeInteger(rawCash) ||
          rawCash < 0 ||
          rawCash > MAX_CASH_TENDERED_CENTS
        ) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            `cashTenderedCents es obligatorio y debe ser un entero entre 0 y ${MAX_CASH_TENDERED_CENTS} (Cents).`,
            false,
          );
        }
        cashTenderedCents = cents(rawCash);
      } else {
        const rawProvider = body["terminalProvider"];
        if (rawProvider !== "stripe_tap_to_pay" && rawProvider !== "mercadopago_point") {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "terminalProvider debe ser 'stripe_tap_to_pay' o 'mercadopago_point'.",
            false,
          );
        }
        const rawRef = typeof body["terminalRef"] === "string" ? body["terminalRef"].trim() : "";
        if (rawRef.length < 4 || rawRef.length > 64 || hasControlChars(rawRef)) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "terminalRef debe tener entre 4 y 64 caracteres sin caracteres de control.",
            false,
          );
        }
        const rawLast4 = typeof body["cardLast4"] === "string" ? body["cardLast4"].trim() : "";
        if (!CARD_LAST4_RE.test(rawLast4)) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "cardLast4 debe contener exactamente 4 dígitos numéricos.",
            false,
          );
        }
        terminalProvider = rawProvider;
        terminalRef = rawRef;
        cardLast4 = rawLast4;
      }

      const normalizedFingerprintPayload = JSON.stringify({
        orgId,
        eventId,
        shiftId,
        paymentMethod,
        cashTenderedCents: toSafeNumber(cashTenderedCents),
        terminalProvider: terminalProvider ?? null,
        terminalRef: terminalRef ?? null,
        cardLast4: cardLast4 ?? null,
        items: [...requestedQtyByTier.entries()].sort(([a], [b]) => a.localeCompare(b)),
      });
      const fingerprint = await sha256Base64Url(normalizedFingerprintPayload);
      const idemScopeKey = `${orgId}:${idempotencyKey}`;

      const completed = completedOrdersByIdem.get(idemScopeKey);
      if (completed) {
        if (completed.fingerprint !== fingerprint) {
          return authErrorResponse(
            c,
            409,
            "IDEMPOTENCY_CONFLICT",
            "La misma Idempotency-Key ya fue usada con parámetros distintos.",
            false,
          );
        }
        const liveOrder = store.getOrderById(completed.orderId);
        if (liveOrder) {
          return c.json(toOrderDto(liveOrder, true), 200);
        }
      }

      const inFlight = inFlightIdemKeys.get(idemScopeKey);
      if (inFlight) {
        if (inFlight.fingerprint !== fingerprint) {
          return authErrorResponse(
            c,
            409,
            "IDEMPOTENCY_CONFLICT",
            "Solicitud concurrente con la misma Idempotency-Key y payload diferente.",
            false,
          );
        }
        const resolved = await inFlight.promise;
        if (resolved) {
          return c.json({ ...resolved, idempotentReplay: true }, 200);
        }
      }

      // === SECCIÓN CRÍTICA SÍNCRONA (CERO `await` entre lectura, validación y reserva de inventario) ===
      const nowMs = nowFn();
      const issuedAtIso = new Date(nowMs).toISOString();

      const eventRecord = studioEventsStore.getEventByIdForOrg(orgId, eventId);
      if (!eventRecord) {
        return authErrorResponse(
          c,
          404,
          "EVENT_NOT_FOUND",
          "Evento no encontrado en esta organización.",
          false,
        );
      }
      if (eventRecord.status !== "published") {
        return authErrorResponse(
          c,
          409,
          "EVENT_NOT_ACTIVE",
          "Solo se pueden emitir boletos de taquilla para eventos publicados y activos.",
          false,
        );
      }

      const existingShift = store.getShiftById(orgId, shiftId);
      if (existingShift && existingShift.eventId !== eventId) {
        return authErrorResponse(
          c,
          409,
          "SHIFT_EVENT_MISMATCH",
          "El turno de taquilla pertenece a otro evento.",
          false,
        );
      }
      if (existingShift && existingShift.status === "closed") {
        return authErrorResponse(
          c,
          409,
          "SHIFT_CLOSED",
          "El turno de taquilla ya está cerrado.",
          false,
        );
      }

      const tierById = new Map(eventRecord.tiers.map((tier) => [tier.id, tier]));
      let authoritativeTotalCents: Cents = ZERO_CENTS;
      const pricedItems: Array<{
        readonly tierId: string;
        readonly tierName: string;
        readonly kind: LineItemKind;
        readonly quantity: number;
        readonly unitPriceCents: Cents;
        readonly lineSubtotalCents: Cents;
      }> = [];

      for (const [tierId, qty] of requestedQtyByTier.entries()) {
        const tier = tierById.get(tierId);
        if (!tier) {
          return authErrorResponse(
            c,
            404,
            "TIER_NOT_FOUND",
            `La fase ${tierId} no pertenece al evento seleccionado.`,
            false,
          );
        }
        if (tier.status !== "active") {
          return authErrorResponse(
            c,
            409,
            "TIER_NOT_ACTIVE",
            `La fase "${tier.name}" no está activa para venta en taquilla.`,
            false,
          );
        }
        const remaining = tier.capacity - tier.soldCount - tier.courtesiesCount;
        if (qty > remaining) {
          return authErrorResponse(
            c,
            409,
            "INSUFFICIENT_INVENTORY",
            `Capacidad insuficiente en "${tier.name}": disponibles ${Math.max(0, remaining)}, solicitados ${qty}.`,
            false,
            { tierId: tier.id, available: Math.max(0, remaining), requested: qty },
          );
        }
        const lineSubtotal = cents(tier.priceCents * BigInt(qty));
        authoritativeTotalCents = addCents(authoritativeTotalCents, lineSubtotal);
        if (authoritativeTotalCents > MAX_ORDER_TOTAL_CENTS) {
          return authErrorResponse(
            c,
            422,
            "ORDER_AMOUNT_EXCEEDS_LIMIT",
            "El monto total de la orden de taquilla excede el límite operativo permitido.",
            false,
          );
        }
        pricedItems.push({
          tierId: tier.id,
          tierName: tier.name,
          kind: tier.kind,
          quantity: qty,
          unitPriceCents: tier.priceCents,
          lineSubtotalCents: lineSubtotal,
        });
      }

      if (options.assertOrgCanEmitPaidBoxOffice) {
        const capability = options.assertOrgCanEmitPaidBoxOffice(orgId, authoritativeTotalCents);
        if (!capability.allowed) {
          return authErrorResponse(c, capability.status, capability.code, capability.message, false);
        }
      }

      let changeDueCents: Cents = ZERO_CENTS;
      if (paymentMethod === "cash") {
        if (cashTenderedCents < authoritativeTotalCents) {
          return authErrorResponse(
            c,
            422,
            "INSUFFICIENT_CASH_TENDERED",
            "El efectivo recibido es menor al total autoritativo de la orden.",
            false,
            {
              requiredCents: toSafeNumber(authoritativeTotalCents),
              tenderedCents: toSafeNumber(cashTenderedCents),
            },
          );
        }
        changeDueCents = subCents(cashTenderedCents, authoritativeTotalCents);
      } else {
        cashTenderedCents = ZERO_CENTS;
      }

      const orderId = generateUuidV7(nowMs);
      const orderCode = generateBoxOfficeOrderCode(nowMs);
      const directInventoryItems = pricedItems.map((item) => ({
        releaseId: item.tierId,
        qty: item.quantity,
      }));
      let reservedInCoordinator = false;

      // Reservar inventario de forma atómica síncrona ANTES de cualquier `await`
      const reservedEvent = applyTierDelta(eventRecord, requestedQtyByTier, issuedAtIso);
      studioEventsStore.saveEvent(reservedEvent);

      const activeShift: StoredBoxOfficeShift =
        existingShift ??
        store.saveShift({
          shiftId,
          organizationId: orgId,
          eventId,
          registerLabel,
          openingFloatCents,
          status: "open",
          openedAtIso: issuedAtIso,
          closedAtIso: null,
          reconciliation: null,
        });

      let resolveInFlight!: (val: BoxOfficeServerOrderDto | null) => void;
      const inFlightPromise = new Promise<BoxOfficeServerOrderDto | null>((resolve) => {
        resolveInFlight = resolve;
      });
      inFlightIdemKeys.set(idemScopeKey, { fingerprint, promise: inFlightPromise });

      const rollbackInventory = async () => {
        const latestEvent = studioEventsStore.getEventByIdForOrg(orgId, eventId);
        if (latestEvent) {
          const negativeDeltas = new Map<string, number>();
          for (const [tierId, qty] of requestedQtyByTier.entries()) {
            negativeDeltas.set(tierId, -qty);
          }
          studioEventsStore.saveEvent(
            applyTierDelta(latestEvent, negativeDeltas, new Date(nowFn()).toISOString()),
          );
        }
        if (reservedInCoordinator && options.releaseAuthoritativeInventory) {
          reservedInCoordinator = false;
          await options
            .releaseAuthoritativeInventory({ eventId, items: directInventoryItems }, c.env)
            .catch(() => undefined);
        }
      };

      try {
        // Sincronizar reserva contra el mismo coordinador de inventario del canal online (anti-oversell cross-channel)
        if (options.reserveAuthoritativeInventory) {
          const coordRes = await options.reserveAuthoritativeInventory(
            {
              eventId,
              orderId,
              sessionId: `box_office:${activeShift.shiftId}`,
              items: directInventoryItems,
            },
            c.env,
          );
          if (!coordRes.ok) {
            await rollbackInventory();
            resolveInFlight(null);
            return authErrorResponse(
              c,
              409,
              "INSUFFICIENT_INVENTORY",
              "El inventario en tiempo real ya fue reservado por otro canal.",
              false,
            );
          }
          reservedInCoordinator = true;
        }

        const keyMaterial = await options.resolveEventSigningKey(eventId, c.env);
        if (!keyMaterial) {
          await rollbackInventory();
          resolveInFlight(null);
          return authErrorResponse(
            c,
            503,
            "SIGNING_KEY_UNAVAILABLE",
            "La llave criptográfica Ed25519 del evento no está configurada.",
            true,
          );
        }

        const tickets: StoredBoxOfficeOrder["tickets"] = [];
        let seq = 0;

        for (const item of pricedItems) {
          for (let unitIdx = 0; unitIdx < item.quantity; unitIdx += 1) {
            seq += 1;
            const ticketId = generateUuidV7(nowMs + seq);
            const nonceBytes = generateQrNonce();
            const signed = await signTicketQr({
              ticketId,
              eventId,
              keyVersion: keyMaterial.keyVersion,
              privateKey: keyMaterial.privateKey,
              nonceBytes,
            });
            tickets.push({
              ticketId,
              eventId,
              tierId: item.tierId,
              tierName: item.tierName,
              kind: item.kind,
              seatOrUnitLabel: `TAQ-${String(seq).padStart(2, "0")}`,
              holderName: buyerDisplayName,
              qrPayload: signed.payload,
              qrNonce: signed.nonceB64Url,
              eventShortId: signed.eventShortId,
              keyVersion: keyMaterial.keyVersion,
              status: "valid",
            });
          }
        }

        // Ejecutar persistencia/hook cross-slice ANTES de guardar orden/audit local para evitar órdenes fantasma en fallo parcial
        await options.onOrderIssued?.(
          {
            orderId,
            orderCode,
            organizationId: orgId,
            eventId,
            eventTitle: eventRecord.title,
            shiftId: activeShift.shiftId,
            actorUserId: actor.id,
            buyerDisplayName,
            paymentMethod,
            totalCents: authoritativeTotalCents,
            keyVersion: keyMaterial.keyVersion,
            publicKeySpkiB64Url: keyMaterial.publicKeySpkiB64Url,
            issuedAtIso,
            tickets: tickets.map((t) => ({ ...t })),
          },
          c.env,
        );

        const audit = recordBoxOfficeAudit({
          c,
          store,
          authService,
          organizationId: orgId,
          eventId,
          shiftId: activeShift.shiftId,
          actorUserId: actor.id,
          action: "box_office.order_issued",
          entityType: "box_office_order",
          entityId: orderId,
          metadata: {
            orderCode,
            paymentMethod,
            totalCents: toSafeNumber(authoritativeTotalCents),
            ticketsCount: tickets.length,
            keyVersion: keyMaterial.keyVersion,
          },
          nowMs,
        });

        const storedOrder: StoredBoxOfficeOrder = {
          orderId,
          orderCode,
          organizationId: orgId,
          eventId,
          eventTitle: eventRecord.title,
          shiftId: activeShift.shiftId,
          buyerDisplayName,
          status: "issued",
          paymentMethod,
          totalCents: authoritativeTotalCents,
          cashTenderedCents,
          changeDueCents,
          ...(terminalProvider ? { terminalProvider } : {}),
          ...(terminalRef ? { terminalRef } : {}),
          ...(cardLast4 ? { cardLast4 } : {}),
          items: pricedItems,
          tickets,
          keyVersion: keyMaterial.keyVersion,
          publicKeySpkiB64Url: keyMaterial.publicKeySpkiB64Url,
          issuedAtIso,
          voidedAtIso: null,
          voidReason: null,
          auditLogId: audit.id,
        };

        store.saveOrder(storedOrder);

        const dto = toOrderDto(storedOrder, false);
        setBoundedMapEntry(completedOrdersByIdem, MAX_STORED_IDEMPOTENCY, idemScopeKey, {
          fingerprint,
          orderId,
        });
        resolveInFlight(dto);
        return c.json(dto, 201);
      } catch (err) {
        await rollbackInventory();
        resolveInFlight(null);
        throw err;
      } finally {
        inFlightIdemKeys.delete(idemScopeKey);
      }
    },
  );

  // 3. POST /orgs/:orgId/box-office/orders/:orderId/void — Anular orden (orders:refund + Step-Up MFA obligatorio)
  router.post(
    "/orgs/:orgId/box-office/orders/:orderId/void",
    requireOrgPermission(authService, { permission: "orders:refund", requireStepUp: true }),
    async (c) => {
      c.header("Cache-Control", "private, no-store");
      const orgId = c.req.param("orgId")!;
      const orderId = c.req.param("orderId")!;
      const actor = c.get("authUser");
      if (!actor) {
        return authErrorResponse(c, 401, "AUTH_REQUIRED", "Sesión autenticada requerida.", false);
      }
      if (!isValidUuid(orderId)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "orderId UUID inválido.", false);
      }

      let rawBody: unknown = {};
      const rawText = await c.req.text();
      if (rawText.trim().length > 0) {
        try {
          rawBody = JSON.parse(rawText);
        } catch {
          return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
        }
      }
      const body = parseStrictJsonObject(rawBody, VOID_ORDER_BODY_KEYS);
      if (!body) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Campos no permitidos en anulación de taquilla.",
          false,
        );
      }
      const rawReason = typeof body["reason"] === "string" ? body["reason"].trim() : "";
      if (rawReason.length > 200 || hasControlChars(rawReason)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Motivo de anulación inválido.", false);
      }
      const reason = rawReason.length > 0 ? rawReason : "Anulación autorizada en taquilla";

      const order = store.getOrderById(orderId);
      if (!order || order.organizationId !== orgId) {
        return authErrorResponse(
          c,
          404,
          "ORDER_NOT_FOUND",
          "Orden de taquilla no encontrada en esta organización.",
          false,
        );
      }
      if (order.status === "voided") {
        return authErrorResponse(
          c,
          409,
          "ORDER_ALREADY_VOIDED",
          "La orden de taquilla ya fue anulada previamente.",
          false,
        );
      }

      const orderShift = store.getShiftById(orgId, order.shiftId);
      if (orderShift && orderShift.status === "closed") {
        return authErrorResponse(
          c,
          409,
          "SHIFT_CLOSED",
          "No se puede anular una orden perteneciente a un turno de taquilla ya cerrado.",
          false,
        );
      }

      if (
        options.isAnyTicketCheckedIn?.(
          order.eventId,
          order.tickets.map((t) => t.ticketId),
        )
      ) {
        return authErrorResponse(
          c,
          409,
          "TICKET_ALREADY_CHECKED_IN",
          "No se puede anular una orden cuyos boletos ya registraron check-in en puerta.",
          false,
        );
      }

      const nowMs = nowFn();
      const voidedAtIso = new Date(nowMs).toISOString();
      const revokedTickets: Array<{ readonly ticketId: string; readonly qrNonce: string }> =
        order.tickets.map((ticket) => ({
          ticketId: ticket.ticketId,
          qrNonce: ticket.qrNonce,
        }));

      // NEW-MEDIUM-1: Persistir revocación/PG17 ANTES de mutar orden en RAM o restaurar aforo (fail-closed atómico)
      await options.onOrderVoided?.(
        {
          orderId: order.orderId,
          orderCode: order.orderCode,
          organizationId: orgId,
          eventId: order.eventId,
          actorUserId: actor.id,
          reason,
          voidedAtIso,
          revokedTickets,
        },
        c.env,
      );

      order.status = "voided";
      order.voidedAtIso = voidedAtIso;
      order.voidReason = reason;
      for (const ticket of order.tickets) {
        ticket.status = "revoked";
      }

      // Restaurar aforo en studioEventsStore y coordinador online únicamente tras confirmar persistencia
      const existingEvent = studioEventsStore.getEventByIdForOrg(orgId, order.eventId);
      if (existingEvent) {
        const restoreDeltas = new Map<string, number>();
        for (const item of order.items) {
          restoreDeltas.set(item.tierId, (restoreDeltas.get(item.tierId) ?? 0) - item.quantity);
        }
        studioEventsStore.saveEvent(applyTierDelta(existingEvent, restoreDeltas, voidedAtIso));
      }

      await options.releaseAuthoritativeInventory?.(
        {
          eventId: order.eventId,
          items: order.items.map((item) => ({ releaseId: item.tierId, qty: item.quantity })),
        },
        c.env,
      );

      const audit = recordBoxOfficeAudit({
        c,
        store,
        authService,
        organizationId: orgId,
        eventId: order.eventId,
        shiftId: order.shiftId,
        actorUserId: actor.id,
        action: "box_office.order_voided",
        entityType: "box_office_order",
        entityId: order.orderId,
        metadata: {
          orderCode: order.orderCode,
          revokedNoncesCount: revokedTickets.length,
          totalCents: toSafeNumber(order.totalCents),
        },
        nowMs,
      });

      return c.json(
        {
          orderId: order.orderId,
          orderCode: order.orderCode,
          status: "voided" as const,
          revokedNoncesCount: revokedTickets.length,
          revokedNonces: revokedTickets.map((t) => t.qrNonce),
          voidedAtIso,
          auditLogId: audit.id,
        },
        200,
      );
    },
  );

  // 4. POST /orgs/:orgId/box-office/shifts/close — Cierre autoritativo de turno (owner, admin o finance) + audit_logs
  router.post(
    "/orgs/:orgId/box-office/shifts/close",
    requireOrgPermission(authService, { permission: "orders:read" }),
    async (c) => {
      c.header("Cache-Control", "private, no-store");
      const orgId = c.req.param("orgId")!;
      const actor = c.get("authUser");
      const membership = c.get("orgMembership");
      if (!actor || !membership) {
        return authErrorResponse(c, 401, "AUTH_REQUIRED", "Sesión autenticada requerida.", false);
      }
      if (
        !hasOrgPermission(membership.role, "events:write") &&
        !hasOrgPermission(membership.role, "orders:refund")
      ) {
        return authErrorResponse(
          c,
          403,
          "RBAC_FORBIDDEN",
          "Solo owner, admin o finance pueden ejecutar el cierre de turno de taquilla.",
          false,
        );
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }

      const body = parseStrictJsonObject(rawBody, CLOSE_SHIFT_BODY_KEYS);
      if (!body) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Campos no permitidos en el cierre de turno.",
          false,
        );
      }

      const shiftId = typeof body["shiftId"] === "string" ? body["shiftId"].trim() : "";
      const eventId = typeof body["eventId"] === "string" ? body["eventId"].trim() : "";
      if (!isValidUuid(shiftId) || !isValidUuid(eventId)) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "shiftId y eventId deben ser UUID válidos.",
          false,
        );
      }

      const rawCounted = body["countedCashCents"];
      if (
        typeof rawCounted !== "number" ||
        !Number.isSafeInteger(rawCounted) ||
        rawCounted < 0 ||
        rawCounted > MAX_COUNTED_CASH_CENTS
      ) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          `countedCashCents debe ser un entero entre 0 y ${MAX_COUNTED_CASH_CENTS} (Cents).`,
          false,
        );
      }
      const countedCashCents = cents(rawCounted);

      const rawOpening = body["openingFloatCents"];
      let openingFloatCents: Cents = ZERO_CENTS;
      if (rawOpening !== undefined) {
        if (
          typeof rawOpening !== "number" ||
          !Number.isSafeInteger(rawOpening) ||
          rawOpening < 0 ||
          rawOpening > MAX_OPENING_FLOAT_CENTS
        ) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            `openingFloatCents debe ser un entero entre 0 y ${MAX_OPENING_FLOAT_CENTS} (Cents).`,
            false,
          );
        }
        openingFloatCents = cents(rawOpening);
      }

      const registerLabel =
        typeof body["registerLabel"] === "string" && body["registerLabel"].trim().length > 0
          ? body["registerLabel"].trim()
          : "Taquilla Principal";
      if (registerLabel.length > 80 || hasControlChars(registerLabel)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "registerLabel inválido.", false);
      }

      const eventRecord = studioEventsStore.getEventByIdForOrg(orgId, eventId);
      if (!eventRecord) {
        return authErrorResponse(
          c,
          404,
          "EVENT_NOT_FOUND",
          "Evento no encontrado en esta organización.",
          false,
        );
      }

      const nowMs = nowFn();
      const closedAtIso = new Date(nowMs).toISOString();

      let shift = store.getShiftById(orgId, shiftId);
      if (shift && shift.eventId !== eventId) {
        return authErrorResponse(
          c,
          409,
          "SHIFT_EVENT_MISMATCH",
          "El turno de taquilla pertenece a otro evento.",
          false,
        );
      }
      if (shift && shift.status === "closed") {
        return authErrorResponse(
          c,
          409,
          "SHIFT_ALREADY_CLOSED",
          "El turno de taquilla ya fue cerrado.",
          false,
        );
      }

      if (!shift) {
        shift = store.saveShift({
          shiftId,
          organizationId: orgId,
          eventId,
          registerLabel,
          openingFloatCents,
          status: "open",
          openedAtIso: closedAtIso,
          closedAtIso: null,
          reconciliation: null,
        });
      }

      const orders = store.listOrdersByShift(orgId, shiftId);
      const reconciliation = computeAuthoritativeReconciliation({
        shift,
        orders,
        countedCashCents,
        generatedAtIso: closedAtIso,
      });

      shift.status = "closed";
      shift.closedAtIso = closedAtIso;
      shift.reconciliation = reconciliation;

      const audit = recordBoxOfficeAudit({
        c,
        store,
        authService,
        organizationId: orgId,
        eventId,
        shiftId,
        actorUserId: actor.id,
        action: "box_office.shift_closed",
        entityType: "box_office_shift",
        entityId: shiftId,
        metadata: {
          expectedCashInDrawerCents: reconciliation.expectedCashInDrawerCents,
          countedCashCents: reconciliation.countedCashCents,
          discrepancyCents: reconciliation.discrepancyCents,
          reconciliationStatus: reconciliation.reconciliationStatus,
          activeOrdersCount: reconciliation.activeOrdersCount,
          ticketsActiveCount: reconciliation.ticketsActiveCount,
        },
        nowMs,
      });

      return c.json(
        {
          shiftId,
          organizationId: orgId,
          eventId,
          status: "closed" as const,
          closedAtIso,
          reconciliation,
          auditLogId: audit.id,
        },
        200,
      );
    },
  );

  return router;
}
