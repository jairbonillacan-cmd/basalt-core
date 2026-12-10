/**
 * F3-001 (🔴 Tier Rojo) — Pruebas Offline-First del POS Barra Cashless (`@rf13-cashless`).
 *
 * Artefactos verificados:
 * 1. `offline cap $300 / max 2 tx enforcement proof`:
 *    - `30_000`c OK, `30_001`c FAIL (`OFFLINE_AMOUNT_CAP_EXCEEDED`),
 *    - 2 tx de `15_000`c OK, 3ª tx de `100`c FAIL (`OFFLINE_TX_COUNT_EXCEEDED`),
 *    - 2 tx pequeñas (`1_000` + `1_000`) OK, 3ª tx de `100`c FAIL (`OFFLINE_TX_COUNT_EXCEEDED`),
 *    - Acumulativo `20_000 + 10_001` FAIL (`OFFLINE_AMOUNT_CAP_EXCEEDED`), `20_000 + 15_000` FAIL,
 *    - Aislamiento por `ticketId` y protección de concurrencia (`Promise.all`).
 * 2. Verificación criptográfica real `Ed25519` (`verifyTicketQr`) + rechazo de QR falsificado,
 *    evento cruzado, llave desconocida, malformado y boleto revocado/rotado; firma `deviceSig` verificable.
 * 3. Deduplicación estricta 5× por `idempotencyKey` (secuencial y concurrente) + rechazo de colisión.
 * 4. Reconciliación online (`flushPendingDebits`): idempotencia, bandera `debtFlagged` en sobregiro real,
 *    y reapertura de cuota offline ÚNICAMENTE tras confirmación explícita del servidor.
 * 5. Aritmética menú en `Cents` BIGINT (cero float) + especificación Expo `animate-expo` + `reduceMotion`.
 */

import {
  generateEventSigningKeyPair,
  generateQrNonce,
  generateUuidV7,
  signTicketQr,
} from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";
import { InMemoryWalStaffStore } from "../db/sqlite-wal-store";
import type { ExpoHapticNotificationType, HapticsAdapter } from "../scanner/vision-camera-scanner";
import {
  CASHLESS_POS_MAX_SYNC_BATCH,
  CASHLESS_POS_SQLITE_SCHEMA_SQL,
  CashlessPosEngine,
  OFFLINE_CASHLESS_MAX_CAP_CENTS,
  OFFLINE_CASHLESS_MAX_TX_COUNT,
  POS_EASE_OUT_BEZIER,
  POS_FEEDBACK_TRANSITION_MS,
  POS_REDUCED_MOTION_TRANSITION_MS,
  calculateBarMenuTotalCents,
  verifyOfflineDebitDeviceSignature,
  type CashlessOfflineOutboxRecord,
  type CashlessPosChargeInput,
  type CashlessPosChargeResult,
  type CashlessPosDeviceKeyStorage,
  type CashlessPosEngineOptions,
  type CashlessPosErrorCode,
  type CashlessPosFeedbackSpec,
  type CashlessPosFlushReport,
  type CashlessPosMenuItemInput,
  type CashlessPosOfflineDebitSyncPayload,
  type CashlessPosOfflineSyncServerOutcome,
  type CashlessPosOnlineDebitRequest,
  type CashlessPosOnlineDebitResponse,
  type CashlessPosTransport,
  type CashlessTicketOfflineQuota,
  type PersistedPosDeviceKeyMaterial,
} from "./index";

function flipOneCharInSignature(payload: string): string {
  const parts = payload.split(".");
  const sig = parts[5]!;
  const mutatedFirst = sig[0] === "A" ? "B" : "A";
  parts[5] = `${mutatedFirst}${sig.slice(1)}`;
  return parts.join(".");
}

