/**
 * F3-002 (🟡 Tier Amarillo) — Motor de Taquilla Presencial (Box Office) y Corte de Turno para Promoter Studio.
 *
 * Invariantes intocables:
 * - Dinero 100% en enteros `Cents` BIGINT (`@eventos/ticketing-domain`), cero `float`, cero `parseFloat`.
 * - Cero `Math.random()`: IDs `UUIDv7`, códigos de orden y nonces QR vía `crypto.getRandomValues`.
 * - Emisión instantánea con firma criptográfica `Ed25519` real (`signTicketQr`) y verificación inmediata
 *   (`verifyTicketQr` <3ms) sobre la llave pública del evento.
 * - Idempotencia estricta por `idempotencyKey`: doble clic jamás duplica boletos ni suma doble a caja.
 * - Validación de efectivo: `cashTenderedCents >= totalCents` (cambio negativo estrictamente prohibido).
 * - Reconciliación de turno exacta: `expectedCashInDrawerCents === openingFloatCents + cashGrossCents - cashRefundsCents`,
 *   `discrepancyCents === countedCashCents - expectedCashInDrawerCents` (`"balanced" | "over" | "short"`).
 */

import { generateUuidV7, isValidUuid } from "../../../../../packages/ticketing-domain/src/ids";
import {
  ZERO_CENTS,
  addCents,
  cents,
  formatMxnCents,
  subCents,
  type Cents,
} from "../../../../../packages/ticketing-domain/src/money";
import {
  generateEventSigningKeyPair,
  signTicketQr,
  verifyTicketQr,
  type EventSigningKeyPair,
} from "../../../../../packages/ticketing-domain/src/qr-crypto";
import {
  buildEscPosThermalReceipt,
  type EscPosPaperCols,
  type EscPosReceiptArtifact,
} from "./escpos-receipt";

export type BoxOfficePaymentMethod = "cash" | "tap_to_pay";
export type BoxOfficeTerminalProvider = "stripe_tap_to_pay" | "mercadopago_point";
type BoxOfficeOrderStatus = "issued" | "voided";
type BoxOfficeTicketStatus = "valid" | "revoked";
type BoxOfficeShiftStatus = "open" | "closed";
type ShiftReconciliationStatus = "balanced" | "over" | "short";
type BoxOfficeTierKind = "general" | "seated" | "table";

interface BoxOfficeTierCatalogItem {
  readonly tierId: string;
  readonly name: string;
  readonly kind: BoxOfficeTierKind;
  readonly unitPriceCents: Cents;
  readonly availableCount: number;
}

export interface BoxOfficeEventCatalogItem {
  readonly eventId: string;
  readonly organizationName: string;
  readonly title: string;
  readonly venueName: string;
  readonly startsAtIso: string;
  readonly tiers: readonly BoxOfficeTierCatalogItem[];
}

export interface BoxOfficeCartLineInput {
  readonly tierId: string;
  readonly tierName: string;
  readonly unitPriceCents: Cents;
  readonly quantity: number;
}

interface BoxOfficeIssuedTicket {
  readonly ticketId: string;
  readonly eventId: string;
  readonly tierId: string;
  readonly tierName: string;
  readonly seatOrUnitLabel: string;
  readonly holderName: string;
  readonly qrPayload: string;
  readonly qrNonce: string;
  readonly eventShortId: string;
  readonly keyVersion: number;
  readonly status: BoxOfficeTicketStatus;
  readonly verifiedOfflineMs: number;
}

interface BoxOfficeOrderPayment {
  readonly method: BoxOfficePaymentMethod;
  readonly totalCents: Cents;
  readonly cashTenderedCents: Cents;
  readonly changeDueCents: Cents;
  readonly terminalProvider?: BoxOfficeTerminalProvider | undefined;
  readonly terminalRef?: string | undefined;
  readonly cardLast4?: string | undefined;
}

export interface BoxOfficeOrder {
  readonly orderId: string;
  readonly orderCode: string;
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly shiftId: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly buyerDisplayName: string;
  readonly status: BoxOfficeOrderStatus;
  readonly payment: BoxOfficeOrderPayment;
  readonly items: ReadonlyArray<{
    readonly tierId: string;
    readonly tierName: string;
    readonly quantity: number;
    readonly unitPriceCents: Cents;
    readonly lineSubtotalCents: Cents;
  }>;
  readonly tickets: readonly BoxOfficeIssuedTicket[];
  readonly verifiedAtIssuance: true;
  readonly verificationDurationMs: number;
  readonly escposReceipt: EscPosReceiptArtifact;
  readonly issuedAtIso: string;
  readonly voidedAtIso: string | null;
  readonly voidReason: string | null;
}

