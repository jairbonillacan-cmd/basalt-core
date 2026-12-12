/**
 * F1-005 — Motor de cálculo de carrito mixto, promociones 2x1/códigos y comisiones MXN en BIGINT.
 * Se carga de forma diferida dentro de `EventPurchasePanel` al seleccionar al menos 1 boleto.
 */

import {
  ZERO_CENTS,
  addCents,
  basisPoints,
  calculateOrderBreakdown,
  cents,
  formatMxnCents,
  roundBps,
  subCents,
  type Cents,
  type LineItemKind,
  type OrderPricingBreakdown,
  type PaymentMethod,
} from "@eventos/ticketing-domain/money";
import type {
  StorefrontEventDetail,
  StorefrontPhase,
  StorefrontPromoRule,
} from "./event-detail-data";

export {
  buildEventDetailJsonLd,
  parseDateBadgeParts,
  resolveStorefrontEventDetail,
  type StorefrontEventDetail,
} from "./event-detail-data";
export { serializeJsonLdSafe } from "../../utils/jsonld-safe";

export type StorefrontPaymentMethod = Extract<PaymentMethod, "spei" | "card">;

interface CartSelectionLine {
  readonly phase: StorefrontPhase;
  readonly kind: Extract<LineItemKind, "general" | "table">;
  readonly qty: number;
  readonly lineSubtotalCents: Cents;
  readonly promo2x1FreeQty: number;
  readonly promo2x1DiscountCents: Cents;
}

export interface CartPricingSummary {
  readonly lines: readonly CartSelectionLine[];
  readonly totalQty: number;
  readonly isMixedCart: boolean;
  readonly ticketSubtotalCents: Cents;
  readonly promo2x1FreeQtyTotal: number;
  readonly promo2x1DiscountCents: Cents;
  readonly promoCodeApplied: StorefrontPromoRule | null;
  readonly promoCodeDiscountCents: Cents;
  readonly promoValidationError: string | null;
  readonly totalDiscountCents: Cents;
  readonly activeBreakdown: OrderPricingBreakdown;
  readonly speiBreakdown: OrderPricingBreakdown;
  readonly cardBreakdown: OrderPricingBreakdown;
  readonly potentialSpeiSavingsCents: Cents;
}

/**
 * Calcula el desglose del carrito mixto + 2x1 + código promo 100 % en BIGINT (`@eventos/ticketing-domain/money`).
 */
export function computeEventCartPricing(input: {
  readonly detail: StorefrontEventDetail;
  readonly quantities: Readonly<Record<string, number>>;
  readonly method: StorefrontPaymentMethod;
  readonly appliedPromoCode: string | null;
}): CartPricingSummary | null {
  const lines: CartSelectionLine[] = [];
  let totalQty = 0;
  let hasTable = false;
  let hasGeneral = false;
  let ticketSubtotalCents = ZERO_CENTS;
  let promo2x1DiscountCents = ZERO_CENTS;
  let promo2x1FreeQtyTotal = 0;

  for (const tt of input.detail.ticketTypes) {
    for (const phase of tt.phases) {
      if (phase.status !== "active") continue;
      const qty = input.quantities[phase.id] ?? 0;
      if (qty <= 0) continue;

      const unitPrice = cents(phase.priceCents);
      const lineSubtotal = (unitPrice * BigInt(qty)) as Cents;
      const freeBig = phase.promo2x1 ? BigInt(qty) / 2n : 0n;
      const line2x1 = (freeBig * unitPrice) as Cents;

      ticketSubtotalCents = addCents(ticketSubtotalCents, lineSubtotal);
      promo2x1DiscountCents = addCents(promo2x1DiscountCents, line2x1);
      promo2x1FreeQtyTotal += Number(freeBig);
      totalQty += qty;

      if (tt.kind === "table") hasTable = true;
      else hasGeneral = true;

      lines.push({
        phase,
        kind: tt.kind,
        qty,
        lineSubtotalCents: lineSubtotal,
        promo2x1FreeQty: Number(freeBig),
        promo2x1DiscountCents: line2x1,
      });
    }
  }

  if (lines.length === 0) return null;

  const after2x1 = subCents(ticketSubtotalCents, promo2x1DiscountCents);
  let promoCodeApplied: StorefrontPromoRule | null = null;
  let promoCodeDiscountCents = ZERO_CENTS;
  let promoValidationError: string | null = null;

  if (input.appliedPromoCode) {
    const normalized = input.appliedPromoCode.trim().toUpperCase();
    const rule = input.detail.promoRules.find((r) => r.code.toUpperCase() === normalized);
    if (!rule) {
      promoValidationError = `El código "${normalized}" no es válido para este evento.`;
    } else if (after2x1 < cents(rule.minPurchaseCents)) {
      promoValidationError = `El código "${rule.code}" aplica a partir de ${formatMxnCents(cents(rule.minPurchaseCents))}.`;
    } else {
      const rawPromo =
        rule.discountType === "percent_bps"
          ? roundBps(after2x1, basisPoints(rule.discountValue))
          : cents(rule.discountValue);
      promoCodeDiscountCents = rawPromo > after2x1 ? after2x1 : rawPromo;
      promoCodeApplied = rule;
    }
  }

  let totalDiscountCents = addCents(promo2x1DiscountCents, promoCodeDiscountCents);
  if (totalDiscountCents > ticketSubtotalCents) {
    totalDiscountCents = ticketSubtotalCents;
  }

  const netTicketCents = subCents(ticketSubtotalCents, totalDiscountCents);
  const pricingLines = lines.map((line) => ({
    kind: line.kind,
    unitPriceCents: cents(line.phase.priceCents),
    quantity: line.qty,
  }));

  const speiBreakdown = calculateOrderBreakdown({
    items: pricingLines,
    method: netTicketCents === 0n ? "free" : "spei",
    feeBearer: "buyer",
    discountCents: totalDiscountCents,
  });

  const cardBreakdown = calculateOrderBreakdown({
    items: pricingLines,
    method: netTicketCents === 0n ? "free" : "card",
    feeBearer: "buyer",
    discountCents: totalDiscountCents,
  });

  const activeBreakdown = input.method === "spei" ? speiBreakdown : cardBreakdown;

  return {
    lines,
    totalQty,
    isMixedCart: hasTable && hasGeneral,
    ticketSubtotalCents,
    promo2x1FreeQtyTotal,
    promo2x1DiscountCents,
    promoCodeApplied,
    promoCodeDiscountCents,
    promoValidationError,
    totalDiscountCents,
    activeBreakdown,
    speiBreakdown,
    cardBreakdown,
    potentialSpeiSavingsCents: speiBreakdown.speiSavingsCents,
  };
}