function createSimulatedCashlessServer(initialBalances: ReadonlyMap<string, number>) {
  const balances = new Map<string, number>(initialBalances);
  const frozen = new Set<string>();
  const ledger = new Map<
    string,
    { ticketId: string; amountCents: number; newBalanceCents: number; seq: number }
  >();
  let seq = 0;
  let failNextReconcile = false;

  const transport: CashlessPosTransport = {
    async debitOnline(req: CashlessPosOnlineDebitRequest): Promise<CashlessPosOnlineDebitResponse> {
      const existing = ledger.get(req.idempotencyKey);
      if (existing) {
        if (existing.ticketId !== req.ticketId || existing.amountCents !== req.amountCents) {
          return { ok: false, code: "INVALID_AMOUNT", balanceCents: 0 };
        }
        return {
          ok: true,
          newBalanceCents: existing.newBalanceCents,
          seq: existing.seq,
          replayed: true,
        };
      }
      const cur = balances.get(req.ticketId) ?? 0;
      if (frozen.has(req.ticketId)) {
        return { ok: false, code: "WALLET_FROZEN", balanceCents: cur };
      }
      if (cur < req.amountCents) {
        return { ok: false, code: "CASHLESS_INSUFFICIENT_FUNDS", balanceCents: cur };
      }
      const next = cur - req.amountCents;
      seq += 1;
      balances.set(req.ticketId, next);
      ledger.set(req.idempotencyKey, {
        ticketId: req.ticketId,
        amountCents: req.amountCents,
        newBalanceCents: next,
        seq,
      });
      return { ok: true, newBalanceCents: next, seq, replayed: false };
    },

    async reconcileOfflineDebits(
      _eventId: string,
      debits: readonly CashlessPosOfflineDebitSyncPayload[],
    ): Promise<{ readonly results: readonly CashlessPosOfflineSyncServerOutcome[] }> {
      if (failNextReconcile) {
        failNextReconcile = false;
        throw new Error("SIMULATED_OFFLINE_LINK_DROP");
      }
      const results: CashlessPosOfflineSyncServerOutcome[] = [];
      for (const item of debits) {
        const existing = ledger.get(item.idempotencyKey);
        if (existing) {
          if (existing.ticketId !== item.ticketId || existing.amountCents !== item.amountCents) {
            results.push({
              ok: false,
              idempotencyKey: item.idempotencyKey,
              ticketId: item.ticketId,
              amountCents: item.amountCents,
              code: "INVALID_OFFLINE_DEBIT",
              balanceCents: 0,
            });
            continue;
          }
          results.push({
            ok: true,
            idempotencyKey: item.idempotencyKey,
            ticketId: item.ticketId,
            amountCents: item.amountCents,
            newBalanceCents: existing.newBalanceCents,
            seq: existing.seq,
            replayed: true,
          });
          continue;
        }
        if (item.amountCents > OFFLINE_CASHLESS_MAX_CAP_CENTS) {
          results.push({
            ok: false,
            idempotencyKey: item.idempotencyKey,
            ticketId: item.ticketId,
            amountCents: item.amountCents,
            code: "CASHLESS_OFFLINE_CAP_EXCEEDED",
            balanceCents: balances.get(item.ticketId) ?? 0,
          });
          continue;
        }
        const cur = balances.get(item.ticketId) ?? 0;
        if (frozen.has(item.ticketId)) {
          results.push({
            ok: false,
            idempotencyKey: item.idempotencyKey,
            ticketId: item.ticketId,
            amountCents: item.amountCents,
            code: "WALLET_FROZEN",
            balanceCents: cur,
          });
          continue;
        }
        if (cur < item.amountCents) {
          results.push({
            ok: false,
            idempotencyKey: item.idempotencyKey,
            ticketId: item.ticketId,
            amountCents: item.amountCents,
            code: "CASHLESS_INSUFFICIENT_FUNDS",
            balanceCents: cur,
          });
          continue;
        }
        const next = cur - item.amountCents;
        seq += 1;
        balances.set(item.ticketId, next);
        ledger.set(item.idempotencyKey, {
          ticketId: item.ticketId,
          amountCents: item.amountCents,
          newBalanceCents: next,
          seq,
        });
        results.push({
          ok: true,
          idempotencyKey: item.idempotencyKey,
          ticketId: item.ticketId,
          amountCents: item.amountCents,
          newBalanceCents: next,
          seq,
          replayed: false,
        });
      }
      return { results };
    },
  };

  return {
    transport,
    balances,
    frozen,
    setFailNextReconcile: () => {
      failNextReconcile = true;
    },
  };
}

