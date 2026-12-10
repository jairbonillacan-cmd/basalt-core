/**
 * F3-002 (🟡 Tier Amarillo) — Motor de Taquilla Presencial (Box Office) en `@eventos/mobile-staff`.
 *
 * Capacidades:
 * - Aritmética 100% en enteros `Cents` BIGINT (`@eventos/ticketing-domain`), cero `float`, cero `Math.random()`.
 * - Cobro en efectivo (`cashTenderedCents >= totalCents`, cambio exacto >= 0) y Tap-to-Pay NFC (`terminalRef`/`cardLast4`).
 * - Idempotencia por `idempotencyKey` (doble tap jamás duplica boletos ni suma doble a caja).
 * - Firma criptográfica `Ed25519` instantánea (`signTicketQr`) + verificación inmediata (`verifyTicketQr` <3ms).
 * - Sincronización automática opcional con `SqliteWalDriver` (los boletos emitidos y revocados en taquilla móvil
 *   se reflejan en el manifiesto local WAL al instante para validación en puerta 100% offline).
 * - Generación de recibos térmicos `ESC/POS` (`Uint8Array`) + envío a impresora portátil (`ThermalPrinterTransport`).
 * - Reglas `animate-expo`: feedback táctil rápido (`120ms`, `scale: 0.97`, `ease-out [0.23, 1, 0.32, 1]`,
 *   UI-thread `transform`+`opacity`, `reduceMotion` degrada a `scale: 1` / `60ms`), 1 háptico semántico por commit.
 */

import {
  ZERO_CENTS,
  addCents,
  cents,
  formatMxnCents,
  generateEventSigningKeyPair,
  generateUuidV7,
  isValidUuid,
  signTicketQr,
  subCents,
  verifyTicketQr,
  type Cents,
  type EventSigningKeyPair,
} from "@eventos/ticketing-domain";
import type { LocalTicketKind, SqliteWalDriver } from "../db/sqlite-wal-store";
import type { ExpoHapticNotificationType, HapticsAdapter } from "../scanner/vision-camera-scanner";
import {
  buildMobileEscPosReceipt,
  type MobileEscPosPaperCols,
  type MobileEscPosReceiptArtifact,
} from "./escpos-receipt";

export const MOBILE_BOX_OFFICE_PRESS_DURATION_MS = 120;
export const MOBILE_BOX_OFFICE_REDUCED_DURATION_MS = 60;
export const MOBILE_BOX_OFFICE_EASE_OUT_BEZIER = [0.23, 1, 0.32, 1] as const;

type MobileBoxOfficePaymentMethod = "cash" | "tap_to_pay";
type MobileBoxOfficeTerminalProvider = "stripe_tap_to_pay" | "mercadopago_point";
type MobileBoxOfficeOrderStatus = "issued" | "voided";
type MobileBoxOfficeShiftStatus = "open" | "closed";
type MobileShiftReconciliationStatus = "balanced" | "over" | "short";
type MobileThermalPrintStatus = "printed" | "print_failed" | "skipped";

export interface MobileBoxOfficeMotionSpec {
  readonly durationMs: number;
  readonly easingBezier: readonly [number, number, number, number];
  readonly pressScale: number;
  readonly animatedProperties: readonly ("opacity" | "transform")[];
  readonly uiThreadOnly: true;
  readonly reduceMotionApplied: boolean;
}

export interface ThermalPrinterTransport {
  printEscPos(bytes: Uint8Array): Promise<void> | void;
}

interface MobileBoxOfficeCartLine {
  readonly tierId: string;
  readonly tierName: string;
  readonly kind?: LocalTicketKind | undefined;
  readonly unitPriceCents: Cents;
  readonly quantity: number;
}

interface MobileBoxOfficeIssuedTicket {
  readonly ticketId: string;
  readonly eventId: string;
  readonly tierId: string;
  readonly tierName: string;
  readonly ticketTypeKind: LocalTicketKind;
  readonly seatOrUnitLabel: string;
  readonly holderName: string;
  readonly qrPayload: string;
  readonly qrNonce: string;
  readonly eventShortId: string;
  readonly keyVersion: number;
  readonly status: "valid" | "revoked";
  readonly verifiedOfflineMs: number;
}

