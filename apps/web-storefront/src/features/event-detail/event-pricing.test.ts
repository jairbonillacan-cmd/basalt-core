import {
  calculateOrderBreakdown,
  cents,
  formatMxnCents,
} from "@eventos/ticketing-domain/money";
import { describe, expect, it } from "vitest";
import {
  buildEventDetailJsonLd,
  computeEventCartPricing,
  parseDateBadgeParts,
  resolveStorefrontEventDetail,
  serializeJsonLdSafe,
} from "./event-pricing";

describe("apps/web-storefront/src/features/event-detail/event-pricing - @rf02-holds storefront parity", () => {
  it("computes cent-exact mixed cart (2x General 2x1 + 1x Mesa VIP + NOCHE10) matching @eventos/ticketing-domain", () => {
    const detail = resolveStorefrontEventDetail("solaris-sessions-vinicola-el-marques");
    expect(detail).not.toBeNull();
    if (!detail) return;

    const generalPhase2 = detail.ticketTypes[0]!.phases[1]!;
    const tablePhase = detail.ticketTypes[1]!.phases[0]!;
    expect(generalPhase2.status).toBe("active");
    expect(generalPhase2.autoAdvanced).toBe(true);
    expect(generalPhase2.promo2x1).toBe(true);

    const summary = computeEventCartPricing({
      detail,
      quantities: {
        [generalPhase2.id]: 2,
        [tablePhase.id]: 1,
      },
      method: "spei",
      appliedPromoCode: "NOCHE10",
    });

    expect(summary).not.toBeNull();
    if (!summary) return;

    expect(summary.isMixedCart).toBe(true);
    expect(summary.promo2x1FreeQtyTotal).toBe(1);
    expect(summary.promo2x1DiscountCents).toBe(cents(95_000));
    expect(summary.promoCodeDiscountCents).toBe(cents(109_500));
    expect(summary.totalDiscountCents).toBe(cents(204_500));

    const refSpei = calculateOrderBreakdown({
      items: [
        { kind: "general", unitPriceCents: cents(95_000), quantity: 2 },
        { kind: "table", unitPriceCents: cents(1_000_000), quantity: 1 },
      ],
      method: "spei",
      feeBearer: "buyer",
      discountCents: cents(204_500),
    });
    const refCard = calculateOrderBreakdown({
      items: [
        { kind: "general", unitPriceCents: cents(95_000), quantity: 2 },
        { kind: "table", unitPriceCents: cents(1_000_000), quantity: 1 },
      ],
      method: "card",
      feeBearer: "buyer",
      discountCents: cents(204_500),
    });

    expect(summary.speiBreakdown.buyerTotalCents).toBe(refSpei.buyerTotalCents);
    expect(summary.cardBreakdown.buyerTotalCents).toBe(refCard.buyerTotalCents);
    expect(summary.potentialSpeiSavingsCents).toBe(refSpei.speiSavingsCents);

    // Verificar exactamente contra strings MXN formateados
    expect(formatMxnCents(summary.speiBreakdown.buyerTotalCents)).toBe("$10,259.98 MXN");
    expect(formatMxnCents(summary.potentialSpeiSavingsCents)).toBe("$406.90 MXN");
    expect(formatMxnCents(summary.cardBreakdown.buyerTotalCents)).toBe("$10,666.88 MXN");
  });

  it("parses DateBadge parts deterministically and builds Event + BreadcrumbList JSON-LD", () => {
    expect(parseDateBadgeParts("2026-12-19T16:00:00-06:00")).toEqual({ month: "DIC", day: "19" });
    expect(parseDateBadgeParts("2027-01-23T15:00:00-06:00")).toEqual({ month: "ENE", day: "23" });

    const detail = resolveStorefrontEventDetail("solaris-sessions-vinicola-el-marques")!;
    const ld = buildEventDetailJsonLd("https://eventos.now", detail) as {
      "@graph": Array<Record<string, unknown>>;
    };
    expect(ld["@graph"].some((n) => n["@type"] === "Event")).toBe(true);
    expect(ld["@graph"].some((n) => n["@type"] === "BreadcrumbList")).toBe(true);
    expect(resolveStorefrontEventDetail("slug-inexistente-404")).toBeNull();

    // Anti-XSS: escapar </script>, <, >, &, \u2028 y \u2029 en JSON-LD SSR manteniendo JSON válido
    const malicious = {
      name: 'Show </script><script>alert("xss")</script> & Live\u2028\u2029',
    };
    const serialized = serializeJsonLdSafe(malicious);
    expect(serialized).not.toContain("<");
    expect(serialized).not.toContain(">");
    expect(serialized).not.toContain("&");
    expect(serialized).not.toContain("\u2028");
    expect(serialized).not.toContain("\u2029");
    expect(JSON.parse(serialized)).toEqual(malicious);
  });
});
