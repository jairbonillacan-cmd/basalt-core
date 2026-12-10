/**
 * F3-002 (🟡 Tier Amarillo) — Pruebas unitarias de Taquilla Presencial (Box Office) en `@eventos/mobile-staff`:
 * 1. `cash order instant Ed25519 issuance pass` (efectivo + cambio exacto + Ed25519 <3ms + check-in offline WAL + ESC/POS real + idempotencia)
 * 2. `shift reconciliation report check` (cuadre exacto `expectedCashInDrawerCents`, Tap-to-Pay, anulación + revocación WAL, balanced/over/short, sanitización ESC/POS y reglas `animate-expo`)
 */

import { cents, verifyTicketQr } from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";
import {
  InMemoryWalStaffStore,
  OfflineTicketVerifier,
  type ExpoHapticNotificationType,
} from "../index";
import {
  MOBILE_BOX_OFFICE_EASE_OUT_BEZIER,
  MOBILE_BOX_OFFICE_PRESS_DURATION_MS,
  MOBILE_BOX_OFFICE_REDUCED_DURATION_MS,
  MOBILE_ESC_POS_ALIGN_CENTER,
  MOBILE_ESC_POS_ALIGN_LEFT,
  MOBILE_ESC_POS_BOLD_OFF,
  MOBILE_ESC_POS_BOLD_ON,
  MOBILE_ESC_POS_FEED_3,
  MOBILE_ESC_POS_INIT,
  MOBILE_ESC_POS_PARTIAL_CUT,
  MOBILE_ESC_POS_QR_PREFIX,
  MobileBoxOfficeController,
  buildMobileBoxOfficeMotionSpec,
  buildMobileEscPosReceipt,
  buildMobileShiftReconciliationReport,
  closeMobileBoxOfficeShift,
  containsMobileEscPosSequence,
  createMobileBoxOfficeSigningKeyPair,
  generateMobileBoxOfficeOrderCode,
  issueMobileBoxOfficeOrder,
  openMobileBoxOfficeShift,
  sanitizeMobileEscPosText,
  voidMobileBoxOfficeOrder,
  type CloseMobileBoxOfficeShiftResult,
  type IssueMobileBoxOfficeOrderInput,
  type IssueMobileBoxOfficeOrderResult,
  type MobileBoxOfficeCloseOutcome,
  type MobileBoxOfficeControllerOptions,
  type MobileBoxOfficeIssueOutcome,
  type MobileBoxOfficeMotionSpec,
  type MobileBoxOfficeOrder,
  type MobileBoxOfficeShift,
  type MobileBoxOfficeVoidOutcome,
  type MobileEscPosPaperCols,
  type MobileEscPosReceiptArtifact,
  type MobileEscPosReceiptInput,
  type MobileShiftReconciliationReport,
  type OpenMobileBoxOfficeShiftInput,
  type ThermalPrinterTransport,
  type VoidMobileBoxOfficeOrderResult,
} from "./index";

const EVENT_ID = "019b04a2-8c1e-7a21-b410-9f4a20260101";

