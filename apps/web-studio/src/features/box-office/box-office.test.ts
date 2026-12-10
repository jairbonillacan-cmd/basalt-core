/**
 * F3-002 (🟡 Tier Amarillo) — Pruebas unitarias del motor Taquilla Presencial (Box Office) en Promoter Studio:
 * 1. `cash order instant Ed25519 issuance pass` (efectivo + cambio exacto + Ed25519 <3ms + ESC/POS real + idempotencia)
 * 2. `shift reconciliation report check` (fondo inicial + efectivo + Tap-to-Pay + anulación + balanced/over/short + sanitización ESC/POS)
 */

import { describe, expect, it } from "vitest";
import { cents, formatMxnCents } from "../../../../../packages/ticketing-domain/src/money";
import { verifyTicketQr } from "../../../../../packages/ticketing-domain/src/qr-crypto";
import {
  buildShiftReconciliationReport,
  closeBoxOfficeShift,
  createBoxOfficeSigningKeyPair,
  createInitialBoxOfficeCatalog,
  createWorstCaseBoxOfficeCatalog,
  formatCentsToEditablePesos,
  formatSignedMxnCents,
  formatTicketQuantityLabel,
  generateBoxOfficeOrderCode,
  generateTapToPayTerminalRef,
  issueBoxOfficeOrder,
  openBoxOfficeShift,
  parsePesosToCents,
  voidBoxOfficeOrder,
} from "./box-office-engine";
import {
  ESC_POS_ALIGN_CENTER,
  ESC_POS_ALIGN_LEFT,
  ESC_POS_BOLD_OFF,
  ESC_POS_BOLD_ON,
  ESC_POS_FEED_3,
  ESC_POS_INIT,
  ESC_POS_PARTIAL_CUT,
  ESC_POS_QR_PREFIX,
  buildEscPosThermalReceipt,
  containsEscPosSequence,
  sanitizeEscPosText,
} from "./escpos-receipt";

const EVENT_ID = "019b04a2-8c1e-7a21-b410-9f4a20260101";
const OTHER_EVENT_ID = "019b05c3-9d2f-7b32-b410-9f4a20260102";

function mutateSignatureChar(payload: string): string {
  const parts = payload.split(".");
  const sig = parts[5]!;
  parts[5] = `${sig[0] === "A" ? "B" : "A"}${sig.slice(1)}`;
  return parts.join(".");
}

