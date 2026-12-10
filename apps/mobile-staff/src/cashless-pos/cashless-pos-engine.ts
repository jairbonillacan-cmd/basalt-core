/**
 * F3-001 (🔴 Tier Rojo) — Motor POS Barra Expo Offline-First (`apps/mobile-staff/src/cashless-pos`).
 *
 * Cumple PRD RF-13, ADR-007, security-and-compliance.md (T7) y skill `animate-expo`:
 * - Valida firma criptográfica real `Ed25519` del QR del boleto vía `@eventos/ticketing-domain`
 *   (`verifyTicketQr`) y rechaza boletos revocados/rotados/falsificados ANTES de aprobar cualquier cobro.
 * - Aritmética 100% en enteros `Cents` BIGINT (`ZERO_CENTS`, `cents`, `addCents`, `subCents`), cero `float`.
 * - Modo Offline (`isOnline === false`):
 *   - Tope acumulativo estricto por `ticketId`: `<= 30_000` centavos (`$300.00 MXN`) Y máximo `2` transacciones
 *     offline pendientes sin re-sincronizar (`OFFLINE_TX_COUNT_EXCEEDED` / `OFFLINE_AMOUNT_CAP_EXCEEDED`).
 *   - Deduplicación atómica por `idempotencyKey` (5× taps/reintentos = 1 solo cargo en cola WAL).
 *   - Firma cada recibo offline con llave Ed25519 del dispositivo POS (`deviceSig` Base64URL, jamás la llave
 *     privada de emisión de boletos del evento).
 * - Reconexión (`flushPendingDebits`): reconcilia en lote contra `CashlessEventDO` de forma idempotente y
 *   re-abre la cuota offline de cada boleto ÚNICAMENTE tras confirmación explícita del servidor.
 * - Feedback visual/háptico Expo (`animate-expo`): transición discreta `< 120ms` (`110ms` / `60ms` reduceMotion),
 *   solo `transform` (`scale(0.96 -> 1)`) + `opacity` en UI thread, curva `cubic-bezier(0.23, 1, 0.32, 1)` y
 *   1 háptico semántico en el mismo frame del commit.
 */

import {
  ZERO_CENTS,
  addCents,
  cents,
  decodeBase64UrlStrict,
  encodeBase64Url,
  formatMxnCents,
  generateUuidV7,
  importEd25519PublicKey,
  isValidUuid,
  subCents,
  toSafeNumber,
  verifyTicketQr,
  type Cents,
} from "@eventos/ticketing-domain";
import type { SqliteWalDriver } from "../db/sqlite-wal-store";
import type { ExpoHapticNotificationType, HapticsAdapter } from "../scanner/vision-camera-scanner";

export const OFFLINE_CASHLESS_MAX_CAP_CENTS = 30_000;
export const OFFLINE_CASHLESS_MAX_TX_COUNT = 2;
export const CASHLESS_POS_MAX_SYNC_BATCH = 200;

export const POS_FEEDBACK_TRANSITION_MS = 110;
export const POS_REDUCED_MOTION_TRANSITION_MS = 60;
export const POS_EASE_OUT_BEZIER = [0.23, 1, 0.32, 1] as const;

export const CASHLESS_POS_SQLITE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cashless_wallet_snapshots (
  event_id              TEXT NOT NULL,
  ticket_id             TEXT NOT NULL,
  cached_balance_cents  INTEGER NOT NULL CHECK (cached_balance_cents >= 0),
  revoked               INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
  synced_at_ms          INTEGER NOT NULL,
  PRIMARY KEY (event_id, ticket_id)
);