describe("F3-002 Mobile Staff Box Office engine, ESC/POS, WAL sync & animate-expo", () => {
  it("cash order instant Ed25519 issuance pass: issues cash tickets with exact change, verifies Ed25519 <3ms + offline WAL scan, prints ESC/POS, and blocks double-charge", async () => {
    const keyPair = await createMobileBoxOfficeSigningKeyPair();
    const walStore = new InMemoryWalStaffStore();
    walStore.initialize();
    const verifier = new OfflineTicketVerifier(walStore);

    const printedBuffers: Uint8Array[] = [];
    const hapticsLog: ExpoHapticNotificationType[] = [];

    const printer: ThermalPrinterTransport = {
      printEscPos: (bytes) => {
        printedBuffers.push(bytes);
      },
    };
    const paperCols: MobileEscPosPaperCols = 32;
    const shiftInput: OpenMobileBoxOfficeShiftInput = {
      eventId: EVENT_ID,
      eventTitle: "Solaris Sessions · Vinícola El Marqués",
      venueName: "Vinícola El Marqués, Querétaro",
      operatorName: "Carla Staff",
      registerLabel: "Taquilla Móvil Puerta A",
      deviceId: "expo-pos-01",
      openingFloatCents: cents(150_000), // $1,500.00 MXN
      keyVersion: 1,
      publicKeySpkiB64Url: keyPair.publicKeySpkiB64Url,
      openedAtIso: "2026-12-10T18:00:00.000Z",
    };
    const initialShift: MobileBoxOfficeShift = openMobileBoxOfficeShift(shiftInput);

    const controllerOptions: MobileBoxOfficeControllerOptions = {
      initialShift,
      signingKeyPair: keyPair,
      walStore,
      printer,
      haptics: {
        notificationAsync: (type) => {
          hapticsLog.push(type);
        },
      },
      reduceMotion: false,
      paperWidthCols: paperCols,
    };
    const controller = new MobileBoxOfficeController(controllerOptions);

    // Efectivo insuficiente -> error + háptico Error (jamás cambio negativo)
    const rejected = await controller.issueOrder({
      idempotencyKey: "mob-cash-short-1",
      buyerDisplayName: "Sofía Velasco",
      items: [
        {
          tierId: "tier-gen",
          tierName: "General Puerta",
          kind: "general",
          unitPriceCents: cents(95_000),
          quantity: 2,
        },
      ],
      paymentMethod: "cash",
      cashTenderedCents: cents(180_000),
    });
    expect(rejected.result.ok).toBe(false);
    if (!rejected.result.ok) {
      expect(rejected.result.code).toBe("INSUFFICIENT_CASH_TENDERED");
    }
    expect(rejected.printStatus).toBe("skipped");
    expect(rejected.hapticFired).toBe("Error");

    // Venta válida: 2 x $950 = $1,900.00, recibe $2,000.00 -> cambio exacto $100.00
    const outcome: MobileBoxOfficeIssueOutcome = await controller.issueOrder({
      idempotencyKey: "mob-cash-valid-1",
      buyerDisplayName: "Sofía Velasco",
      items: [
        {
          tierId: "tier-gen",
          tierName: "General Puerta",
          kind: "general",
          unitPriceCents: cents(95_000),
          quantity: 2,
        },
      ],
      paymentMethod: "cash",
      cashTenderedCents: cents(200_000),
      issuedAtIso: "2026-12-10T18:10:00.000Z",
    });
    expect(outcome.result.ok).toBe(true);
    if (!outcome.result.ok) return;

    const issuedOrder: MobileBoxOfficeOrder = outcome.result.order;
    expect(outcome.result.idempotentReplay).toBe(false);
    expect(issuedOrder.payment.totalCents).toBe(190_000n);
    expect(issuedOrder.payment.changeDueCents).toBe(10_000n);
    expect(issuedOrder.tickets).toHaveLength(2);
    expect(outcome.printStatus).toBe("printed");
    expect(outcome.hapticFired).toBe("Success");
    expect(printedBuffers).toHaveLength(1);

    // Verificar Ed25519 real (<3ms) + check-in inmediato en OfflineTicketVerifier (modo avión)
    const pubKeys = new Map<number, CryptoKey>([[1, keyPair.publicKey]]);
    await verifier.primeEventPublicKeys(EVENT_ID);
    const firstTicket = outcome.result.order.tickets[0]!;
    await verifyTicketQr({
      payload: firstTicket.qrPayload,
      expectedEventId: EVENT_ID,
      publicKeysByVersion: pubKeys,
    });

    const cryptoSamplesMs: number[] = [];
    let cryptoOk: Awaited<ReturnType<typeof verifyTicketQr>> | null = null;
    for (let i = 0; i < 7; i += 1) {
      const t0 = performance.now();
      cryptoOk = await verifyTicketQr({
        payload: firstTicket.qrPayload,
        expectedEventId: EVENT_ID,
        publicKeysByVersion: pubKeys,
      });
      cryptoSamplesMs.push(performance.now() - t0);
    }
    const sortedCryptoMs = [...cryptoSamplesMs].sort((a, b) => a - b);
    expect(sortedCryptoMs[Math.floor(sortedCryptoMs.length / 2)]!).toBeLessThan(3);
    expect(cryptoOk?.ok).toBe(true);

    const doorScan = await verifier.verifyAndCheckInOffline({
      qrPayload: firstTicket.qrPayload,
      eventId: EVENT_ID,
      deviceId: "expo-gate-01",
      gateName: "Puerta Norte",
      scannedAtMs: 1_765_390_500_000,
      offlineMode: true,
    });
    expect(doorScan.ok).toBe(true);
    if (doorScan.ok) {
      expect(doorScan.status).toBe("CHECKIN_VALID");
      expect(doorScan.ticketId).toBe(firstTicket.ticketId);
      expect(doorScan.totalDurationMs).toBeLessThan(50);
    }

    // Buffer ESC/POS válido: header 0x1B 0x40, QR GS ( k, corte parcial 0x1D 0x56 0x42 0x00
    const escpos: MobileEscPosReceiptArtifact = issuedOrder.escposReceipt;
    expect(escpos.bytes[0]).toBe(0x1b);
    expect(escpos.bytes[1]).toBe(0x40);
    expect(containsMobileEscPosSequence(escpos.bytes, MOBILE_ESC_POS_INIT)).toBe(true);
    expect(containsMobileEscPosSequence(escpos.bytes, MOBILE_ESC_POS_ALIGN_CENTER)).toBe(true);
    expect(containsMobileEscPosSequence(escpos.bytes, MOBILE_ESC_POS_ALIGN_LEFT)).toBe(true);
    expect(containsMobileEscPosSequence(escpos.bytes, MOBILE_ESC_POS_BOLD_ON)).toBe(true);
    expect(containsMobileEscPosSequence(escpos.bytes, MOBILE_ESC_POS_BOLD_OFF)).toBe(true);
    expect(containsMobileEscPosSequence(escpos.bytes, MOBILE_ESC_POS_QR_PREFIX)).toBe(true);
    expect(containsMobileEscPosSequence(escpos.bytes, MOBILE_ESC_POS_FEED_3)).toBe(true);
    expect(containsMobileEscPosSequence(escpos.bytes, MOBILE_ESC_POS_PARTIAL_CUT)).toBe(true);
    expect(Array.from(escpos.bytes.slice(-4))).toEqual([0x1d, 0x56, 0x42, 0x00]);

    // Idempotencia anti doble cobro: segundo tap con misma key NO duplica orden ni reimprime
    const replay = await controller.issueOrder({
      idempotencyKey: "mob-cash-valid-1",
      buyerDisplayName: "Sofía Velasco",
      items: [
        {
          tierId: "tier-gen",
          tierName: "General Puerta",
          kind: "general",
          unitPriceCents: cents(95_000),
          quantity: 2,
        },
      ],
      paymentMethod: "cash",
      cashTenderedCents: cents(200_000),
    });
    expect(replay.result.ok).toBe(true);
    if (!replay.result.ok) return;
    expect(replay.result.idempotentReplay).toBe(true);
    expect(replay.printStatus).toBe("skipped");
    expect(printedBuffers).toHaveLength(1);
    expect(controller.getShift().orders).toHaveLength(1);
    expect(hapticsLog).toEqual(["Error", "Success", "Warning"]);
  });

  it("shift reconciliation report check: cash + Tap-to-Pay + void revokes QR in WAL, balanced/over/short, ESC/POS sanitization & animate-expo motion", async () => {
    const keyPair = await createMobileBoxOfficeSigningKeyPair();
    const walStore = new InMemoryWalStaffStore();
    walStore.initialize();
    const verifier = new OfflineTicketVerifier(walStore);

    const shift = openMobileBoxOfficeShift({
      eventId: EVENT_ID,
      eventTitle: "Solaris Sessions · Vinícola El Marqués",
      venueName: "Vinícola El Marqués",
      operatorName: "Staff Caja 2",
      registerLabel: "Taquilla Móvil 2",
      deviceId: "expo-pos-02",
      openingFloatCents: cents(100_000), // $1,000.00 MXN
      keyVersion: 1,
      publicKeySpkiB64Url: keyPair.publicKeySpkiB64Url,
    });

    const controller = new MobileBoxOfficeController({
      initialShift: shift,
      signingKeyPair: keyPair,
      walStore,
      reduceMotion: false,
    });

    // 1. Venta efectivo $500.00 (1 boleto)
    const cashOrder = await controller.issueOrder({
      idempotencyKey: "mob-rec-1",
      items: [{ tierId: "t1", tierName: "General", unitPriceCents: cents(50_000), quantity: 1 }],
      paymentMethod: "cash",
      cashTenderedCents: cents(50_000),
    });
    expect(cashOrder.result.ok).toBe(true);

    // 2. Venta efectivo $400.00 (1 boleto) que se anula
    const cashToVoid = await controller.issueOrder({
      idempotencyKey: "mob-rec-2",
      items: [{ tierId: "t2", tierName: "Early", unitPriceCents: cents(40_000), quantity: 1 }],
      paymentMethod: "cash",
      cashTenderedCents: cents(50_000),
    });
    expect(cashToVoid.result.ok).toBe(true);
    if (!cashToVoid.result.ok) return;

    // 3. Venta Tap-to-Pay NFC $1,200.00 (2 boletos)
    const tapOrder = await controller.issueOrder({
      idempotencyKey: "mob-rec-3",
      items: [{ tierId: "t3", tierName: "VIP", unitPriceCents: cents(60_000), quantity: 2 }],
      paymentMethod: "tap_to_pay",
      terminalProvider: "mercadopago_point",
      terminalRef: "TTP-MP-88912",
      cardLast4: "9876",
    });
    expect(tapOrder.result.ok).toBe(true);

    // Anular cashToVoid -> revoca QR inmediatamente en WAL local
    const voidRes: MobileBoxOfficeVoidOutcome = await controller.voidOrder(
      cashToVoid.result.order.orderId,
      "Cambio de localidad",
      "2026-12-10T19:00:00.000Z",
    );
    expect(voidRes.result.ok).toBe(true);

    const scanRevoked = await verifier.verifyAndCheckInOffline({
      qrPayload: cashToVoid.result.order.tickets[0]!.qrPayload,
      eventId: EVENT_ID,
      deviceId: "expo-gate-01",
      gateName: "Puerta Norte",
      scannedAtMs: 1_765_395_000_000,
    });
    expect(scanRevoked.ok).toBe(false);
    if (!scanRevoked.ok) {
      expect(scanRevoked.status).toBe("REVOKED_TICKET");
    }

    // Reconciliación: fondo $1,000 + efectivo bruto $900 - anulación $400 = esperado $1,500.00 (150_000n)
    const balanced: MobileShiftReconciliationReport = controller.previewReconciliation(cents(150_000));
    expect(balanced.openingFloatCents).toBe(100_000n);
    expect(balanced.cashGrossCents).toBe(90_000n);
    expect(balanced.cashRefundsCents).toBe(40_000n);
    expect(balanced.expectedCashInDrawerCents).toBe(150_000n);
    expect(balanced.tapToPayNetCents).toBe(120_000n);
    expect(balanced.totalNetSalesCents).toBe(170_000n);
    expect(balanced.ordersCount).toBe(3);
    expect(balanced.ticketsIssuedCount).toBe(4);
    expect(balanced.ticketsRevokedCount).toBe(1);
    expect(balanced.discrepancyCents).toBe(0n);
    expect(balanced.reconciliationStatus).toBe("balanced");

    const over = buildMobileShiftReconciliationReport(controller.getShift(), cents(152_000));
    expect(over.reconciliationStatus).toBe("over");
    expect(over.discrepancyCents).toBe(2_000n);

    const short = buildMobileShiftReconciliationReport(controller.getShift(), cents(148_500));
    expect(short.reconciliationStatus).toBe("short");
    expect(short.discrepancyCents).toBe(-1_500n);

    const closed: MobileBoxOfficeCloseOutcome = await controller.closeShift(
      cents(150_000),
      "2026-12-10T23:55:00.000Z",
    );
    expect(closed.result.ok).toBe(true);
    if (!closed.result.ok) return;
    expect(closed.result.shift.status).toBe("closed");

    // Funciones puras directas también verificadas
    const closedAgain: CloseMobileBoxOfficeShiftResult = closeMobileBoxOfficeShift(
      closed.result.shift,
      cents(150_000),
    );
    expect(closedAgain.ok).toBe(false);
    const voidClosed: VoidMobileBoxOfficeOrderResult = voidMobileBoxOfficeOrder(
      closed.result.shift,
      cashToVoid.result.order.orderId,
    );
    expect(voidClosed.ok).toBe(false);
    const closedOrderInput: IssueMobileBoxOfficeOrderInput = {
      idempotencyKey: "closed-err",
      items: [{ tierId: "t1", tierName: "General", unitPriceCents: cents(50_000), quantity: 1 }],
      paymentMethod: "cash",
      cashTenderedCents: cents(50_000),
      signingKeyPair: keyPair,
    };
    const issueClosed: IssueMobileBoxOfficeOrderResult = await issueMobileBoxOfficeOrder(
      closed.result.shift,
      closedOrderInput,
    );
    expect(issueClosed.ok).toBe(false);

    // Sanitización anti-inyección ESC/POS (bloquea ESC p / GS V / NUL / control chars en texto del titular)
    const malicious = "Titular\x1bp\x00\x19\xfa\x1dV\x00Hack";
    const sanitized = sanitizeMobileEscPosText(malicious);
    expect(sanitized).toBe("TitularpuVHack");
    expect(
      Array.from(sanitized).every((ch) => {
        const code = ch.charCodeAt(0);
        return code >= 0x20 && code <= 0x7e;
      }),
    ).toBe(true);
    const safeReceiptInput: MobileEscPosReceiptInput = {
      eventTitle: "Show\x1b@Test",
      venueName: "Venue",
      registerLabel: "Caja 2",
      operatorName: "Staff",
      orderCode: generateMobileBoxOfficeOrderCode(),
      buyerDisplayName: malicious,
      issuedAtIso: "2026-12-10T23:56:00.000Z",
      paymentMethod: "cash",
      totalCents: cents(50_000),
      cashTenderedCents: cents(50_000),
      changeDueCents: cents(0),
      items: [
        {
          tierName: "General",
          quantity: 1,
          unitPriceCents: cents(50_000),
          lineSubtotalCents: cents(50_000),
        },
      ],
      tickets: [
        {
          ticketId: cashToVoid.result.order.tickets[0]!.ticketId,
          seatOrUnitLabel: "General #1",
          qrPayload: cashToVoid.result.order.tickets[0]!.qrPayload,
          qrNonce: cashToVoid.result.order.tickets[0]!.qrNonce,
        },
      ],
    };
    const safeReceipt = buildMobileEscPosReceipt(safeReceiptInput);
    expect(containsMobileEscPosSequence(safeReceipt.bytes, new Uint8Array([0x1b, 0x70]))).toBe(false);

    // animate-expo motion spec (UI-thread transform+opacity, reduceMotion degrada sin scale)
    const normalMotion: MobileBoxOfficeMotionSpec = buildMobileBoxOfficeMotionSpec(false);
    expect(normalMotion.durationMs).toBe(MOBILE_BOX_OFFICE_PRESS_DURATION_MS);
    expect(normalMotion.easingBezier).toEqual(MOBILE_BOX_OFFICE_EASE_OUT_BEZIER);
    expect(normalMotion.pressScale).toBe(0.97);
    expect(normalMotion.uiThreadOnly).toBe(true);

    controller.setReduceMotion(true);
    const reducedMotion = controller.getMotionSpec();
    expect(reducedMotion.durationMs).toBe(MOBILE_BOX_OFFICE_REDUCED_DURATION_MS);
    expect(reducedMotion.pressScale).toBe(1);
    expect(reducedMotion.animatedProperties).toEqual(["opacity"]);
  });
});