interface MobileBoxOfficePayment {
  readonly method: MobileBoxOfficePaymentMethod;
  readonly totalCents: Cents;
  readonly cashTenderedCents: Cents;
  readonly changeDueCents: Cents;
  readonly terminalProvider?: MobileBoxOfficeTerminalProvider | undefined;
  readonly terminalRef?: string | undefined;
  readonly cardLast4?: string | undefined;
}

export interface MobileBoxOfficeOrder {
  readonly orderId: string;
  readonly orderCode: string;
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly shiftId: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly buyerDisplayName: string;
  readonly status: MobileBoxOfficeOrderStatus;
  readonly payment: MobileBoxOfficePayment;
  readonly items: ReadonlyArray<{
    readonly tierId: string;
    readonly tierName: string;
    readonly quantity: number;
    readonly unitPriceCents: Cents;
    readonly lineSubtotalCents: Cents;
  }>;
  readonly tickets: readonly MobileBoxOfficeIssuedTicket[];
  readonly verifiedAtIssuance: true;
  readonly verificationDurationMs: number;
  readonly escposReceipt: MobileEscPosReceiptArtifact;
  readonly issuedAtIso: string;
  readonly voidedAtIso: string | null;
  readonly voidReason: string | null;
}

interface MobileBoxOfficeRevokedNonce {
  readonly qrNonce: string;
  readonly ticketId: string;
  readonly orderId: string;
  readonly revokedAtIso: string;
  readonly reason: string;
}

export interface MobileShiftReconciliationReport {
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
  readonly reconciliationStatus: MobileShiftReconciliationStatus;
  readonly generatedAtIso: string;
}

export interface MobileBoxOfficeShift {
  readonly shiftId: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly venueName: string;
  readonly operatorName: string;
  readonly registerLabel: string;
  readonly deviceId: string;
  readonly keyVersion: number;
  readonly publicKeySpkiB64Url: string;
  readonly openingFloatCents: Cents;
  readonly status: MobileBoxOfficeShiftStatus;
  readonly openedAtIso: string;
  readonly closedAtIso: string | null;
  readonly orders: readonly MobileBoxOfficeOrder[];
  readonly revokedNonces: readonly MobileBoxOfficeRevokedNonce[];
  readonly lastReconciliation: MobileShiftReconciliationReport | null;
}

export interface OpenMobileBoxOfficeShiftInput {
  readonly shiftId?: string | undefined;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly venueName: string;
  readonly operatorName: string;
  readonly registerLabel: string;
  readonly deviceId: string;
  readonly openingFloatCents: Cents;
  readonly keyVersion?: number | undefined;
  readonly publicKeySpkiB64Url: string;
  readonly openedAtIso?: string | undefined;
}

export interface IssueMobileBoxOfficeOrderInput {
  readonly idempotencyKey: string;
  readonly buyerDisplayName?: string | undefined;
  readonly items: readonly MobileBoxOfficeCartLine[];
  readonly paymentMethod: MobileBoxOfficePaymentMethod;
  readonly cashTenderedCents?: Cents | undefined;
  readonly terminalProvider?: MobileBoxOfficeTerminalProvider | undefined;
  readonly terminalRef?: string | undefined;
  readonly cardLast4?: string | undefined;
  readonly signingKeyPair: EventSigningKeyPair;
  readonly paperWidthCols?: MobileEscPosPaperCols | undefined;
  readonly issuedAtIso?: string | undefined;
}

type MobileBoxOfficeErrorCode =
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

export type IssueMobileBoxOfficeOrderResult =
  | {
      readonly ok: true;
      readonly idempotentReplay: boolean;
      readonly order: MobileBoxOfficeOrder;
      readonly shift: MobileBoxOfficeShift;
    }
  | {
      readonly ok: false;
      readonly code: MobileBoxOfficeErrorCode;
      readonly message: string;
    };

export type VoidMobileBoxOfficeOrderResult =
  | {
      readonly ok: true;
      readonly order: MobileBoxOfficeOrder;
      readonly shift: MobileBoxOfficeShift;
      readonly revokedNonces: readonly MobileBoxOfficeRevokedNonce[];
    }
  | {
      readonly ok: false;
      readonly code: MobileBoxOfficeErrorCode;
      readonly message: string;
    };

