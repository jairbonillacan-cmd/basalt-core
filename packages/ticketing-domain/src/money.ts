/**
 * Golden Path GP-1 — Motor financiero determinista en centavos (BIGINT, cero float).
 * Cumple ADR-005, PRD §7.2 (PROFECO + IVA 16%) y sensores eventos/no-float-money-ops.
 */

export type Cents = bigint & { readonly __brand: "Cents" };
export type BasisPoints = bigint & { readonly __brand: "BasisPoints" };

export type LineItemKind = "general" | "seated" | "table" | "cortesia" | "addon";
export type PaymentMethod =
  | "card"
  | "apple_pay"
  | "google_pay"
  | "spei"
  | "mp_wallet"
  | "oxxo"
  | "cash"
  | "free";
export type FeeBearer = "buyer" | "organizer" | "split";

export type MoneyErrorCode =
  | "INVALID_MONEY_AMOUNT"
  | "INVALID_BPS"
  | "INVALID_QUANTITY"
  | "EMPTY_ORDER_ITEMS"
  | "INVALID_COURTESY_PRICE"
  | "INVALID_PAYMENT_METHOD_FOR_AMOUNT"
  | "MISSING_SPLIT_BPS"
  | "DISCOUNT_EXCEEDS_SUBTOTAL"
  | "FEES_EXCEED_NET_TICKET"
  | "UNSAFE_INTEGER_OVERFLOW";

export class MoneyDomainError extends Error {
  readonly code: MoneyErrorCode;

  constructor(code: MoneyErrorCode, message: string) {
    super(message);
    this.name = "MoneyDomainError";
    this.code = code;
  }
}

export const ZERO_CENTS = 0n as Cents;
export const MX_VAT_BPS = 1600n as BasisPoints;
export const MAX_BPS = 10_000n;
const HALF_BPS = 5_000n;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export function cents(value: bigint | number): Cents {
  if (typeof value === "bigint") {
    if (value < 0n) {
      throw new MoneyDomainError("INVALID_MONEY_AMOUNT", `Monto en centavos negativo prohibido: ${value}`);
    }
    return value as Cents;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new MoneyDomainError("INVALID_MONEY_AMOUNT", `Monto en centavos inválido (debe ser entero seguro >= 0): ${value}`);
  }
  return BigInt(value) as Cents;
}

export function basisPoints(value: bigint | number): BasisPoints {
  const big =
    typeof value === "bigint"
      ? value
      : Number.isSafeInteger(value)
        ? BigInt(value)
        : -1n;
  if (big < 0n || big > MAX_BPS) {
    throw new MoneyDomainError("INVALID_BPS", `Basis points fuera de rango [0..10000]: ${value}`);
  }
  return big as BasisPoints;
}

export function addCents(a: Cents, b: Cents): Cents {
  return (a + b) as Cents;
}

export function subCents(a: Cents, b: Cents): Cents {
  if (b > a) {
    throw new MoneyDomainError("INVALID_MONEY_AMOUNT", `Resta monetaria produciría saldo negativo (${a} - ${b}).`);
  }
  return (a - b) as Cents;
}

/**
 * Redondeo entero determinista half-up sobre basis points (10_000n = 100%).
 */
export function roundBps(amount: Cents, bps: BasisPoints): Cents {
  if (amount === 0n || bps === 0n) return ZERO_CENTS;
  return ((amount * bps + HALF_BPS) / MAX_BPS) as Cents;
}

export function toSafeNumber(amount: Cents): number {
  if (amount > MAX_SAFE_BIGINT) {
    throw new MoneyDomainError("UNSAFE_INTEGER_OVERFLOW", `Cents excede Number.MAX_SAFE_INTEGER: ${amount}`);
  }
  return Number(amount);
}

/**
 * Formatea centavos MXN con aritmética puramente entera (cero divisiones flotantes).
 */
export function formatMxnCents(amount: Cents): string {
  const whole = amount / 100n;
  const frac = (amount % 100n).toString().padStart(2, "0");
  const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `$${wholeStr}.${frac} MXN`;
}

export interface PlatformFeeSchedule {
  readonly ticketBps: BasisPoints;
  readonly ticketFixedCents: Cents;
  readonly tableBps: BasisPoints;
  readonly tableFixedCents: Cents;
  readonly vatBps: BasisPoints;
}