interface RevokedBoxOfficeNonce {
  readonly qrNonce: string;
  readonly ticketId: string;
  readonly orderId: string;
  readonly revokedAtIso: string;
  readonly reason: string;
}

interface BoxOfficeAuditEntry {
  readonly id: string;
  readonly action:
    | "box_office.shift_opened"
    | "box_office.order_issued"
    | "box_office.order_voided"
    | "box_office.shift_closed";
  readonly entityId: string;
  readonly summary: string;
  readonly occurredAtIso: string;
}

export interface ShiftReconciliationReport {
  readonly shiftId: string;
  readonly eventId: string;
  readonly registerLabel: string;
  readonly operatorName: string;
  readonly openingFloatCents: Cents;
  readonly cashGrossCents: Cents;
  readonly cashRefundsCents: Cents;
  readonly cashNetCents: Cents;
  readonly expectedCashInDrawerCents: Cents;
  readonly tapToPayGrossCents: Cents;
  readonly tapToPayRefundsCents: Cents;
  readonly tapToPayNetCents: Cents;
  readonly totalGrossSalesCents: Cents;
  readonly totalRefundsCents: Cents;
  readonly totalNetSalesCents: Cents;
  readonly ordersCount: number;
  readonly activeOrdersCount: number;
  readonly voidedOrdersCount: number;
  readonly ticketsIssuedCount: number;
  readonly ticketsRevokedCount: number;
  readonly ticketsActiveCount: number;
  readonly countedCashCents: Cents;
  readonly discrepancyCents: bigint;
  readonly discrepancyAbsCents: Cents;
  readonly reconciliationStatus: ShiftReconciliationStatus;
  readonly generatedAtIso: string;
}

export interface BoxOfficeShift {
  readonly shiftId: string;
  readonly organizationName: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly venueName: string;
  readonly operatorName: string;
  readonly registerLabel: string;
  readonly keyVersion: number;
  readonly publicKeySpkiB64Url: string;
  readonly openingFloatCents: Cents;
  readonly status: BoxOfficeShiftStatus;
  readonly openedAtIso: string;
  readonly closedAtIso: string | null;
  readonly orders: readonly BoxOfficeOrder[];
  readonly revokedNonces: readonly RevokedBoxOfficeNonce[];
  readonly auditLogs: readonly BoxOfficeAuditEntry[];
  readonly lastReconciliation: ShiftReconciliationReport | null;
}

export interface OpenBoxOfficeShiftInput {
  readonly shiftId?: string | undefined;
  readonly initialAuditId?: string | undefined;
  readonly organizationName: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly venueName: string;
  readonly operatorName: string;
  readonly registerLabel: string;
  readonly openingFloatCents: Cents;
  readonly keyVersion?: number | undefined;
  readonly publicKeySpkiB64Url: string;
  readonly openedAtIso?: string | undefined;
}

export interface IssueBoxOfficeOrderInput {
  readonly idempotencyKey: string;
  readonly eventId?: string | undefined;
  readonly eventTitle?: string | undefined;
  readonly venueName?: string | undefined;
  readonly buyerDisplayName?: string | undefined;
  readonly items: readonly BoxOfficeCartLineInput[];
  readonly paymentMethod: BoxOfficePaymentMethod;
  readonly cashTenderedCents?: Cents | undefined;
  readonly terminalProvider?: BoxOfficeTerminalProvider | undefined;
  readonly terminalRef?: string | undefined;
  readonly cardLast4?: string | undefined;
  readonly signingKeyPair: EventSigningKeyPair;
  readonly paperWidthCols?: EscPosPaperCols | undefined;
  readonly issuedAtIso?: string | undefined;
}

type BoxOfficeErrorCode =
  | "SHIFT_CLOSED"
  | "INVALID_IDEMPOTENCY_KEY"
  | "IDEMPOTENCY_CONFLICT"
  | "EMPTY_CART"
  | "INVALID_ITEM_QUANTITY"
  | "INVALID_MONEY_AMOUNT"
  | "INSUFFICIENT_CASH_TENDERED"
  | "MISSING_TERMINAL_REF"
  | "INVALID_CARD_LAST4"
  | "SIGNING_KEY_MISMATCH"
  | "SIGNING_VERIFICATION_FAILED"
  | "ORDER_NOT_FOUND"
  | "ORDER_ALREADY_VOIDED";

export type IssueBoxOfficeOrderResult =
  | {
      readonly ok: true;
      readonly idempotentReplay: boolean;
      readonly order: BoxOfficeOrder;
      readonly shift: BoxOfficeShift;
    }
  | {
      readonly ok: false;
      readonly code: BoxOfficeErrorCode;
      readonly message: string;
    };