export type CloseMobileBoxOfficeShiftResult =
  | {
      readonly ok: true;
      readonly shift: MobileBoxOfficeShift;
      readonly report: MobileShiftReconciliationReport;
    }
  | {
      readonly ok: false;
      readonly code: MobileBoxOfficeErrorCode;
      readonly message: string;
    };

const ORDER_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const LAST4_RE = /^\d{4}$/;
const MAX_LINE_QTY = 20;

export function buildMobileBoxOfficeMotionSpec(reduceMotion: boolean): MobileBoxOfficeMotionSpec {
  return {
    durationMs: reduceMotion
      ? MOBILE_BOX_OFFICE_REDUCED_DURATION_MS
      : MOBILE_BOX_OFFICE_PRESS_DURATION_MS,
    easingBezier: MOBILE_BOX_OFFICE_EASE_OUT_BEZIER,
    pressScale: reduceMotion ? 1 : 0.97,
    animatedProperties: reduceMotion ? ["opacity"] : ["opacity", "transform"],
    uiThreadOnly: true,
    reduceMotionApplied: reduceMotion,
  };
}

export function generateMobileBoxOfficeOrderCode(): string {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  let suffix = "";
  for (let i = 0; i < bytes.length; i += 1) {
    suffix += ORDER_CODE_ALPHABET[bytes[i]! % ORDER_CODE_ALPHABET.length]!;
  }
  return `MB-${suffix}`;
}

export function createMobileBoxOfficeSigningKeyPair(): Promise<EventSigningKeyPair> {
  return generateEventSigningKeyPair();
}

export function openMobileBoxOfficeShift(
  input: OpenMobileBoxOfficeShiftInput,
): MobileBoxOfficeShift {
  if (!isValidUuid(input.eventId)) {
    throw new RangeError(`eventId inválido al abrir caja móvil: ${input.eventId}`);
  }
  const keyVersion = input.keyVersion ?? 1;
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1 || keyVersion > 32767) {
    throw new RangeError(`keyVersion inválido para caja móvil: ${keyVersion}`);
  }

  return {
    shiftId: input.shiftId ?? generateUuidV7(),
    eventId: input.eventId,
    eventTitle: input.eventTitle.trim(),
    venueName: input.venueName.trim(),
    operatorName: input.operatorName.trim() || "Staff Taquilla",
    registerLabel: input.registerLabel.trim() || "Taquilla Móvil 1",
    deviceId: input.deviceId.trim() || "staff-pos-01",
    keyVersion,
    publicKeySpkiB64Url: input.publicKeySpkiB64Url,
    openingFloatCents: cents(input.openingFloatCents),
    status: "open",
    openedAtIso: input.openedAtIso ?? new Date().toISOString(),
    closedAtIso: null,
    orders: [],
    revokedNonces: [],
    lastReconciliation: null,
  };
}

function buildMobileRequestFingerprint(
  eventId: string,
  method: MobileBoxOfficePaymentMethod,
  items: readonly MobileBoxOfficeCartLine[],
  totalCents: Cents,
): string {
  const lines = items
    .map((item) => `${item.tierId}:${item.quantity}:${item.unitPriceCents.toString()}`)
    .sort()
    .join("|");
  return `${eventId}|${method}|${totalCents.toString()}|${lines}`;
}