CREATE TABLE IF NOT EXISTS cashless_offline_outbox (
  idempotency_key       TEXT PRIMARY KEY,
  event_id              TEXT NOT NULL,
  ticket_id             TEXT NOT NULL,
  qr_nonce              TEXT NOT NULL,
  amount_cents          INTEGER NOT NULL CHECK (amount_cents > 0),
  items_summary         TEXT NOT NULL,
  device_id             TEXT NOT NULL,
  device_sig            TEXT NOT NULL,
  offline_seq           INTEGER NOT NULL,
  captured_at_ms        INTEGER NOT NULL,
  sync_state            TEXT NOT NULL CHECK (sync_state IN ('pending_sync', 'synced_applied', 'synced_replayed', 'synced_rejected')),
  server_seq            INTEGER,
  rejection_code        TEXT,
  debt_flagged          INTEGER NOT NULL DEFAULT 0 CHECK (debt_flagged IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_cashless_outbox_pending
  ON cashless_offline_outbox(event_id, ticket_id, sync_state, offline_seq ASC);
`.trim();

const TEXT_ENCODER = new TextEncoder();
const MAX_IDENTIFIER_LEN = 128;
const MAX_ITEMS_SUMMARY_LEN = 240;

export interface CashlessPosMenuItemInput {
  readonly sku: string;
  readonly name: string;
  readonly unitPriceCents: number;
  readonly quantity: number;
}

export interface CashlessPosChargeInput {
  readonly eventId: string;
  readonly qrPayload: string;
  readonly idempotencyKey?: string | undefined;
  readonly amountCents?: number | undefined;
  readonly items?: readonly CashlessPosMenuItemInput[] | undefined;
  readonly itemsSummary?: string | undefined;
  readonly capturedAtMs?: number | undefined;
}

export interface CashlessPosOnlineDebitRequest {
  readonly eventId: string;
  readonly ticketId: string;
  readonly amountCents: number;
  readonly itemsSummary: string;
  readonly idempotencyKey: string;
  readonly deviceId: string;
}

export type CashlessPosOnlineDebitResponse =
  | {
      readonly ok: true;
      readonly newBalanceCents: number;
      readonly seq: number;
      readonly replayed: boolean;
    }
  | {
      readonly ok: false;
      readonly code: "CASHLESS_INSUFFICIENT_FUNDS" | "WALLET_FROZEN" | "INVALID_AMOUNT";
      readonly balanceCents: number;
    };

export interface CashlessPosOfflineDebitSyncPayload {
  readonly ticketId: string;
  readonly amountCents: number;
  readonly idempotencyKey: string;
  readonly deviceId: string;
  readonly deviceSig: string;
  readonly offlineSeq: number;
  readonly capturedAtMs: number;
  readonly itemsSummary: string;
}

export type CashlessPosOfflineSyncServerOutcome =
  | {
      readonly ok: true;
      readonly idempotencyKey: string;
      readonly ticketId: string;
      readonly amountCents: number;
      readonly newBalanceCents: number;
      readonly seq: number;
      readonly replayed: boolean;
    }
  | {
      readonly ok: false;
      readonly idempotencyKey: string;
      readonly ticketId: string;
      readonly amountCents: number;
      readonly code:
        | "CASHLESS_INSUFFICIENT_FUNDS"
        | "WALLET_FROZEN"
        | "CASHLESS_OFFLINE_CAP_EXCEEDED"
        | "INVALID_OFFLINE_DEBIT";
      readonly balanceCents: number;
    };

export interface CashlessPosTransport {
  debitOnline(request: CashlessPosOnlineDebitRequest): Promise<CashlessPosOnlineDebitResponse>;
  reconcileOfflineDebits(
    eventId: string,
    debits: readonly CashlessPosOfflineDebitSyncPayload[],
  ): Promise<{ readonly results: readonly CashlessPosOfflineSyncServerOutcome[] }>;
}

export interface CashlessPosFeedbackSpec {
  readonly status: "approved_green" | "queued_offline_amber" | "rejected_red";
  readonly durationMs: number;
  readonly easingBezier: readonly [number, number, number, number];
  readonly animatedProperties: readonly ("opacity" | "transform")[];
  readonly initialScale: number;
  readonly targetScale: number;
  readonly uiThreadOnly: true;
  readonly reduceMotionApplied: boolean;
  readonly haptic: ExpoHapticNotificationType;
  readonly headline: string;
  readonly detail: string;
}

export type CashlessPosErrorCode =
  | "MALFORMED_QR"
  | "EVENT_MISMATCH"
  | "UNKNOWN_KEY_VERSION"
  | "INVALID_SIGNATURE"
  | "REVOKED_TICKET"
  | "INVALID_AMOUNT"
  | "IDEMPOTENCY_CONFLICT"
  | "OFFLINE_AMOUNT_CAP_EXCEEDED"
  | "OFFLINE_TX_COUNT_EXCEEDED"
  | "CASHLESS_INSUFFICIENT_FUNDS"
  | "WALLET_FROZEN"
  | "ONLINE_TRANSPORT_UNAVAILABLE";

export type CashlessPosChargeResult =
  | {
      readonly ok: true;
      readonly mode: "online" | "offline_queued";
      readonly eventId: string;
      readonly ticketId: string;
      readonly qrNonce: string;
      readonly amountCents: number;
      readonly idempotencyKey: string;
      readonly idempotentReplay: boolean;
      readonly newBalanceCents: number | null;
      readonly serverSeq: number | null;
      readonly offlineSeq: number | null;
      readonly deviceSig: string | null;
      readonly pendingOfflineTxCount: number;
      readonly pendingOfflineAmountCents: number;
      readonly remainingOfflineCapCents: number;
      readonly remainingOfflineTxCount: number;
      readonly feedback: CashlessPosFeedbackSpec;
    }
  | {
      readonly ok: false;
      readonly code: CashlessPosErrorCode;
      readonly eventId: string;
      readonly ticketId: string | null;
      readonly amountCents: number;
      readonly pendingOfflineTxCount: number;
      readonly pendingOfflineAmountCents: number;
      readonly maxOfflineCapCents: number;
      readonly maxOfflineTxCount: number;
      readonly feedback: CashlessPosFeedbackSpec;
    };

export interface CashlessOfflineOutboxRecord {
  readonly idempotencyKey: string;
  readonly eventId: string;
  readonly ticketId: string;
  readonly qrNonce: string;
  readonly amountCents: number;
  readonly itemsSummary: string;
  readonly deviceId: string;
  readonly deviceSig: string;
  readonly offlineSeq: number;
  readonly capturedAtMs: number;
  readonly syncState: "pending_sync" | "synced_applied" | "synced_replayed" | "synced_rejected";
  readonly serverSeq: number | null;
  readonly rejectionCode: string | null;
  readonly debtFlagged: boolean;
}

export interface CashlessTicketOfflineQuota {
  readonly ticketId: string;
  readonly pendingTxCount: number;
  readonly pendingAmountCents: number;
  readonly remainingTxCount: number;
  readonly remainingCapCents: number;
  readonly maxTxCount: number;
  readonly maxCapCents: number;
}

export interface CashlessPosFlushReport {
  readonly eventId: string;
  readonly skippedBecauseOffline: boolean;
  readonly attempted: number;
  readonly applied: number;
  readonly replayed: number;
  readonly rejected: number;
  readonly debtFlaggedCount: number;
  readonly pendingRemaining: number;
  readonly outcomes: readonly CashlessPosOfflineSyncServerOutcome[];
}

export interface PersistedPosDeviceKeyMaterial {
  readonly publicKeySpkiB64Url: string;
  readonly privateKeyPkcs8B64Url: string;
}

/**
 * Adaptador inyectable (ej. Expo SecureStore / Keychain / Keystore) para persistir
 * el par de llaves Ed25519 propio del dispositivo POS entre reinicios (`AUD3-11`).
 */
export interface CashlessPosDeviceKeyStorage {
  load(
    deviceId: string,
  ): Promise<PersistedPosDeviceKeyMaterial | null> | PersistedPosDeviceKeyMaterial | null;
  save(deviceId: string, material: PersistedPosDeviceKeyMaterial): Promise<void> | void;
}

export interface CashlessPosEngineOptions {
  readonly store: SqliteWalDriver;
  readonly deviceId: string;
  readonly transport?: CashlessPosTransport | undefined;
  readonly deviceKeyStorage?: CashlessPosDeviceKeyStorage | undefined;
  readonly isOnline?: boolean | undefined;
  readonly maxOfflineCapCents?: number | undefined;
  readonly maxOfflineTxCount?: number | undefined;
  readonly reduceMotion?: boolean | undefined;
  readonly haptics?: HapticsAdapter | undefined;
  readonly now?: (() => number) | undefined;
}

interface WalletBalanceSnapshot {
  readonly cachedBalanceCents: number;
  readonly revoked: boolean;
  readonly syncedAtMs: number;
}

interface CachedEventPublicKey {
  readonly spkiB64Url: string;
  readonly cryptoKey: CryptoKey;
}

interface MutableOutboxEntry {
  readonly idempotencyKey: string;
  readonly eventId: string;
  readonly ticketId: string;
  readonly qrNonce: string;
  readonly amountCents: number;
  readonly itemsSummary: string;
  readonly deviceId: string;
  deviceSig: string;
  deviceSigPromise: Promise<string> | null;
  readonly offlineSeq: number;
  readonly capturedAtMs: number;
  syncState: "pending_sync" | "synced_applied" | "synced_replayed" | "synced_rejected";
  serverSeq: number | null;
  rejectionCode: string | null;
  debtFlagged: boolean;
}

interface SettledOnlineRecord {
  readonly eventId: string;
  readonly ticketId: string;
  readonly qrNonce: string;
  readonly amountCents: number;
  readonly newBalanceCents: number;
  readonly serverSeq: number;
}

/**
 * Calcula el total exacto del pedido de barra en `Cents` BIGINT (cero float).
 */
export function calculateBarMenuTotalCents(items: readonly CashlessPosMenuItemInput[]): {
  readonly totalCents: number;
  readonly summary: string;
} {
  if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
    throw new RangeError("El pedido de barra debe contener entre 1 y 50 conceptos.");
  }
  let total: Cents = ZERO_CENTS;
  const parts: string[] = [];
  for (const item of items) {
    if (
      !item ||
      typeof item.sku !== "string" ||
      item.sku.trim().length === 0 ||
      typeof item.name !== "string" ||
      item.name.trim().length === 0 ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity <= 0 ||
      item.quantity > 50 ||
      !Number.isSafeInteger(item.unitPriceCents) ||
      item.unitPriceCents <= 0
    ) {
      throw new RangeError("Concepto de menú de barra inválido (montos y cantidades deben ser enteros > 0).");
    }
    const lineCents = (cents(item.unitPriceCents) * BigInt(item.quantity)) as Cents;
    total = addCents(total, lineCents);
    parts.push(`${item.quantity}x ${item.name.trim()}`);
  }
  const summary = parts.join(", ").slice(0, MAX_ITEMS_SUMMARY_LEN);
  return {
    totalCents: toSafeNumber(total),
    summary,
  };
}

function buildOfflineSigningInput(input: {
  readonly eventId: string;
  readonly ticketId: string;
  readonly amountCents: number;
  readonly idempotencyKey: string;
  readonly deviceId: string;
  readonly offlineSeq: number;
  readonly capturedAtMs: number;
}): string {
  return [
    "cashless-offline-v1",
    input.eventId,
    input.ticketId,
    String(input.amountCents),
    input.idempotencyKey,
    input.deviceId,
    String(input.offlineSeq),
    String(input.capturedAtMs),
  ].join("|");
}

/**
 * Verifica criptográficamente la firma `deviceSig` (Ed25519) de un recibo offline de barra.
 */
export async function verifyOfflineDebitDeviceSignature(input: {
  readonly eventId: string;
  readonly ticketId: string;
  readonly amountCents: number;
  readonly idempotencyKey: string;
  readonly deviceId: string;
  readonly offlineSeq: number;
  readonly capturedAtMs: number;
  readonly deviceSig: string;
  readonly devicePublicKeySpkiB64Url: string;
}): Promise<boolean> {
  const sigBytes = decodeBase64UrlStrict(input.deviceSig);
  if (!sigBytes || sigBytes.byteLength !== 64) {
    return false;
  }
  const publicKey = await importEd25519PublicKey(input.devicePublicKeySpkiB64Url);
  const signingInput = buildOfflineSigningInput(input);
  return globalThis.crypto.subtle.verify(
    { name: "Ed25519" },
    publicKey,
    new Uint8Array(sigBytes),
    TEXT_ENCODER.encode(signingInput),
  );
}

function buildPosFeedback(input: {
  readonly status: CashlessPosFeedbackSpec["status"];
  readonly reduceMotion: boolean;
  readonly headline: string;
  readonly detail: string;
}): CashlessPosFeedbackSpec {
  const haptic: ExpoHapticNotificationType =
    input.status === "approved_green"
      ? "Success"
      : input.status === "queued_offline_amber"
        ? "Warning"
        : "Error";
  return {
    status: input.status,
    durationMs: input.reduceMotion ? POS_REDUCED_MOTION_TRANSITION_MS : POS_FEEDBACK_TRANSITION_MS,
    easingBezier: POS_EASE_OUT_BEZIER,
    animatedProperties: input.reduceMotion ? ["opacity"] : ["opacity", "transform"],
    initialScale: input.reduceMotion ? 1 : 0.96,
    targetScale: 1,
    uiThreadOnly: true,
    reduceMotionApplied: input.reduceMotion,
    haptic,
    headline: input.headline,
    detail: input.detail,
  };
}

function toReadonlyOutboxRecord(entry: MutableOutboxEntry): CashlessOfflineOutboxRecord {
  return {
    idempotencyKey: entry.idempotencyKey,
    eventId: entry.eventId,
    ticketId: entry.ticketId,
    qrNonce: entry.qrNonce,
    amountCents: entry.amountCents,
    itemsSummary: entry.itemsSummary,
    deviceId: entry.deviceId,
    deviceSig: entry.deviceSig,
    offlineSeq: entry.offlineSeq,
    capturedAtMs: entry.capturedAtMs,
    syncState: entry.syncState,
    serverSeq: entry.serverSeq,
    rejectionCode: entry.rejectionCode,
    debtFlagged: entry.debtFlagged,
  };
}

export class CashlessPosEngine {
  private readonly store: SqliteWalDriver;
  private readonly deviceId: string;
  private readonly transport: CashlessPosTransport | undefined;
  private readonly deviceKeyStorage: CashlessPosDeviceKeyStorage | undefined;
  private readonly maxOfflineCapCents: number;
  private readonly maxOfflineTxCount: number;
  private readonly haptics: HapticsAdapter | undefined;
  private readonly nowFn: () => number;

  private isOnline: boolean;
  private reduceMotion: boolean;
  private offlineSeqCounter = 0;

  private deviceKeyPairPromise: Promise<{
    readonly privateKey: CryptoKey;
    readonly publicKeySpkiB64Url: string;
  }> | null = null;

  private readonly eventPublicKeyCache = new Map<string, Map<number, CachedEventPublicKey>>();
  private readonly eventCryptoMapCache = new Map<string, Map<number, CryptoKey>>();
  private readonly balanceSnapshots = new Map<string, WalletBalanceSnapshot>();
  private readonly outboxByIdempotencyKey = new Map<string, MutableOutboxEntry>();
  private readonly outboxOrder: MutableOutboxEntry[] = [];
  private readonly onlineSettledByKey = new Map<string, SettledOnlineRecord>();

  constructor(options: CashlessPosEngineOptions) {
    if (!options.deviceId || options.deviceId.trim().length === 0 || options.deviceId.length > MAX_IDENTIFIER_LEN) {
      throw new RangeError("deviceId inválido en CashlessPosEngine.");
    }
    const maxCap = options.maxOfflineCapCents ?? OFFLINE_CASHLESS_MAX_CAP_CENTS;
    const maxTx = options.maxOfflineTxCount ?? OFFLINE_CASHLESS_MAX_TX_COUNT;
    if (!Number.isSafeInteger(maxCap) || maxCap < 0 || maxCap > OFFLINE_CASHLESS_MAX_CAP_CENTS) {
      throw new RangeError(
        `maxOfflineCapCents debe ser entero entre 0 y ${OFFLINE_CASHLESS_MAX_CAP_CENTS} ($300 MXN).`,
      );
    }
    if (!Number.isSafeInteger(maxTx) || maxTx < 0 || maxTx > OFFLINE_CASHLESS_MAX_TX_COUNT) {
      throw new RangeError(
        `maxOfflineTxCount debe ser entero entre 0 y ${OFFLINE_CASHLESS_MAX_TX_COUNT}.`,
      );
    }

    this.store = options.store;
    this.deviceId = options.deviceId.trim();
    this.transport = options.transport;
    this.deviceKeyStorage = options.deviceKeyStorage;
    this.isOnline = options.isOnline ?? true;
    this.maxOfflineCapCents = maxCap;
    this.maxOfflineTxCount = maxTx;
    this.reduceMotion = options.reduceMotion ?? false;
    this.haptics = options.haptics;
    this.nowFn = options.now ?? (() => Date.now());

    // AUD3-11: Hidratar snapshots de carteras y outbox offline desde SqliteWalDriver al iniciar
    this.hydrateFromWalStore();
  }

  private hydrateFromWalStore(): void {
    const snapshots = this.store.listCashlessWalletSnapshots();
    for (const snap of snapshots) {
      this.balanceSnapshots.set(`${snap.eventId}:${snap.ticketId}`, {
        cachedBalanceCents: snap.cachedBalanceCents,
        revoked: snap.revoked,
        syncedAtMs: snap.syncedAtMs,
      });
    }

    const outboxRecords = this.store.listCashlessOutboxRecords();
    for (const rec of outboxRecords) {
      const entry: MutableOutboxEntry = {
        idempotencyKey: rec.idempotencyKey,
        eventId: rec.eventId,
        ticketId: rec.ticketId,
        qrNonce: rec.qrNonce,
        amountCents: rec.amountCents,
        itemsSummary: rec.itemsSummary,
        deviceId: rec.deviceId,
        deviceSig: rec.deviceSig,
        deviceSigPromise: null,
        offlineSeq: rec.offlineSeq,
        capturedAtMs: rec.capturedAtMs,
        syncState: rec.syncState,
        serverSeq: rec.serverSeq,
        rejectionCode: rec.rejectionCode,
        debtFlagged: rec.debtFlagged,
      };
      this.outboxByIdempotencyKey.set(entry.idempotencyKey, entry);
      this.outboxOrder.push(entry);
    }

    this.offlineSeqCounter = this.store.getMaxCashlessOfflineSeq(this.deviceId);
  }

  private async ensureDeviceKeyPair(): Promise<{
    readonly privateKey: CryptoKey;
    readonly publicKeySpkiB64Url: string;
  }> {
    if (!this.deviceKeyPairPromise) {
      this.deviceKeyPairPromise = (async () => {
        if (this.deviceKeyStorage) {
          const persisted = await this.deviceKeyStorage.load(this.deviceId);
          if (persisted) {
            const pkcs8Bytes = decodeBase64UrlStrict(persisted.privateKeyPkcs8B64Url);
            if (!pkcs8Bytes || pkcs8Bytes.byteLength < 32) {
              throw new RangeError("Material de llave privada del dispositivo POS inválido en deviceKeyStorage.");
            }
            await importEd25519PublicKey(persisted.publicKeySpkiB64Url);
            const privateKey = await globalThis.crypto.subtle.importKey(
              "pkcs8",
              new Uint8Array(pkcs8Bytes),
              { name: "Ed25519" },
              false,
              ["sign"],
            );
            return {
              privateKey,
              publicKeySpkiB64Url: persisted.publicKeySpkiB64Url,
            };
          }
        }

        const pair = (await globalThis.crypto.subtle.generateKey(
          { name: "Ed25519" },
          true,
          ["sign", "verify"],
        )) as CryptoKeyPair;
        const spki = new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", pair.publicKey));
        const publicKeySpkiB64Url = encodeBase64Url(spki);

        if (this.deviceKeyStorage) {
          const pkcs8 = new Uint8Array(await globalThis.crypto.subtle.exportKey("pkcs8", pair.privateKey));
          await this.deviceKeyStorage.save(this.deviceId, {
            publicKeySpkiB64Url,
            privateKeyPkcs8B64Url: encodeBase64Url(pkcs8),
          });
          const nonExtractablePrivateKey = await globalThis.crypto.subtle.importKey(
            "pkcs8",
            new Uint8Array(pkcs8),
            { name: "Ed25519" },
            false,
            ["sign"],
          );
          return {
            privateKey: nonExtractablePrivateKey,
            publicKeySpkiB64Url,
          };
        }

        return {
          privateKey: pair.privateKey,
          publicKeySpkiB64Url,
        };
      })();
    }
    return this.deviceKeyPairPromise;
  }

  async getDevicePublicKeySpkiB64Url(): Promise<string> {
    const pair = await this.ensureDeviceKeyPair();
    return pair.publicKeySpkiB64Url;
  }

  setOnline(online: boolean): void {
    this.isOnline = online;
  }

  getOnline(): boolean {
    return this.isOnline;
  }

  setReduceMotion(enabled: boolean): void {
    this.reduceMotion = enabled;
  }

  seedWalletBalanceSnapshot(
    eventId: string,
    ticketId: string,
    balanceCents: number,
    revoked = false,
  ): void {
    if (!isValidUuid(eventId) || !isValidUuid(ticketId)) {
      throw new RangeError("eventId y ticketId deben ser UUIDs válidos en seedWalletBalanceSnapshot.");
    }
    if (!Number.isSafeInteger(balanceCents) || balanceCents < 0) {
      throw new RangeError(`balanceCents inválido en seedWalletBalanceSnapshot: ${balanceCents}`);
    }
    const syncedAtMs = this.nowFn();
    this.balanceSnapshots.set(`${eventId}:${ticketId}`, {
      cachedBalanceCents: balanceCents,
      revoked,
      syncedAtMs,
    });
    this.store.upsertCashlessWalletSnapshot({
      eventId,
      ticketId,
      cachedBalanceCents: balanceCents,
      revoked,
      syncedAtMs,
    });
  }

  getWalletBalanceSnapshot(eventId: string, ticketId: string): WalletBalanceSnapshot | null {
    return this.balanceSnapshots.get(`${eventId}:${ticketId}`) ?? null;
  }

  getOfflineQuota(eventId: string, ticketId: string): CashlessTicketOfflineQuota {
    let pendingTxCount = 0;
    let pendingBigInt: Cents = ZERO_CENTS;
    for (const entry of this.outboxOrder) {
      if (
        entry.eventId === eventId &&
        entry.ticketId === ticketId &&
        entry.syncState === "pending_sync"
      ) {
        pendingTxCount += 1;
        pendingBigInt = addCents(pendingBigInt, cents(entry.amountCents));
      }
    }
    const maxCapBigInt = cents(this.maxOfflineCapCents);
    const remainingCapBigInt =
      maxCapBigInt > pendingBigInt ? subCents(maxCapBigInt, pendingBigInt) : ZERO_CENTS;
    const remainingTxCount = Math.max(0, this.maxOfflineTxCount - pendingTxCount);

    return {
      ticketId,
      pendingTxCount,
      pendingAmountCents: toSafeNumber(pendingBigInt),
      remainingTxCount,
      remainingCapCents: toSafeNumber(remainingCapBigInt),
      maxTxCount: this.maxOfflineTxCount,
      maxCapCents: this.maxOfflineCapCents,
    };
  }

  listPendingOfflineDebits(eventId: string): readonly CashlessOfflineOutboxRecord[] {
    return this.outboxOrder
      .filter((entry) => entry.eventId === eventId && entry.syncState === "pending_sync")
      .map(toReadonlyOutboxRecord);
  }

  listAllOutboxRecords(eventId: string): readonly CashlessOfflineOutboxRecord[] {
    return this.outboxOrder
      .filter((entry) => entry.eventId === eventId)
      .map(toReadonlyOutboxRecord);
  }

  private async resolveEventPublicKeys(eventId: string): Promise<ReadonlyMap<number, CryptoKey>> {
    const manifest = this.store.getEventManifest(eventId);
    if (!manifest) {
      return new Map<number, CryptoKey>();
    }

    let entryCache = this.eventPublicKeyCache.get(eventId);
    let cryptoMap = this.eventCryptoMapCache.get(eventId);
    if (!entryCache || !cryptoMap) {
      entryCache = new Map<number, CachedEventPublicKey>();
      cryptoMap = new Map<number, CryptoKey>();
      this.eventPublicKeyCache.set(eventId, entryCache);
      this.eventCryptoMapCache.set(eventId, cryptoMap);
    }

    const activeVersions = new Set<number>();
    for (const [verRaw, spki] of Object.entries(manifest.publicKeysByVersion)) {
      const version = Number.parseInt(verRaw, 10);
      if (!Number.isSafeInteger(version) || version < 1) continue;
      activeVersions.add(version);
      const cached = entryCache.get(version);
      if (cached && cached.spkiB64Url === spki) continue;
      const cryptoKey = await importEd25519PublicKey(spki);
      entryCache.set(version, { spkiB64Url: spki, cryptoKey });
      cryptoMap.set(version, cryptoKey);
    }

    for (const cachedVersion of Array.from(entryCache.keys())) {
      if (!activeVersions.has(cachedVersion)) {
        entryCache.delete(cachedVersion);
        cryptoMap.delete(cachedVersion);
      }
    }

    return cryptoMap;
  }

  private async fireHapticSafely(haptic: ExpoHapticNotificationType): Promise<void> {
    if (!this.haptics) return;
    try {
      await this.haptics.notificationAsync(haptic);
    } catch {
      // Fallo de hardware háptico jamás bloquea la operación de barra
    }
  }

  private async signOfflineReceipt(entry: MutableOutboxEntry): Promise<string> {
    const deviceKeyPair = await this.ensureDeviceKeyPair();
    const signingInput = buildOfflineSigningInput({
      eventId: entry.eventId,
      ticketId: entry.ticketId,
      amountCents: entry.amountCents,
      idempotencyKey: entry.idempotencyKey,
      deviceId: entry.deviceId,
      offlineSeq: entry.offlineSeq,
      capturedAtMs: entry.capturedAtMs,
    });
    const sigBuf = await globalThis.crypto.subtle.sign(
      { name: "Ed25519" },
      deviceKeyPair.privateKey,
      TEXT_ENCODER.encode(signingInput),
    );
    return encodeBase64Url(new Uint8Array(sigBuf));
  }

  private async rejectCharge(input: {
    readonly code: CashlessPosErrorCode;
    readonly eventId: string;
    readonly ticketId: string | null;
    readonly amountCents: number;
    readonly headline: string;
    readonly detail: string;
  }): Promise<CashlessPosChargeResult> {
    const quota =
      input.ticketId !== null
        ? this.getOfflineQuota(input.eventId, input.ticketId)
        : {
            pendingTxCount: 0,
            pendingAmountCents: 0,
            maxCapCents: this.maxOfflineCapCents,
            maxTxCount: this.maxOfflineTxCount,
          };

    const feedback = buildPosFeedback({
      status: "rejected_red",
      reduceMotion: this.reduceMotion,
      headline: input.headline,
      detail: input.detail,
    });
    await this.fireHapticSafely(feedback.haptic);

    return {
      ok: false,
      code: input.code,
      eventId: input.eventId,
      ticketId: input.ticketId,
      amountCents: input.amountCents,
      pendingOfflineTxCount: quota.pendingTxCount,
      pendingOfflineAmountCents: quota.pendingAmountCents,
      maxOfflineCapCents: quota.maxCapCents,
      maxOfflineTxCount: quota.maxTxCount,
      feedback,
    };
  }

  /**
   * Ejecuta un cobro en barra (Online-First contra `CashlessEventDO` o contingencia Offline acotada `$300 / máx 2 tx`).
   */
  async chargeBar(input: CashlessPosChargeInput): Promise<CashlessPosChargeResult> {
    const capturedAtMs = input.capturedAtMs ?? this.nowFn();

    // 1. Validar monto (centavos enteros BIGINT, cero float)
    let resolvedAmountCents: number;
    let resolvedSummary: string;
    try {
      if (input.items !== undefined) {
        const calc = calculateBarMenuTotalCents(input.items);
        resolvedAmountCents = calc.totalCents;
        resolvedSummary = input.itemsSummary?.trim() || calc.summary;
      } else if (
        typeof input.amountCents === "number" &&
        Number.isSafeInteger(input.amountCents) &&
        input.amountCents > 0
      ) {
        cents(input.amountCents);
        resolvedAmountCents = input.amountCents;
        resolvedSummary = input.itemsSummary?.trim() || "Consumo en barra";
      } else {
        return this.rejectCharge({
          code: "INVALID_AMOUNT",
          eventId: input.eventId,
          ticketId: null,
          amountCents: 0,
          headline: "MONTO INVÁLIDO",
          detail: "El cobro en barra requiere centavos enteros positivos.",
        });
      }
    } catch {
      return this.rejectCharge({
        code: "INVALID_AMOUNT",
        eventId: input.eventId,
        ticketId: null,
        amountCents: 0,
        headline: "MONTO INVÁLIDO",
        detail: "El pedido contiene montos o cantidades inválidas.",
      });
    }

    const idempotencyKey = (input.idempotencyKey ?? generateUuidV7(capturedAtMs)).trim();
    if (idempotencyKey.length === 0 || idempotencyKey.length > MAX_IDENTIFIER_LEN) {
      return this.rejectCharge({
        code: "INVALID_AMOUNT",
        eventId: input.eventId,
        ticketId: null,
        amountCents: resolvedAmountCents,
        headline: "CLAVE INVÁLIDA",
        detail: "idempotencyKey ausente o excede 128 caracteres.",
      });
    }

    if (!isValidUuid(input.eventId)) {
      return this.rejectCharge({
        code: "EVENT_MISMATCH",
        eventId: input.eventId,
        ticketId: null,
        amountCents: resolvedAmountCents,
        headline: "EVENTO INVÁLIDO",
        detail: "eventId no es un UUID válido.",
      });
    }

    // 2. Verificación criptográfica real Ed25519 del boleto QR (ANTES de aprobar cualquier cobro)
    const publicKeysByVersion = await this.resolveEventPublicKeys(input.eventId);
    const verified = await verifyTicketQr({
      payload: input.qrPayload.trim(),
      expectedEventId: input.eventId,
      publicKeysByVersion,
    });
    if (!verified.ok) {
      const code: CashlessPosErrorCode =
        verified.reason === "malformed"
          ? "MALFORMED_QR"
          : verified.reason === "wrong_event"
            ? "EVENT_MISMATCH"
            : verified.reason === "unknown_key_version"
              ? "UNKNOWN_KEY_VERSION"
              : "INVALID_SIGNATURE";
      return this.rejectCharge({
        code,
        eventId: input.eventId,
        ticketId: null,
        amountCents: resolvedAmountCents,
        headline: "QR RECHAZADO",
        detail: "Firma Ed25519 inválida o boleto de otro evento.",
      });
    }

    const { ticketId, nonceB64Url: qrNonce } = verified;

    // 3. Rechazar boletos revocados / transferidos / reembolsados ANTES de cobrar
    const revokedNonce = this.store.isNonceRevoked(input.eventId, qrNonce);
    const localById = this.store.getTicketById(input.eventId, ticketId);
    const localByNonce = this.store.getTicketByNonce(input.eventId, qrNonce);
    if (
      revokedNonce !== null ||
      localByNonce?.status === "revoked" ||
      localById?.status === "revoked" ||
      (localById !== null && localById.qrNonce !== qrNonce)
    ) {
      return this.rejectCharge({
        code: "REVOKED_TICKET",
        eventId: input.eventId,
        ticketId,
        amountCents: resolvedAmountCents,
        headline: "BOLETO REVOCADO",
        detail: "Este boleto fue revocado, transferido o reembolsado.",
      });
    }

    // 3b. Deduplicación cross-mode (online <-> offline) por idempotencyKey ANTES de enrutar
    const cachedOnline = this.onlineSettledByKey.get(idempotencyKey);
    if (cachedOnline) {
      if (
        cachedOnline.eventId !== input.eventId ||
        cachedOnline.ticketId !== ticketId ||
        cachedOnline.amountCents !== resolvedAmountCents
      ) {
        return this.rejectCharge({
          code: "IDEMPOTENCY_CONFLICT",
          eventId: input.eventId,
          ticketId,
          amountCents: resolvedAmountCents,
          headline: "CONFLICTO DE IDEMPOTENCIA",
          detail: "idempotencyKey ya fue usado para otro boleto o monto.",
        });
      }
      const quota = this.getOfflineQuota(input.eventId, ticketId);
      const feedback = buildPosFeedback({
        status: "approved_green",
        reduceMotion: this.reduceMotion,
        headline: "COBRO CONFIRMADO",
        detail: `${formatMxnCents(cents(resolvedAmountCents))} · Idempotente`,
      });
      await this.fireHapticSafely(feedback.haptic);
      return {
        ok: true,
        mode: "online",
        eventId: input.eventId,
        ticketId,
        qrNonce,
        amountCents: resolvedAmountCents,
        idempotencyKey,
        idempotentReplay: true,
        newBalanceCents: cachedOnline.newBalanceCents,
        serverSeq: cachedOnline.serverSeq,
        offlineSeq: null,
        deviceSig: null,
        pendingOfflineTxCount: quota.pendingTxCount,
        pendingOfflineAmountCents: quota.pendingAmountCents,
        remainingOfflineCapCents: quota.remainingCapCents,
        remainingOfflineTxCount: quota.remainingTxCount,
        feedback,
      };
    }

    const existingOutbox = this.outboxByIdempotencyKey.get(idempotencyKey);
    if (existingOutbox) {
      if (
        existingOutbox.eventId !== input.eventId ||
        existingOutbox.ticketId !== ticketId ||
        existingOutbox.amountCents !== resolvedAmountCents
      ) {
        return this.rejectCharge({
          code: "IDEMPOTENCY_CONFLICT",
          eventId: input.eventId,
          ticketId,
          amountCents: resolvedAmountCents,
          headline: "CONFLICTO DE IDEMPOTENCIA",
          detail: "idempotencyKey ya registrado para otro boleto o monto.",
        });
      }
      const sig = existingOutbox.deviceSigPromise
        ? await existingOutbox.deviceSigPromise
        : existingOutbox.deviceSig;
      const quota = this.getOfflineQuota(input.eventId, ticketId);
      const snapshot = this.balanceSnapshots.get(`${input.eventId}:${ticketId}`);
      const estimatedBalanceCents =
        snapshot !== undefined
          ? Math.max(0, snapshot.cachedBalanceCents - quota.pendingAmountCents)
          : null;
      const feedback = buildPosFeedback({
        status: "queued_offline_amber",
        reduceMotion: this.reduceMotion,
        headline: "COBRO OFFLINE YA REGISTRADO",
        detail: `${formatMxnCents(cents(resolvedAmountCents))} · Sin duplicación`,
      });
      await this.fireHapticSafely(feedback.haptic);

      return {
        ok: true,
        mode: "offline_queued",
        eventId: input.eventId,
        ticketId,
        qrNonce,
        amountCents: resolvedAmountCents,
        idempotencyKey,
        idempotentReplay: true,
        newBalanceCents: estimatedBalanceCents,
        serverSeq: existingOutbox.serverSeq,
        offlineSeq: existingOutbox.offlineSeq,
        deviceSig: sig,
        pendingOfflineTxCount: quota.pendingTxCount,
        pendingOfflineAmountCents: quota.pendingAmountCents,
        remainingOfflineCapCents: quota.remainingCapCents,
        remainingOfflineTxCount: quota.remainingTxCount,
        feedback,
      };
    }

    // 4. Modo Online-First -> `CashlessEventDO` vía transporte
    if (this.isOnline) {
      if (!this.transport) {
        return this.rejectCharge({
          code: "ONLINE_TRANSPORT_UNAVAILABLE",
          eventId: input.eventId,
          ticketId,
          amountCents: resolvedAmountCents,
          headline: "SIN TRANSPORTE ONLINE",
          detail: "Configura el transporte de red o cambia el POS a modo offline.",
        });
      }

      const onlineRes = await this.transport.debitOnline({
        eventId: input.eventId,
        ticketId,
        amountCents: resolvedAmountCents,
        itemsSummary: resolvedSummary,
        idempotencyKey,
        deviceId: this.deviceId,
      });

      if (!onlineRes.ok) {
        if (onlineRes.code === "WALLET_FROZEN") {
          this.seedWalletBalanceSnapshot(input.eventId, ticketId, onlineRes.balanceCents, true);
        } else if (onlineRes.code === "CASHLESS_INSUFFICIENT_FUNDS") {
          this.seedWalletBalanceSnapshot(input.eventId, ticketId, onlineRes.balanceCents, false);
        }
        return this.rejectCharge({
          code: onlineRes.code,
          eventId: input.eventId,
          ticketId,
          amountCents: resolvedAmountCents,
          headline:
            onlineRes.code === "WALLET_FROZEN"
              ? "CARTERA CONGELADA"
              : "SALDO INSUFICIENTE",
          detail: `Saldo disponible: ${formatMxnCents(cents(onlineRes.balanceCents))}`,
        });
      }

      this.seedWalletBalanceSnapshot(input.eventId, ticketId, onlineRes.newBalanceCents, false);
      this.onlineSettledByKey.set(idempotencyKey, {
        eventId: input.eventId,
        ticketId,
        qrNonce,
        amountCents: resolvedAmountCents,
        newBalanceCents: onlineRes.newBalanceCents,
        serverSeq: onlineRes.seq,
      });

      const quota = this.getOfflineQuota(input.eventId, ticketId);
      const feedback = buildPosFeedback({
        status: "approved_green",
        reduceMotion: this.reduceMotion,
        headline: "COBRO APROBADO",
        detail: `${formatMxnCents(cents(resolvedAmountCents))} · Restan ${formatMxnCents(cents(onlineRes.newBalanceCents))}`,
      });
      await this.fireHapticSafely(feedback.haptic);

      return {
        ok: true,
        mode: "online",
        eventId: input.eventId,
        ticketId,
        qrNonce,
        amountCents: resolvedAmountCents,
        idempotencyKey,
        idempotentReplay: onlineRes.replayed,
        newBalanceCents: onlineRes.newBalanceCents,
        serverSeq: onlineRes.seq,
        offlineSeq: null,
        deviceSig: null,
        pendingOfflineTxCount: quota.pendingTxCount,
        pendingOfflineAmountCents: quota.pendingAmountCents,
        remainingOfflineCapCents: quota.remainingCapCents,
        remainingOfflineTxCount: quota.remainingTxCount,
        feedback,
      };
    }

    // 5. Modo Contingencia Offline (sección crítica SÍNCRONA sin await entre verificación y reserva!)

    // Verificar tope estricto acumulativo por ticketId en BigInt Cents:
    // (a) Conteo de tx offline pendientes <= 2
    // (b) Suma de cargos offline pendientes <= 30_000 centavos ($300.00 MXN)
    const currentQuota = this.getOfflineQuota(input.eventId, ticketId);
    if (currentQuota.pendingTxCount >= this.maxOfflineTxCount) {
      return this.rejectCharge({
        code: "OFFLINE_TX_COUNT_EXCEEDED",
        eventId: input.eventId,
        ticketId,
        amountCents: resolvedAmountCents,
        headline: "LÍMITE OFFLINE (2 TX)",
        detail: `Máximo ${this.maxOfflineTxCount} cobros offline por boleto sin sincronizar.`,
      });
    }

    const projectedOfflineTotalBigInt = addCents(
      cents(currentQuota.pendingAmountCents),
      cents(resolvedAmountCents),
    );
    if (projectedOfflineTotalBigInt > cents(this.maxOfflineCapCents)) {
      return this.rejectCharge({
        code: "OFFLINE_AMOUNT_CAP_EXCEEDED",
        eventId: input.eventId,
        ticketId,
        amountCents: resolvedAmountCents,
        headline: "TOPE OFFLINE EXCEDIDO",
        detail: `Límite offline de ${formatMxnCents(cents(this.maxOfflineCapCents))} por boleto.`,
      });
    }

    // Si existe snapshot de saldo sincronizado del boleto, validar que no exceda saldo conocido ni esté congelado
    const snapshot = this.balanceSnapshots.get(`${input.eventId}:${ticketId}`);
    if (snapshot) {
      if (snapshot.revoked) {
        return this.rejectCharge({
          code: "WALLET_FROZEN",
          eventId: input.eventId,
          ticketId,
          amountCents: resolvedAmountCents,
          headline: "CARTERA CONGELADA",
          detail: "Esta cartera Cashless está congelada en el último manifiesto.",
        });
      }
      const snapshotBig = cents(snapshot.cachedBalanceCents);
      if (projectedOfflineTotalBigInt > snapshotBig) {
        return this.rejectCharge({
          code: "CASHLESS_INSUFFICIENT_FUNDS",
          eventId: input.eventId,
          ticketId,
          amountCents: resolvedAmountCents,
          headline: "SALDO INSUFICIENTE",
          detail: `Saldo conocido insuficiente (${formatMxnCents(snapshotBig)}).`,
        });
      }
    }

    // Reserva SÍNCRONA atómica en la cola WAL (evita race condition bajo Promise.all concurrente)
    this.offlineSeqCounter += 1;
    const entry: MutableOutboxEntry = {
      idempotencyKey,
      eventId: input.eventId,
      ticketId,
      qrNonce,
      amountCents: resolvedAmountCents,
      itemsSummary: resolvedSummary,
      deviceId: this.deviceId,
      deviceSig: "",
      deviceSigPromise: null,
      offlineSeq: this.offlineSeqCounter,
      capturedAtMs,
      syncState: "pending_sync",
      serverSeq: null,
      rejectionCode: null,
      debtFlagged: false,
    };

    const sigPromise = this.signOfflineReceipt(entry);
    entry.deviceSigPromise = sigPromise;
    this.outboxByIdempotencyKey.set(idempotencyKey, entry);
    this.outboxOrder.push(entry);
    this.store.upsertCashlessOutboxRecord(toReadonlyOutboxRecord(entry));

    try {
      const signedSig = await sigPromise;
      entry.deviceSig = signedSig;
      entry.deviceSigPromise = null;
      this.store.upsertCashlessOutboxRecord(toReadonlyOutboxRecord(entry));
    } catch (err) {
      // Rollback atómico en RAM y WAL si falla WebCrypto al firmar el recibo del dispositivo
      this.outboxByIdempotencyKey.delete(idempotencyKey);
      const idx = this.outboxOrder.indexOf(entry);
      if (idx >= 0) this.outboxOrder.splice(idx, 1);
      this.store.deleteCashlessOutboxRecord(idempotencyKey);
      throw err;
    }

    const updatedQuota = this.getOfflineQuota(input.eventId, ticketId);
    const estimatedBalanceCents =
      snapshot !== undefined
        ? Math.max(0, snapshot.cachedBalanceCents - updatedQuota.pendingAmountCents)
        : null;
    const feedback = buildPosFeedback({
      status: "queued_offline_amber",
      reduceMotion: this.reduceMotion,
      headline: "COBRO OFFLINE ENCOLADO",
      detail: `${formatMxnCents(cents(resolvedAmountCents))} · Pendiente sync (${updatedQuota.pendingTxCount}/${this.maxOfflineTxCount})`,
    });
    await this.fireHapticSafely(feedback.haptic);

    return {
      ok: true,
      mode: "offline_queued",
      eventId: input.eventId,
      ticketId,
      qrNonce,
      amountCents: resolvedAmountCents,
      idempotencyKey,
      idempotentReplay: false,
      newBalanceCents: estimatedBalanceCents,
      serverSeq: null,
      offlineSeq: entry.offlineSeq,
      deviceSig: entry.deviceSig,
      pendingOfflineTxCount: updatedQuota.pendingTxCount,
      pendingOfflineAmountCents: updatedQuota.pendingAmountCents,
      remainingOfflineCapCents: updatedQuota.remainingCapCents,
      remainingOfflineTxCount: updatedQuota.remainingTxCount,
      feedback,
    };
  }

  /**
   * Reconcilia al reconectar todos los débitos offline pendientes en orden cronológico (`offlineSeq`).
   * - Solo libera la cuota offline de un boleto cuando el servidor confirma explícitamente la transacción.
   * - Si falla la red, preserva 100% de la cola intacta (cuota bloqueada hasta reconciliar).
   */
  async flushPendingDebits(eventId: string): Promise<CashlessPosFlushReport> {
    if (!isValidUuid(eventId)) {
      throw new RangeError(`eventId inválido en flushPendingDebits: ${eventId}`);
    }
    const pendingEntries = this.outboxOrder.filter(
      (entry) => entry.eventId === eventId && entry.syncState === "pending_sync",
    );

    if (!this.isOnline) {
      return {
        eventId,
        skippedBecauseOffline: true,
        attempted: 0,
        applied: 0,
        replayed: 0,
        rejected: 0,
        debtFlaggedCount: 0,
        pendingRemaining: pendingEntries.length,
        outcomes: [],
      };
    }

    if (pendingEntries.length === 0) {
      return {
        eventId,
        skippedBecauseOffline: false,
        attempted: 0,
        applied: 0,
        replayed: 0,
        rejected: 0,
        debtFlaggedCount: 0,
        pendingRemaining: 0,
        outcomes: [],
      };
    }

    if (!this.transport) {
      throw new Error("ONLINE_TRANSPORT_UNAVAILABLE: No hay transporte configurado para reconciliar débitos.");
    }

    // Asegurar que toda firma deviceSig en vuelo haya completado antes de enviar lote
    for (const entry of pendingEntries) {
      if (entry.deviceSigPromise) {
        entry.deviceSig = await entry.deviceSigPromise;
        entry.deviceSigPromise = null;
      }
    }

    // Particionar en bloques secuenciales <= 200 (límite de CashlessEventDO.reconcileOfflineDebits)
    // aplicando los resultados por bloque para no perder confirmaciones si un bloque posterior falla.
    let applied = 0;
    let replayed = 0;
    let rejected = 0;
    let debtFlaggedCount = 0;
    const allOutcomes: CashlessPosOfflineSyncServerOutcome[] = [];

    for (let offset = 0; offset < pendingEntries.length; offset += CASHLESS_POS_MAX_SYNC_BATCH) {
      const chunk = pendingEntries.slice(offset, offset + CASHLESS_POS_MAX_SYNC_BATCH);
      const chunkPayload: CashlessPosOfflineDebitSyncPayload[] = chunk.map((entry) => ({
        ticketId: entry.ticketId,
        amountCents: entry.amountCents,
        idempotencyKey: entry.idempotencyKey,
        deviceId: entry.deviceId,
        deviceSig: entry.deviceSig,
        offlineSeq: entry.offlineSeq,
        capturedAtMs: entry.capturedAtMs,
        itemsSummary: entry.itemsSummary,
      }));

      const response = await this.transport.reconcileOfflineDebits(eventId, chunkPayload);
      const chunkByKey = new Map<string, MutableOutboxEntry>(
        chunk.map((entry) => [entry.idempotencyKey, entry]),
      );

      for (const outcome of response.results) {
        allOutcomes.push(outcome);
        const entry = chunkByKey.get(outcome.idempotencyKey);
        if (!entry) continue;

        if (outcome.ok) {
          entry.syncState = outcome.replayed ? "synced_replayed" : "synced_applied";
          entry.serverSeq = outcome.seq;
          entry.rejectionCode = null;
          entry.debtFlagged = false;
          this.store.upsertCashlessOutboxRecord(toReadonlyOutboxRecord(entry));
          this.seedWalletBalanceSnapshot(eventId, entry.ticketId, outcome.newBalanceCents, false);
          if (outcome.replayed) {
            replayed += 1;
          } else {
            applied += 1;
          }
        } else {
          entry.syncState = "synced_rejected";
          entry.rejectionCode = outcome.code;
          entry.debtFlagged = outcome.code === "CASHLESS_INSUFFICIENT_FUNDS";
          this.store.upsertCashlessOutboxRecord(toReadonlyOutboxRecord(entry));
          if (entry.debtFlagged) {
            debtFlaggedCount += 1;
          }
          if (outcome.code === "WALLET_FROZEN") {
            this.seedWalletBalanceSnapshot(eventId, entry.ticketId, outcome.balanceCents, true);
          } else if (outcome.code === "CASHLESS_INSUFFICIENT_FUNDS") {
            this.seedWalletBalanceSnapshot(eventId, entry.ticketId, outcome.balanceCents, false);
          }
          rejected += 1;
        }
      }
    }

    const remainingCount = this.outboxOrder.filter(
      (entry) => entry.eventId === eventId && entry.syncState === "pending_sync",
    ).length;

    return {
      eventId,
      skippedBecauseOffline: false,
      attempted: pendingEntries.length,
      applied,
      replayed,
      rejected,
      debtFlaggedCount,
      pendingRemaining: remainingCount,
      outcomes: allOutcomes,
    };
  }
}