describe("F3-002 Studio Box Office engine & ESC/POS thermal receipt", () => {
  it("cash order instant Ed25519 issuance pass: exact cash change, real Ed25519 <3ms verify, valid ESC/POS bytes, and idempotency", async () => {
    const keyPair = await createBoxOfficeSigningKeyPair();
    const shift = openBoxOfficeShift({
      organizationName: "Solaris MX",
      eventId: EVENT_ID,
      eventTitle: "Solaris Sessions · Vinícola El Marqués",
      venueName: "Vinícola El Marqués, Querétaro",
      operatorName: "Carla Domínguez",
      registerLabel: "Taquilla Principal · Caja 1",
      openingFloatCents: cents(200_000),
      keyVersion: 1,
      publicKeySpkiB64Url: keyPair.publicKeySpkiB64Url,
      openedAtIso: "2026-12-10T18:00:00.000Z",
    });

    // Rechazar efectivo insuficiente (prohibido cambio negativo)
    const shortCash = await issueBoxOfficeOrder(shift, {
      idempotencyKey: "cash-insufficient-001",
      buyerDisplayName: "Sofía Velasco",
      items: [
        {
          tierId: "tier-gen",
          tierName: "Acceso General · Taquilla",
          unitPriceCents: cents(95_000),
          quantity: 2,
        },
      ],
      paymentMethod: "cash",
      cashTenderedCents: cents(150_000),
      signingKeyPair: keyPair,
      issuedAtIso: "2026-12-10T18:05:00.000Z",
    });
    expect(shortCash.ok).toBe(false);
    if (!shortCash.ok) {
      expect(shortCash.code).toBe("INSUFFICIENT_CASH_TENDERED");
    }

    // Venta en efectivo de 2 boletos x $950.00 = $1,900.00 con billete de $2,000.00 -> cambio exacto $100.00
    const issued = await issueBoxOfficeOrder(shift, {
      idempotencyKey: "cash-order-idem-001",
      buyerDisplayName: "Sofía Velasco",
      items: [
        {
          tierId: "tier-gen",
          tierName: "Acceso General · Taquilla",
          unitPriceCents: cents(95_000),
          quantity: 2,
        },
      ],
      paymentMethod: "cash",
      cashTenderedCents: cents(200_000),
      signingKeyPair: keyPair,
      issuedAtIso: "2026-12-10T18:06:00.000Z",
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;

    expect(issued.idempotentReplay).toBe(false);
    expect(issued.order.payment.totalCents).toBe(190_000n);
    expect(issued.order.payment.cashTenderedCents).toBe(200_000n);
    expect(issued.order.payment.changeDueCents).toBe(10_000n);
    expect(issued.order.tickets).toHaveLength(2);
    expect(issued.order.verifiedAtIssuance).toBe(true);

    // Verificación criptográfica Ed25519 real (< 3ms en caliente) + rechazo de manipulación / evento cruzado
    const publicKeyMap = new Map<number, CryptoKey>([[1, keyPair.publicKey]]);
    // Warm-up de WebCrypto en la primera invocación, luego medir cada verificación real
    await verifyTicketQr({
      payload: issued.order.tickets[0]!.qrPayload,
      expectedEventId: EVENT_ID,
      publicKeysByVersion: publicKeyMap,
    });

    for (const ticket of issued.order.tickets) {
      const samplesMs: number[] = [];
      let verified: Awaited<ReturnType<typeof verifyTicketQr>> | null = null;
      for (let i = 0; i < 5; i += 1) {
        const t0 = performance.now();
        verified = await verifyTicketQr({
          payload: ticket.qrPayload,
          expectedEventId: EVENT_ID,
          publicKeysByVersion: publicKeyMap,
        });
        samplesMs.push(performance.now() - t0);
      }
      const medianMs = [...samplesMs].sort((a, b) => a - b)[Math.floor(samplesMs.length / 2)]!;

      expect(verified?.ok).toBe(true);
      if (verified?.ok) {
        expect(verified.ticketId).toBe(ticket.ticketId);
        expect(verified.nonceB64Url).toBe(ticket.qrNonce);
      }
      expect(medianMs).toBeLessThan(3);

      const tampered = await verifyTicketQr({
        payload: mutateSignatureChar(ticket.qrPayload),
        expectedEventId: EVENT_ID,
        publicKeysByVersion: publicKeyMap,
      });
      expect(tampered).toEqual({ ok: false, reason: "invalid_signature" });

      const wrongEvent = await verifyTicketQr({
        payload: ticket.qrPayload,
        expectedEventId: OTHER_EVENT_ID,
        publicKeysByVersion: publicKeyMap,
      });
      expect(wrongEvent).toEqual({ ok: false, reason: "wrong_event" });
    }

    // Bytes ESC/POS reales: cabecera 0x1B 0x40, alineación, negrita, QR GS ( k, feed, corte parcial 0x1D 0x56 0x42 0x00
    const receipt = issued.order.escposReceipt;
    expect(receipt.qrCount).toBe(2);
    expect(receipt.byteLength).toBe(receipt.bytes.length);
    expect(receipt.bytes[0]).toBe(0x1b);
    expect(receipt.bytes[1]).toBe(0x40);
    expect(containsEscPosSequence(receipt.bytes, ESC_POS_INIT)).toBe(true);
    expect(containsEscPosSequence(receipt.bytes, ESC_POS_ALIGN_CENTER)).toBe(true);
    expect(containsEscPosSequence(receipt.bytes, ESC_POS_ALIGN_LEFT)).toBe(true);
    expect(containsEscPosSequence(receipt.bytes, ESC_POS_BOLD_ON)).toBe(true);
    expect(containsEscPosSequence(receipt.bytes, ESC_POS_BOLD_OFF)).toBe(true);
    expect(containsEscPosSequence(receipt.bytes, ESC_POS_QR_PREFIX)).toBe(true);
    expect(containsEscPosSequence(receipt.bytes, ESC_POS_FEED_3)).toBe(true);
    expect(containsEscPosSequence(receipt.bytes, ESC_POS_PARTIAL_CUT)).toBe(true);
    expect(Array.from(receipt.bytes.slice(-4))).toEqual([0x1d, 0x56, 0x42, 0x00]);
    expect(
      containsEscPosSequence(
        receipt.bytes,
        new TextEncoder().encode(issued.order.tickets[0]!.qrPayload),
      ),
    ).toBe(true);
    expect(receipt.previewText).toContain("$1,900.00 MXN");
    expect(receipt.previewText).toContain("$2,000.00 MXN");
    expect(receipt.previewText).toContain("$100.00 MXN");

    // Idempotencia estricta anti doble cobro: misma idempotencyKey retorna la misma orden sin duplicar caja
    const replay = await issueBoxOfficeOrder(issued.shift, {
      idempotencyKey: "cash-order-idem-001",
      buyerDisplayName: "Sofía Velasco",
      items: [
        {
          tierId: "tier-gen",
          tierName: "Acceso General · Taquilla",
          unitPriceCents: cents(95_000),
          quantity: 2,
        },
      ],
      paymentMethod: "cash",
      cashTenderedCents: cents(200_000),
      signingKeyPair: keyPair,
      issuedAtIso: "2026-12-10T18:06:01.000Z",
    });
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.order.orderId).toBe(issued.order.orderId);
    expect(replay.shift.orders).toHaveLength(1);

    // Reutilizar misma idempotencyKey con otro carrito -> IDEMPOTENCY_CONFLICT
    const conflict = await issueBoxOfficeOrder(issued.shift, {
      idempotencyKey: "cash-order-idem-001",
      buyerDisplayName: "Otro Cliente",
      items: [
        {
          tierId: "tier-gen",
          tierName: "Acceso General · Taquilla",
          unitPriceCents: cents(95_000),
          quantity: 1,
        },
      ],
      paymentMethod: "cash",
      cashTenderedCents: cents(100_000),
      signingKeyPair: keyPair,
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.code).toBe("IDEMPOTENCY_CONFLICT");
    }
  });

  it("shift reconciliation report check: exact integer cash/Tap-to-Pay/void math, balanced/over/short, and ESC/POS control-byte sanitization", async () => {
    const keyPair = await createBoxOfficeSigningKeyPair();
    let shift = openBoxOfficeShift({
      organizationName: "Solaris MX",
      eventId: EVENT_ID,
      eventTitle: "Solaris Sessions · Vinícola El Marqués",
      venueName: "Vinícola El Marqués, Querétaro",
      operatorName: "Carla Domínguez",
      registerLabel: "Taquilla Principal · Caja 1",
      openingFloatCents: cents(200_000), // $2,000.00 MXN
      keyVersion: 1,
      publicKeySpkiB64Url: keyPair.publicKeySpkiB64Url,
      openedAtIso: "2026-12-10T18:00:00.000Z",
    });

    // 1. Venta efectivo $1,900.00 (2 boletos)
    const cash1 = await issueBoxOfficeOrder(shift, {
      idempotencyKey: "rec-cash-1",
      buyerDisplayName: "Diego Morales",
      items: [{ tierId: "tier-gen", tierName: "General", unitPriceCents: cents(95_000), quantity: 2 }],
      paymentMethod: "cash",
      cashTenderedCents: cents(200_000),
      signingKeyPair: keyPair,
    });
    expect(cash1.ok).toBe(true);
    if (!cash1.ok) return;
    shift = cash1.shift;

    // 2. Venta efectivo $950.00 (1 boleto) que será anulada
    const cash2 = await issueBoxOfficeOrder(shift, {
      idempotencyKey: "rec-cash-2",
      buyerDisplayName: "Mateo Castañeda",
      items: [{ tierId: "tier-gen", tierName: "General", unitPriceCents: cents(95_000), quantity: 1 }],
      paymentMethod: "cash",
      cashTenderedCents: cents(100_000),
      signingKeyPair: keyPair,
    });
    expect(cash2.ok).toBe(true);
    if (!cash2.ok) return;
    shift = cash2.shift;

    // 3. Venta Tap-to-Pay NFC $1,650.00 (1 boleto)
    const nfcRef = generateTapToPayTerminalRef("stripe_tap_to_pay");
    expect(nfcRef.startsWith("TTP-STR-")).toBe(true);
    const tap1 = await issueBoxOfficeOrder(shift, {
      idempotencyKey: "rec-tap-1",
      buyerDisplayName: "Camila Mendoza",
      items: [
        { tierId: "tier-vip", tierName: "Preferente Backstage", unitPriceCents: cents(165_000), quantity: 1 },
      ],
      paymentMethod: "tap_to_pay",
      terminalProvider: "stripe_tap_to_pay",
      terminalRef: nfcRef,
      cardLast4: "4242",
      signingKeyPair: keyPair,
    });
    expect(tap1.ok).toBe(true);
    if (!tap1.ok) return;
    shift = tap1.shift;

    // 4. Anular la segunda orden en efectivo -> revoca nonce QR y rebaja efectivo neto
    const voided = voidBoxOfficeOrder(shift, cash2.order.orderId, "Devolución inmediata", "2026-12-10T18:20:00.000Z");
    expect(voided.ok).toBe(true);
    if (!voided.ok) return;
    shift = voided.shift;

    expect(voided.revokedNonces).toHaveLength(1);
    expect(voided.revokedNonces[0]?.qrNonce).toBe(cash2.order.tickets[0]?.qrNonce);
    expect(shift.revokedNonces).toHaveLength(1);

    // Esperado en cajón = $2,000 + $2,850 - $950 = $3,900.00 (390_000n)
    const balancedReport = buildShiftReconciliationReport(shift, cents(390_000), "2026-12-10T23:00:00.000Z");
    expect(balancedReport.openingFloatCents).toBe(200_000n);
    expect(balancedReport.cashGrossCents).toBe(285_000n);
    expect(balancedReport.cashRefundsCents).toBe(95_000n);
    expect(balancedReport.cashNetCents).toBe(190_000n);
    expect(balancedReport.expectedCashInDrawerCents).toBe(390_000n);
    expect(balancedReport.tapToPayGrossCents).toBe(165_000n);
    expect(balancedReport.tapToPayRefundsCents).toBe(0n);
    expect(balancedReport.tapToPayNetCents).toBe(165_000n);
    expect(balancedReport.totalNetSalesCents).toBe(355_000n);
    expect(balancedReport.ordersCount).toBe(3);
    expect(balancedReport.activeOrdersCount).toBe(2);
    expect(balancedReport.voidedOrdersCount).toBe(1);
    expect(balancedReport.ticketsIssuedCount).toBe(4);
    expect(balancedReport.ticketsRevokedCount).toBe(1);
    expect(balancedReport.ticketsActiveCount).toBe(3);
    expect(balancedReport.discrepancyCents).toBe(0n);
    expect(balancedReport.reconciliationStatus).toBe("balanced");

    // Sobrante (+$50.00 MXN) y Faltante (-$25.00 MXN)
    const overReport = buildShiftReconciliationReport(shift, cents(395_000));
    expect(overReport.reconciliationStatus).toBe("over");
    expect(overReport.discrepancyCents).toBe(5_000n);
    expect(formatSignedMxnCents(overReport.discrepancyCents)).toBe("+$50.00 MXN");

    const shortReport = buildShiftReconciliationReport(shift, cents(387_500));
    expect(shortReport.reconciliationStatus).toBe("short");
    expect(shortReport.discrepancyCents).toBe(-2_500n);
    expect(formatSignedMxnCents(shortReport.discrepancyCents)).toBe("-$25.00 MXN");

    // Cerrar turno bloquea ventas futuras
    const closed = closeBoxOfficeShift(shift, cents(390_000), "2026-12-10T23:05:00.000Z");
    expect(closed.ok).toBe(true);
    if (!closed.ok) return;
    expect(closed.shift.status).toBe("closed");

    const afterClose = await issueBoxOfficeOrder(closed.shift, {
      idempotencyKey: "after-close-001",
      items: [{ tierId: "tier-gen", tierName: "General", unitPriceCents: cents(95_000), quantity: 1 }],
      paymentMethod: "cash",
      cashTenderedCents: cents(100_000),
      signingKeyPair: keyPair,
    });
    expect(afterClose.ok).toBe(false);
    if (!afterClose.ok) {
      expect(afterClose.code).toBe("SHIFT_CLOSED");
    }

    // Sanitización ESC/POS contra inyección de bytes de control en nombre del titular
    // Payload malicioso intenta inyectar apertura de cajón (ESC p 0 25 250 = 0x1B 0x70 0x00 0x19 0xFA) y corte (GS V 0)
    const maliciousHolder = "Carlos\x1bp\x00\x19\xfa\x1dV\x00\r\nInyector\x07";
    const cleanText = sanitizeEscPosText(maliciousHolder, 80);
    expect(cleanText).not.toContain("\x1b");
    expect(cleanText).not.toContain("\x1d");
    expect(cleanText).not.toContain("\x00");
    expect(cleanText).not.toContain("\r");
    expect(cleanText).not.toContain("\n");

    const safeReceipt = buildEscPosThermalReceipt({
      organizationName: "Solaris MX",
      eventTitle: "Show\x1b@Malicioso",
      venueName: "Foro\x1dV\x00Norte",
      registerLabel: "Caja 1",
      operatorName: "Staff",
      orderCode: generateBoxOfficeOrderCode("BO"),
      buyerDisplayName: maliciousHolder,
      issuedAtIso: "2026-12-10T23:10:00.000Z",
      paymentMethod: "cash",
      totalCents: cents(95_000),
      cashTenderedCents: cents(100_000),
      changeDueCents: cents(5_000),
      items: [
        {
          tierName: "General",
          quantity: 1,
          unitPriceCents: cents(95_000),
          lineSubtotalCents: cents(95_000),
        },
      ],
      tickets: [
        {
          ticketId: cash1.order.tickets[0]!.ticketId,
          tierName: "General",
          seatOrUnitLabel: "General #1",
          qrPayload: cash1.order.tickets[0]!.qrPayload,
          qrNonce: cash1.order.tickets[0]!.qrNonce,
        },
      ],
    });
    // Jamás debe aparecer la secuencia inyectada de apertura de cajón `ESC p` (`0x1B 0x70`)
    expect(containsEscPosSequence(safeReceipt.bytes, new Uint8Array([0x1b, 0x70]))).toBe(false);
    expect(safeReceipt.previewText).toContain(formatMxnCents(cents(95_000)));
  });

  it("parses pesos to exact BIGINT cents without floats and exposes clean demo and worst-case catalogs", () => {
    expect(parsePesosToCents("950")).toBe(95_000n);
    expect(parsePesosToCents("$1,950.50")).toBe(195_050n);
    expect(parsePesosToCents("0")).toBe(0n);
    expect(parsePesosToCents("-10")).toBeNull();
    expect(parsePesosToCents("12.345")).toBeNull();
    expect(parsePesosToCents("abc")).toBeNull();

    expect(formatCentsToEditablePesos(cents(200_000))).toBe("2000");
    expect(formatCentsToEditablePesos(cents(195_050))).toBe("1950.50");
    expect(formatTicketQuantityLabel(0)).toBe("0 boletos");
    expect(formatTicketQuantityLabel(1)).toBe("1 boleto");
    expect(formatTicketQuantityLabel(1_284)).toBe("1,284 boletos");

    const demo = createInitialBoxOfficeCatalog();
    expect(demo.length).toBeGreaterThanOrEqual(2);
    const worst = createWorstCaseBoxOfficeCatalog();
    expect(worst[0]?.tiers[0]?.name).toContain("Aleksandra Wiśniewska-Kowalczyk");
  });
});