export async function issueMobileBoxOfficeOrder(
  shift: MobileBoxOfficeShift,
  input: IssueMobileBoxOfficeOrderInput,
): Promise<IssueMobileBoxOfficeOrderResult> {
  if (shift.status !== "open") {
    return {
      ok: false,
      code: "SHIFT_CLOSED",
      message: "El turno móvil está cerrado.",
    };
  }

  const idempotencyKey = input.idempotencyKey.trim();
  if (idempotencyKey.length < 4 || idempotencyKey.length > 128) {
    return {
      ok: false,
      code: "INVALID_IDEMPOTENCY_KEY",
      message: "idempotencyKey obligatorio (4..128 caracteres).",
    };
  }

  if (input.items.length === 0) {
    return {
      ok: false,
      code: "EMPTY_CART",
      message: "Agrega al menos 1 boleto al carrito de taquilla.",
    };
  }

  let totalCents = ZERO_CENTS;
  const computedLines: Array<{
    readonly tierId: string;
    readonly tierName: string;
    readonly kind: LocalTicketKind;
    readonly quantity: number;
    readonly unitPriceCents: Cents;
    readonly lineSubtotalCents: Cents;
  }> = [];

  for (const item of input.items) {
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > MAX_LINE_QTY) {
      return {
        ok: false,
        code: "INVALID_ITEM_QUANTITY",
        message: `Cantidad inválida en "${item.tierName}" (1..${MAX_LINE_QTY}).`,
      };
    }
    let safeUnit: Cents;
    try {
      safeUnit = cents(item.unitPriceCents);
    } catch {
      return {
        ok: false,
        code: "INVALID_MONEY_AMOUNT",
        message: `Precio inválido en "${item.tierName}".`,
      };
    }
    const lineSubtotal = (safeUnit * BigInt(item.quantity)) as Cents;
    totalCents = addCents(totalCents, lineSubtotal);
    computedLines.push({
      tierId: item.tierId,
      tierName: item.tierName.trim() || "Acceso",
      kind: item.kind ?? "general",
      quantity: item.quantity,
      unitPriceCents: safeUnit,
      lineSubtotalCents: lineSubtotal,
    });
  }

  const requestFingerprint = buildMobileRequestFingerprint(
    shift.eventId,
    input.paymentMethod,
    input.items,
    totalCents,
  );

  const existing = shift.orders.find((ord) => ord.idempotencyKey === idempotencyKey);
  if (existing) {
    if (existing.requestFingerprint !== requestFingerprint) {
      return {
        ok: false,
        code: "IDEMPOTENCY_CONFLICT",
        message: "idempotencyKey reutilizada con un monto o carrito diferente.",
      };
    }
    return {
      ok: true,
      idempotentReplay: true,
      order: existing,
      shift,
    };
  }

  let payment: MobileBoxOfficePayment;
  if (input.paymentMethod === "cash") {
    if (input.cashTenderedCents === undefined) {
      return {
        ok: false,
        code: "INSUFFICIENT_CASH_TENDERED",
        message: "Captura el efectivo recibido antes de emitir.",
      };
    }
    let safeTendered: Cents;
    try {
      safeTendered = cents(input.cashTenderedCents);
    } catch {
      return {
        ok: false,
        code: "INVALID_MONEY_AMOUNT",
        message: "Efectivo recibido inválido (debe ser Cents entero >= 0).",
      };
    }
    if (safeTendered < totalCents) {
      return {
        ok: false,
        code: "INSUFFICIENT_CASH_TENDERED",
        message: `Efectivo insuficiente: faltan ${formatMxnCents(subCents(totalCents, safeTendered))}.`,
      };
    }
    payment = {
      method: "cash",
      totalCents,
      cashTenderedCents: safeTendered,
      changeDueCents: subCents(safeTendered, totalCents),
    };
  } else {
    const terminalRef = (input.terminalRef ?? "").trim();
    if (terminalRef.length < 4 || terminalRef.length > 64) {
      return {
        ok: false,
        code: "MISSING_TERMINAL_REF",
        message: "Falta referencia de terminal Tap-to-Pay NFC.",
      };
    }
    const cardLast4 = (input.cardLast4 ?? "").trim();
    if (!LAST4_RE.test(cardLast4)) {
      return {
        ok: false,
        code: "INVALID_CARD_LAST4",
        message: "cardLast4 debe contener exactamente 4 dígitos.",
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

  if (
    shift.publicKeySpkiB64Url.length > 0 &&
    input.signingKeyPair.publicKeySpkiB64Url !== shift.publicKeySpkiB64Url
  ) {
    return {
      ok: false,
      code: "SIGNING_KEY_MISMATCH",
      message: "La llave Ed25519 no corresponde a la llave pública del turno.",
    };
  }

  const issuedAtIso = input.issuedAtIso ?? new Date().toISOString();
  const orderId = generateUuidV7();
  const orderCode = generateMobileBoxOfficeOrderCode();
  const buyerDisplayName = (input.buyerDisplayName ?? "").trim().slice(0, 120) || "Cliente Taquilla";

  const publicKeysByVersion = new Map<number, CryptoKey>([
    [shift.keyVersion, input.signingKeyPair.publicKey],
  ]);

  const tickets: MobileBoxOfficeIssuedTicket[] = [];
  let maxVerifyDurationMs = 0;

  for (const line of computedLines) {
    for (let idx = 1; idx <= line.quantity; idx += 1) {
      const ticketId = generateUuidV7();
      const signed = await signTicketQr({
        ticketId,
        eventId: shift.eventId,
        keyVersion: shift.keyVersion,
        privateKey: input.signingKeyPair.privateKey,
      });

      const verifyStartMs = performance.now();
      const verified = await verifyTicketQr({
        payload: signed.payload,
        expectedEventId: shift.eventId,
        publicKeysByVersion,
      });
      const verifyDurationMs = performance.now() - verifyStartMs;

      if (
        !verified.ok ||
        verified.ticketId !== ticketId ||
        verified.nonceB64Url !== signed.nonceB64Url
      ) {
        return {
          ok: false,
          code: "SIGNING_VERIFICATION_FAILED",
          message: "Falló la verificación Ed25519 del boleto emitido.",
        };
      }

      if (verifyDurationMs > maxVerifyDurationMs) {
        maxVerifyDurationMs = verifyDurationMs;
      }

      tickets.push({
        ticketId,
        eventId: shift.eventId,
        tierId: line.tierId,
        tierName: line.tierName,
        ticketTypeKind: line.kind,
        seatOrUnitLabel: `${line.tierName} #${idx}`,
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

  const escposReceipt = buildMobileEscPosReceipt({
    eventTitle: shift.eventTitle,
    venueName: shift.venueName,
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

  const order: MobileBoxOfficeOrder = {
    orderId,
    orderCode,
    idempotencyKey,
    requestFingerprint,
    shiftId: shift.shiftId,
    eventId: shift.eventId,
    eventTitle: shift.eventTitle,
    buyerDisplayName,
    status: "issued",
    payment,
    items: computedLines.map((line) => ({
      tierId: line.tierId,
      tierName: line.tierName,
      quantity: line.quantity,
      unitPriceCents: line.unitPriceCents,
      lineSubtotalCents: line.lineSubtotalCents,
    })),
    tickets,
    verifiedAtIssuance: true,
    verificationDurationMs: maxVerifyDurationMs,
    escposReceipt,
    issuedAtIso,
    voidedAtIso: null,
    voidReason: null,
  };

  return {
    ok: true,
    idempotentReplay: false,
    order,
    shift: {
      ...shift,
      publicKeySpkiB64Url: shift.publicKeySpkiB64Url || input.signingKeyPair.publicKeySpkiB64Url,
      orders: [order, ...shift.orders],
    },
  };
}

export function voidMobileBoxOfficeOrder(
  shift: MobileBoxOfficeShift,
  orderId: string,
  reason = "Anulación en taquilla móvil",
  voidedAtIso = new Date().toISOString(),
): VoidMobileBoxOfficeOrderResult {
  if (shift.status !== "open") {
    return { ok: false, code: "SHIFT_CLOSED", message: "El turno móvil ya está cerrado." };
  }
  const target = shift.orders.find((ord) => ord.orderId === orderId);
  if (!target) {
    return { ok: false, code: "ORDER_NOT_FOUND", message: "Orden no encontrada en este turno." };
  }
  if (target.status === "voided") {
    return {
      ok: false,
      code: "ORDER_ALREADY_VOIDED",
      message: `La orden ${target.orderCode} ya estaba anulada.`,
    };
  }

  const cleanReason = reason.trim().slice(0, 140) || "Anulación en taquilla móvil";
  const revokedTickets: MobileBoxOfficeIssuedTicket[] = target.tickets.map((t) => ({
    ...t,
    status: "revoked",
  }));
  const revokedNonces: MobileBoxOfficeRevokedNonce[] = target.tickets.map((t) => ({
    qrNonce: t.qrNonce,
    ticketId: t.ticketId,
    orderId: target.orderId,
    revokedAtIso: voidedAtIso,
    reason: cleanReason,
  }));

  const voidedOrder: MobileBoxOfficeOrder = {
    ...target,
    status: "voided",
    tickets: revokedTickets,
    voidedAtIso,
    voidReason: cleanReason,
  };

  return {
    ok: true,
    order: voidedOrder,
    revokedNonces,
    shift: {
      ...shift,
      orders: shift.orders.map((ord) => (ord.orderId === orderId ? voidedOrder : ord)),
      revokedNonces: [...revokedNonces, ...shift.revokedNonces],
    },
  };
}

export function buildMobileShiftReconciliationReport(
  shift: MobileBoxOfficeShift,
  countedCashCentsInput: Cents,
  generatedAtIso = new Date().toISOString(),
): MobileShiftReconciliationReport {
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
  const reconciliationStatus: MobileShiftReconciliationStatus =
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

export function closeMobileBoxOfficeShift(
  shift: MobileBoxOfficeShift,
  countedCashCents: Cents,
  closedAtIso = new Date().toISOString(),
): CloseMobileBoxOfficeShiftResult {
  if (shift.status !== "open") {
    return { ok: false, code: "SHIFT_CLOSED", message: "El turno móvil ya está cerrado." };
  }
  const report = buildMobileShiftReconciliationReport(shift, countedCashCents, closedAtIso);
  return {
    ok: true,
    report,
    shift: {
      ...shift,
      status: "closed",
      closedAtIso,
      lastReconciliation: report,
    },
  };
}

export interface MobileBoxOfficeControllerOptions {
  readonly initialShift: MobileBoxOfficeShift;
  readonly signingKeyPair: EventSigningKeyPair;
  readonly walStore?: SqliteWalDriver | undefined;
  readonly printer?: ThermalPrinterTransport | undefined;
  readonly haptics?: HapticsAdapter | undefined;
  readonly reduceMotion?: boolean | undefined;
  readonly paperWidthCols?: MobileEscPosPaperCols | undefined;
}

export interface MobileBoxOfficeIssueOutcome {
  readonly result: IssueMobileBoxOfficeOrderResult;
  readonly printStatus: MobileThermalPrintStatus;
  readonly hapticFired: ExpoHapticNotificationType | null;
  readonly motionSpec: MobileBoxOfficeMotionSpec;
}

export interface MobileBoxOfficeVoidOutcome {
  readonly result: VoidMobileBoxOfficeOrderResult;
  readonly hapticFired: ExpoHapticNotificationType | null;
}

export interface MobileBoxOfficeCloseOutcome {
  readonly result: CloseMobileBoxOfficeShiftResult;
  readonly hapticFired: ExpoHapticNotificationType | null;
}

/**
 * Controlador Expo de Taquilla Presencial: orquesta turno, firma Ed25519, sincronización local WAL,
 * impresión térmica ESC/POS y retroalimentación háptica/motion acorde a `animate-expo`.
 */
export class MobileBoxOfficeController {
  private shift: MobileBoxOfficeShift;
  private readonly signingKeyPair: EventSigningKeyPair;
  private readonly walStore: SqliteWalDriver | undefined;
  private readonly printer: ThermalPrinterTransport | undefined;
  private readonly haptics: HapticsAdapter | undefined;
  private readonly paperWidthCols: MobileEscPosPaperCols;
  private reduceMotion: boolean;

  constructor(options: MobileBoxOfficeControllerOptions) {
    this.shift = options.initialShift;
    this.signingKeyPair = options.signingKeyPair;
    this.walStore = options.walStore;
    this.printer = options.printer;
    this.haptics = options.haptics;
    this.reduceMotion = options.reduceMotion ?? false;
    this.paperWidthCols = options.paperWidthCols ?? 32;
  }

  getShift(): MobileBoxOfficeShift {
    return this.shift;
  }

  getMotionSpec(): MobileBoxOfficeMotionSpec {
    return buildMobileBoxOfficeMotionSpec(this.reduceMotion);
  }

  setReduceMotion(enabled: boolean): void {
    this.reduceMotion = enabled;
  }

  private async fireHaptic(type: ExpoHapticNotificationType): Promise<ExpoHapticNotificationType | null> {
    if (!this.haptics) return null;
    try {
      await this.haptics.notificationAsync(type);
      return type;
    } catch {
      return null;
    }
  }

  async issueOrder(
    input: Omit<IssueMobileBoxOfficeOrderInput, "signingKeyPair" | "paperWidthCols">,
  ): Promise<MobileBoxOfficeIssueOutcome> {
    const result = await issueMobileBoxOfficeOrder(this.shift, {
      ...input,
      signingKeyPair: this.signingKeyPair,
      paperWidthCols: this.paperWidthCols,
    });

    const motionSpec = this.getMotionSpec();
    if (!result.ok) {
      const hapticFired = await this.fireHaptic("Error");
      return { result, printStatus: "skipped", hapticFired, motionSpec };
    }

    this.shift = result.shift;

    // Registrar boletos recién emitidos en el SQLite WAL local para escaneo offline inmediato en puerta
    if (!result.idempotentReplay && this.walStore) {
      const existingManifest = this.walStore.getEventManifest(this.shift.eventId);
      const mergedKeys: Record<number, string> = {
        ...(existingManifest?.publicKeysByVersion ?? {}),
        [this.shift.keyVersion]: this.signingKeyPair.publicKeySpkiB64Url,
      };
      this.walStore.loadManifestBatch({
        eventId: this.shift.eventId,
        eventTitle: this.shift.eventTitle,
        activeKeyVersion: this.shift.keyVersion,
        publicKeysByVersion: mergedKeys,
        cursor: existingManifest?.manifestCursor ?? `box-office:${this.shift.shiftId}`,
        tickets: result.order.tickets.map((t) => ({
          ticketId: t.ticketId,
          qrNonce: t.qrNonce,
          ticketTypeKind: t.ticketTypeKind,
          holderName: t.holderName,
          seatLabel: t.seatOrUnitLabel,
          status: "valid",
          keyVersion: t.keyVersion,
        })),
      });
    }

    let printStatus: MobileThermalPrintStatus = "skipped";
    if (!result.idempotentReplay && this.printer) {
      try {
        await this.printer.printEscPos(result.order.escposReceipt.bytes);
        printStatus = "printed";
      } catch {
        printStatus = "print_failed";
      }
    }

    const hapticFired = await this.fireHaptic(result.idempotentReplay ? "Warning" : "Success");
    return { result, printStatus, hapticFired, motionSpec };
  }

  async voidOrder(
    orderId: string,
    reason?: string,
    voidedAtIso?: string,
  ): Promise<MobileBoxOfficeVoidOutcome> {
    const result = voidMobileBoxOfficeOrder(this.shift, orderId, reason, voidedAtIso);
    if (!result.ok) {
      const hapticFired = await this.fireHaptic("Error");
      return { result, hapticFired };
    }

    this.shift = result.shift;

    if (this.walStore && result.revokedNonces.length > 0) {
      const revokedMs = Date.parse(result.order.voidedAtIso ?? "") || Date.now();
      this.walStore.revokeNonces(
        this.shift.eventId,
        result.revokedNonces.map((r) => ({
          qrNonce: r.qrNonce,
          reason: r.reason,
          revokedAtMs: revokedMs,
        })),
      );
    }

    const hapticFired = await this.fireHaptic("Warning");
    return { result, hapticFired };
  }

  previewReconciliation(
    countedCashCents: Cents,
    generatedAtIso?: string,
  ): MobileShiftReconciliationReport {
    return buildMobileShiftReconciliationReport(this.shift, countedCashCents, generatedAtIso);
  }

  async closeShift(
    countedCashCents: Cents,
    closedAtIso?: string,
  ): Promise<MobileBoxOfficeCloseOutcome> {
    const result = closeMobileBoxOfficeShift(this.shift, countedCashCents, closedAtIso);
    if (!result.ok) {
      const hapticFired = await this.fireHaptic("Error");
      return { result, hapticFired };
    }

    this.shift = result.shift;
    const hapticType: ExpoHapticNotificationType =
      result.report.reconciliationStatus === "balanced" ? "Success" : "Warning";
    const hapticFired = await this.fireHaptic(hapticType);
    return { result, hapticFired };
  }
}