export type VoidBoxOfficeOrderResult =
  | {
      readonly ok: true;
      readonly order: BoxOfficeOrder;
      readonly shift: BoxOfficeShift;
      readonly revokedNonces: readonly RevokedBoxOfficeNonce[];
    }
  | {
      readonly ok: false;
      readonly code: BoxOfficeErrorCode;
      readonly message: string;
    };

export type CloseBoxOfficeShiftResult =
  | {
      readonly ok: true;
      readonly shift: BoxOfficeShift;
      readonly report: ShiftReconciliationReport;
    }
  | {
      readonly ok: false;
      readonly code: BoxOfficeErrorCode;
      readonly message: string;
    };

const PESOS_INPUT_RE = /^(\d{1,9})(?:\.(\d{1,2}))?$/;
const LAST4_RE = /^\d{4}$/;
const ORDER_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const MAX_LINE_QTY = 20;

export function generateBoxOfficeOrderCode(prefix = "BO"): string {
  const randomBytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(randomBytes);
  let suffix = "";
  for (let i = 0; i < randomBytes.length; i += 1) {
    const idx = randomBytes[i]! % ORDER_CODE_ALPHABET.length;
    suffix += ORDER_CODE_ALPHABET[idx]!;
  }
  return `${prefix}-${suffix}`;
}

export function generateTapToPayTerminalRef(provider: BoxOfficeTerminalProvider): string {
  const prefix = provider === "stripe_tap_to_pay" ? "TTP-STR" : "TTP-MP";
  const randomBytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(randomBytes);
  let suffix = "";
  for (let i = 0; i < randomBytes.length; i += 1) {
    const idx = randomBytes[i]! % ORDER_CODE_ALPHABET.length;
    suffix += ORDER_CODE_ALPHABET[idx]!;
  }
  return `${prefix}-${suffix}`;
}

/**
 * Parsea texto de pesos MXN (`"950"`, `"1,900.50"`, `"$2000"`) a `Cents` BIGINT exactos (cero float).
 */
export function parsePesosToCents(raw: string): Cents | null {
  const cleaned = raw.trim().replace(/[$,\s]/g, "");
  if (cleaned.length === 0) return null;
  const match = PESOS_INPUT_RE.exec(cleaned);
  if (!match) return null;
  const pesosPart = BigInt(match[1]!);
  const centsPart = BigInt((match[2] ?? "").padEnd(2, "0"));
  return cents(pesosPart * 100n + centsPart);
}

/**
 * Formatea una diferencia monetaria con signo (`$0.00 MXN`, `+$50.00 MXN`, `-$25.00 MXN`) sin float.
 */
export function formatSignedMxnCents(deltaCents: bigint): string {
  if (deltaCents === 0n) return formatMxnCents(ZERO_CENTS);
  if (deltaCents > 0n) return `+${formatMxnCents(deltaCents as Cents)}`;
  return `-${formatMxnCents((-deltaCents) as Cents)}`;
}

export function formatCentsToEditablePesos(amount: Cents): string {
  const whole = amount / 100n;
  const frac = amount % 100n;
  if (frac === 0n) return whole.toString();
  return `${whole.toString()}.${frac.toString().padStart(2, "0")}`;
}

export function formatTicketQuantityLabel(count: number): string {
  return count === 1 ? "1 boleto" : `${new Intl.NumberFormat("es-MX").format(count)} boletos`;
}

export function createBoxOfficeSigningKeyPair(): Promise<EventSigningKeyPair> {
  return generateEventSigningKeyPair();
}

export function openBoxOfficeShift(input: OpenBoxOfficeShiftInput): BoxOfficeShift {
  if (!isValidUuid(input.eventId)) {
    throw new RangeError(`eventId inválido al abrir turno de taquilla: ${input.eventId}`);
  }
  const keyVersion = input.keyVersion ?? 1;
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1 || keyVersion > 32767) {
    throw new RangeError(`keyVersion inválido para turno de taquilla: ${keyVersion}`);
  }

  const openingFloatCents = cents(input.openingFloatCents);
  const openedAtIso = input.openedAtIso ?? new Date().toISOString();
  const shiftId = input.shiftId ?? generateUuidV7();
  const operatorName = input.operatorName.trim() || "Taquillero";
  const registerLabel = input.registerLabel.trim() || "Taquilla Principal · Caja 1";

  const auditEntry: BoxOfficeAuditEntry = {
    id: input.initialAuditId ?? generateUuidV7(),
    action: "box_office.shift_opened",
    entityId: shiftId,
    summary: `Turno abierto en ${registerLabel} con fondo inicial ${formatMxnCents(openingFloatCents)}.`,
    occurredAtIso: openedAtIso,
  };

  return {
    shiftId,
    organizationName: input.organizationName.trim() || "Solaris MX",
    eventId: input.eventId,
    eventTitle: input.eventTitle.trim(),
    venueName: input.venueName.trim(),
    operatorName,
    registerLabel,
    keyVersion,
    publicKeySpkiB64Url: input.publicKeySpkiB64Url,
    openingFloatCents,
    status: "open",
    openedAtIso,
    closedAtIso: null,
    orders: [],
    revokedNonces: [],
    auditLogs: [auditEntry],
    lastReconciliation: null,
  };
}

