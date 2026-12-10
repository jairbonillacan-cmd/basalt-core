/**
 * F1-012 (🔴 Tier Rojo) — Pruebas reales Offline-First de `@eventos/mobile-staff`.
 * Cubre los 3 artefactos obligatorios de `feature_list.json`:
 *   1. `airplane-mode Ed25519 scan <50ms test` (Ed25519 `<3ms` + check-in total `<50ms` con `fetch` bloqueado)
 *   2. `multi-door duplicate scan conflict resolution test` (Puerta Norte vs Puerta Sur en cualquier orden)
 *   3. `20k ticket manifest load <2s benchmark` (ingesta de 20,000 boletos en WAL store + búsqueda O(1))
 *   + Máquina de estados VisionCamera 60fps (`16.6ms` budget, cooldown, hápticos, `reduceMotion`).
 */

import {
  encodeBase64Url,
  generateEventSigningKeyPair,
  generateUuidV7,
  signTicketQr,
} from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";
import {
  InMemoryWalStaffStore,
  OfflineTicketVerifier,
  SCANNER_EASE_OUT_BEZIER,
  SCANNER_FEEDBACK_TRANSITION_MS,
  SCANNER_REDUCED_MOTION_TRANSITION_MS,
  SCANNER_STATUS_COLORS,
  SQLITE_WAL_PRAGMAS,
  STAFF_SQLITE_SCHEMA_SQL,
  StaffSyncHttpError,
  VISION_CAMERA_FRAME_BUDGET_MS,
  VISION_CAMERA_TARGET_FPS,
  VisionCameraScannerController,
  compareScanPrecedence,
  computeBoundedBackoffMs,
  createHttpStaffSyncTransport,
  pullManifestDelta,
  resolveMultiDoorScanConflict,
  syncPendingScans,
  type ExpoHapticNotificationType,
  type ManifestTicketInput,
  type MultiDoorScanCandidate,
  type RemoteManifestDeltaResponse,
  type RemoteScanSyncItemResult,
  type RemoteScanSyncResponse,
  type ServerTicketCheckInUpdate,
  type StaffSyncTransport,
} from "./index";

const EVENT_A_ID = "019b04a2-8c1e-7a21-b410-9f4a20260101";
const EVENT_B_ID = "019b05c3-9d2f-7b32-b410-9f4a20260102";

function flipOneCharInSignature(payload: string): string {
  const parts = payload.split(".");
  const sig = parts[5]!;
  // Mutar el primer carácter (jamás tiene bits residuales de padding en Base64URL canónico de 64B)
  const mutatedFirst = sig[0] === "A" ? "B" : "A";
  parts[5] = `${mutatedFirst}${sig.slice(1)}`;
  return parts.join(".");
}

function makeDeterministicUuid(index: number): string {
  const hex = index.toString(16).padStart(12, "0");
  return `019b04a2-8c1e-7a21-b410-${hex}`;
}

function makeDeterministicNonceB64Url(index: number): string {
  const bytes = new Uint8Array(8);
  bytes[0] = (index >>> 24) & 0xff;
  bytes[1] = (index >>> 16) & 0xff;
  bytes[2] = (index >>> 8) & 0xff;
  bytes[3] = index & 0xff;
  bytes[4] = 0x5a;
  bytes[5] = 0xa5;
  bytes[6] = (index * 31) & 0xff;
  bytes[7] = (index * 17) & 0xff;
  return encodeBase64Url(bytes);
}

/**
 * Simulador en memoria del servidor autoritativo para probar sync delta multi-puerta extremo a extremo
 * en el entorno `@eventos/mobile-staff` (independiente de `apps/api-core`, cero cross-app imports).
 */
function createSimulatedMultiDoorServer(input: {
  readonly eventId: string;
  readonly eventTitle: string;
  readonly activeKeyVersion: number;
  readonly publicKeysByVersion: Readonly<Record<number, string>>;
  readonly tickets: readonly ManifestTicketInput[];
}) {
  let seq = 0;
  const ticketsById = new Map<
    string,
    {
      ticket: ManifestTicketInput;
      status: "valid" | "checked_in" | "revoked";
      checkedInAtMs: number | null;
      checkedInDeviceId: string | null;
      checkedInGateName: string | null;
      checkedInScanId: string | null;
      seq: number;
    }
  >();
  const winnerByNonce = new Map<string, MultiDoorScanCandidate>();
  const seenScans = new Map<string, MultiDoorScanCandidate>();
  const revokedNonces: Array<{ qrNonce: string; reason: string; revokedAtMs: number; seq: number }> =
    [];

  for (const t of input.tickets) {
    seq += 1;
    ticketsById.set(t.ticketId, {
      ticket: t,
      status: t.status,
      checkedInAtMs: t.checkedInAtMs ?? null,
      checkedInDeviceId: t.checkedInDeviceId ?? null,
      checkedInGateName: t.checkedInGateName ?? null,
      checkedInScanId: t.checkedInScanId ?? null,
      seq,
    });
  }

  let failNextPushCount = 0;

  const transport: StaffSyncTransport = {
    async pushScanBatch(req): Promise<RemoteScanSyncResponse> {
      if (failNextPushCount > 0) {
        failNextPushCount -= 1;
        throw new StaffSyncHttpError(503, "Transient edge 503", true);
      }

      const sinceSeq = Number.parseInt(req.cursor, 10) || 0;
      const results: RemoteScanSyncItemResult[] = [];

      for (const scan of req.scans) {
        const revoked = revokedNonces.find((r) => r.qrNonce === scan.qrNonce);
        if (revoked) {
          results.push({
            scanId: scan.scanId,
            ticketId: scan.ticketId,
            qrNonce: scan.qrNonce,
            status: "REVOKED_TICKET",
            revokedAtMs: revoked.revokedAtMs,
            revokeReason: revoked.reason,
          });
          continue;
        }

        const stored = ticketsById.get(scan.ticketId);
        if (!stored) {
          results.push({
            scanId: scan.scanId,
            ticketId: scan.ticketId,
            qrNonce: scan.qrNonce,
            status: "UNKNOWN_TICKET",
          });
          continue;
        }

        const candidate: MultiDoorScanCandidate = {
          scanId: scan.scanId,
          ticketId: scan.ticketId,
          qrNonce: scan.qrNonce,
          deviceId: req.deviceId,
          gateName: scan.gateName,
          scannedAtMs: scan.scannedAtMs,
        };

        if (!seenScans.has(scan.scanId)) {
          seenScans.set(scan.scanId, candidate);
          const currentWinner = winnerByNonce.get(scan.qrNonce);
          if (!currentWinner || compareScanPrecedence(candidate, currentWinner) < 0) {
            seq += 1;
            winnerByNonce.set(scan.qrNonce, candidate);
            stored.status = "checked_in";
            stored.checkedInAtMs = candidate.scannedAtMs;
            stored.checkedInDeviceId = candidate.deviceId;
            stored.checkedInGateName = candidate.gateName;
            stored.checkedInScanId = candidate.scanId;
            stored.seq = seq;
          }
        }

        const authoritative = winnerByNonce.get(scan.qrNonce)!;
        if (authoritative.scanId === scan.scanId) {
          results.push({
            scanId: scan.scanId,
            ticketId: scan.ticketId,
            qrNonce: scan.qrNonce,
            status: "ACCEPTED",
          });
        } else {
          results.push({
            scanId: scan.scanId,
            ticketId: scan.ticketId,
            qrNonce: scan.qrNonce,
            status: "DUPLICATE_CONFLICT",
            winnerScanId: authoritative.scanId,
            winnerDeviceId: authoritative.deviceId,
            winnerGateName: authoritative.gateName,
            winnerScannedAtMs: authoritative.scannedAtMs,
            winnerScannedAtIso: new Date(authoritative.scannedAtMs).toISOString(),
          });
        }
      }

      const serverUpdates: ServerTicketCheckInUpdate[] = [];
      for (const row of ticketsById.values()) {
        if (row.seq > sinceSeq) {
          serverUpdates.push({
            ticketId: row.ticket.ticketId,
            qrNonce: row.ticket.qrNonce,
            status: row.status,
            checkedInAtMs: row.checkedInAtMs,
            checkedInDeviceId: row.checkedInDeviceId,
            checkedInGateName: row.checkedInGateName,
            checkedInScanId: row.checkedInScanId,
          });
        }
      }

      return {
        eventId: input.eventId,
        results,
        serverUpdates,
        revokedNonces: revokedNonces
          .filter((r) => r.seq > sinceSeq)
          .map(({ qrNonce, reason, revokedAtMs }) => ({ qrNonce, reason, revokedAtMs })),
        nextCursor: String(seq),
        serverTimeMs: Date.parse("2026-12-19T22:15:00.000Z"),
      };
    },

    async fetchManifestDelta(req): Promise<RemoteManifestDeltaResponse> {
      const sinceSeq = Number.parseInt(req.cursor, 10) || 0;
      const limit = req.limit ?? 1_000;
      const rows = Array.from(ticketsById.values())
        .filter((r) => r.seq > sinceSeq)
        .sort((a, b) => a.seq - b.seq);
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const nextCursor = hasMore
        ? String(page[page.length - 1]!.seq)
        : String(Math.max(sinceSeq, seq));

      return {
        eventId: input.eventId,
        eventTitle: input.eventTitle,
        keyVersion: input.activeKeyVersion,
        publicKeySpkiB64Url: input.publicKeysByVersion[input.activeKeyVersion]!,
        publicKeysByVersion: input.publicKeysByVersion,
        cursor: req.cursor,
        nextCursor,
        hasMore,
        serverTimeMs: Date.parse("2026-12-19T22:00:00.000Z"),
        tickets: page.map((r) => ({
          ...r.ticket,
          status: r.status,
          checkedInAtMs: r.checkedInAtMs,
          checkedInDeviceId: r.checkedInDeviceId,
          checkedInGateName: r.checkedInGateName,
          checkedInScanId: r.checkedInScanId,
        })),
        revokedNonces: revokedNonces
          .filter((r) => r.seq > sinceSeq)
          .map(({ qrNonce, reason, revokedAtMs }) => ({ qrNonce, reason, revokedAtMs })),
      };
    },
  };

  return {
    transport,
    setTransientFailures(count: number) {
      failNextPushCount = count;
    },
    getWinner(qrNonce: string) {
      return winnerByNonce.get(qrNonce) ?? null;
    },
  };
}

