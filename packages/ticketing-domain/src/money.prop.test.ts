import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  DEFAULT_GATEWAY_RATES,
  DEFAULT_PLATFORM_SCHEDULE,
  MoneyDomainError,
  ZERO_CENTS,
  addCents,
  basisPoints,
  calculateOrderBreakdown,
  cents,
  formatMxnCents,
  roundBps,
  subCents,
  toSafeNumber,
  type FeeBearer,
  type LineItemKind,
  type PaymentMethod,
} from "./money";

declare const __INVARIANT_RUNS__: number;
const NUM_RUNS = __INVARIANT_RUNS__;

describe("money.ts — Golden Path GP-1 (Cents BIGINT + IVA 16%)", () => {
  it("matches every single PRD §7.2 Mexico unit-economics benchmark to the exact centavo", () => {
    // 1. Boleto Club ($500) — Tarjeta: $30 svc + $21 gw + $8.16 IVA = $559.16
    const clubCard = calculateOrderBreakdown({
      items: [{ kind: "general", unitPriceCents: cents(50_000), quantity: 1 }],
      method: "card",
    });
    expect(clubCard.platformFeeCents).toBe(3_000n);
    expect(clubCard.gatewayFeeCents).toBe(2_100n);
    expect(clubCard.platformVatCents + clubCard.gatewayVatCents).toBe(816n);
    expect(clubCard.buyerTotalCents).toBe(55_916n);
    expect(clubCard.organizerNetCents).toBe(50_000n);
    expect(formatMxnCents(clubCard.buyerTotalCents)).toBe("$559.16 MXN");

    // 2. Concierto ($1,000) — Tarjeta: $55 svc + $39 gw + $15.04 IVA = $1,109.04
    const concertCard = calculateOrderBreakdown({
      items: [{ kind: "general", unitPriceCents: cents(100_000), quantity: 1 }],
      method: "apple_pay",
    });
    expect(concertCard.platformFeeCents).toBe(5_500n);
    expect(concertCard.gatewayFeeCents).toBe(3_900n);
    expect(concertCard.platformVatCents + concertCard.gatewayVatCents).toBe(1_504n);
    expect(concertCard.buyerTotalCents).toBe(110_904n);
    expect(formatMxnCents(concertCard.buyerTotalCents)).toBe("$1,109.04 MXN");

    // 3. Concierto ($1,000) — SPEI: $55 svc + $7 gw + $9.92 IVA = $1,071.92
    const concertSpei = calculateOrderBreakdown({
      items: [{ kind: "general", unitPriceCents: cents(100_000), quantity: 1 }],
      method: "spei",
    });
    expect(concertSpei.platformFeeCents).toBe(5_500n);
    expect(concertSpei.gatewayFeeCents).toBe(700n);
    expect(concertSpei.platformVatCents + concertSpei.gatewayVatCents).toBe(992n);
    expect(concertSpei.buyerTotalCents).toBe(107_192n);
    expect(concertSpei.speiSavingsCents).toBe(3_712n); // $37.12 ahorro exacto vs tarjeta
    expect(formatMxnCents(concertSpei.buyerTotalCents)).toBe("$1,071.92 MXN");

    // 4. Mesa VIP ($10,000) — Tarjeta: $305 svc + $363 gw + $106.88 IVA = $10,774.88
    const vipCard = calculateOrderBreakdown({
      items: [{ kind: "table", unitPriceCents: cents(1_000_000), quantity: 1 }],
      method: "card",
    });
    expect(vipCard.platformFeeCents).toBe(30_500n);
    expect(vipCard.gatewayFeeCents).toBe(36_300n);
    expect(vipCard.platformVatCents + vipCard.gatewayVatCents).toBe(10_688n);
    expect(vipCard.buyerTotalCents).toBe(1_077_488n);
    expect(formatMxnCents(vipCard.buyerTotalCents)).toBe("$10,774.88 MXN");

    // 5. Mesa VIP ($10,000) — SPEI: $305 svc + $7 gw + $49.92 IVA = $10,361.92
    const vipSpei = calculateOrderBreakdown({
      items: [{ kind: "table", unitPriceCents: cents(1_000_000), quantity: 1 }],
      method: "spei",
    });
    expect(vipSpei.platformFeeCents).toBe(30_500n);
    expect(vipSpei.gatewayFeeCents).toBe(700n);
    expect(vipSpei.platformVatCents + vipSpei.gatewayVatCents).toBe(4_992n);
    expect(vipSpei.buyerTotalCents).toBe(1_036_192n);
    expect(vipSpei.speiSavingsCents).toBe(41_296n); // $412.96 ahorro exacto vs tarjeta
    expect(vipSpei.applicationFeeCents).toBe(35_380n); // $305 + $48.80 IVA
    expect(formatMxnCents(vipSpei.buyerTotalCents)).toBe("$10,361.92 MXN");
  });

  it("handles mixed carts, Hamilton remainder discounts (incl. 1-cent trailing lines), free orders, and fee bearers", () => {
    const mixed = calculateOrderBreakdown({
      items: [
        { kind: "table", unitPriceCents: cents(650_000), quantity: 1 },
        { kind: "general", unitPriceCents: cents(100_000), quantity: 2 },
        { kind: "cortesia", unitPriceCents: ZERO_CENTS, quantity: 2 },
      ],
      method: "spei",
      discountCents: cents(50_000),
      feeBearer: "split",
      splitBuyerBps: basisPoints(5000),
    });
    expect(mixed.lines[2]?.linePlatformFeeCents).toBe(0n);
    expect(mixed.buyerTotalCents).toBe(
      mixed.organizerNetCents +
        mixed.platformFeeCents +
        mixed.platformVatCents +
        mixed.gatewayFeeCents +
        mixed.gatewayVatCents,
    );

    // 100% discounted or free order yields $0.00 across all fields
    const free = calculateOrderBreakdown({
      items: [{ kind: "cortesia", unitPriceCents: ZERO_CENTS, quantity: 2 }],
      method: "free",
    });
    expect(free.buyerTotalCents).toBe(0n);
    expect(free.platformFeeCents).toBe(0n);
    expect(free.speiSavingsCents).toBe(0n);

    // Cash (taquilla) with paid subtotal produces $0 gateway fee and organizer absorption works cleanly
    const cashTaquilla = calculateOrderBreakdown({
      items: [{ kind: "general", unitPriceCents: cents(10_000), quantity: 1 }],
      method: "cash",
      feeBearer: "organizer",
    });
    expect(cashTaquilla.gatewayFeeCents).toBe(0n);
    expect(cashTaquilla.buyerTotalCents).toBe(10_000n);

    // Regression (Tier Rojo Audit #3): 200c discount across [100c, 100c, 1c] MUST NOT crash
    // Hamilton largest-remainder assigns discounts [100c, 99c, 1c] -> net [0c, 1c, 0c]
    const extremeTrailingLine = calculateOrderBreakdown({
      items: [
        { kind: "general", unitPriceCents: cents(100), quantity: 1 },
        { kind: "general", unitPriceCents: cents(100), quantity: 1 },
        { kind: "general", unitPriceCents: cents(1), quantity: 1 },
      ],
      method: "spei",
      discountCents: cents(200),
      gatewayRateOverride: { bps: basisPoints(0), fixedCents: ZERO_CENTS },
      platformSchedule: {
        ...DEFAULT_PLATFORM_SCHEDULE,
        ticketFixedCents: ZERO_CENTS,
      },
    });
    expect(extremeTrailingLine.netTicketCents).toBe(1n);
    expect(extremeTrailingLine.lines[0]?.linePlatformFeeCents).toBe(0n);
    expect(extremeTrailingLine.lines[2]?.linePlatformFeeCents).toBe(0n);
    expect(extremeTrailingLine.speiSavingsCents).toBeGreaterThan(0n);

    // Exact divisible discount (leftover === 0n) with ascending remainders on another case
    const exactDivDiscount = calculateOrderBreakdown({
      items: [
        { kind: "general", unitPriceCents: cents(50_000), quantity: 1 },
        { kind: "general", unitPriceCents: cents(50_000), quantity: 1 },
      ],
      method: "card",
      discountCents: cents(20_000),
    });
    expect(exactDivDiscount.netTicketCents).toBe(80_000n);

    // SPEI on tiny nominal where card fee <= SPEI $7 flat yields 0n speiSavingsCents
    const tinySpei = calculateOrderBreakdown({
      items: [{ kind: "general", unitPriceCents: cents(5_000), quantity: 1 }],
      method: "spei",
    });
    expect(tinySpei.speiSavingsCents).toBe(0n);
  });

  it("enforces strict Tier Rojo domain guards on invalid money, courtesy pricing, free bypass, split bps, and absorption", () => {
    expect(cents(0n)).toBe(0n);
    expect(basisPoints(10_000n)).toBe(10_000n);
    expect(addCents(cents(10), cents(20))).toBe(30n);
    expect(roundBps(ZERO_CENTS, basisPoints(500))).toBe(0n);
    expect(roundBps(cents(100), basisPoints(0))).toBe(0n);
    expect(toSafeNumber(cents(1234))).toBe(1234);

    expect(() => cents(-1n)).toThrow(MoneyDomainError);
    expect(() => cents(-1)).toThrow(MoneyDomainError);
    expect(() => cents(Number.NaN)).toThrow(MoneyDomainError);
    expect(() => cents(12.34)).toThrow(MoneyDomainError);
    expect(() => basisPoints(-1)).toThrow(MoneyDomainError);
    expect(() => basisPoints(10_001)).toThrow(MoneyDomainError);
    expect(() => basisPoints(12.5)).toThrow(MoneyDomainError);
    expect(() => subCents(cents(5), cents(10))).toThrow(MoneyDomainError);
    expect(() => toSafeNumber(cents(BigInt(Number.MAX_SAFE_INTEGER) + 1n))).toThrow(MoneyDomainError);

    // Empty order rejected
    expect(() => calculateOrderBreakdown({ items: [], method: "card" })).toThrowError(
      expect.objectContaining({ code: "EMPTY_ORDER_ITEMS" }),
    );

    // Regression (Tier Rojo Audit #1): Courtesy ticket with price > $0 MUST fail-closed
    expect(() =>
      calculateOrderBreakdown({
        items: [{ kind: "cortesia", unitPriceCents: cents(100_000), quantity: 1 }],
        method: "card",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_COURTESY_PRICE" }));

    // Regression (Tier Rojo Audit #2): method="free" with netTicketCents > 0 MUST fail-closed
    expect(() =>
      calculateOrderBreakdown({
        items: [{ kind: "general", unitPriceCents: cents(10_000), quantity: 1 }],
        method: "free",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_PAYMENT_METHOD_FOR_AMOUNT" }));

    // Regression (Tier Rojo Audit #4): feeBearer="split" without splitBuyerBps MUST fail-closed
    expect(() =>
      calculateOrderBreakdown({
        items: [{ kind: "general", unitPriceCents: cents(50_000), quantity: 1 }],
        method: "card",
        feeBearer: "split",
      }),
    ).toThrowError(expect.objectContaining({ code: "MISSING_SPLIT_BPS" }));

    expect(() =>
      calculateOrderBreakdown({
        items: [{ kind: "general", unitPriceCents: cents(10_000), quantity: 0 }],
        method: "card",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_QUANTITY" }));

    expect(() =>
      calculateOrderBreakdown({
        items: [{ kind: "general", unitPriceCents: cents(10_000), quantity: 1 }],
        method: "card",
        discountCents: cents(10_001),
      }),
    ).toThrowError(expect.objectContaining({ code: "DISCOUNT_EXCEEDS_SUBTOTAL" }));

    // Organizer absorbing fees > net ticket throws FEES_EXCEED_NET_TICKET
    expect(() =>
      calculateOrderBreakdown({
        items: [{ kind: "general", unitPriceCents: cents(200), quantity: 1 }],
        method: "spei",
        feeBearer: "organizer",
      }),
    ).toThrowError(expect.objectContaining({ code: "FEES_EXCEED_NET_TICKET" }));

    // Explicit gatewayRateOverride with netTicketCents === 0 still returns 0 even with method="free"
    const zeroDiscounted = calculateOrderBreakdown({
      items: [{ kind: "general", unitPriceCents: cents(10_000), quantity: 1 }],
      method: "free",
      discountCents: cents(10_000),
      gatewayRateOverride: DEFAULT_GATEWAY_RATES.card,
    });
    expect(zeroDiscounted.netTicketCents).toBe(0n);
    expect(zeroDiscounted.buyerTotalCents).toBe(0n);

    // Paid line with 0 unit price next to paid line with > 0 unit price
    const withZeroAddon = calculateOrderBreakdown({
      items: [
        { kind: "addon", unitPriceCents: ZERO_CENTS, quantity: 1 },
        { kind: "seated", unitPriceCents: cents(50_000), quantity: 1 },
      ],
      method: "mp_wallet",
    });
    expect(withZeroAddon.lines[0]?.linePlatformFeeCents).toBe(0n);
    expect(withZeroAddon.lines[1]?.linePlatformFeeCents).toBe(3_000n);
  });

  it(`proves exact monetary conservation across ${NUM_RUNS.toLocaleString()} fast-check randomized mixed orders (full [0..subtotal] discount spectrum)`, () => {
    const kindArb = fc.constantFrom<LineItemKind>("general", "seated", "table", "cortesia", "addon");
    const paidMethodArb = fc.constantFrom<PaymentMethod>(
      "card",
      "apple_pay",
      "google_pay",
      "spei",
      "mp_wallet",
      "oxxo",
      "cash",
    );
    const bearerArb = fc.constantFrom<FeeBearer>("buyer", "organizer", "split");

    const lineArb = kindArb.chain((kind) =>
      fc.record({
        kind: fc.constant(kind),
        unitPriceCents:
          kind === "cortesia"
            ? fc.constant(ZERO_CENTS)
            : fc.integer({ min: 1, max: 2_500_000 }).map((n) => cents(n)),
        quantity: fc.integer({ min: 1, max: 8 }),
      }),
    );

    fc.assert(
      fc.property(
        fc.array(lineArb, { minLength: 1, maxLength: 6 }),
        paidMethodArb,
        bearerArb,
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.boolean(),
        (items, method, feeBearer, splitBpsNum, discountRatioBps, useNearMaxDiscount) => {
          const subtotal = items.reduce(
            (acc, item) => acc + item.unitPriceCents * BigInt(item.quantity),
            0n,
          ) as ReturnType<typeof cents>;

          // Cubre 0%, 100%, subtotal - 1c (borde Hamilton extremo) y cualquier proporción [0..10000 bps]
          const discount =
            subtotal === 0n
              ? ZERO_CENTS
              : useNearMaxDiscount
                ? subCents(subtotal, cents(1))
                : roundBps(subtotal, basisPoints(discountRatioBps));

          let res;
          try {
            res = calculateOrderBreakdown({
              items,
              method,
              feeBearer,
              ...(feeBearer === "split" ? { splitBuyerBps: basisPoints(splitBpsNum) } : {}),
              discountCents: discount,
            });
          } catch (err) {
            // En feeBearer="buyer" JAMÁS puede lanzar con inputs válidos (incluyendo descuento subtotal-1c)
            expect(feeBearer).not.toBe("buyer");
            expect(err).toBeInstanceOf(MoneyDomainError);
            expect((err as MoneyDomainError).code).toBe("FEES_EXCEED_NET_TICKET");
            return;
          }

          // Invariante 1: Conservación monetaria exacta al centavo
          const sumDistributed =
            res.organizerNetCents +
            res.platformFeeCents +
            res.platformVatCents +
            res.gatewayFeeCents +
            res.gatewayVatCents;
          expect(res.buyerTotalCents).toBe(sumDistributed);

          // Invariante 2: Ningún campo monetario negativo
          expect(res.buyerTotalCents >= 0n).toBe(true);
          expect(res.organizerNetCents >= 0n).toBe(true);
          expect(res.platformFeeCents >= 0n).toBe(true);
          expect(res.platformVatCents >= 0n).toBe(true);
          expect(res.gatewayFeeCents >= 0n).toBe(true);
          expect(res.gatewayVatCents >= 0n).toBe(true);
          expect(res.speiSavingsCents >= 0n).toBe(true);

          // Invariante 3: Exactitud de netTicketCents y applicationFeeCents
          expect(res.netTicketCents).toBe(res.ticketSubtotalCents - res.discountCents);
          expect(res.applicationFeeCents).toBe(res.platformFeeCents + res.platformVatCents);

          // Invariante 4: feeBearer = buyer garantiza 100% del neto al organizador
          if (feeBearer === "buyer") {
            expect(res.organizerNetCents).toBe(res.netTicketCents);
          }
          // Invariante 5: feeBearer = organizer garantiza comprador paga exactamente netTicketCents
          if (feeBearer === "organizer") {
            expect(res.buyerTotalCents).toBe(res.netTicketCents);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
