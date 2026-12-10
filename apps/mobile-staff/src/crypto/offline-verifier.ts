/**
 * F1-012 (🔴 Tier Rojo) — Verificador Criptográfico Offline-First `Ed25519` (<3ms) en Modo Avión.
 *
 * Cumple RF-12, ADR-007 y security-and-compliance.md §2:
 * - 100% modo avión (cero red, cero `fetch`): verifica firma `Ed25519` vía WebCrypto + `@eventos/ticketing-domain`.
 * - Cachea `CryptoKey` públicas SPKI por `(eventId, keyVersion)` para verificación `< 3ms` y check-in total `< 50ms`.
 * - Soporta rotación simultánea de llaves públicas (`keyVersion` múltiples) sin jamás almacenar llaves privadas en el dispositivo.
 * - Rechaza firmas alteradas 1 bit (`INVALID_SIGNATURE`), evento cruzado (`EVENT_MISMATCH`), versión desconocida
 *   (`UNKNOWN_KEY_VERSION`), boletos revocados (`REVOKED_TICKET`) y re-escaneos locales (`DUPLICATE_LOCAL_SCAN`).
 */

import {
  generateUuidV7,
  importEd25519PublicKey,
  isValidUuid,
  verifyTicketQr,
} from "@eventos/ticketing-domain";
import type { LocalTicketKind, SqliteWalDriver } from "../db/sqlite-wal-store";

export interface OfflineScanInput {
  readonly qrPayload: string;
  readonly eventId: string;
  readonly deviceId: string;
  readonly gateName: string;
  readonly scannedAtMs?: number | undefined;
  readonly scanId?: string | undefined;
  readonly offlineMode?: boolean | undefined;
}

export type OfflineVerificationResult =
  | {
      readonly ok: true;
      readonly status: "CHECKIN_VALID";
      readonly scanId: string;
      readonly ticketId: string;
      readonly qrNonce: string;
      readonly keyVersion: number;
      readonly holderName: string;
      readonly seatLabel: string | null;
      readonly ticketTypeKind: LocalTicketKind;
      readonly scannedAtMs: number;
      readonly scannedAtIso: string;
      readonly idempotentReplay: boolean;
      readonly cryptoDurationMs: number;
      readonly totalDurationMs: number;
    }
  | {
      readonly ok: false;
      readonly status: "DUPLICATE_LOCAL_SCAN";
      readonly ticketId: string;
      readonly qrNonce: string;
      readonly firstScannedAt: string;
      readonly firstScannedAtMs: number;
      readonly firstGateName: string;
      readonly firstDeviceId: string;
      readonly firstScanId: string;
      readonly cryptoDurationMs: number;
      readonly totalDurationMs: number;
    }
  | {
      readonly ok: false;
      readonly status: "REVOKED_TICKET";
      readonly ticketId: string;
      readonly qrNonce: string;
      readonly revokedAtMs: number;
      readonly revokeReason: string;
      readonly cryptoDurationMs: number;
      readonly totalDurationMs: number;
    }
  | {
      readonly ok: false;
      readonly status: "INVALID_SIGNATURE" | "EVENT_MISMATCH" | "UNKNOWN_KEY_VERSION" | "MALFORMED_QR";
      readonly cryptoDurationMs: number;
      readonly totalDurationMs: number;
    };

interface CachedKeyEntry {
  readonly spkiB64Url: string;
  readonly cryptoKey: CryptoKey;
}

/**
 * Motor de verificación local Ed25519 + registro atómico WAL.
 * Jamás acepta ni retiene llaves privadas: únicamente importa llaves públicas SPKI con uso `["verify"]`.
 */
export class OfflineTicketVerifier {
  private readonly store: SqliteWalDriver;
  private readonly keyCacheByEvent = new Map<string, Map<number, CachedKeyEntry>>();
  private readonly cryptoKeyMapsByEvent = new Map<string, Map<number, CryptoKey>>();

  constructor(store: SqliteWalDriver) {
    this.store = store;
  }

  /**
   * Pre-importa las llaves públicas SPKI del manifiesto en WebCrypto antes de abrir puertas
   * para mantener cada escaneo consistentemente por debajo de `< 3ms`.
   */
  async primeEventPublicKeys(eventId: string): Promise<number> {
    if (!isValidUuid(eventId)) {
      throw new RangeError(`eventId inválido al preparar llaves públicas: ${eventId}`);
    }
    const keys = await this.resolvePublicKeys(eventId);
    return keys.size;
  }

  /**
   * Invalida el caché de llaves en memoria de un evento (ej. al cerrar sesión de puerta).
   */
  clearEventKeyCache(eventId: string): void {
    this.keyCacheByEvent.delete(eventId);
    this.cryptoKeyMapsByEvent.delete(eventId);
  }