function buildRequestFingerprint(
  eventId: string,
  paymentMethod: BoxOfficePaymentMethod,
  items: readonly BoxOfficeCartLineInput[],
  totalCents: Cents,
): string {
  const normalized = items
    .map((item) => `${item.tierId}:${item.quantity}:${item.unitPriceCents.toString()}`)
    .sort()
    .join("|");
  return `${eventId}|${paymentMethod}|${totalCents.toString()}|${normalized}`;
}

/**
 * Emite una orden presencial de taquilla con:
 * - Idempotencia estricta por `idempotencyKey`.
 * - Validación de efectivo (`cashTenderedCents >= totalCents`, cambio exacto >= 0) o Tap-to-Pay NFC.
 * - Firma criptográfica Ed25519 real + verificación instantánea (`verifyTicketQr` <3ms).
 * - Generación de buffer térmico ESC/POS `Uint8Array` + vista previa imprimible.
 */
export async function issueBoxOfficeOrder(
  shift: BoxOfficeShift,
  input: IssueBoxOfficeOrderInput,
): Promise<IssueBoxOfficeOrderResult> {
  if (shift.status !== "open") {
    return {
      ok: false,
      code: "SHIFT_CLOSED",
      message: "El turno de taquilla está cerrado. Abre un nuevo turno para vender boletos.",
    };
  }

  const idempotencyKey = input.idempotencyKey.trim();
  if (idempotencyKey.length < 4 || idempotencyKey.length > 128) {
    return {
      ok: false,
      code: "INVALID_IDEMPOTENCY_KEY",
      message: "La clave de idempotencia es obligatoria (4 a 128 caracteres).",
    };
  }

  if (input.items.length === 0) {
    return {
      ok: false,
      code: "EMPTY_CART",
      message: "Selecciona al menos 1 boleto antes de emitir la orden.",
    };
  }

  const targetEventId = input.eventId ?? shift.eventId;
  if (!isValidUuid(targetEventId)) {
    return {
      ok: false,
      code: "SIGNING_KEY_MISMATCH",
      message: "El identificador del evento no es un UUID válido.",
    };
  }

  let totalCents = ZERO_CENTS;
  const computedLines: Array<{
    readonly tierId: string;
    readonly tierName: string;
    readonly quantity: number;
    readonly unitPriceCents: Cents;
    readonly lineSubtotalCents: Cents;
  }> = [];

  for (const item of input.items) {
    if (
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > MAX_LINE_QTY
    ) {
      return {
        ok: false,
        code: "INVALID_ITEM_QUANTITY",
        message: `Cantidad inválida para "${item.tierName}" (permitido 1 a ${MAX_LINE_QTY} por orden).`,
      };
    }
    let safeUnitPrice: Cents;
    try {
      safeUnitPrice = cents(item.unitPriceCents);
    } catch {
      return {
        ok: false,
        code: "INVALID_MONEY_AMOUNT",
        message: `Precio inválido en la localidad "${item.tierName}".`,
      };
    }
    const lineSubtotal = (safeUnitPrice * BigInt(item.quantity)) as Cents;
    totalCents = addCents(totalCents, lineSubtotal);
    computedLines.push({
      tierId: item.tierId,
      tierName: item.tierName.trim() || "Acceso",
      quantity: item.quantity,
      unitPriceCents: safeUnitPrice,
      lineSubtotalCents: lineSubtotal,
    });
  }

  const requestFingerprint = buildRequestFingerprint(
    targetEventId,
    input.paymentMethod,
    input.items,
    totalCents,
  );

  // Idempotencia estricta: doble clic sobre el mismo cobro retorna la orden existente sin duplicar caja ni boletos
  const existingOrder = shift.orders.find((ord) => ord.idempotencyKey === idempotencyKey);
  if (existingOrder) {
    if (existingOrder.requestFingerprint !== requestFingerprint) {
      return {
        ok: false,
        code: "IDEMPOTENCY_CONFLICT",
        message: "La clave de idempotencia ya fue usada por una orden distinta.",
      };
    }
    return {
      ok: true,
      idempotentReplay: true,
      order: existingOrder,
      shift,
    };
  }

  // Validación del método de pago
  let payment: BoxOfficeOrderPayment;
  if (input.paymentMethod === "cash") {
    if (input.cashTenderedCents === undefined) {
      return {
        ok: false,
        code: "INSUFFICIENT_CASH_TENDERED",
        message: "Ingresa el efectivo recibido del comprador.",
      };
    }
    let safeTendered: Cents;
    try {
      safeTendered = cents(input.cashTenderedCents);
    } catch {
      return {
        ok: false,
        code: "INVALID_MONEY_AMOUNT",
        message: "El efectivo recibido debe ser un monto válido en centavos enteros (>= $0.00).",
      };
    }
    if (safeTendered < totalCents) {
      const missingCents = subCents(totalCents, safeTendered);
      return {
        ok: false,
        code: "INSUFFICIENT_CASH_TENDERED",
        message: `Efectivo insuficiente: faltan ${formatMxnCents(missingCents)} para cubrir ${formatMxnCents(totalCents)}.`,
      };
    }
    const changeDueCents = subCents(safeTendered, totalCents);
    payment = {
      method: "cash",
      totalCents,
      cashTenderedCents: safeTendered,
      changeDueCents,
    };
  } else {
    const terminalRef = (input.terminalRef ?? "").trim();
    if (terminalRef.length < 4 || terminalRef.length > 64) {
      return {
        ok: false,
        code: "MISSING_TERMINAL_REF",
        message: "Ingresa o genera una referencia válida de la terminal Tap-to-Pay (4 a 64 caracteres).",
      };
    }
    const cardLast4 = (input.cardLast4 ?? "").trim();
    if (!LAST4_RE.test(cardLast4)) {
      return {
        ok: false,
        code: "INVALID_CARD_LAST4",
        message: "Ingresa exactamente los últimos 4 dígitos de la tarjeta o wallet NFC.",
      };
    }
    payment = {
      method: "tap_to_pay",
      totalCents,
      cashTenderedCents: ZERO_CENTS,
      changeDueCents: ZERO_CENTS,
      terminalProvider: input.terminalProvider ?? "stripe_tap_to_pay",
      terminalRef,
      cardLast4,
    };
  }

  // Verificar coherencia de llave pública si el turno ya tiene llave fijada
  if (
    shift.publicKeySpkiB64Url.length > 0 &&
    input.signingKeyPair.publicKeySpkiB64Url !== shift.publicKeySpkiB64Url
  ) {
    return {
      ok: false,
      code: "SIGNING_KEY_MISMATCH",
      message: "La llave de firma Ed25519 no coincide con la llave pública activa del turno.",
    };
  }

  const issuedAtIso = input.issuedAtIso ?? new Date().toISOString();
  const orderId = generateUuidV7();
  const orderCode = generateBoxOfficeOrderCode("BO");
  const buyerDisplayName = (input.buyerDisplayName ?? "").trim().slice(0, 120) || "Cliente Taquilla";
  const eventTitle = (input.eventTitle ?? shift.eventTitle).trim();
  const venueName = (input.venueName ?? shift.venueName).trim();

  const publicKeysByVersion = new Map<number, CryptoKey>([
    [shift.keyVersion, input.signingKeyPair.publicKey],
  ]);

  const tickets: BoxOfficeIssuedTicket[] = [];
  let maxVerifyDurationMs = 0;

  for (const line of computedLines) {
    for (let unitIdx = 1; unitIdx <= line.quantity; unitIdx += 1) {
      const ticketId = generateUuidV7();
      const signed = await signTicketQr({
        ticketId,
        eventId: targetEventId,
        keyVersion: shift.keyVersion,
        privateKey: input.signingKeyPair.privateKey,
      });

      const verifyStartMs = performance.now();
      const verification = await verifyTicketQr({
        payload: signed.payload,
        expectedEventId: targetEventId,
        publicKeysByVersion,
      });
      const verifyDurationMs = performance.now() - verifyStartMs;

      if (
        !verification.ok ||
        verification.ticketId !== ticketId ||
        verification.nonceB64Url !== signed.nonceB64Url
      ) {
        return {
          ok: false,
          code: "SIGNING_VERIFICATION_FAILED",
          message: "La auto-verificación criptográfica Ed25519 del boleto recién emitido falló.",
        };
      }

      if (verifyDurationMs > maxVerifyDurationMs) {
        maxVerifyDurationMs = verifyDurationMs;
      }

      tickets.push({
        ticketId,
        eventId: targetEventId,
        tierId: line.tierId,
        tierName: line.tierName,
        seatOrUnitLabel: `${line.tierName} #${unitIdx}`,
        holderName: buyerDisplayName,
        qrPayload: signed.payload,
        qrNonce: signed.nonceB64Url,
        eventShortId: signed.eventShortId,
        keyVersion: shift.keyVersion,
        status: "valid",
        verifiedOfflineMs: verifyDurationMs,
      });
    }
  }

  const escposReceipt = buildEscPosThermalReceipt({
    organizationName: shift.organizationName,
    eventTitle,
    venueName,
    registerLabel: shift.registerLabel,
    operatorName: shift.operatorName,
    orderCode,
    buyerDisplayName,
    issuedAtIso,
    paymentMethod: payment.method,
    totalCents: payment.totalCents,
    cashTenderedCents: payment.method === "cash" ? payment.cashTenderedCents : undefined,
    changeDueCents: payment.method === "cash" ? payment.changeDueCents : undefined,
    terminalRef: payment.terminalRef,
    cardLast4: payment.cardLast4,
    items: computedLines,
    tickets,
    paperWidthCols: input.paperWidthCols,
  });

  const order: BoxOfficeOrder = {
    orderId,
    orderCode,
    idempotencyKey,
    requestFingerprint,
    shiftId: shift.shiftId,
    eventId: targetEventId,
    eventTitle,
    buyerDisplayName,
    status: "issued",
    payment,
    items: computedLines,
    tickets,
    verifiedAtIssuance: true,
    verificationDurationMs: maxVerifyDurationMs,
    escposReceipt,
    issuedAtIso,
    voidedAtIso: null,
    voidReason: null,
  };

  const methodSummary =
    payment.method === "cash"
      ? `Efectivo (${formatMxnCents(payment.totalCents)}, cambio ${formatMxnCents(payment.changeDueCents)})`
      : `Tap-to-Pay (${formatMxnCents(payment.totalCents)}, ref ${payment.terminalRef ?? "NFC"})`;

  const auditEntry: BoxOfficeAuditEntry = {
    id: generateUuidV7(),
    action: "box_office.order_issued",
    entityId: order.orderId,
    summary: `Orden ${order.orderCode}: ${formatTicketQuantityLabel(tickets.length)} emitidos con firma Ed25519 verificada · ${methodSummary}.`,
    occurredAtIso: issuedAtIso,
  };

  const nextShift: BoxOfficeShift = {
    ...shift,
    publicKeySpkiB64Url: shift.publicKeySpkiB64Url || input.signingKeyPair.publicKeySpkiB64Url,
    orders: [order, ...shift.orders],
    auditLogs: [auditEntry, ...shift.auditLogs].slice(0, 120),
  };

  return {
    ok: true,
    idempotentReplay: false,
    order,
    shift: nextShift,
  };
}