describe("F1-012 mobile-staff: Offline-First Ed25519, Multi-Door Conflict Resolution, 20k WAL Benchmark & VisionCamera 60fps", () => {
  it("artifact #1: airplane-mode Ed25519 scan <50ms (crypto <3ms) with network blocked, tampering, cross-event, revocation, rotation & local duplicate detection", async () => {
    const keyPairV1 = await generateEventSigningKeyPair();
    const keyPairV2 = await generateEventSigningKeyPair();
    const otherEventKeyPair = await generateEventSigningKeyPair();

    const store = new InMemoryWalStaffStore();
    expect(store.journalMode).toBe("WAL");
    expect(store.synchronousMode).toBe("NORMAL");
    expect(store.foreignKeysEnabled).toBe(true);
    expect(SQLITE_WAL_PRAGMAS).toEqual([
      "PRAGMA journal_mode = WAL;",
      "PRAGMA synchronous = NORMAL;",
      "PRAGMA foreign_keys = ON;",
    ]);
    expect(STAFF_SQLITE_SCHEMA_SQL).toContain("CREATE TABLE IF NOT EXISTS event_manifests");
    expect(STAFF_SQLITE_SCHEMA_SQL).toContain("CREATE TABLE IF NOT EXISTS tickets_local");
    expect(STAFF_SQLITE_SCHEMA_SQL).toContain("CREATE TABLE IF NOT EXISTS revoked_nonces");
    expect(STAFF_SQLITE_SCHEMA_SQL).toContain("CREATE TABLE IF NOT EXISTS scan_journal");
    expect(STAFF_SQLITE_SCHEMA_SQL).toContain("CREATE TABLE IF NOT EXISTS sync_checkpoints");

    // Nunca permitir material de llave privada (PKCS#8 Ed25519 real) en el manifiesto del celular Staff
    const privateKeyPkcs8B64Url = encodeBase64Url(keyPairV1.privateKeyPkcs8Bytes);
    expect(() =>
      store.loadManifestBatch({
        eventId: EVENT_A_ID,
        eventTitle: "Solaris Sessions",
        activeKeyVersion: 1,
        publicKeysByVersion: { 1: privateKeyPkcs8B64Url },
        cursor: "1",
        tickets: [],
      }),
    ).toThrow(/SPKI inválida|privado/i);

    const ticketV1Id = generateUuidV7();
    const ticketV2Id = generateUuidV7();
    const revokedTicketId = generateUuidV7();
    const freshDoorTicketId = generateUuidV7();
    const wrongEventTicketId = generateUuidV7();
    const unknownKeyTicketId = generateUuidV7();

    const signedV1 = await signTicketQr({
      ticketId: ticketV1Id,
      eventId: EVENT_A_ID,
      keyVersion: 1,
      privateKey: keyPairV1.privateKey,
    });
    const signedV2 = await signTicketQr({
      ticketId: ticketV2Id,
      eventId: EVENT_A_ID,
      keyVersion: 2,
      privateKey: keyPairV2.privateKey,
    });
    const signedRevoked = await signTicketQr({
      ticketId: revokedTicketId,
      eventId: EVENT_A_ID,
      keyVersion: 1,
      privateKey: keyPairV1.privateKey,
    });
    // Boleto recién comprado 10s atrás (no está en SQLite aún, pero firma Ed25519 es válida -> ADR-007 §3.2)
    const signedFresh = await signTicketQr({
      ticketId: freshDoorTicketId,
      eventId: EVENT_A_ID,
      keyVersion: 2,
      privateKey: keyPairV2.privateKey,
    });
    const signedOtherEvent = await signTicketQr({
      ticketId: wrongEventTicketId,
      eventId: EVENT_B_ID,
      keyVersion: 1,
      privateKey: otherEventKeyPair.privateKey,
    });
    const signedUnknownKey = await signTicketQr({
      ticketId: unknownKeyTicketId,
      eventId: EVENT_A_ID,
      keyVersion: 99,
      privateKey: keyPairV2.privateKey,
    });

    store.loadManifestBatch({
      eventId: EVENT_A_ID,
      eventTitle: "Solaris Sessions · Vinícola El Marqués",
      activeKeyVersion: 2,
      publicKeysByVersion: {
        1: keyPairV1.publicKeySpkiB64Url,
        2: keyPairV2.publicKeySpkiB64Url,
      },
      cursor: "3",
      tickets: [
        {
          ticketId: ticketV1Id,
          qrNonce: signedV1.nonceB64Url,
          ticketTypeKind: "general",
          holderName: "Sofía Hernández",
          seatLabel: null,
          status: "valid",
          keyVersion: 1,
        },
        {
          ticketId: ticketV2Id,
          qrNonce: signedV2.nonceB64Url,
          ticketTypeKind: "table",
          holderName: "Carlos Méndez",
          seatLabel: "Mesa VIP 04",
          status: "valid",
          keyVersion: 2,
        },
        {
          ticketId: revokedTicketId,
          qrNonce: signedRevoked.nonceB64Url,
          ticketTypeKind: "general",
          holderName: "Boleto Reembolsado",
          seatLabel: null,
          status: "valid",
          keyVersion: 1,
        },
      ],
      revokedNonces: [
        {
          qrNonce: signedRevoked.nonceB64Url,
          reason: "refund_revoked",
          revokedAtMs: Date.parse("2026-12-19T20:00:00.000Z"),
        },
      ],
    });

    const verifier = new OfflineTicketVerifier(store);
    const primedCount = await verifier.primeEventPublicKeys(EVENT_A_ID);
    expect(primedCount).toBe(2);

    // Bloquear `globalThis.fetch` al 100% simulando Modo Avión estricto (cero red)
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("AIRPLANE_MODE_VIOLATION: fetch is forbidden during offline verification");
    }) as typeof globalThis.fetch;

    try {
      const scanTimeMs = Date.parse("2026-12-19T22:01:00.000Z");
      const firstScanId = generateUuidV7(scanTimeMs);

      // 1. Escaneo válido v1 en modo avión (<3ms Ed25519 mediana, <50ms total)
      const okV1 = await verifier.verifyAndCheckInOffline({
        qrPayload: signedV1.payload,
        eventId: EVENT_A_ID,
        deviceId: "device-puerta-norte",
        gateName: "Puerta Norte",
        scannedAtMs: scanTimeMs,
        scanId: firstScanId,
      });
      expect(okV1.ok).toBe(true);
      if (okV1.ok) {
        expect(okV1.status).toBe("CHECKIN_VALID");
        expect(okV1.ticketId).toBe(ticketV1Id);
        expect(okV1.holderName).toBe("Sofía Hernández");
        expect(okV1.totalDurationMs).toBeLessThan(50);
        expect(okV1.idempotentReplay).toBe(false);
      }

      // Medir mediana de 7 verificaciones Ed25519 reales (<3ms estricto, inmune a cold-start/GC puntual)
      const v1CryptoSamples: number[] = [okV1.cryptoDurationMs];
      for (let i = 0; i < 6; i += 1) {
        const probe = await verifier.verifyAndCheckInOffline({
          qrPayload: signedV1.payload,
          eventId: EVENT_A_ID,
          deviceId: "device-puerta-norte",
          gateName: "Puerta Norte",
          scannedAtMs: scanTimeMs,
          scanId: firstScanId,
        });
        v1CryptoSamples.push(probe.cryptoDurationMs);
      }
      const sortedV1Crypto = [...v1CryptoSamples].sort((a, b) => a - b);
      expect(sortedV1Crypto[Math.floor(sortedV1Crypto.length / 2)]!).toBeLessThan(3);

      // 2. Idempotencia con mismo scanId no duplica journal
      const idempotentRes = await verifier.verifyAndCheckInOffline({
        qrPayload: signedV1.payload,
        eventId: EVENT_A_ID,
        deviceId: "device-puerta-norte",
        gateName: "Puerta Norte",
        scannedAtMs: scanTimeMs,
        scanId: firstScanId,
      });
      expect(idempotentRes.ok).toBe(true);
      if (idempotentRes.ok) {
        expect(idempotentRes.idempotentReplay).toBe(true);
      }
      expect(store.getPendingScans(EVENT_A_ID)).toHaveLength(1);

      // 3. Re-escaneo local inmediato con nuevo scanId -> DUPLICATE_LOCAL_SCAN con puerta y hora original
      const dupRes = await verifier.verifyAndCheckInOffline({
        qrPayload: signedV1.payload,
        eventId: EVENT_A_ID,
        deviceId: "device-puerta-norte",
        gateName: "Puerta Norte",
        scannedAtMs: scanTimeMs + 5_000,
      });
      expect(dupRes.ok).toBe(false);
      if (!dupRes.ok && dupRes.status === "DUPLICATE_LOCAL_SCAN") {
        expect(dupRes.firstGateName).toBe("Puerta Norte");
        expect(dupRes.firstDeviceId).toBe("device-puerta-norte");
        expect(dupRes.firstScannedAt).toBe("2026-12-19T22:01:00.000Z");
        expect(dupRes.totalDurationMs).toBeLessThan(50);
      } else {
        throw new Error(`Se esperaba DUPLICATE_LOCAL_SCAN, recibido: ${dupRes.status}`);
      }

      // 4. Rotación de llaves simultánea (v2) + boleto comprado hace 10s fuera del manifiesto local
      const okV2 = await verifier.verifyAndCheckInOffline({
        qrPayload: signedV2.payload,
        eventId: EVENT_A_ID,
        deviceId: "device-puerta-norte",
        gateName: "Puerta Norte",
        scannedAtMs: scanTimeMs + 6_000,
      });
      expect(okV2.ok).toBe(true);
      if (okV2.ok) {
        expect(okV2.seatLabel).toBe("Mesa VIP 04");
        expect(okV2.cryptoDurationMs).toBeLessThan(3);
      }

      const okFresh = await verifier.verifyAndCheckInOffline({
        qrPayload: signedFresh.payload,
        eventId: EVENT_A_ID,
        deviceId: "device-puerta-norte",
        gateName: "Puerta Norte",
        scannedAtMs: scanTimeMs + 7_000,
      });
      expect(okFresh.ok).toBe(true);

      // 5. Ataque de alteración de 1 carácter en la firma -> INVALID_SIGNATURE
      const tampered = await verifier.verifyAndCheckInOffline({
        qrPayload: flipOneCharInSignature(signedV2.payload),
        eventId: EVENT_A_ID,
        deviceId: "device-puerta-norte",
        gateName: "Puerta Norte",
      });
      expect(tampered.ok).toBe(false);
      expect(tampered.status).toBe("INVALID_SIGNATURE");
      expect(tampered.cryptoDurationMs).toBeLessThan(3);

      // 6. Anti cross-event replay -> EVENT_MISMATCH
      const crossEvent = await verifier.verifyAndCheckInOffline({
        qrPayload: signedOtherEvent.payload,
        eventId: EVENT_A_ID,
        deviceId: "device-puerta-norte",
        gateName: "Puerta Norte",
      });
      expect(crossEvent.ok).toBe(false);
      expect(crossEvent.status).toBe("EVENT_MISMATCH");

      // 7. Versión de llave desconocida -> UNKNOWN_KEY_VERSION
      const unknownVer = await verifier.verifyAndCheckInOffline({
        qrPayload: signedUnknownKey.payload,
        eventId: EVENT_A_ID,
        deviceId: "device-puerta-norte",
        gateName: "Puerta Norte",
      });
      expect(unknownVer.ok).toBe(false);
      expect(unknownVer.status).toBe("UNKNOWN_KEY_VERSION");

      // 8. Boleto revocado (reembolso/transferencia) -> REVOKED_TICKET
      const revokedRes = await verifier.verifyAndCheckInOffline({
        qrPayload: signedRevoked.payload,
        eventId: EVENT_A_ID,
        deviceId: "device-puerta-norte",
        gateName: "Puerta Norte",
      });
      expect(revokedRes.ok).toBe(false);
      if (!revokedRes.ok && revokedRes.status === "REVOKED_TICKET") {
        expect(revokedRes.revokeReason).toBe("refund_revoked");
      } else {
        throw new Error(`Se esperaba REVOKED_TICKET, recibido: ${revokedRes.status}`);
      }

      // 9. Payload malformado -> MALFORMED_QR
      const malformed = await verifier.verifyAndCheckInOffline({
        qrPayload: "not-a-valid-qr",
        eventId: EVENT_A_ID,
        deviceId: "device-puerta-norte",
        gateName: "Puerta Norte",
      });
      expect(malformed.ok).toBe(false);
      expect(malformed.status).toBe("MALFORMED_QR");

      // 10. Medición en ráfaga de 25 verificaciones Ed25519 en modo avión (mediana, promedio y p95 < 3ms; total < 50ms)
      const burstTimesMs: number[] = [];
      for (let i = 0; i < 25; i += 1) {
        const res = await verifier.verifyAndCheckInOffline({
          qrPayload: signedV1.payload,
          eventId: EVENT_A_ID,
          deviceId: "device-puerta-norte",
          gateName: "Puerta Norte",
        });
        burstTimesMs.push(res.cryptoDurationMs);
        expect(res.totalDurationMs).toBeLessThan(50);
      }
      const sortedBurst = [...burstTimesMs].sort((a, b) => a - b);
      const avgCryptoMs = burstTimesMs.reduce((acc, v) => acc + v, 0) / burstTimesMs.length;
      const medianCryptoMs = sortedBurst[Math.floor(sortedBurst.length / 2)]!;
      const p95CryptoMs = sortedBurst[Math.min(sortedBurst.length - 1, Math.floor(sortedBurst.length * 0.95))]!;
      expect(medianCryptoMs).toBeLessThan(3);
      expect(p95CryptoMs).toBeLessThan(3);
      expect(avgCryptoMs).toBeLessThan(3);
      console.info(
        JSON.stringify({
          metric: "f1_012_airplane_mode_ed25519",
          firstScanCryptoMs: okV1.ok ? Number(okV1.cryptoDurationMs.toFixed(3)) : null,
          firstScanTotalMs: okV1.ok ? Number(okV1.totalDurationMs.toFixed(3)) : null,
          burst25MedianCryptoMs: Number(medianCryptoMs.toFixed(3)),
          burst25AvgCryptoMs: Number(avgCryptoMs.toFixed(3)),
          burst25P95CryptoMs: Number(p95CryptoMs.toFixed(3)),
        }),
      );

      verifier.clearEventKeyCache(EVENT_A_ID);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("artifact #2: multi-door duplicate scan conflict resolution is 100% deterministic in any sync order (Norte->Sur and Sur->Norte + tie-breakers + bounded backoff)", async () => {
    const kp = await generateEventSigningKeyPair();
    const ticketId = generateUuidV7();
    const signed = await signTicketQr({
      ticketId,
      eventId: EVENT_A_ID,
      keyVersion: 1,
      privateKey: kp.privateKey,
    });

    const tNorte = Date.parse("2026-12-19T22:10:00.000Z");
    const tSur = Date.parse("2026-12-19T22:10:04.000Z");
    const scanIdNorte = generateUuidV7(tNorte);
    const scanIdSur = generateUuidV7(tSur);

    // 1. Prueba pura de conmutatividad (mismo resultado en [Norte, Sur] y [Sur, Norte])
    const candNorte: MultiDoorScanCandidate = {
      scanId: scanIdNorte,
      ticketId,
      qrNonce: signed.nonceB64Url,
      deviceId: "device-puerta-norte",
      gateName: "Puerta Norte",
      scannedAtMs: tNorte,
    };
    const candSur: MultiDoorScanCandidate = {
      scanId: scanIdSur,
      ticketId,
      qrNonce: signed.nonceB64Url,
      deviceId: "device-puerta-sur",
      gateName: "Puerta Sur",
      scannedAtMs: tSur,
    };

    const resAB = resolveMultiDoorScanConflict([candNorte, candSur]);
    const resBA = resolveMultiDoorScanConflict([candSur, candNorte]);
    expect(resAB).toEqual(resBA);
    expect(resAB.winner.deviceId).toBe("device-puerta-norte");
    expect(resAB.winner.status).toBe("ACCEPTED");
    expect(resAB.conflicts).toHaveLength(1);
    expect(resAB.conflicts[0]?.status).toBe("DUPLICATE_CONFLICT");
    expect(resAB.conflicts[0]?.deviceId).toBe("device-puerta-sur");
    expect(resAB.conflicts[0]?.winnerDeviceId).toBe("device-puerta-norte");
    expect(resAB.conflicts[0]?.winnerGateName).toBe("Puerta Norte");
    expect(resAB.conflicts[0]?.winnerScannedAtIso).toBe("2026-12-19T22:10:00.000Z");

    // 2. Desempate determinista cuando el timestamp NTP es exactamente idéntico (`deviceId`, luego `scanId`)
    const tieA: MultiDoorScanCandidate = { ...candNorte, deviceId: "door-alpha", scannedAtMs: tNorte };
    const tieB: MultiDoorScanCandidate = { ...candSur, deviceId: "door-beta", scannedAtMs: tNorte };
    expect(resolveMultiDoorScanConflict([tieB, tieA]).winner.deviceId).toBe("door-alpha");
    expect(resolveMultiDoorScanConflict([tieA, tieB]).winner.deviceId).toBe("door-alpha");

    // 3. Simulación completa con 2 tiendas WAL offline en ambos órdenes de reconexión
    async function runTwoDoorScenario(syncOrder: "norte-first" | "sur-first") {
      const server = createSimulatedMultiDoorServer({
        eventId: EVENT_A_ID,
        eventTitle: "Solaris Sessions",
        activeKeyVersion: 1,
        publicKeysByVersion: { 1: kp.publicKeySpkiB64Url },
        tickets: [
          {
            ticketId,
            qrNonce: signed.nonceB64Url,
            ticketTypeKind: "general",
            holderName: "Mariana López",
            seatLabel: null,
            status: "valid",
            keyVersion: 1,
          },
        ],
      });

      const storeNorte = new InMemoryWalStaffStore();
      const storeSur = new InMemoryWalStaffStore();
      const verifierNorte = new OfflineTicketVerifier(storeNorte);
      const verifierSur = new OfflineTicketVerifier(storeSur);

      // Ambas puertas descargan manifiesto antes de entrar en modo avión
      await pullManifestDelta({
        store: storeNorte,
        transport: server.transport,
        eventId: EVENT_A_ID,
        deviceId: "device-puerta-norte",
        token: "tok-norte",
        verifier: verifierNorte,
      });
      await pullManifestDelta({
        store: storeSur,
        transport: server.transport,
        eventId: EVENT_A_ID,
        deviceId: "device-puerta-sur",
        token: "tok-sur",
        verifier: verifierSur,
      });

      // Modo avión: ambas puertas escanean el mismo boleto clonado
      const scanNorte = await verifierNorte.verifyAndCheckInOffline({
        qrPayload: signed.payload,
        eventId: EVENT_A_ID,
        deviceId: "device-puerta-norte",
        gateName: "Puerta Norte",
        scannedAtMs: tNorte,
        scanId: scanIdNorte,
      });
      const scanSur = await verifierSur.verifyAndCheckInOffline({
        qrPayload: signed.payload,
        eventId: EVENT_A_ID,
        deviceId: "device-puerta-sur",
        gateName: "Puerta Sur",
        scannedAtMs: tSur,
        scanId: scanIdSur,
      });
      expect(scanNorte.ok).toBe(true);
      expect(scanSur.ok).toBe(true);

      // Simular fallo transitorio 503 para validar backoff acotado sin espera real
      server.setTransientFailures(1);
      const recordedDelays: number[] = [];
      const instantSleep = async (ms: number) => {
        recordedDelays.push(ms);
      };

      const alertsSur: Array<{ winnerDeviceId: string; winnerGateName: string; winnerScannedAtIso: string }> = [];

      if (syncOrder === "norte-first") {
        const repNorte = await syncPendingScans({
          store: storeNorte,
          transport: server.transport,
          eventId: EVENT_A_ID,
          deviceId: "device-puerta-norte",
          token: "tok-norte",
          sleep: instantSleep,
        });
        expect(repNorte.attempts).toBe(2);
        expect(recordedDelays).toHaveLength(1);
        expect(repNorte.acceptedCount).toBe(1);

        const repSur = await syncPendingScans({
          store: storeSur,
          transport: server.transport,
          eventId: EVENT_A_ID,
          deviceId: "device-puerta-sur",
          token: "tok-sur",
          sleep: instantSleep,
        });
        expect(repSur.conflictCount).toBe(1);
        alertsSur.push(...repSur.supervisorAlerts);
      } else {
        // Puerta Sur reconecta primero (t=1004s), luego reconecta Puerta Norte (t=1000s) y desplaza determinísticamente a Sur
        const repSurFirst = await syncPendingScans({
          store: storeSur,
          transport: server.transport,
          eventId: EVENT_A_ID,
          deviceId: "device-puerta-sur",
          token: "tok-sur",
          sleep: instantSleep,
        });
        expect(repSurFirst.attempts).toBe(2);
        expect(repSurFirst.acceptedCount).toBe(1);

        const repNorteSecond = await syncPendingScans({
          store: storeNorte,
          transport: server.transport,
          eventId: EVENT_A_ID,
          deviceId: "device-puerta-norte",
          token: "tok-norte",
          sleep: instantSleep,
        });
        expect(repNorteSecond.acceptedCount).toBe(1);

        // Siguiente delta sync en Puerta Sur recibe la resolución autoritativa y dispara alerta inmediata al supervisor
        const repSurReconcile = await syncPendingScans({
          store: storeSur,
          transport: server.transport,
          eventId: EVENT_A_ID,
          deviceId: "device-puerta-sur",
          token: "tok-sur",
          sleep: instantSleep,
        });
        alertsSur.push(...repSurReconcile.supervisorAlerts);

        // Un sync adicional sin cambios no vuelve a duplicar alertas al supervisor
        const repSurNoSpam = await syncPendingScans({
          store: storeSur,
          transport: server.transport,
          eventId: EVENT_A_ID,
          deviceId: "device-puerta-sur",
          token: "tok-sur",
          sleep: instantSleep,
        });
        expect(repSurNoSpam.supervisorAlerts).toHaveLength(0);
      }

      const norteEntry = storeNorte.listScanJournal(EVENT_A_ID)[0]!;
      const surEntry = storeSur.listScanJournal(EVENT_A_ID)[0]!;
      const serverWinner = server.getWinner(signed.nonceB64Url);

      return {
        norteSyncState: norteEntry.syncState,
        surSyncState: surEntry.syncState,
        surConflictWinnerDeviceId: surEntry.conflictWinnerDeviceId,
        surConflictWinnerGateName: surEntry.conflictWinnerGateName,
        surConflictWinnerScannedAtMs: surEntry.conflictWinnerScannedAtMs,
        serverWinnerDeviceId: serverWinner?.deviceId,
        alertsSur,
      };
    }

    const outcomeNorteFirst = await runTwoDoorScenario("norte-first");
    const outcomeSurFirst = await runTwoDoorScenario("sur-first");

    // Resultado final 100% idéntico en ambos órdenes de sincronización
    expect(outcomeNorteFirst).toEqual(outcomeSurFirst);
    expect(outcomeNorteFirst.norteSyncState).toBe("synced_accepted");
    expect(outcomeNorteFirst.surSyncState).toBe("synced_conflict");
    expect(outcomeNorteFirst.surConflictWinnerDeviceId).toBe("device-puerta-norte");
    expect(outcomeNorteFirst.surConflictWinnerGateName).toBe("Puerta Norte");
    expect(outcomeNorteFirst.surConflictWinnerScannedAtMs).toBe(tNorte);
    expect(outcomeNorteFirst.serverWinnerDeviceId).toBe("device-puerta-norte");
    expect(outcomeNorteFirst.alertsSur).toHaveLength(1);
    expect(outcomeNorteFirst.alertsSur[0]?.winnerGateName).toBe("Puerta Norte");
    expect(outcomeNorteFirst.alertsSur[0]?.winnerScannedAtIso).toBe("2026-12-19T22:10:00.000Z");

    // Backoff exponencial estrictamente acotado
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const delay = computeBoundedBackoffMs(attempt, { baseDelayMs: 200, maxDelayMs: 5_000 });
      expect(delay).toBeGreaterThanOrEqual(200);
      expect(delay).toBeLessThanOrEqual(5_000);
    }

    // Verificar transporte HTTP con cabeceras Authorization y X-Staff-Device-Id
    const seenHeaders: Array<{ url: string; auth: string | null; deviceId: string | null }> = [];
    const httpTransport = createHttpStaffSyncTransport({
      baseUrl: "https://api.eventos.now",
      fetchImpl: async (url, init) => {
        const headers = new Headers(init?.headers);
        seenHeaders.push({
          url: String(url),
          auth: headers.get("Authorization"),
          deviceId: headers.get("X-Staff-Device-Id"),
        });
        return new Response(
          JSON.stringify({
            eventId: EVENT_A_ID,
            eventTitle: "Solaris Sessions",
            keyVersion: 1,
            publicKeySpkiB64Url: kp.publicKeySpkiB64Url,
            publicKeysByVersion: { 1: kp.publicKeySpkiB64Url },
            cursor: "0",
            nextCursor: "1",
            hasMore: false,
            serverTimeMs: tNorte,
            tickets: [],
            revokedNonces: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    const deltaRes = await httpTransport.fetchManifestDelta({
      eventId: EVENT_A_ID,
      deviceId: "device-http-test",
      token: "bearer-test-token",
      cursor: "0",
    });
    expect(deltaRes.nextCursor).toBe("1");
    expect(seenHeaders[0]?.auth).toBe("Bearer bearer-test-token");
    expect(seenHeaders[0]?.deviceId).toBe("device-http-test");
  });

  it("artifact #3: 20,000 ticket manifest load completes in <2s with O(1) nonce/id lookup and <50ms Ed25519 verification", async () => {
    const TOTAL_TICKETS = 20_000;
    const kp = await generateEventSigningKeyPair();

    // Firmar un boleto real ubicado en el índice 17,432 del lote de 20,000
    const probeIndex = 17_432;
    const probeTicketId = makeDeterministicUuid(probeIndex);
    const probeSigned = await signTicketQr({
      ticketId: probeTicketId,
      eventId: EVENT_A_ID,
      keyVersion: 1,
      privateKey: kp.privateKey,
    });

    const manifestTickets: ManifestTicketInput[] = new Array<ManifestTicketInput>(TOTAL_TICKETS);
    for (let i = 0; i < TOTAL_TICKETS; i += 1) {
      if (i === probeIndex) {
        manifestTickets[i] = {
          ticketId: probeTicketId,
          qrNonce: probeSigned.nonceB64Url,
          ticketTypeKind: "general",
          holderName: "Asistente Probe #17432",
          seatLabel: "Zona A · Fila 12",
          status: "valid",
          keyVersion: 1,
        };
        continue;
      }
      manifestTickets[i] = {
        ticketId: makeDeterministicUuid(i),
        qrNonce: makeDeterministicNonceB64Url(i),
        ticketTypeKind: i % 10 === 0 ? "table" : i % 25 === 0 ? "cortesia" : "general",
        holderName: `Asistente ${i}`,
        seatLabel: i % 10 === 0 ? `Mesa ${i % 100}` : null,
        status: "valid",
        keyVersion: 1,
      };
    }

    const store = new InMemoryWalStaffStore();
    const loadResult = store.loadManifestBatch({
      eventId: EVENT_A_ID,
      eventTitle: "Nocturna Fest · 20k Aforo",
      activeKeyVersion: 1,
      publicKeysByVersion: { 1: kp.publicKeySpkiB64Url },
      cursor: String(TOTAL_TICKETS),
      tickets: manifestTickets,
      revokedNonces: [
        {
          qrNonce: makeDeterministicNonceB64Url(42),
          reason: "transferred",
          revokedAtMs: Date.parse("2026-12-19T18:00:00.000Z"),
        },
      ],
    });

    expect(loadResult.ticketsUpserted).toBe(TOTAL_TICKETS);
    expect(loadResult.totalTicketsInEvent).toBe(TOTAL_TICKETS);
    expect(loadResult.durationMs).toBeLessThan(2_000);
    expect(store.getTicketCount(EVENT_A_ID)).toBe(TOTAL_TICKETS);

    // Verificar consulta O(1) en índices `qrNonce` y `ticketId` sobre 20,000 boletos
    const lookupStart = performance.now();
    const byNonce = store.getTicketByNonce(EVENT_A_ID, probeSigned.nonceB64Url);
    const byId = store.getTicketById(EVENT_A_ID, probeTicketId);
    const revokedCheck = store.isNonceRevoked(EVENT_A_ID, makeDeterministicNonceB64Url(42));
    const lookupDurationMs = performance.now() - lookupStart;

    expect(byNonce?.ticketId).toBe(probeTicketId);
    expect(byId?.qrNonce).toBe(probeSigned.nonceB64Url);
    expect(revokedCheck?.reason).toBe("transferred");
    expect(lookupDurationMs).toBeLessThan(5);

    // Verificar check-in Ed25519 real contra el store cargado con 20,000 boletos
    const verifier = new OfflineTicketVerifier(store);
    await verifier.primeEventPublicKeys(EVENT_A_ID);

    const scanRes = await verifier.verifyAndCheckInOffline({
      qrPayload: probeSigned.payload,
      eventId: EVENT_A_ID,
      deviceId: "device-puerta-estadio-01",
      gateName: "Puerta Estadio 1",
    });

    expect(scanRes.ok).toBe(true);
    if (scanRes.ok) {
      expect(scanRes.holderName).toBe("Asistente Probe #17432");
      expect(scanRes.seatLabel).toBe("Zona A · Fila 12");
      expect(scanRes.totalDurationMs).toBeLessThan(50);

      // Medir mediana y promedio de 10 verificaciones Ed25519 sobre el store de 20,000 boletos
      // (inmune a una pausa GC V8 aislada justo tras asignar 20,000 objetos bajo carga paralela)
      const post20kCryptoTimes: number[] = [];
      for (let i = 0; i < 10; i += 1) {
        const sample = await verifier.verifyAndCheckInOffline({
          qrPayload: probeSigned.payload,
          eventId: EVENT_A_ID,
          deviceId: "device-puerta-estadio-01",
          gateName: "Puerta Estadio 1",
        });
        post20kCryptoTimes.push(sample.cryptoDurationMs);
        expect(sample.totalDurationMs).toBeLessThan(50);
      }
      const sorted20k = [...post20kCryptoTimes].sort((a, b) => a - b);
      const median20kCryptoMs = sorted20k[Math.floor(sorted20k.length / 2)]!;
      const avg20kCryptoMs =
        post20kCryptoTimes.reduce((acc, v) => acc + v, 0) / post20kCryptoTimes.length;
      expect(median20kCryptoMs).toBeLessThan(3);
      expect(avg20kCryptoMs).toBeLessThan(3);

      console.info(
        JSON.stringify({
          metric: "f1_012_20k_wal_benchmark",
          ticketsLoaded: loadResult.ticketsUpserted,
          manifestLoadMs: Number(loadResult.durationMs.toFixed(3)),
          lookupO1Ms: Number(lookupDurationMs.toFixed(3)),
          probeScanTotalMs: Number(scanRes.totalDurationMs.toFixed(3)),
          post20kMedianCryptoMs: Number(median20kCryptoMs.toFixed(3)),
          post20kAvgCryptoMs: Number(avg20kCryptoMs.toFixed(3)),
        }),
      );
    }
  });

  it("VisionCamera 60fps scanner state machine enforces 16.6ms frame budget, same-payload cooldown, <120ms ease-out UI transitions, haptics & reduceMotion", async () => {
    const kp = await generateEventSigningKeyPair();
    const ticketId = generateUuidV7();
    const signed = await signTicketQr({
      ticketId,
      eventId: EVENT_A_ID,
      keyVersion: 1,
      privateKey: kp.privateKey,
    });

    const store = new InMemoryWalStaffStore();
    store.loadManifestBatch({
      eventId: EVENT_A_ID,
      eventTitle: "Solaris Sessions",
      activeKeyVersion: 1,
      publicKeysByVersion: { 1: kp.publicKeySpkiB64Url },
      cursor: "1",
      tickets: [
        {
          ticketId,
          qrNonce: signed.nonceB64Url,
          ticketTypeKind: "general",
          holderName: "Diego Torres",
          seatLabel: null,
          status: "valid",
          keyVersion: 1,
        },
      ],
    });

    const verifier = new OfflineTicketVerifier(store);
    await verifier.primeEventPublicKeys(EVENT_A_ID);

    const hapticsLog: ExpoHapticNotificationType[] = [];
    let currentTimeMs = Date.parse("2026-12-19T22:00:00.000Z");

    const controller = new VisionCameraScannerController({
      verifier,
      eventId: EVENT_A_ID,
      deviceId: "device-vision-01",
      gateName: "Puerta Principal",
      samePayloadCooldownMs: 1_200,
      autoResetAfterMs: 1_400,
      reduceMotion: false,
      haptics: {
        notificationAsync: (type) => {
          hapticsLog.push(type);
        },
      },
      now: () => currentTimeMs,
    });

    expect(VISION_CAMERA_TARGET_FPS).toBe(60);
    expect(VISION_CAMERA_FRAME_BUDGET_MS).toBe(16.6);
    expect(SCANNER_FEEDBACK_TRANSITION_MS).toBeLessThan(120);
    expect(SCANNER_EASE_OUT_BEZIER).toEqual([0.23, 1, 0.32, 1]);
    expect(controller.getSnapshot().state).toBe("idle");

    // 1. Primer frame válido -> valid_green (#00C853) + haptic Success + transición UI thread <120ms
    const firstFrame = await controller.onFrameBarcodeDetected({
      rawQrValue: signed.payload,
      frameTimestampMs: currentTimeMs,
    });
    expect(firstFrame.handled).toBe(true);
    if (firstFrame.handled) {
      expect(firstFrame.state).toBe("valid_green");
      expect(firstFrame.visual.colorHex).toBe(SCANNER_STATUS_COLORS.valid_green);
      expect(firstFrame.visual.colorHex).toBe("#00C853");
      expect(firstFrame.visual.durationMs).toBeLessThan(120);
      expect(firstFrame.visual.uiThreadOnly).toBe(true);
      expect(firstFrame.visual.animatedProperties).toEqual(["opacity", "transform"]);
      expect(firstFrame.visual.initialScale).toBe(0.96);
      expect(firstFrame.hapticFired).toBe("Success");
      expect(firstFrame.frameProcessingMs).toBeLessThan(VISION_CAMERA_FRAME_BUDGET_MS);
    }

    // 2. Siguiente frame 16.6ms después con el MISMO QR -> descartado por cooldown (cero falso duplicado, cero háptico extra)
    const duplicateFrameSameShot = await controller.onFrameBarcodeDetected({
      rawQrValue: signed.payload,
      frameTimestampMs: currentTimeMs + 17,
    });
    expect(duplicateFrameSameShot.handled).toBe(false);
    if (!duplicateFrameSameShot.handled) {
      expect(duplicateFrameSameShot.reason).toBe("cooldown_same_payload");
      expect(duplicateFrameSameShot.frameProcessingMs).toBeLessThan(VISION_CAMERA_FRAME_BUDGET_MS);
    }
    expect(hapticsLog).toEqual(["Success"]);

    // 3. Tras expirar cooldown, re-escaneo del mismo boleto -> duplicate_amber + haptic Warning
    currentTimeMs += 1_500;
    const dupRescan = await controller.onFrameBarcodeDetected({
      rawQrValue: signed.payload,
      frameTimestampMs: currentTimeMs,
    });
    expect(dupRescan.handled).toBe(true);
    if (dupRescan.handled) {
      expect(dupRescan.state).toBe("duplicate_amber");
      expect(dupRescan.visual.colorHex).toBe(SCANNER_STATUS_COLORS.duplicate_amber);
      expect(dupRescan.hapticFired).toBe("Warning");
    }

    // 4. Activar reduceMotion y escanear firma alterada -> invalid_red sin scale transform (solo opacity)
    controller.setReduceMotion(true);
    currentTimeMs += 200;
    const invalidFrame = await controller.onFrameBarcodeDetected({
      rawQrValue: flipOneCharInSignature(signed.payload),
      frameTimestampMs: currentTimeMs,
    });
    expect(invalidFrame.handled).toBe(true);
    if (invalidFrame.handled) {
      expect(invalidFrame.state).toBe("invalid_red");
      expect(invalidFrame.visual.colorHex).toBe(SCANNER_STATUS_COLORS.invalid_red);
      expect(invalidFrame.visual.reduceMotionApplied).toBe(true);
      expect(invalidFrame.visual.animatedProperties).toEqual(["opacity"]);
      expect(invalidFrame.visual.initialScale).toBe(1);
      expect(invalidFrame.visual.durationMs).toBe(SCANNER_REDUCED_MOTION_TRANSITION_MS);
      expect(invalidFrame.hapticFired).toBe("Error");
    }
    expect(hapticsLog).toEqual(["Success", "Warning", "Error"]);

    // 5. Auto-reset vuelve limpiamente a `idle`
    currentTimeMs += 2_000;
    const resetSnap = controller.tickAutoReset(currentTimeMs);
    expect(resetSnap.state).toBe("idle");
  });

  it("security regression: pullManifestDelta and syncPendingScans reject misrouted responses with mismatched eventId without poisoning WAL store", async () => {
    const kp = await generateEventSigningKeyPair();
    const ticketBId = generateUuidV7();
    const signedB = await signTicketQr({
      ticketId: ticketBId,
      eventId: EVENT_B_ID,
      keyVersion: 1,
      privateKey: kp.privateKey,
    });

    const store = new InMemoryWalStaffStore();
    const misroutedTransport: StaffSyncTransport = {
      async fetchManifestDelta() {
        return {
          eventId: EVENT_B_ID, // Respuesta mal enrutada de otro evento
          eventTitle: "Evento Equivocado",
          keyVersion: 1,
          publicKeySpkiB64Url: kp.publicKeySpkiB64Url,
          publicKeysByVersion: { 1: kp.publicKeySpkiB64Url },
          cursor: "0",
          nextCursor: "1",
          hasMore: false,
          serverTimeMs: Date.parse("2026-12-19T22:00:00.000Z"),
          tickets: [
            {
              ticketId: ticketBId,
              qrNonce: signedB.nonceB64Url,
              ticketTypeKind: "general",
              holderName: "Inyectado",
              seatLabel: null,
              status: "valid",
              keyVersion: 1,
            },
          ],
          revokedNonces: [],
        };
      },
      async pushScanBatch() {
        return {
          eventId: EVENT_B_ID,
          results: [],
          serverUpdates: [],
          revokedNonces: [],
          nextCursor: "1",
          serverTimeMs: Date.parse("2026-12-19T22:00:00.000Z"),
        };
      },
    };

    let manifestErr: unknown = null;
    try {
      await pullManifestDelta({
        store,
        transport: misroutedTransport,
        eventId: EVENT_A_ID,
        deviceId: "device-puerta-a",
        token: "tok-a",
        maxRetries: 2,
      });
    } catch (err) {
      manifestErr = err;
    }

    expect(manifestErr).toBeInstanceOf(StaffSyncHttpError);
    if (manifestErr instanceof StaffSyncHttpError) {
      expect(manifestErr.status).toBe(502);
      expect(manifestErr.retryable).toBe(false);
      expect(manifestErr.message).toContain("MANIFEST_EVENT_MISMATCH");
    }
    // Cero escrituras envenenadas en WAL bajo EVENT_A_ID o EVENT_B_ID
    expect(store.getEventManifest(EVENT_A_ID)).toBeNull();
    expect(store.getEventManifest(EVENT_B_ID)).toBeNull();
    expect(store.getTicketCount(EVENT_A_ID)).toBe(0);
    expect(store.getTicketCount(EVENT_B_ID)).toBe(0);

    let syncErr: unknown = null;
    try {
      await syncPendingScans({
        store,
        transport: misroutedTransport,
        eventId: EVENT_A_ID,
        deviceId: "device-puerta-a",
        token: "tok-a",
        maxRetries: 2,
      });
    } catch (err) {
      syncErr = err;
    }
    expect(syncErr).toBeInstanceOf(StaffSyncHttpError);
    if (syncErr instanceof StaffSyncHttpError) {
      expect(syncErr.status).toBe(502);
      expect(syncErr.retryable).toBe(false);
      expect(syncErr.message).toContain("SYNC_EVENT_MISMATCH");
    }
  });

  it("hardening regression: purges retired keyVersion, enforces revoked/conflict scanId replay, monotonic cursor, scanner clock/haptics/dispose & abortable sync", async () => {
    const kp1 = await generateEventSigningKeyPair();
    const kp2 = await generateEventSigningKeyPair();
    const ticket1 = generateUuidV7();
    const ticket2 = generateUuidV7();
    const signedV1 = await signTicketQr({
      ticketId: ticket1,
      eventId: EVENT_A_ID,
      keyVersion: 1,
      privateKey: kp1.privateKey,
    });
    const signedV2 = await signTicketQr({
      ticketId: ticket2,
      eventId: EVENT_A_ID,
      keyVersion: 2,
      privateKey: kp2.privateKey,
    });

    const store = new InMemoryWalStaffStore();
    const verifier = new OfflineTicketVerifier(store);
    const t0 = Date.parse("2026-12-20T01:00:00.000Z");

    // 1. Carga inicial con v1 y v2, luego rotación que retira v1
    store.loadManifestBatch({
      eventId: EVENT_A_ID,
      eventTitle: "Solaris Hardening",
      activeKeyVersion: 2,
      publicKeysByVersion: { 1: kp1.publicKeySpkiB64Url, 2: kp2.publicKeySpkiB64Url },
      cursor: "10",
      tickets: [
        {
          ticketId: ticket1,
          qrNonce: signedV1.nonceB64Url,
          ticketTypeKind: "general",
          holderName: "Titular V1",
          status: "valid",
          keyVersion: 1,
        },
        {
          ticketId: ticket2,
          qrNonce: signedV2.nonceB64Url,
          ticketTypeKind: "general",
          holderName: "Titular V2",
          status: "valid",
          keyVersion: 2,
        },
      ],
      updatedAtMs: t0,
    });

    // Rotación retira v1 y envía cursor antiguo ("5") -> v1 se purga, cursor NO retrocede de "10"
    store.loadManifestBatch({
      eventId: EVENT_A_ID,
      eventTitle: "Solaris Hardening",
      activeKeyVersion: 2,
      publicKeysByVersion: { 2: kp2.publicKeySpkiB64Url },
      cursor: "5",
      tickets: [],
      updatedAtMs: t0 + 1_000,
    });
    expect(store.getSyncCheckpoint(EVENT_A_ID)?.cursor).toBe("10");

    const retiredKeyRes = await verifier.verifyAndCheckInOffline({
      qrPayload: signedV1.payload,
      eventId: EVENT_A_ID,
      deviceId: "dev-1",
      gateName: "Puerta 1",
      scannedAtMs: t0 + 2_000,
    });
    expect(retiredKeyRes.ok).toBe(false);
    expect(retiredKeyRes.status).toBe("UNKNOWN_KEY_VERSION");

    // 2. scannedAtMs inválido lanza RangeError antes de mutar WAL
    await expect(
      verifier.verifyAndCheckInOffline({
        qrPayload: signedV2.payload,
        eventId: EVENT_A_ID,
        deviceId: "dev-1",
        gateName: "Puerta 1",
        scannedAtMs: Number.NaN,
      }),
    ).rejects.toThrow(RangeError);

    // 3. Check-in válido + servidor envía update obsoleto 'valid' -> se preserva check-in local pending_sync
    const scanId2 = generateUuidV7(t0 + 3_000);
    const validRes = await verifier.verifyAndCheckInOffline({
      qrPayload: signedV2.payload,
      eventId: EVENT_A_ID,
      deviceId: "dev-1",
      gateName: "Puerta 1",
      scannedAtMs: t0 + 3_000,
      scanId: scanId2,
    });
    expect(validRes.ok).toBe(true);

    store.applyServerTicketUpdates(
      EVENT_A_ID,
      [
        {
          ticketId: ticket2,
          qrNonce: signedV2.nonceB64Url,
          status: "valid",
          checkedInAtMs: null,
          checkedInDeviceId: null,
          checkedInGateName: null,
          checkedInScanId: null,
        },
      ],
      [],
      "8", // cursor menor que "10" -> ignorado
      t0 + 4_000,
    );
    expect(store.getTicketById(EVENT_A_ID, ticket2)?.status).toBe("checked_in");
    expect(store.getSyncCheckpoint(EVENT_A_ID)?.cursor).toBe("10");

    // 4. Al marcar scan como synced_revoked, reintentar con el mismo scanId devuelve REVOKED_TICKET (jamás CHECKIN_VALID)
    store.applyServerSyncOutcome(EVENT_A_ID, { scanId: scanId2, syncState: "synced_revoked" });
    const replayedAfterRevoke = await verifier.verifyAndCheckInOffline({
      qrPayload: signedV2.payload,
      eventId: EVENT_A_ID,
      deviceId: "dev-1",
      gateName: "Puerta 1",
      scannedAtMs: t0 + 5_000,
      scanId: scanId2,
    });
    expect(replayedAfterRevoke.ok).toBe(false);
    expect(replayedAfterRevoke.status).toBe("REVOKED_TICKET");

    // 5. Scanner: haptics roto NO bloquea commit visual, retroceso NTP no traba cooldown, setReduceMotion notifica y dispose() bloquea
    const ticket3 = generateUuidV7();
    const signedV3 = await signTicketQr({
      ticketId: ticket3,
      eventId: EVENT_A_ID,
      keyVersion: 2,
      privateKey: kp2.privateKey,
    });
    const snapshots: string[] = [];
    const scanner = new VisionCameraScannerController({
      verifier,
      eventId: EVENT_A_ID,
      deviceId: "dev-scanner",
      gateName: "Puerta VIP",
      samePayloadCooldownMs: 1_500,
      haptics: {
        async notificationAsync() {
          throw new Error("Native haptics engine unavailable");
        },
      },
      onStateChange: (snap) => {
        snapshots.push(`${snap.state}:${snap.reduceMotion}`);
      },
    });

    const firstFrame = await scanner.onFrameBarcodeDetected({
      rawQrValue: signedV3.payload,
      frameTimestampMs: t0 + 10_000,
    });
    expect(firstFrame.handled).toBe(true);
    expect(snapshots).toContain("valid_green:false");

    // Retroceso de reloj NTP (-5s) sobre mismo QR NO queda atrapado en cooldown negativo
    const ntpBackwardFrame = await scanner.onFrameBarcodeDetected({
      rawQrValue: signedV3.payload,
      frameTimestampMs: t0 + 5_000,
    });
    expect(ntpBackwardFrame.handled).toBe(true);
    if (ntpBackwardFrame.handled) {
      expect(ntpBackwardFrame.state).toBe("duplicate_amber");
    }

    scanner.setReduceMotion(true);
    expect(snapshots[snapshots.length - 1]).toBe("duplicate_amber:true");

    scanner.dispose();
    const afterDispose = await scanner.onFrameBarcodeDetected({
      rawQrValue: signedV3.payload,
      frameTimestampMs: t0 + 20_000,
    });
    expect(afterDispose.handled).toBe(false);
    if (!afterDispose.handled) {
      expect(afterDispose.reason).toBe("disposed");
    }

    // 6. syncPendingScans abortable cancela backoff inmediatamente y no reintenta SyntaxError
    const controller = new AbortController();
    let syncAttempts = 0;
    const abortableTransport: StaffSyncTransport = {
      async pushScanBatch() {
        syncAttempts += 1;
        controller.abort(new Error("user_unmounted"));
        throw new StaffSyncHttpError(503, "Service Unavailable", true);
      },
      async fetchManifestDelta() {
        throw new SyntaxError("Malformed JSON");
      },
    };

    await expect(
      syncPendingScans({
        store,
        transport: abortableTransport,
        eventId: EVENT_A_ID,
        deviceId: "dev-1",
        token: "tok",
        maxRetries: 5,
        signal: controller.signal,
      }),
    ).rejects.toThrow(/Service Unavailable|user_unmounted/);
    expect(syncAttempts).toBe(1);

    let manifestAttempts = 0;
    await expect(
      pullManifestDelta({
        store,
        transport: {
          ...abortableTransport,
          async fetchManifestDelta() {
            manifestAttempts += 1;
            throw new SyntaxError("Unexpected token < in JSON");
          },
        },
        eventId: EVENT_A_ID,
        deviceId: "dev-1",
        token: "tok",
        maxRetries: 4,
      }),
    ).rejects.toThrow(SyntaxError);
    expect(manifestAttempts).toBe(1);
  });

  it("AUD2-05 & AUD2-06: persists and transmits full qrPayload on syncPendingScans and drains all multi-page revocations while hasMore === true", async () => {
    const kp = await generateEventSigningKeyPair();
    const scannedTicketId = generateUuidV7();
    const lateRevokedTicketId = generateUuidV7();
    const signedScanned = await signTicketQr({
      ticketId: scannedTicketId,
      eventId: EVENT_A_ID,
      keyVersion: 1,
      privateKey: kp.privateKey,
    });
    const signedLateRevoked = await signTicketQr({
      ticketId: lateRevokedTicketId,
      eventId: EVENT_A_ID,
      keyVersion: 1,
      privateKey: kp.privateKey,
    });

    const store = new InMemoryWalStaffStore();
    store.loadManifestBatch({
      eventId: EVENT_A_ID,
      eventTitle: "Solaris Multi-Page Drain",
      activeKeyVersion: 1,
      publicKeysByVersion: { 1: kp.publicKeySpkiB64Url },
      cursor: "100",
      tickets: [
        {
          ticketId: scannedTicketId,
          qrNonce: signedScanned.nonceB64Url,
          ticketTypeKind: "general",
          holderName: "Valeria Cruz",
          status: "valid",
          keyVersion: 1,
        },
        {
          ticketId: lateRevokedTicketId,
          qrNonce: signedLateRevoked.nonceB64Url,
          ticketTypeKind: "general",
          holderName: "Boleto Revocado Página 3",
          status: "valid",
          keyVersion: 1,
        },
      ],
    });

    const verifier = new OfflineTicketVerifier(store);
    const tScan = Date.parse("2026-12-20T03:00:00.000Z");
    const checkIn = await verifier.verifyAndCheckInOffline({
      qrPayload: signedScanned.payload,
      eventId: EVENT_A_ID,
      deviceId: "device-gate-01",
      gateName: "Puerta 1",
      scannedAtMs: tScan,
    });
    expect(checkIn.ok).toBe(true);

    // AUD2-05: qrPayload íntegro persistido en scan_journal WAL
    const pendingRows = store.getPendingScans(EVENT_A_ID);
    expect(pendingRows).toHaveLength(1);
    expect(pendingRows[0]?.qrPayload).toBe(signedScanned.payload);

    // Simular servidor que reporta hasMore: true en /scans/sync (>2,000 updates pendientes)
    // y entrega 2 páginas adicionales en /manifest donde la revocación tardía viene en la página 2 (cursor 4000 -> 4500)
    const pushedPayloads: Array<{ scanId: string; qrPayload: string }> = [];
    const manifestCursorsRequested: string[] = [];

    const pagedTransport: StaffSyncTransport = {
      async pushScanBatch(req): Promise<RemoteScanSyncResponse> {
        for (const s of req.scans) {
          pushedPayloads.push({ scanId: s.scanId, qrPayload: s.qrPayload });
        }
        return {
          eventId: EVENT_A_ID,
          results: req.scans.map((s) => ({
            scanId: s.scanId,
            ticketId: s.ticketId,
            qrNonce: s.qrNonce,
            status: "ACCEPTED" as const,
          })),
          serverUpdates: [],
          revokedNonces: [],
          nextCursor: "2100",
          hasMore: true,
          serverTimeMs: tScan + 1_000,
        };
      },
      async fetchManifestDelta(req): Promise<RemoteManifestDeltaResponse> {
        manifestCursorsRequested.push(req.cursor);
        if (req.cursor === "2100") {
          return {
            eventId: EVENT_A_ID,
            eventTitle: "Solaris Multi-Page Drain",
            keyVersion: 1,
            publicKeySpkiB64Url: kp.publicKeySpkiB64Url,
            publicKeysByVersion: { 1: kp.publicKeySpkiB64Url },
            cursor: "2100",
            nextCursor: "4100",
            hasMore: true,
            serverTimeMs: tScan + 2_000,
            tickets: [],
            revokedNonces: [
              {
                qrNonce: makeDeterministicNonceB64Url(2_500),
                reason: "refund_page_1",
                revokedAtMs: tScan + 1_500,
              },
            ],
          };
        }
        return {
          eventId: EVENT_A_ID,
          eventTitle: "Solaris Multi-Page Drain",
          keyVersion: 1,
          publicKeySpkiB64Url: kp.publicKeySpkiB64Url,
          publicKeysByVersion: { 1: kp.publicKeySpkiB64Url },
          cursor: req.cursor,
          nextCursor: "4500",
          hasMore: false,
          serverTimeMs: tScan + 3_000,
          tickets: [],
          revokedNonces: [
            {
              qrNonce: signedLateRevoked.nonceB64Url,
              reason: "chargeback_past_2000_limit",
              revokedAtMs: tScan + 2_500,
            },
          ],
        };
      },
    };

    const report = await syncPendingScans({
      store,
      transport: pagedTransport,
      eventId: EVENT_A_ID,
      deviceId: "device-gate-01",
      token: "tok-gate-01",
      verifier,
    });

    // AUD2-05: el servidor recibió el qrPayload completo firmado
    expect(pushedPayloads).toHaveLength(1);
    expect(pushedPayloads[0]?.qrPayload).toBe(signedScanned.payload);

    // AUD2-06: drenó ambas páginas pendientes (2100 -> 4100 -> 4500) y aplicó revocaciones > 2,000
    expect(manifestCursorsRequested).toEqual(["2100", "4100"]);
    expect(report.cursor).toBe("4500");
    expect(store.getSyncCheckpoint(EVENT_A_ID)?.cursor).toBe("4500");
    expect(store.isNonceRevoked(EVENT_A_ID, makeDeterministicNonceB64Url(2_500))?.reason).toBe(
      "refund_page_1",
    );
    expect(store.isNonceRevoked(EVENT_A_ID, signedLateRevoked.nonceB64Url)?.reason).toBe(
      "chargeback_past_2000_limit",
    );

    // El boleto revocado en la página 2 (>2,000 updates) ahora falla offline con REVOKED_TICKET
    const revokedCheck = await verifier.verifyAndCheckInOffline({
      qrPayload: signedLateRevoked.payload,
      eventId: EVENT_A_ID,
      deviceId: "device-gate-01",
      gateName: "Puerta 1",
      scannedAtMs: tScan + 5_000,
    });
    expect(revokedCheck.ok).toBe(false);
    expect(revokedCheck.status).toBe("REVOKED_TICKET");
  });
});