describe("@rf13-cashless - Expo Bar Cashless POS (Offline $300 / Max 2 Tx Cap, Ed25519 QR, 5x Idempotency & Reconciliation)", () => {
  it("@rf13-cashless enforces exact offline cap boundaries ($300.00 OK, $300.01 FAIL, 2 tx OK, 3rd tx FAIL, cumulative 200+100.01 FAIL, 200+150 FAIL)", async () => {
    expect(OFFLINE_CASHLESS_MAX_CAP_CENTS).toBe(30_000);
    expect(OFFLINE_CASHLESS_MAX_TX_COUNT).toBe(2);
    expect(CASHLESS_POS_SQLITE_SCHEMA_SQL).toContain("CREATE TABLE IF NOT EXISTS cashless_offline_outbox");

    const eventId = generateUuidV7();
    const keyPair = await generateEventSigningKeyPair();
    const store = new InMemoryWalStaffStore();

    const ticketExactCap = generateUuidV7();
    const ticketOverCap = generateUuidV7();
    const ticketTwoTx150 = generateUuidV7();
    const ticketTwoSmallTx = generateUuidV7();
    const ticketCum10001 = generateUuidV7();
    const ticketCum150 = generateUuidV7();
    const ticketKnownLowBal = generateUuidV7();

    const signFor = async (ticketId: string) =>
      signTicketQr({
        ticketId,
        eventId,
        keyVersion: 1,
        privateKey: keyPair.privateKey,
        nonceBytes: generateQrNonce(),
      });

    const qrExactCap = await signFor(ticketExactCap);
    const qrOverCap = await signFor(ticketOverCap);
    const qrTwoTx150 = await signFor(ticketTwoTx150);
    const qrTwoSmallTx = await signFor(ticketTwoSmallTx);
    const qrCum10001 = await signFor(ticketCum10001);
    const qrCum150 = await signFor(ticketCum150);
    const qrKnownLowBal = await signFor(ticketKnownLowBal);

    store.loadManifestBatch({
      eventId,
      eventTitle: "Noche Electrónica QRO",
      activeKeyVersion: 1,
      publicKeysByVersion: { 1: keyPair.publicKeySpkiB64Url },
      cursor: "1",
      tickets: [
        {
          ticketId: ticketExactCap,
          qrNonce: qrExactCap.nonceB64Url,
          ticketTypeKind: "general",
          holderName: "Sofía Exacta",
          status: "checked_in", // Ya ingresó en puerta -> VÁLIDO en barra
          keyVersion: 1,
        },
      ],
    });

    const pos = new CashlessPosEngine({
      store,
      deviceId: "bar-pos-vip-01",
      isOnline: false,
    });
    expect(pos.getOnline()).toBe(false);

    // 1. Exactamente $300.00 MXN (30_000c) en 1 tx -> APROBADO OFFLINE
    const resExact = await pos.chargeBar({
      eventId,
      qrPayload: qrExactCap.payload,
      amountCents: 30_000,
      itemsSummary: "2x Mezcal Premium",
    });
    expect(resExact.ok).toBe(true);
    if (resExact.ok) {
      expect(resExact.mode).toBe("offline_queued");
      expect(resExact.pendingOfflineTxCount).toBe(1);
      expect(resExact.pendingOfflineAmountCents).toBe(30_000);
      expect(resExact.remainingOfflineCapCents).toBe(0);
      expect(resExact.remainingOfflineTxCount).toBe(1);
      expect(resExact.deviceSig).not.toBeNull();

      // Firma Ed25519 del dispositivo POS es criptográficamente verificable
      const devicePub = await pos.getDevicePublicKeySpkiB64Url();
      const record = pos.listPendingOfflineDebits(eventId).find((r) => r.idempotencyKey === resExact.idempotencyKey)!;
      const validDeviceSig = await verifyOfflineDebitDeviceSignature({
        eventId,
        ticketId: ticketExactCap,
        amountCents: 30_000,
        idempotencyKey: record.idempotencyKey,
        deviceId: record.deviceId,
        offlineSeq: record.offlineSeq,
        capturedAtMs: record.capturedAtMs,
        deviceSig: record.deviceSig,
        devicePublicKeySpkiB64Url: devicePub,
      });
      expect(validDeviceSig).toBe(true);
    }

    // 2. $300.01 MXN (30_001c) en 1 tx -> RECHAZADO OFFLINE_AMOUNT_CAP_EXCEEDED
    const resOver = await pos.chargeBar({
      eventId,
      qrPayload: qrOverCap.payload,
      amountCents: 30_001,
    });
    expect(resOver.ok).toBe(false);
    if (!resOver.ok) {
      const code: CashlessPosErrorCode = resOver.code;
      expect(code).toBe("OFFLINE_AMOUNT_CAP_EXCEEDED");
    }

    // 3. 2 transacciones de $150.00 (15_000 + 15_000 = 30_000) pasan; 3ª de $1.00 (100c) -> OFFLINE_TX_COUNT_EXCEEDED
    const tx1 = await pos.chargeBar({ eventId, qrPayload: qrTwoTx150.payload, amountCents: 15_000 });
    const tx2 = await pos.chargeBar({ eventId, qrPayload: qrTwoTx150.payload, amountCents: 15_000 });
    const tx3 = await pos.chargeBar({ eventId, qrPayload: qrTwoTx150.payload, amountCents: 100 });
    expect(tx1.ok).toBe(true);
    expect(tx2.ok).toBe(true);
    expect(tx3.ok).toBe(false);
    if (!tx3.ok) {
      expect(tx3.code).toBe("OFFLINE_TX_COUNT_EXCEEDED");
      expect(tx3.pendingOfflineTxCount).toBe(2);
      expect(tx3.pendingOfflineAmountCents).toBe(30_000);
    }

    // 4. 2 tx pequeñas ($10 + $10 = $20 << $300) pasan; 3ª de $1.00 -> OFFLINE_TX_COUNT_EXCEEDED
    expect(
      (await pos.chargeBar({ eventId, qrPayload: qrTwoSmallTx.payload, amountCents: 1_000 })).ok,
    ).toBe(true);
    expect(
      (await pos.chargeBar({ eventId, qrPayload: qrTwoSmallTx.payload, amountCents: 1_000 })).ok,
    ).toBe(true);
    const small3 = await pos.chargeBar({
      eventId,
      qrPayload: qrTwoSmallTx.payload,
      amountCents: 100,
    });
    expect(small3.ok).toBe(false);
    if (!small3.ok) {
      expect(small3.code).toBe("OFFLINE_TX_COUNT_EXCEEDED");
    }

    // 5. Suma acumulativa 20_000 + 10_001 = 30_001 -> RECHAZADO OFFLINE_AMOUNT_CAP_EXCEEDED (mientras 20_000 + 10_000 sí pasa)
    expect(
      (await pos.chargeBar({ eventId, qrPayload: qrCum10001.payload, amountCents: 20_000 })).ok,
    ).toBe(true);
    const overBy1Cent = await pos.chargeBar({
      eventId,
      qrPayload: qrCum10001.payload,
      amountCents: 10_001,
    });
    expect(overBy1Cent.ok).toBe(false);
    if (!overBy1Cent.ok) {
      expect(overBy1Cent.code).toBe("OFFLINE_AMOUNT_CAP_EXCEEDED");
    }
    const exactRemaining = await pos.chargeBar({
      eventId,
      qrPayload: qrCum10001.payload,
      amountCents: 10_000,
    });
    expect(exactRemaining.ok).toBe(true);

    // 6. Suma acumulativa 20_000 + 15_000 = 35_000 -> RECHAZADO OFFLINE_AMOUNT_CAP_EXCEEDED
    expect(
      (await pos.chargeBar({ eventId, qrPayload: qrCum150.payload, amountCents: 20_000 })).ok,
    ).toBe(true);
    const cum350 = await pos.chargeBar({
      eventId,
      qrPayload: qrCum150.payload,
      amountCents: 15_000,
    });
    expect(cum350.ok).toBe(false);
    if (!cum350.ok) {
      expect(cum350.code).toBe("OFFLINE_AMOUNT_CAP_EXCEEDED");
    }

    // 7. Snapshot de saldo conocido menor que el cobro offline -> CASHLESS_INSUFFICIENT_FUNDS
    pos.seedWalletBalanceSnapshot(eventId, ticketKnownLowBal, 12_000, false);
    const snapLowFail = await pos.chargeBar({
      eventId,
      qrPayload: qrKnownLowBal.payload,
      amountCents: 15_000,
    });
    expect(snapLowFail.ok).toBe(false);
    if (!snapLowFail.ok) {
      expect(snapLowFail.code).toBe("CASHLESS_INSUFFICIENT_FUNDS");
    }
    const snapLowOk = await pos.chargeBar({
      eventId,
      qrPayload: qrKnownLowBal.payload,
      amountCents: 10_000,
    });
    expect(snapLowOk.ok).toBe(true);
  });

  it("@rf13-cashless rejects forged Ed25519 QR, cross-event QR, unknown keyVersion, malformed QR, and revoked/rotated tickets BEFORE charging", async () => {
    const eventA = generateUuidV7();
    const eventB = generateUuidV7();
    const keyPairA = await generateEventSigningKeyPair();
    const keyPairB = await generateEventSigningKeyPair();
    const store = new InMemoryWalStaffStore();

    const ticketValid = generateUuidV7();
    const ticketRevoked = generateUuidV7();
    const ticketRotated = generateUuidV7();

    const qrValid = await signTicketQr({
      ticketId: ticketValid,
      eventId: eventA,
      keyVersion: 1,
      privateKey: keyPairA.privateKey,
      nonceBytes: generateQrNonce(),
    });
    const qrRevoked = await signTicketQr({
      ticketId: ticketRevoked,
      eventId: eventA,
      keyVersion: 1,
      privateKey: keyPairA.privateKey,
      nonceBytes: generateQrNonce(),
    });
    const qrOldRotated = await signTicketQr({
      ticketId: ticketRotated,
      eventId: eventA,
      keyVersion: 1,
      privateKey: keyPairA.privateKey,
      nonceBytes: generateQrNonce(),
    });
    const qrNewRotated = await signTicketQr({
      ticketId: ticketRotated,
      eventId: eventA,
      keyVersion: 1,
      privateKey: keyPairA.privateKey,
      nonceBytes: generateQrNonce(),
    });
    const qrOtherEvent = await signTicketQr({
      ticketId: generateUuidV7(),
      eventId: eventB,
      keyVersion: 1,
      privateKey: keyPairB.privateKey,
      nonceBytes: generateQrNonce(),
    });
    const qrUnknownKeyVer = await signTicketQr({
      ticketId: generateUuidV7(),
      eventId: eventA,
      keyVersion: 99,
      privateKey: keyPairA.privateKey,
      nonceBytes: generateQrNonce(),
    });

    store.loadManifestBatch({
      eventId: eventA,
      eventTitle: "Festival Solaris",
      activeKeyVersion: 1,
      publicKeysByVersion: { 1: keyPairA.publicKeySpkiB64Url },
      cursor: "1",
      tickets: [
        {
          ticketId: ticketRotated,
          qrNonce: qrNewRotated.nonceB64Url,
          ticketTypeKind: "general",
          holderName: "Nuevo Dueño",
          status: "valid",
          keyVersion: 1,
        },
      ],
      revokedNonces: [
        { qrNonce: qrRevoked.nonceB64Url, reason: "refunded", revokedAtMs: Date.now() },
      ],
    });

    const pos = new CashlessPosEngine({ store, deviceId: "bar-pos-02", isOnline: false });

    // Firma Ed25519 alterada 1 bit -> INVALID_SIGNATURE
    const forged = await pos.chargeBar({
      eventId: eventA,
      qrPayload: flipOneCharInSignature(qrValid.payload),
      amountCents: 10_000,
    });
    expect(forged.ok).toBe(false);
    if (!forged.ok) expect(forged.code).toBe("INVALID_SIGNATURE");

    // Otro evento -> EVENT_MISMATCH
    const wrongEvent = await pos.chargeBar({
      eventId: eventA,
      qrPayload: qrOtherEvent.payload,
      amountCents: 10_000,
    });
    expect(wrongEvent.ok).toBe(false);
    if (!wrongEvent.ok) expect(wrongEvent.code).toBe("EVENT_MISMATCH");

    // Key version desconocida -> UNKNOWN_KEY_VERSION
    const badKeyVer = await pos.chargeBar({
      eventId: eventA,
      qrPayload: qrUnknownKeyVer.payload,
      amountCents: 10_000,
    });
    expect(badKeyVer.ok).toBe(false);
    if (!badKeyVer.ok) expect(badKeyVer.code).toBe("UNKNOWN_KEY_VERSION");

    // Malformado -> MALFORMED_QR
    const malformed = await pos.chargeBar({
      eventId: eventA,
      qrPayload: "not-a-valid-v1-qr",
      amountCents: 10_000,
    });
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.code).toBe("MALFORMED_QR");

    // Revocado -> REVOKED_TICKET
    const revoked = await pos.chargeBar({
      eventId: eventA,
      qrPayload: qrRevoked.payload,
      amountCents: 10_000,
    });
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.code).toBe("REVOKED_TICKET");

    // Nonce anterior tras transferencia/reventa -> REVOKED_TICKET
    const rotatedOld = await pos.chargeBar({
      eventId: eventA,
      qrPayload: qrOldRotated.payload,
      amountCents: 10_000,
    });
    expect(rotatedOld.ok).toBe(false);
    if (!rotatedOld.ok) expect(rotatedOld.code).toBe("REVOKED_TICKET");

    // Ninguno de los rechazados entró a la cola offline
    expect(pos.listPendingOfflineDebits(eventA)).toHaveLength(0);
  });

  it("@rf13-cashless guarantees 5x duplicate idempotencyKey dedup (sequential & concurrent), race-safe offline cap, and quota unlock ONLY after online reconciliation", async () => {
    const eventId = generateUuidV7();
    const keyPair = await generateEventSigningKeyPair();
    const store = new InMemoryWalStaffStore();

    const ticketA = generateUuidV7();
    const ticketB = generateUuidV7();
    const ticketRace = generateUuidV7();

    const qrA = await signTicketQr({
      ticketId: ticketA,
      eventId,
      keyVersion: 1,
      privateKey: keyPair.privateKey,
      nonceBytes: generateQrNonce(),
    });
    const qrB = await signTicketQr({
      ticketId: ticketB,
      eventId,
      keyVersion: 1,
      privateKey: keyPair.privateKey,
      nonceBytes: generateQrNonce(),
    });
    const qrRace = await signTicketQr({
      ticketId: ticketRace,
      eventId,
      keyVersion: 1,
      privateKey: keyPair.privateKey,
      nonceBytes: generateQrNonce(),
    });

    store.loadManifestBatch({
      eventId,
      eventTitle: "Club Obsidiana",
      activeKeyVersion: 1,
      publicKeysByVersion: { 1: keyPair.publicKeySpkiB64Url },
      cursor: "1",
      tickets: [],
    });

    const server = createSimulatedCashlessServer(
      new Map<string, number>([
        [ticketA, 80_000],
        [ticketB, 5_000], // Saldo real menor que el consumo offline -> deuda en reconciliación
        [ticketRace, 100_000],
      ]),
    );

    const hapticsEvents: ExpoHapticNotificationType[] = [];
    const haptics: HapticsAdapter = {
      notificationAsync(type) {
        hapticsEvents.push(type);
      },
    };

    const opts: CashlessPosEngineOptions = {
      store,
      deviceId: "bar-pos-main-01",
      transport: server.transport,
      isOnline: false,
      haptics,
    };
    const pos = new CashlessPosEngine(opts);

    // 1. 5× taps concurrentes con el mismo idempotencyKey -> exactamente 1 cargo en cola WAL
    const tapKey = generateUuidV7();
    const tapInput: CashlessPosChargeInput = {
      eventId,
      qrPayload: qrA.payload,
      amountCents: 15_000,
      idempotencyKey: tapKey,
      itemsSummary: "1x Gin Tonic",
    };
    const taps: CashlessPosChargeResult[] = await Promise.all(
      Array.from({ length: 5 }, () => pos.chargeBar(tapInput)),
    );
    expect(taps.every((r) => r.ok && r.mode === "offline_queued")).toBe(true);
    expect(taps.filter((r) => r.ok && !r.idempotentReplay)).toHaveLength(1);
    expect(taps.filter((r) => r.ok && r.idempotentReplay)).toHaveLength(4);
    expect(pos.getOfflineQuota(eventId, ticketA).pendingTxCount).toBe(1);
    expect(pos.getOfflineQuota(eventId, ticketA).pendingAmountCents).toBe(15_000);

    // Anti-colisión: mismo idempotencyKey con otro ticket o monto distinto -> IDEMPOTENCY_CONFLICT
    const conflict = await pos.chargeBar({
      eventId,
      qrPayload: qrB.payload,
      amountCents: 15_000,
      idempotencyKey: tapKey,
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe("IDEMPOTENCY_CONFLICT");

    // 2. 2ª tx offline en ticketA agota sus 2 tx offline ($300 total)
    expect(
      (await pos.chargeBar({ eventId, qrPayload: qrA.payload, amountCents: 15_000 })).ok,
    ).toBe(true);
    expect(
      (await pos.chargeBar({ eventId, qrPayload: qrA.payload, amountCents: 100 })).ok,
    ).toBe(false);

    // 3. Concurrencia offline: 5 cobros simultáneos de $150 en ticketRace -> EXACTAMENTE 2 aprobados, 3 rechazados
    const raceResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        pos.chargeBar({
          eventId,
          qrPayload: qrRace.payload,
          amountCents: 15_000,
        }),
      ),
    );
    expect(raceResults.filter((r) => r.ok)).toHaveLength(2);
    expect(raceResults.filter((r) => !r.ok)).toHaveLength(3);

    // 4. Cargo offline en ticketB ($120) cuando su saldo real en servidor es solo $50 -> será marcado deuda al reconciliar
    expect(
      (await pos.chargeBar({ eventId, qrPayload: qrB.payload, amountCents: 12_000 })).ok,
    ).toBe(true);

    // 5. flushPendingDebits mientras sigue offline -> NO limpia nada y cuota sigue bloqueada
    const offlineFlush: CashlessPosFlushReport = await pos.flushPendingDebits(eventId);
    expect(offlineFlush.skippedBecauseOffline).toBe(true);
    expect(offlineFlush.pendingRemaining).toBe(5);
    expect(pos.getOfflineQuota(eventId, ticketA).remainingTxCount).toBe(0);

    // 6. Reconectar con caída transitoria de red -> cuota sigue bloqueada, nada se pierde
    pos.setOnline(true);
    server.setFailNextReconcile();
    await expect(pos.flushPendingDebits(eventId)).rejects.toThrow(/SIMULATED_OFFLINE_LINK_DROP/);
    expect(pos.getOfflineQuota(eventId, ticketA).remainingTxCount).toBe(0);

    // 7. Reconciliación exitosa -> limpia confirmadas/rechazadas, actualiza snapshots y re-abre cuota offline
    const flushOk = await pos.flushPendingDebits(eventId);
    expect(flushOk.skippedBecauseOffline).toBe(false);
    expect(flushOk.attempted).toBe(5);
    expect(flushOk.applied).toBe(4);
    expect(flushOk.rejected).toBe(1);
    expect(flushOk.debtFlaggedCount).toBe(1);
    expect(flushOk.pendingRemaining).toBe(0);

    // Saldos reales en servidor: ticketA = 80_000 - 30_000 = 50_000; ticketB = 5_000 (jamás negativo!)
    expect(server.balances.get(ticketA)).toBe(50_000);
    expect(server.balances.get(ticketB)).toBe(5_000);
    expect(server.balances.get(ticketRace)).toBe(70_000);
    expect(pos.getWalletBalanceSnapshot(eventId, ticketA)?.cachedBalanceCents).toBe(50_000);

    const allRecords: readonly CashlessOfflineOutboxRecord[] = pos.listAllOutboxRecords(eventId);
    expect(allRecords.filter((r) => r.debtFlagged)).toHaveLength(1);

    // Ahora la cuota offline de ticketA se re-abrió limpiamente
    const quotaAfterFlush: CashlessTicketOfflineQuota = pos.getOfflineQuota(eventId, ticketA);
    expect(quotaAfterFlush.pendingTxCount).toBe(0);
    expect(quotaAfterFlush.remainingTxCount).toBe(2);
    expect(quotaAfterFlush.remainingCapCents).toBe(30_000);

    // Y un cobro online con menú en Cents BIGINT funciona directo contra el servidor
    const menuItems: readonly CashlessPosMenuItemInput[] = [
      { sku: "CHELA-01", name: "Cerveza Artesanal", unitPriceCents: 11_000, quantity: 2 },
      { sku: "AGUA-01", name: "Agua Mineral", unitPriceCents: 4_500, quantity: 1 },
    ];
    expect(calculateBarMenuTotalCents(menuItems)).toEqual({
      totalCents: 26_500,
      summary: "2x Cerveza Artesanal, 1x Agua Mineral",
    });

    const onlineKey = generateUuidV7();
    const onlineCharge = await pos.chargeBar({
      eventId,
      qrPayload: qrA.payload,
      items: menuItems,
      idempotencyKey: onlineKey,
    });
    expect(onlineCharge.ok).toBe(true);
    if (onlineCharge.ok) {
      expect(onlineCharge.mode).toBe("online");
      expect(onlineCharge.amountCents).toBe(26_500);
      expect(onlineCharge.newBalanceCents).toBe(23_500);
      const spec: CashlessPosFeedbackSpec = onlineCharge.feedback;
      expect(spec.durationMs).toBe(POS_FEEDBACK_TRANSITION_MS);
      expect(spec.easingBezier).toEqual(POS_EASE_OUT_BEZIER);
      expect(spec.uiThreadOnly).toBe(true);
      expect(spec.initialScale).toBe(0.96);
    }

    // Reduced motion elimina escala y usa 60ms + rechaza montos float
    pos.setReduceMotion(true);
    const floatRejected = await pos.chargeBar({
      eventId,
      qrPayload: qrA.payload,
      amountCents: 99.5,
    });
    expect(floatRejected.ok).toBe(false);
    if (!floatRejected.ok) {
      expect(floatRejected.code).toBe("INVALID_AMOUNT");
      expect(floatRejected.feedback.durationMs).toBe(POS_REDUCED_MOTION_TRANSITION_MS);
      expect(floatRejected.feedback.initialScale).toBe(1);
      expect(floatRejected.feedback.reduceMotionApplied).toBe(true);
    }

    expect(hapticsEvents.length).toBeGreaterThan(0);
  });

  it("@rf13-cashless partitions flushPendingDebits into sequential chunks <= 200 matching CashlessEventDO batch cap", async () => {
    expect(CASHLESS_POS_MAX_SYNC_BATCH).toBe(200);
    const eventId = generateUuidV7();
    const keyPair = await generateEventSigningKeyPair();
    const store = new InMemoryWalStaffStore();
    store.loadManifestBatch({
      eventId,
      eventTitle: "Festival Masivo 205 Tx",
      activeKeyVersion: 1,
      publicKeysByVersion: { 1: keyPair.publicKeySpkiB64Url },
      cursor: "1",
      tickets: [],
    });

    const receivedBatchSizes: number[] = [];
    let seq = 0;
    const chunkedTransport: CashlessPosTransport = {
      async debitOnline() {
        return { ok: false, code: "INVALID_AMOUNT", balanceCents: 0 };
      },
      async reconcileOfflineDebits(_evId, debits) {
        if (debits.length > CASHLESS_POS_MAX_SYNC_BATCH) {
          throw new RangeError(`Batch > ${CASHLESS_POS_MAX_SYNC_BATCH} rejected by DO`);
        }
        receivedBatchSizes.push(debits.length);
        return {
          results: debits.map((item) => {
            seq += 1;
            return {
              ok: true,
              idempotencyKey: item.idempotencyKey,
              ticketId: item.ticketId,
              amountCents: item.amountCents,
              newBalanceCents: 20_000,
              seq,
              replayed: false,
            };
          }),
        };
      },
    };

    const pos = new CashlessPosEngine({
      store,
      deviceId: "bar-pos-bulk-01",
      transport: chunkedTransport,
      isOnline: false,
    });

    // Encolar 205 cobros offline (205 boletos distintos, 1 tx de $100 c/u)
    for (let i = 0; i < 205; i += 1) {
      const qr = await signTicketQr({
        ticketId: generateUuidV7(),
        eventId,
        keyVersion: 1,
        privateKey: keyPair.privateKey,
        nonceBytes: generateQrNonce(),
      });
      const charged = await pos.chargeBar({
        eventId,
        qrPayload: qr.payload,
        amountCents: 10_000,
      });
      expect(charged.ok).toBe(true);
    }
    expect(pos.listPendingOfflineDebits(eventId)).toHaveLength(205);

    pos.setOnline(true);
    const flushReport = await pos.flushPendingDebits(eventId);
    expect(receivedBatchSizes).toEqual([200, 5]);
    expect(flushReport.attempted).toBe(205);
    expect(flushReport.applied).toBe(205);
    expect(flushReport.rejected).toBe(0);
    expect(flushReport.pendingRemaining).toBe(0);
  });

  it("@rf13-cashless AUD3-11: survives app restart over shared SqliteWalDriver + deviceKeyStorage preserving pending outbox, $300/2tx T7 quota, wallet snapshots & monotonic offlineSeq", async () => {
    const eventId = generateUuidV7();
    const ticketId = generateUuidV7();
    const keyPair = await generateEventSigningKeyPair();
    const sharedStore = new InMemoryWalStaffStore();

    const qr = await signTicketQr({
      ticketId,
      eventId,
      keyVersion: 1,
      privateKey: keyPair.privateKey,
      nonceBytes: generateQrNonce(),
    });

    sharedStore.loadManifestBatch({
      eventId,
      eventTitle: "Solaris Restart Test",
      activeKeyVersion: 1,
      publicKeysByVersion: { 1: keyPair.publicKeySpkiB64Url },
      cursor: "1",
      tickets: [],
    });

    // Persistencia simulada de Expo SecureStore para el par Ed25519 del dispositivo POS
    const persistedKeys = new Map<string, PersistedPosDeviceKeyMaterial>();
    const deviceKeyStorage: CashlessPosDeviceKeyStorage = {
      load(deviceId) {
        return persistedKeys.get(deviceId) ?? null;
      },
      save(deviceId, material) {
        persistedKeys.set(deviceId, material);
      },
    };

    const server = createSimulatedCashlessServer(new Map<string, number>([[ticketId, 50_000]]));

    // Instancia 1 (antes de cerrar/reiniciar la app Expo)
    const posBeforeRestart = new CashlessPosEngine({
      store: sharedStore,
      deviceId: "bar-pos-restart-01",
      deviceKeyStorage,
      transport: server.transport,
      isOnline: false,
    });
    posBeforeRestart.seedWalletBalanceSnapshot(eventId, ticketId, 50_000, false);

    const tx1Key = generateUuidV7();
    const tx1 = await posBeforeRestart.chargeBar({
      eventId,
      qrPayload: qr.payload,
      amountCents: 20_000,
      idempotencyKey: tx1Key,
      itemsSummary: "2x Mezcal",
    });
    expect(tx1.ok).toBe(true);
    const pubKeyBefore = await posBeforeRestart.getDevicePublicKeySpkiB64Url();

    // Instancia 2 (reinicio completo de CashlessPosEngine sobre el MISMO SqliteWalDriver + deviceKeyStorage)
    const posAfterRestart = new CashlessPosEngine({
      store: sharedStore,
      deviceId: "bar-pos-restart-01",
      deviceKeyStorage,
      transport: server.transport,
      isOnline: false,
    });

    // 1. Snapshot de saldo, llave Ed25519 del dispositivo y outbox pendiente sobrevivieron al reinicio
    expect(posAfterRestart.getWalletBalanceSnapshot(eventId, ticketId)?.cachedBalanceCents).toBe(50_000);
    expect(await posAfterRestart.getDevicePublicKeySpkiB64Url()).toBe(pubKeyBefore);
    const pendingAfterRestart = posAfterRestart.listPendingOfflineDebits(eventId);
    expect(pendingAfterRestart).toHaveLength(1);
    expect(pendingAfterRestart[0]?.idempotencyKey).toBe(tx1Key);
    expect(pendingAfterRestart[0]?.offlineSeq).toBe(1);

    // 2. Cuota T7 ($300 / 2 tx) sigue intacta: cobrar $100.01 más DEBE fallar con OFFLINE_AMOUNT_CAP_EXCEEDED
    const quotaAfterRestart = posAfterRestart.getOfflineQuota(eventId, ticketId);
    expect(quotaAfterRestart.pendingTxCount).toBe(1);
    expect(quotaAfterRestart.pendingAmountCents).toBe(20_000);
    expect(quotaAfterRestart.remainingCapCents).toBe(10_000);
    expect(quotaAfterRestart.remainingTxCount).toBe(1);

    const overCapAfterRestart = await posAfterRestart.chargeBar({
      eventId,
      qrPayload: qr.payload,
      amountCents: 10_001,
    });
    expect(overCapAfterRestart.ok).toBe(false);
    if (!overCapAfterRestart.ok) {
      expect(overCapAfterRestart.code).toBe("OFFLINE_AMOUNT_CAP_EXCEEDED");
    }

    // 3. Cobro válido de $100.00 (2/2 tx, $300 acumulado) obtiene offlineSeq monotónico = 2
    const tx2 = await posAfterRestart.chargeBar({
      eventId,
      qrPayload: qr.payload,
      amountCents: 10_000,
    });
    expect(tx2.ok).toBe(true);
    if (tx2.ok) {
      expect(tx2.offlineSeq).toBe(2);
      expect(tx2.pendingOfflineTxCount).toBe(2);
      expect(tx2.pendingOfflineAmountCents).toBe(30_000);
    }

    // 4. 3ª tx tras reinicio -> OFFLINE_TX_COUNT_EXCEEDED
    const tx3 = await posAfterRestart.chargeBar({
      eventId,
      qrPayload: qr.payload,
      amountCents: 100,
    });
    expect(tx3.ok).toBe(false);
    if (!tx3.ok) {
      expect(tx3.code).toBe("OFFLINE_TX_COUNT_EXCEEDED");
    }

    // 5. Reconectar y reconciliar en instancia 2 -> firma deviceSig de ambos recibos verifica con la misma llave POS
    for (const rec of posAfterRestart.listPendingOfflineDebits(eventId)) {
      const sigOk = await verifyOfflineDebitDeviceSignature({
        eventId,
        ticketId: rec.ticketId,
        amountCents: rec.amountCents,
        idempotencyKey: rec.idempotencyKey,
        deviceId: rec.deviceId,
        offlineSeq: rec.offlineSeq,
        capturedAtMs: rec.capturedAtMs,
        deviceSig: rec.deviceSig,
        devicePublicKeySpkiB64Url: pubKeyBefore,
      });
      expect(sigOk).toBe(true);
    }

    posAfterRestart.setOnline(true);
    const flushRes = await posAfterRestart.flushPendingDebits(eventId);
    expect(flushRes.applied).toBe(2);
    expect(flushRes.pendingRemaining).toBe(0);
    expect(server.balances.get(ticketId)).toBe(20_000);

    // 6. Un 3er reinicio observa estado ya reconciliado (0 pendientes, saldo 20_000, offlineSeq sigue en 2)
    const posThirdBoot = new CashlessPosEngine({
      store: sharedStore,
      deviceId: "bar-pos-restart-01",
      deviceKeyStorage,
      transport: server.transport,
      isOnline: false,
    });
    expect(posThirdBoot.listPendingOfflineDebits(eventId)).toHaveLength(0);
    expect(posThirdBoot.getWalletBalanceSnapshot(eventId, ticketId)?.cachedBalanceCents).toBe(20_000);
    const txAfterReconcile = await posThirdBoot.chargeBar({
      eventId,
      qrPayload: qr.payload,
      amountCents: 5_000,
    });
    expect(txAfterReconcile.ok).toBe(true);
    if (txAfterReconcile.ok) {
      expect(txAfterReconcile.offlineSeq).toBe(3);
    }
  });
});