/**
 * Anula/reembolsa una orden dentro del turno activo, descontando su impacto neto del método de pago
 * y revocando instantáneamente todos sus `qrNonce`.
 */
export function voidBoxOfficeOrder(
  shift: BoxOfficeShift,
  orderId: string,
  reason = "Anulación operativa en taquilla",
  voidedAtIso = new Date().toISOString(),
): VoidBoxOfficeOrderResult {
  if (shift.status !== "open") {
    return {
      ok: false,
      code: "SHIFT_CLOSED",
      message: "No es posible anular órdenes en un turno ya cerrado.",
    };
  }

  const target = shift.orders.find((ord) => ord.orderId === orderId);
  if (!target) {
    return {
      ok: false,
      code: "ORDER_NOT_FOUND",
      message: "No se encontró la orden en el turno actual.",
    };
  }
  if (target.status === "voided") {
    return {
      ok: false,
      code: "ORDER_ALREADY_VOIDED",
      message: `La orden ${target.orderCode} ya fue anulada previamente.`,
    };
  }

  const cleanReason = reason.trim().slice(0, 140) || "Anulación en taquilla";
  const revokedTickets: BoxOfficeIssuedTicket[] = target.tickets.map((ticket) => ({
    ...ticket,
    status: "revoked",
  }));

  const newRevocations: RevokedBoxOfficeNonce[] = target.tickets.map((ticket) => ({
    qrNonce: ticket.qrNonce,
    ticketId: ticket.ticketId,
    orderId: target.orderId,
    revokedAtIso: voidedAtIso,
    reason: cleanReason,
  }));

  const voidedOrder: BoxOfficeOrder = {
    ...target,
    status: "voided",
    tickets: revokedTickets,
    voidedAtIso,
    voidReason: cleanReason,
  };

  const auditEntry: BoxOfficeAuditEntry = {
    id: generateUuidV7(),
    action: "box_office.order_voided",
    entityId: voidedOrder.orderId,
    summary: `Orden ${voidedOrder.orderCode} anulada (${formatMxnCents(voidedOrder.payment.totalCents)} · ${newRevocations.length} QR Ed25519 revocados).`,
    occurredAtIso: voidedAtIso,
  };

  const nextShift: BoxOfficeShift = {
    ...shift,
    orders: shift.orders.map((ord) => (ord.orderId === orderId ? voidedOrder : ord)),
    revokedNonces: [...newRevocations, ...shift.revokedNonces],
    auditLogs: [auditEntry, ...shift.auditLogs].slice(0, 120),
  };

  return {
    ok: true,
    order: voidedOrder,
    shift: nextShift,
    revokedNonces: newRevocations,
  };
}