export const DEFAULT_PLATFORM_SCHEDULE: PlatformFeeSchedule = {
  ticketBps: 500n as BasisPoints,
  ticketFixedCents: 500n as Cents,
  tableBps: 300n as BasisPoints,
  tableFixedCents: 500n as Cents,
  vatBps: MX_VAT_BPS,
};

export interface GatewayFeeRate {
  readonly bps: BasisPoints;
  readonly fixedCents: Cents;
}

export const DEFAULT_GATEWAY_RATES: Readonly<Record<PaymentMethod, GatewayFeeRate>> = {
  card: { bps: 360n as BasisPoints, fixedCents: 300n as Cents },
  apple_pay: { bps: 360n as BasisPoints, fixedCents: 300n as Cents },
  google_pay: { bps: 360n as BasisPoints, fixedCents: 300n as Cents },
  spei: { bps: 0n as BasisPoints, fixedCents: 700n as Cents },
  mp_wallet: { bps: 349n as BasisPoints, fixedCents: 400n as Cents },
  oxxo: { bps: 0n as BasisPoints, fixedCents: 1200n as Cents },
  cash: { bps: 0n as BasisPoints, fixedCents: 0n as Cents },
  free: { bps: 0n as BasisPoints, fixedCents: 0n as Cents },
};

export interface PricingLineInput {
  readonly kind: LineItemKind;
  readonly unitPriceCents: Cents;
  readonly quantity: number;
}

export interface PricingCalculationInput {
  readonly items: readonly PricingLineInput[];
  readonly method: PaymentMethod;
  readonly feeBearer?: FeeBearer;
  readonly splitBuyerBps?: BasisPoints;
  readonly discountCents?: Cents;
  readonly platformSchedule?: PlatformFeeSchedule;
  readonly gatewayRateOverride?: GatewayFeeRate;
}

export interface LineBreakdown {
  readonly kind: LineItemKind;
  readonly quantity: number;
  readonly unitPriceCents: Cents;
  readonly lineSubtotalCents: Cents;
  readonly linePlatformFeeCents: Cents;
}

export interface OrderPricingBreakdown {
  readonly lines: readonly LineBreakdown[];
  readonly ticketSubtotalCents: Cents;
  readonly discountCents: Cents;
  readonly netTicketCents: Cents;
  readonly platformFeeCents: Cents;
  readonly platformVatCents: Cents;
  readonly gatewayFeeCents: Cents;
  readonly gatewayVatCents: Cents;
  readonly totalFeesCents: Cents;
  readonly buyerFeeShareCents: Cents;
  readonly organizerFeeShareCents: Cents;
  readonly buyerTotalCents: Cents;
  readonly organizerNetCents: Cents;
  readonly applicationFeeCents: Cents;
  readonly speiSavingsCents: Cents;
}

function computeGatewayFee(netTicketCents: Cents, rate: GatewayFeeRate): Cents {
  return addCents(roundBps(netTicketCents, rate.bps), rate.fixedCents);
}