  private async resolvePublicKeys(eventId: string): Promise<ReadonlyMap<number, CryptoKey>> {
    const manifest = this.store.getEventManifest(eventId);
    if (!manifest) {
      return new Map<number, CryptoKey>();
    }

    let entryCache = this.keyCacheByEvent.get(eventId);
    let cryptoMap = this.cryptoKeyMapsByEvent.get(eventId);
    if (!entryCache || !cryptoMap) {
      entryCache = new Map<number, CachedKeyEntry>();
      cryptoMap = new Map<number, CryptoKey>();
      this.keyCacheByEvent.set(eventId, entryCache);
      this.cryptoKeyMapsByEvent.set(eventId, cryptoMap);
    }

    const activeVersions = new Set<number>();
    for (const [verRaw, spki] of Object.entries(manifest.publicKeysByVersion)) {
      const version = Number.parseInt(verRaw, 10);
      if (!Number.isSafeInteger(version) || version < 1) continue;
      activeVersions.add(version);

      const cached = entryCache.get(version);
      if (cached && cached.spkiB64Url === spki) {
        continue;
      }

      // `importEd25519PublicKey` falla cerrado si no es una llave pública SPKI Ed25519 válida
      const cryptoKey = await importEd25519PublicKey(spki);
      entryCache.set(version, { spkiB64Url: spki, cryptoKey });
      cryptoMap.set(version, cryptoKey);
    }

    // Purgar versiones eliminadas del manifiesto
    for (const cachedVersion of Array.from(entryCache.keys())) {
      if (!activeVersions.has(cachedVersion)) {
        entryCache.delete(cachedVersion);
        cryptoMap.delete(cachedVersion);
      }
    }

    return cryptoMap;
  }

  /**
   * Ejecuta la verificación completa 100% offline:
   * 1) Firma `Ed25519` + `eventId` + `keyVersion` (`< 3ms`).
   * 2) Consulta O(1) de revocaciones y duplicados + registro atómico WAL (`< 50ms` total).
   */
  async verifyAndCheckInOffline(input: OfflineScanInput): Promise<OfflineVerificationResult> {
    const totalStartMs = performance.now();
    const scannedAtMs = input.scannedAtMs ?? Date.now();
    if (
      !Number.isSafeInteger(scannedAtMs) ||
      scannedAtMs < 0 ||
      scannedAtMs > 8_640_000_000_000_000
    ) {
      throw new RangeError(`scannedAtMs inválido en verifyAndCheckInOffline: ${scannedAtMs}`);
    }
    const scanId = input.scanId ?? generateUuidV7(scannedAtMs);
    const offlineMode = input.offlineMode ?? true;

    if (!isValidUuid(input.eventId)) {
      return {
        ok: false,
        status: "EVENT_MISMATCH",
        cryptoDurationMs: 0,
        totalDurationMs: performance.now() - totalStartMs,
      };
    }

    const publicKeysByVersion = await this.resolvePublicKeys(input.eventId);

    const cryptoStartMs = performance.now();
    const cryptoResult = await verifyTicketQr({
      payload: input.qrPayload,
      expectedEventId: input.eventId,
      publicKeysByVersion,
    });
    const cryptoDurationMs = performance.now() - cryptoStartMs;

    if (!cryptoResult.ok) {
      const status =
        cryptoResult.reason === "malformed"
          ? "MALFORMED_QR"
          : cryptoResult.reason === "wrong_event"
            ? "EVENT_MISMATCH"
            : cryptoResult.reason === "unknown_key_version"
              ? "UNKNOWN_KEY_VERSION"
              : "INVALID_SIGNATURE";

      return {
        ok: false,
        status,
        cryptoDurationMs,
        totalDurationMs: performance.now() - totalStartMs,
      };
    }

    const walOutcome = this.store.recordAtomicCheckIn({
      scanId,
      eventId: input.eventId,
      ticketId: cryptoResult.ticketId,
      qrNonce: cryptoResult.nonceB64Url,
      qrPayload: input.qrPayload,
      keyVersion: cryptoResult.keyVersion,
      deviceId: input.deviceId,
      gateName: input.gateName,
      scannedAtMs,
      offlineMode,
    });

    const totalDurationMs = performance.now() - totalStartMs;

    if (walOutcome.status === "REVOKED_TICKET") {
      return {
        ok: false,
        status: "REVOKED_TICKET",
        ticketId: walOutcome.ticketId,
        qrNonce: walOutcome.qrNonce,
        revokedAtMs: walOutcome.revokedAtMs,
        revokeReason: walOutcome.reason,
        cryptoDurationMs,
        totalDurationMs,
      };
    }

    if (walOutcome.status === "DUPLICATE_LOCAL_SCAN") {
      return {
        ok: false,
        status: "DUPLICATE_LOCAL_SCAN",
        ticketId: walOutcome.ticketId,
        qrNonce: walOutcome.qrNonce,
        firstScannedAt: new Date(walOutcome.firstScannedAtMs).toISOString(),
        firstScannedAtMs: walOutcome.firstScannedAtMs,
        firstGateName: walOutcome.firstGateName,
        firstDeviceId: walOutcome.firstDeviceId,
        firstScanId: walOutcome.firstScanId,
        cryptoDurationMs,
        totalDurationMs,
      };
    }

    return {
      ok: true,
      status: "CHECKIN_VALID",
      scanId: walOutcome.scanId,
      ticketId: walOutcome.ticketId,
      qrNonce: walOutcome.qrNonce,
      keyVersion: cryptoResult.keyVersion,
      holderName: walOutcome.holderName,
      seatLabel: walOutcome.seatLabel,
      ticketTypeKind: walOutcome.ticketTypeKind,
      scannedAtMs: walOutcome.scannedAtMs,
      scannedAtIso: new Date(walOutcome.scannedAtMs).toISOString(),
      idempotentReplay: walOutcome.idempotentReplay,
      cryptoDurationMs,
      totalDurationMs,
    };
  }
}