/**
 * Construye el reporte exacto de corte / reconciliación de turno en aritmética entera `Cents` BIGINT.
 * Invariantes garantizadas:
 * - `expectedCashInDrawerCents === openingFloatCents + cashGrossCents - cashRefundsCents`
 * - `totalNetSalesCents === (cashGrossCents - cashRefundsCents) + (tapToPayGrossCents - tapToPayRefundsCents)`
 * - `discrepancyCents === countedCashCents - expectedCashInDrawerCents`
 */
export function buildShiftReconciliationReport(
  shift: BoxOfficeShift,
  countedCashCentsInput: Cents,
  generatedAtIso = new Date().toISOString(),
): ShiftReconciliationReport {
  const countedCashCents = cents(countedCashCentsInput);
  const openingFloatCents = cents(shift.openingFloatCents);

  let cashGrossCents = ZERO_CENTS;
  let cashRefundsCents = ZERO_CENTS;
  let tapToPayGrossCents = ZERO_CENTS;
  let tapToPayRefundsCents = ZERO_CENTS;
  let activeOrdersCount = 0;
  let voidedOrdersCount = 0;
  let ticketsIssuedCount = 0;
  let ticketsRevokedCount = 0;

  for (const order of shift.orders) {
    const orderTotal = cents(order.payment.totalCents);
    ticketsIssuedCount += order.tickets.length;

    if (order.payment.method === "cash") {
      cashGrossCents = addCents(cashGrossCents, orderTotal);
      if (order.status === "voided") {
        cashRefundsCents = addCents(cashRefundsCents, orderTotal);
      }
    } else {
      tapToPayGrossCents = addCents(tapToPayGrossCents, orderTotal);
      if (order.status === "voided") {
        tapToPayRefundsCents = addCents(tapToPayRefundsCents, orderTotal);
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
  const expectedCashInDrawerCents = addCents(openingFloatCents, cashNetCents);
  const totalGrossSalesCents = addCents(cashGrossCents, tapToPayGrossCents);
  const totalRefundsCents = addCents(cashRefundsCents, tapToPayRefundsCents);
  const totalNetSalesCents = addCents(cashNetCents, tapToPayNetCents);

  const discrepancyCents = countedCashCents - expectedCashInDrawerCents;
  const discrepancyAbsCents = (
    discrepancyCents < 0n ? -discrepancyCents : discrepancyCents
  ) as Cents;
  const reconciliationStatus: ShiftReconciliationStatus =
    discrepancyCents === 0n ? "balanced" : discrepancyCents > 0n ? "over" : "short";

  return {
    shiftId: shift.shiftId,
    eventId: shift.eventId,
    registerLabel: shift.registerLabel,
    operatorName: shift.operatorName,
    openingFloatCents,
    cashGrossCents,
    cashRefundsCents,
    cashNetCents,
    expectedCashInDrawerCents,
    tapToPayGrossCents,
    tapToPayRefundsCents,
    tapToPayNetCents,
    totalGrossSalesCents,
    totalRefundsCents,
    totalNetSalesCents,
    ordersCount: shift.orders.length,
    activeOrdersCount,
    voidedOrdersCount,
    ticketsIssuedCount,
    ticketsRevokedCount,
    ticketsActiveCount: ticketsIssuedCount - ticketsRevokedCount,
    countedCashCents,
    discrepancyCents,
    discrepancyAbsCents,
    reconciliationStatus,
    generatedAtIso,
  };
}

export function closeBoxOfficeShift(
  shift: BoxOfficeShift,
  countedCashCents: Cents,
  closedAtIso = new Date().toISOString(),
): CloseBoxOfficeShiftResult {
  if (shift.status !== "open") {
    return {
      ok: false,
      code: "SHIFT_CLOSED",
      message: "El turno ya se encuentra cerrado.",
    };
  }

  const report = buildShiftReconciliationReport(shift, countedCashCents, closedAtIso);
  const statusLabel =
    report.reconciliationStatus === "balanced"
      ? "Cuadrado ($0.00 MXN)"
      : report.reconciliationStatus === "over"
        ? `Sobrante (${formatSignedMxnCents(report.discrepancyCents)})`
        : `Faltante (${formatSignedMxnCents(report.discrepancyCents)})`;

  const auditEntry: BoxOfficeAuditEntry = {
    id: generateUuidV7(),
    action: "box_office.shift_closed",
    entityId: shift.shiftId,
    summary: `Corte de caja cerrado · Esperado ${formatMxnCents(report.expectedCashInDrawerCents)} vs Contado ${formatMxnCents(report.countedCashCents)} · ${statusLabel}.`,
    occurredAtIso: closedAtIso,
  };

  return {
    ok: true,
    report,
    shift: {
      ...shift,
      status: "closed",
      closedAtIso,
      lastReconciliation: report,
      auditLogs: [auditEntry, ...shift.auditLogs].slice(0, 120),
    },
  };
}

/**
 * Catálogo inicial de eventos activos en Taquilla Promoter Studio.
 */
export function createInitialBoxOfficeCatalog(): readonly BoxOfficeEventCatalogItem[] {
  return [
    {
      eventId: "019b04a2-8c1e-7a21-b410-9f4a20260101",
      organizationName: "Solaris MX",
      title: "Solaris Sessions · Vinícola El Marqués",
      venueName: "Vinícola El Marqués, Querétaro",
      startsAtIso: "2026-12-19T16:00:00-06:00",
      tiers: [
        {
          tierId: "019b04a2-8c1e-7a21-b410-9f4a20261101",
          name: "Acceso General · Taquilla",
          kind: "general",
          unitPriceCents: cents(95_000),
          availableCount: 114,
        },
        {
          tierId: "019b04a2-8c1e-7a21-b410-9f4a20261102",
          name: "Acceso Preferente Backstage",
          kind: "seated",
          unitPriceCents: cents(165_000),
          availableCount: 38,
        },
        {
          tierId: "019b04a2-8c1e-7a21-b410-9f4a20261103",
          name: "Mesa Viñedo · 6 Personas",
          kind: "table",
          unitPriceCents: cents(1_000_000),
          availableCount: 6,
        },
      ],
    },
    {
      eventId: "019b05c3-9d2f-7b32-b410-9f4a20260102",
      organizationName: "Solaris MX",
      title: "Solaris Afterhours · Roma Norte",
      venueName: "Terraza Álvaro Obregón, Roma Norte CDMX",
      startsAtIso: "2026-12-26T22:00:00-06:00",
      tiers: [
        {
          tierId: "019b04a2-8c1e-7a21-b410-9f4a20261201",
          name: "Acceso Puerta General",
          kind: "general",
          unitPriceCents: cents(45_000),
          availableCount: 92,
        },
        {
          tierId: "019b04a2-8c1e-7a21-b410-9f4a20261202",
          name: "Mesa Cabina Hi-Fi · 4 Personas",
          kind: "table",
          unitPriceCents: cents(420_000),
          availableCount: 4,
        },
      ],
    },
  ];
}

/**
 * Dataset realista worst-case (`break-ui`, `?data=worst`): nombres largos/diacríticos/RTL,
 * precios extremos en centavos enteros y prueba de resistencia visual a 390px y 1280px.
 */
export function createWorstCaseBoxOfficeCatalog(): readonly BoxOfficeEventCatalogItem[] {
  return [
    {
      eventId: "019b07e5-af41-7d54-b410-9f4a20269901",
      organizationName:
        "Colectivo Internacional de Producción Musical & Experiencias Audiovisuales",
      title:
        "Festival Internacional de Música Electrónica & Arte Generativo (Edición Especial Extendida)",
      venueName:
        "Complejo Cultural Metropolitano Pabellón Norte · Acceso Puerta B-14, Ciudad de México",
      startsAtIso: "2026-12-31T20:00:00-06:00",
      tiers: [
        {
          tierId: "019b04a2-8c1e-7a21-b410-9f4a20269911",
          name: "Acceso General Taquilla · Aleksandra Wiśniewska-Kowalczyk Showcase",
          kind: "general",
          unitPriceCents: cents(123_456_789),
          availableCount: 1_284,
        },
        {
          tierId: "019b04a2-8c1e-7a21-b410-9f4a20269912",
          name: "Palco VIP · Đặng Thị Ngọc Hân / نور الهدى عبد الرحمن",
          kind: "table",
          unitPriceCents: cents(999_999_999),
          availableCount: 1,
        },
      ],
    },
  ];
}