function computeOrderCore(
  items: readonly PricingLineInput[],
  method: PaymentMethod,
  feeBearer: FeeBearer,
  splitBuyerBps: BasisPoints,
  discountCents: Cents,
  schedule: PlatformFeeSchedule,
  gatewayRate: GatewayFeeRate,
): Omit<OrderPricingBreakdown, "speiSavingsCents"> {
  if (items.length === 0) {
    throw new MoneyDomainError("EMPTY_ORDER_ITEMS", "La orden debe contener al menos una línea.");
  }

  let ticketSubtotal = ZERO_CENTS;
  const rawLines: Array<{
    kind: LineItemKind;
    quantity: number;
    unitPriceCents: Cents;
    lineSubtotalCents: Cents;
  }> = [];

  for (const item of items) {
    if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0) {
      throw new MoneyDomainError("INVALID_QUANTITY", `Cantidad inválida en línea: ${item.quantity}`);
    }
    const safeUnitPrice = cents(item.unitPriceCents);
    if (item.kind === "cortesia" && safeUnitPrice > 0n) {
      throw new MoneyDomainError(
        "INVALID_COURTESY_PRICE",
        `Una línea de cortesía debe tener precio $0.00 MXN (recibido: ${safeUnitPrice}).`,
      );
    }
    const lineSubtotal = (safeUnitPrice * BigInt(item.quantity)) as Cents;
    ticketSubtotal = addCents(ticketSubtotal, lineSubtotal);
    rawLines.push({
      kind: item.kind,
      quantity: item.quantity,
      unitPriceCents: safeUnitPrice,
      lineSubtotalCents: lineSubtotal,
    });
  }

  const safeDiscount = cents(discountCents);
  if (safeDiscount > ticketSubtotal) {
    throw new MoneyDomainError(
      "DISCOUNT_EXCEEDS_SUBTOTAL",
      `El descuento (${safeDiscount}) excede el subtotal (${ticketSubtotal}).`,
    );
  }

  const netTicketCents = subCents(ticketSubtotal, safeDiscount);

  // Orden gratuita o descuento 100%: cero comisiones ni IVA
  if (netTicketCents === 0n) {
    return {
      lines: rawLines.map((line) => ({ ...line, linePlatformFeeCents: ZERO_CENTS })),
      ticketSubtotalCents: ticketSubtotal,
      discountCents: safeDiscount,
      netTicketCents: ZERO_CENTS,
      platformFeeCents: ZERO_CENTS,
      platformVatCents: ZERO_CENTS,
      gatewayFeeCents: ZERO_CENTS,
      gatewayVatCents: ZERO_CENTS,
      totalFeesCents: ZERO_CENTS,
      buyerFeeShareCents: ZERO_CENTS,
      organizerFeeShareCents: ZERO_CENTS,
      buyerTotalCents: ZERO_CENTS,
      organizerNetCents: ZERO_CENTS,
      applicationFeeCents: ZERO_CENTS,
    };
  }

  // Fail-closed: jamás permitir method="free" sobre una orden con monto neto > 0
  if (method === "free") {
    throw new MoneyDomainError(
      "INVALID_PAYMENT_METHOD_FOR_AMOUNT",
      `El método "free" solo es válido cuando netTicketCents === 0 (recibido: ${netTicketCents}).`,
    );
  }

  // Distribución proporcional exacta (Hamilton / mayor residuo):
  // Dado 0 < safeDiscount < ticketSubtotal, para toda línea pagada (s_i > 0):
  // floor(D * s_i / S) <= s_i - 1, garantizando que repartir el residuo (+1c por línea)
  // jamás excede s_i y conserva sum(d_i) === safeDiscount exactamente al centavo.
  const lineDiscounts: Cents[] = rawLines.map(() => ZERO_CENTS);
  if (safeDiscount > 0n) {
    let assigned = ZERO_CENTS;
    const remainders: Array<{ idx: number; rem: bigint }> = [];
    for (const [idx, line] of rawLines.entries()) {
      if (line.lineSubtotalCents === 0n) continue;
      const numerator = safeDiscount * line.lineSubtotalCents;
      const floorDisc = (numerator / ticketSubtotal) as Cents;
      lineDiscounts[idx] = floorDisc;
      assigned = addCents(assigned, floorDisc);
      remainders.push({ idx, rem: numerator % ticketSubtotal });
    }
    const leftover = subCents(safeDiscount, assigned);
    if (leftover > 0n) {
      remainders.sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.idx - b.idx));
      const extraCount = Number(leftover);
      for (let i = 0; i < extraCount; i += 1) {
        const targetIdx = remainders[i]!.idx;
        lineDiscounts[targetIdx] = addCents(lineDiscounts[targetIdx]!, 1n as Cents);
      }
    }
  }

  let platformFeeCents = ZERO_CENTS;
  const lines: LineBreakdown[] = rawLines.map((line, idx) => {
    if (line.lineSubtotalCents === 0n) {
      return { ...line, linePlatformFeeCents: ZERO_CENTS };
    }
    const discountedLineAmount = subCents(line.lineSubtotalCents, lineDiscounts[idx]!);
    if (discountedLineAmount === 0n) {
      return { ...line, linePlatformFeeCents: ZERO_CENTS };
    }

    const bps = line.kind === "table" ? schedule.tableBps : schedule.ticketBps;
    const fixedPerUnit = line.kind === "table" ? schedule.tableFixedCents : schedule.ticketFixedCents;
    const lineFee = addCents(
      roundBps(discountedLineAmount, bps),
      (fixedPerUnit * BigInt(line.quantity)) as Cents,
    );
    platformFeeCents = addCents(platformFeeCents, lineFee);
    return { ...line, linePlatformFeeCents: lineFee };
  });

  const platformVatCents = roundBps(platformFeeCents, schedule.vatBps);
  const gatewayFeeCents = computeGatewayFee(netTicketCents, gatewayRate);
  const gatewayVatCents = roundBps(gatewayFeeCents, schedule.vatBps);
  const totalFeesCents = addCents(
    addCents(platformFeeCents, platformVatCents),
    addCents(gatewayFeeCents, gatewayVatCents),
  );

  let buyerFeeShareCents: Cents;
  let organizerFeeShareCents: Cents;
  if (feeBearer === "buyer") {
    buyerFeeShareCents = totalFeesCents;
    organizerFeeShareCents = ZERO_CENTS;
  } else if (feeBearer === "organizer") {
    buyerFeeShareCents = ZERO_CENTS;
    organizerFeeShareCents = totalFeesCents;
  } else {
    buyerFeeShareCents = roundBps(totalFeesCents, splitBuyerBps);
    organizerFeeShareCents = subCents(totalFeesCents, buyerFeeShareCents);
  }

  if (organizerFeeShareCents > netTicketCents) {
    throw new MoneyDomainError(
      "FEES_EXCEED_NET_TICKET",
      `Las comisiones absorbidas por el organizador (${organizerFeeShareCents}) superan el neto del boleto (${netTicketCents}).`,
    );
  }

  const buyerTotalCents = addCents(netTicketCents, buyerFeeShareCents);
  const organizerNetCents = subCents(netTicketCents, organizerFeeShareCents);
  const applicationFeeCents = addCents(platformFeeCents, platformVatCents);

  return {
    lines,
    ticketSubtotalCents: ticketSubtotal,
    discountCents: safeDiscount,
    netTicketCents,
    platformFeeCents,
    platformVatCents,
    gatewayFeeCents,
    gatewayVatCents,
    totalFeesCents,
    buyerFeeShareCents,
    organizerFeeShareCents,
    buyerTotalCents,
    organizerNetCents,
    applicationFeeCents,
  };
}

/**
 * Calcula el desglose contable completo de una orden al centavo (BIGINT).
 * Invariante garantizada:
 * buyerTotalCents === organizerNetCents + platformFeeCents + platformVatCents + gatewayFeeCents + gatewayVatCents
 */
export function calculateOrderBreakdown(input: PricingCalculationInput): OrderPricingBreakdown {
  const feeBearer = input.feeBearer ?? "buyer";
  if (feeBearer === "split" && input.splitBuyerBps === undefined) {
    throw new MoneyDomainError("MISSING_SPLIT_BPS", 'feeBearer="split" requiere especificar splitBuyerBps.');
  }
  const splitBuyerBps =
    input.splitBuyerBps !== undefined ? basisPoints(input.splitBuyerBps) : (10_000n as BasisPoints);
  const discountCents = input.discountCents ?? ZERO_CENTS;
  const schedule = input.platformSchedule ?? DEFAULT_PLATFORM_SCHEDULE;
  const gatewayRate = input.gatewayRateOverride ?? DEFAULT_GATEWAY_RATES[input.method];

  const core = computeOrderCore(
    input.items,
    input.method,
    feeBearer,
    splitBuyerBps,
    discountCents,
    schedule,
    gatewayRate,
  );

  let speiSavingsCents = ZERO_CENTS;
  if (input.method === "spei" && core.netTicketCents > 0n) {
    const cardGatewayFee = computeGatewayFee(core.netTicketCents, DEFAULT_GATEWAY_RATES.card);
    const cardGatewayVat = roundBps(cardGatewayFee, schedule.vatBps);
    const cardGatewayTotal = addCents(cardGatewayFee, cardGatewayVat);
    const speiGatewayTotal = addCents(core.gatewayFeeCents, core.gatewayVatCents);
    if (cardGatewayTotal > speiGatewayTotal) {
      speiSavingsCents = subCents(cardGatewayTotal, speiGatewayTotal);
    }
  }

  return {
    ...core,
    speiSavingsCents,
  };
}
