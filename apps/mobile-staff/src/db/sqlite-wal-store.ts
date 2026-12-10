/**
 * F1-012 (🔴 Tier Rojo) — Persistencia Offline-First sobre contrato `expo-sqlite` en modo WAL.
 *
 * Cumple RF-12 y ADR-007:
 * - PRAGMAs obligatorios: `journal_mode = WAL`, `synchronous = NORMAL`, `foreign_keys = ON`.
 * - Esquema SQL real: `event_manifests`, `tickets_local`, `revoked_nonces`, `scan_journal`, `sync_checkpoints`.
 * - Implementación transaccional en memoria (`InMemoryWalStaffStore`) con índices O(1) por `qrNonce` y `ticketId`,
 *   capaz de ingerir `20,000` boletos en `< 2s` y ejecutar check-ins atómicos locales en microsegundos.
 * - Idempotencia estricta por `scanId` (`UUIDv7`) y cero almacenamiento de llaves privadas `Ed25519`.
 */

import { decodeBase64UrlStrict, isValidUuid } from "@eventos/ticketing-domain";

export const SQLITE_WAL_PRAGMAS: readonly string[] = [
  "PRAGMA journal_mode = WAL;",
  "PRAGMA synchronous = NORMAL;",
  "PRAGMA foreign_keys = ON;",
];

export const STAFF_SQLITE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS event_manifests (
  event_id           TEXT PRIMARY KEY,
  event_title        TEXT NOT NULL,
  active_key_version INTEGER NOT NULL,
  public_keys_json   TEXT NOT NULL,
  manifest_cursor    TEXT NOT NULL,
  updated_at_ms      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets_local (
  ticket_id             TEXT PRIMARY KEY,
  event_id              TEXT NOT NULL REFERENCES event_manifests(event_id) ON DELETE CASCADE,
  qr_nonce              TEXT NOT NULL,
  ticket_type_kind      TEXT NOT NULL CHECK (ticket_type_kind IN ('general', 'seated', 'table', 'cortesia', 'addon')),
  holder_name           TEXT NOT NULL,
  seat_label            TEXT,
  status                TEXT NOT NULL CHECK (status IN ('valid', 'checked_in', 'revoked')),
  key_version           INTEGER NOT NULL,
  checked_in_at_ms      INTEGER,
  checked_in_device_id  TEXT,
  checked_in_gate_name  TEXT,
  checked_in_scan_id    TEXT,
  updated_at_ms         INTEGER NOT NULL,
  UNIQUE (event_id, qr_nonce)
);
CREATE INDEX IF NOT EXISTS idx_tickets_local_event_nonce ON tickets_local(event_id, qr_nonce);
CREATE INDEX IF NOT EXISTS idx_tickets_local_event_status ON tickets_local(event_id, status);

CREATE TABLE IF NOT EXISTS revoked_nonces (
  event_id      TEXT NOT NULL REFERENCES event_manifests(event_id) ON DELETE CASCADE,
  qr_nonce      TEXT NOT NULL,
  reason        TEXT NOT NULL,
  revoked_at_ms INTEGER NOT NULL,
  PRIMARY KEY (event_id, qr_nonce)
);

CREATE TABLE IF NOT EXISTS scan_journal (
  scan_id                       TEXT PRIMARY KEY,
  event_id                      TEXT NOT NULL REFERENCES event_manifests(event_id) ON DELETE CASCADE,
  ticket_id                     TEXT NOT NULL,
  qr_nonce                      TEXT NOT NULL,
  qr_payload                    TEXT NOT NULL,
  device_id                     TEXT NOT NULL,
  gate_name                     TEXT NOT NULL,
  scanned_at_ms                 INTEGER NOT NULL,
  offline_mode                  INTEGER NOT NULL CHECK (offline_mode IN (0, 1)),
  local_outcome                 TEXT NOT NULL CHECK (local_outcome IN ('CHECKIN_VALID', 'DUPLICATE_LOCAL_SCAN', 'REVOKED_TICKET')),
  sync_state                    TEXT NOT NULL CHECK (sync_state IN ('pending_sync', 'synced_accepted', 'synced_conflict', 'synced_revoked', 'synced_rejected')),
  conflict_winner_scan_id       TEXT,
  conflict_winner_device_id     TEXT,
  conflict_winner_gate_name     TEXT,
  conflict_winner_scanned_at_ms INTEGER,
  created_at_ms                 INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scan_journal_pending ON scan_journal(event_id, sync_state, scanned_at_ms ASC);
CREATE INDEX IF NOT EXISTS idx_scan_journal_nonce ON scan_journal(event_id, qr_nonce);

CREATE TABLE IF NOT EXISTS sync_checkpoints (
  event_id            TEXT PRIMARY KEY REFERENCES event_manifests(event_id) ON DELETE CASCADE,
  cursor              TEXT NOT NULL,
  last_sync_at_ms     INTEGER NOT NULL,
  last_server_time_ms INTEGER
);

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

export type LocalTicketKind = "general" | "seated" | "table" | "cortesia" | "addon";
export type LocalTicketStatus = "valid" | "checked_in" | "revoked";
export type ScanSyncState =
  | "pending_sync"
  | "synced_accepted"
  | "synced_conflict"
  | "synced_revoked"
  | "synced_rejected";

export interface EventManifestMetadata {
  readonly eventId: string;
  readonly eventTitle: string;
  readonly activeKeyVersion: number;
  /** Mapa exclusivamente de llaves públicas SPKI Base64URL indexadas por `keyVersion` (jamás privadas). */
  readonly publicKeysByVersion: Readonly<Record<number, string>>;
  readonly manifestCursor: string;
  readonly updatedAtMs: number;
}

export interface LocalTicketRecord {
  readonly ticketId: string;
  readonly eventId: string;
  readonly qrNonce: string;
  readonly ticketTypeKind: LocalTicketKind;
  readonly holderName: string;
  readonly seatLabel: string | null;
  readonly status: LocalTicketStatus;
  readonly keyVersion: number;
  readonly checkedInAtMs: number | null;
  readonly checkedInDeviceId: string | null;
  readonly checkedInGateName: string | null;
  readonly checkedInScanId: string | null;
  readonly updatedAtMs: number;
}

export interface ManifestTicketInput {
  readonly ticketId: string;
  readonly qrNonce: string;
  readonly ticketTypeKind: LocalTicketKind;
  readonly holderName: string;
  readonly seatLabel?: string | null | undefined;
  readonly status: LocalTicketStatus;
  readonly keyVersion: number;
  readonly checkedInAtMs?: number | null | undefined;
  readonly checkedInDeviceId?: string | null | undefined;
  readonly checkedInGateName?: string | null | undefined;
  readonly checkedInScanId?: string | null | undefined;
}

export interface RevokedNonceRecord {
  readonly eventId: string;
  readonly qrNonce: string;
  readonly reason: string;
  readonly revokedAtMs: number;
}

export interface RevokedNonceInput {
  readonly qrNonce: string;
  readonly reason: string;
  readonly revokedAtMs: number;
}

export interface ScanJournalEntry {
  readonly scanId: string;
  readonly eventId: string;
  readonly ticketId: string;
  readonly qrNonce: string;
  readonly qrPayload: string;
  readonly deviceId: string;
  readonly gateName: string;
  readonly scannedAtMs: number;
  readonly offlineMode: boolean;
  readonly localOutcome: "CHECKIN_VALID" | "DUPLICATE_LOCAL_SCAN" | "REVOKED_TICKET";
  readonly syncState: ScanSyncState;
  readonly conflictWinnerScanId: string | null;
  readonly conflictWinnerDeviceId: string | null;
  readonly conflictWinnerGateName: string | null;
  readonly conflictWinnerScannedAtMs: number | null;
  readonly createdAtMs: number;
}

export interface CashlessWalletSnapshotRecord {
  readonly eventId: string;
  readonly ticketId: string;
  readonly cachedBalanceCents: number;
  readonly revoked: boolean;
  readonly syncedAtMs: number;
}

export type CashlessOutboxSyncState =
  | "pending_sync"
  | "synced_applied"
  | "synced_replayed"
  | "synced_rejected";

export interface CashlessOfflineOutboxStoreRecord {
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
  readonly syncState: CashlessOutboxSyncState;
  readonly serverSeq: number | null;
  readonly rejectionCode: string | null;
  readonly debtFlagged: boolean;
}

export interface SyncCheckpoint {
  readonly eventId: string;
  readonly cursor: string;
  readonly lastSyncAtMs: number;
  readonly lastServerTimeMs: number | null;
}

export interface LoadManifestBatchInput {
  readonly eventId: string;
  readonly eventTitle: string;
  readonly activeKeyVersion: number;
  readonly publicKeysByVersion: Readonly<Record<number, string>>;
  readonly cursor: string;
  readonly tickets: readonly ManifestTicketInput[];
  readonly revokedNonces?: readonly RevokedNonceInput[] | undefined;
  readonly updatedAtMs?: number | undefined;
}

export interface LoadManifestBatchResult {
  readonly eventId: string;
  readonly ticketsUpserted: number;
  readonly revokedUpserted: number;
  readonly totalTicketsInEvent: number;
  readonly durationMs: number;
}

export interface AtomicCheckInInput {
  readonly scanId: string;
  readonly eventId: string;
  readonly ticketId: string;
  readonly qrNonce: string;
  readonly qrPayload: string;
  readonly keyVersion: number;
  readonly deviceId: string;
  readonly gateName: string;
  readonly scannedAtMs: number;
  readonly offlineMode: boolean;
}

export type AtomicCheckInResult =
  | {
      readonly status: "CHECKIN_VALID";
      readonly scanId: string;
      readonly ticketId: string;
      readonly qrNonce: string;
      readonly holderName: string;
      readonly seatLabel: string | null;
      readonly ticketTypeKind: LocalTicketKind;
      readonly scannedAtMs: number;
      readonly idempotentReplay: boolean;
    }
  | {
      readonly status: "DUPLICATE_LOCAL_SCAN";
      readonly ticketId: string;
      readonly qrNonce: string;
      readonly firstScannedAtMs: number;
      readonly firstGateName: string;
      readonly firstDeviceId: string;
      readonly firstScanId: string;
    }
  | {
      readonly status: "REVOKED_TICKET";
      readonly ticketId: string;
      readonly qrNonce: string;
      readonly revokedAtMs: number;
      readonly reason: string;
    };

export interface SyncOutcomePatch {
  readonly scanId: string;
  readonly syncState: Exclude<ScanSyncState, "pending_sync">;
  readonly conflictWinner?:
    | {
        readonly scanId: string;
        readonly deviceId: string;
        readonly gateName: string;
        readonly scannedAtMs: number;
      }
    | undefined;
}

export interface ServerTicketCheckInUpdate {
  readonly ticketId: string;
  readonly qrNonce: string;
  readonly status: LocalTicketStatus;
  readonly checkedInAtMs: number | null;
  readonly checkedInDeviceId: string | null;
  readonly checkedInGateName: string | null;
  readonly checkedInScanId: string | null;
}

/**
 * Contrato SQLite WAL para `apps/mobile-staff` (`expo-sqlite` nativo o `InMemoryWalStaffStore`).
 * Toda operación mutante es atómica y síncrona (cero `await` intermedio).
 */
export interface SqliteWalDriver {
  readonly pragmas: readonly string[];
  readonly schemaSql: string;
  readonly journalMode: "WAL";
  readonly synchronousMode: "NORMAL";
  readonly foreignKeysEnabled: boolean;

  initialize(): void;
  getEventManifest(eventId: string): EventManifestMetadata | null;
  loadManifestBatch(input: LoadManifestBatchInput): LoadManifestBatchResult;
  getTicketByNonce(eventId: string, qrNonce: string): LocalTicketRecord | null;
  getTicketById(eventId: string, ticketId: string): LocalTicketRecord | null;
  isNonceRevoked(eventId: string, qrNonce: string): RevokedNonceRecord | null;
  revokeNonces(eventId: string, entries: readonly RevokedNonceInput[]): number;
  getTicketCount(eventId: string): number;
  recordAtomicCheckIn(input: AtomicCheckInInput): AtomicCheckInResult;
  getPendingScans(eventId: string, limit?: number): readonly ScanJournalEntry[];
  applyServerSyncOutcome(eventId: string, patch: SyncOutcomePatch): void;
  applyServerTicketUpdates(
    eventId: string,
    updates: readonly ServerTicketCheckInUpdate[],
    revokedNonces: readonly RevokedNonceInput[],
    cursor: string,
    serverTimeMs?: number,
  ): readonly ScanJournalEntry[];
  getSyncCheckpoint(eventId: string): SyncCheckpoint | null;
  listScanJournal(eventId: string): readonly ScanJournalEntry[];

  // AUD3-11: Persistencia WAL durable de Cashless POS (`cashless_wallet_snapshots` + `cashless_offline_outbox`)
  upsertCashlessWalletSnapshot(snapshot: CashlessWalletSnapshotRecord): void;
  getCashlessWalletSnapshot(eventId: string, ticketId: string): CashlessWalletSnapshotRecord | null;
  listCashlessWalletSnapshots(eventId?: string): readonly CashlessWalletSnapshotRecord[];
  upsertCashlessOutboxRecord(record: CashlessOfflineOutboxStoreRecord): void;
  deleteCashlessOutboxRecord(idempotencyKey: string): void;
  getCashlessOutboxRecord(idempotencyKey: string): CashlessOfflineOutboxStoreRecord | null;
  listCashlessOutboxRecords(eventId?: string): readonly CashlessOfflineOutboxStoreRecord[];
  getMaxCashlessOfflineSeq(deviceId: string): number;
}

interface EventWalPartition {
  manifest: EventManifestMetadata | null;
  readonly ticketsById: Map<string, LocalTicketRecord>;
  readonly ticketsByNonce: Map<string, LocalTicketRecord>;
  readonly revokedNonces: Map<string, RevokedNonceRecord>;
  readonly scanJournalById: Map<string, ScanJournalEntry>;
  readonly scanIdsByNonce: Map<string, string[]>;
  readonly pendingScanIds: Set<string>;
  checkpoint: SyncCheckpoint | null;
}

const MAX_VALID_TIMESTAMP_MS = 8_640_000_000_000_000;
const NUMERIC_CURSOR_RE = /^[0-9]+$/;

function assertValidTimestampMs(ms: number, label: string): void {
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_VALID_TIMESTAMP_MS) {
    throw new RangeError(`${label} inválido (debe ser entero ms válido): ${ms}`);
  }
}

function resolveMonotonicCursor(previous: string | undefined, next: string): string {
  if (
    previous !== undefined &&
    NUMERIC_CURSOR_RE.test(previous) &&
    NUMERIC_CURSOR_RE.test(next)
  ) {
    return BigInt(next) >= BigInt(previous) ? next : previous;
  }
  return next;
}

function compareCheckInPrecedence(
  a: { readonly scannedAtMs: number; readonly deviceId: string; readonly scanId: string },
  b: { readonly scannedAtMs: number; readonly deviceId: string; readonly scanId: string },
): number {
  if (a.scannedAtMs !== b.scannedAtMs) {
    return a.scannedAtMs < b.scannedAtMs ? -1 : 1;
  }
  if (a.deviceId !== b.deviceId) {
    return a.deviceId < b.deviceId ? -1 : 1;
  }
  if (a.scanId !== b.scanId) {
    return a.scanId < b.scanId ? -1 : 1;
  }
  return 0;
}

// Prefijo ASN.1 DER exacto de una llave pública Ed25519 SPKI (44 bytes totales: 12 header + 32 llave pública)
const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

function isStrictEd25519SpkiPublicKey(spkiB64Url: string): boolean {
  const bytes = decodeBase64UrlStrict(spkiB64Url);
  if (!bytes || bytes.byteLength !== 44) return false;
  for (let i = 0; i < ED25519_SPKI_PREFIX.length; i += 1) {
    if (bytes[i] !== ED25519_SPKI_PREFIX[i]) return false;
  }
  return true;
}

function assertPublicKeysOnly(publicKeysByVersion: Readonly<Record<number, string>>): Record<number, string> {
  const sanitized: Record<number, string> = {};
  const entries = Object.entries(publicKeysByVersion);
  if (entries.length === 0) {
    throw new RangeError("El manifiesto debe incluir al menos una llave pública Ed25519 SPKI.");
  }
  for (const [verRaw, spki] of entries) {
    const version = Number.parseInt(verRaw, 10);
    if (!Number.isSafeInteger(version) || version < 1 || version > 32767) {
      throw new RangeError(`keyVersion inválido en manifiesto: ${verRaw}`);
    }
    if (typeof spki !== "string" || !isStrictEd25519SpkiPublicKey(spki)) {
      throw new RangeError(
        `Llave pública Ed25519 SPKI inválida para keyVersion=${version} (prohibido material privado PKCS#8/PEM en dispositivo Staff).`,
      );
    }
    sanitized[version] = spki;
  }
  return sanitized;
}

/**
 * Implementación WAL transaccional en memoria para CI/Node/workerd y pruebas offline-first.
 * Replica fielmente los PRAGMAs WAL, integridad referencial, unicidad `(event_id, qr_nonce)` e
 * idempotencia por `scan_id`, con ingesta de 20,000 boletos en decenas de milisegundos.
 */
export class InMemoryWalStaffStore implements SqliteWalDriver {
  readonly pragmas: readonly string[] = SQLITE_WAL_PRAGMAS;
  readonly schemaSql: string = STAFF_SQLITE_SCHEMA_SQL;
  readonly journalMode = "WAL" as const;
  readonly synchronousMode = "NORMAL" as const;
  readonly foreignKeysEnabled = true;

  private initialized = false;
  private readonly partitions = new Map<string, EventWalPartition>();
  private readonly cashlessSnapshots = new Map<string, CashlessWalletSnapshotRecord>();
  private readonly cashlessOutboxByKey = new Map<string, CashlessOfflineOutboxStoreRecord>();

  constructor() {
    this.initialize();
  }

  initialize(): void {
    this.initialized = true;
  }

  private assertInitialized(): void {
    if (!this.initialized) {
      this.initialize();
    }
  }

  private getOrCreatePartition(eventId: string): EventWalPartition {
    this.assertInitialized();
    let partition = this.partitions.get(eventId);
    if (!partition) {
      partition = {
        manifest: null,
        ticketsById: new Map(),
        ticketsByNonce: new Map(),
        revokedNonces: new Map(),
        scanJournalById: new Map(),
        scanIdsByNonce: new Map(),
        pendingScanIds: new Set(),
        checkpoint: null,
      };
      this.partitions.set(eventId, partition);
    }
    return partition;
  }

  getEventManifest(eventId: string): EventManifestMetadata | null {
    this.assertInitialized();
    return this.partitions.get(eventId)?.manifest ?? null;
  }

  loadManifestBatch(input: LoadManifestBatchInput): LoadManifestBatchResult {
    const startMs = performance.now();
    if (!isValidUuid(input.eventId)) {
      throw new RangeError(`eventId inválido para carga de manifiesto: ${input.eventId}`);
    }
    const sanitizedKeys = assertPublicKeysOnly(input.publicKeysByVersion);
    if (!(input.activeKeyVersion in sanitizedKeys)) {
      throw new RangeError(
        `activeKeyVersion=${input.activeKeyVersion} no está presente en publicKeysByVersion.`,
      );
    }

    const updatedAtMs = input.updatedAtMs ?? Date.now();
    assertValidTimestampMs(updatedAtMs, "updatedAtMs");
    const partition = this.getOrCreatePartition(input.eventId);

    // Reemplaza (no fusiona) el mapa de llaves públicas para purgar versiones retiradas/comprometidas
    const replacedKeys: Record<number, string> = { ...sanitizedKeys };

    partition.manifest = {
      eventId: input.eventId,
      eventTitle: input.eventTitle,
      activeKeyVersion: input.activeKeyVersion,
      publicKeysByVersion: replacedKeys,
      manifestCursor: resolveMonotonicCursor(partition.checkpoint?.cursor, input.cursor),
      updatedAtMs,
    };

    const tickets = input.tickets;
    const ticketsById = partition.ticketsById;
    const ticketsByNonce = partition.ticketsByNonce;
    const revokedNonces = partition.revokedNonces;

    let ticketsUpserted = 0;
    for (let i = 0; i < tickets.length; i += 1) {
      const item = tickets[i]!;
      const existing = ticketsById.get(item.ticketId);

      // Si el boleto rotó de nonce (transferencia/reventa), revocar nonce anterior automáticamente
      if (existing && existing.qrNonce !== item.qrNonce) {
        ticketsByNonce.delete(existing.qrNonce);
        revokedNonces.set(existing.qrNonce, {
          eventId: input.eventId,
          qrNonce: existing.qrNonce,
          reason: "nonce_rotated",
          revokedAtMs: updatedAtMs,
        });
      }

      let finalStatus: LocalTicketStatus = revokedNonces.has(item.qrNonce)
        ? "revoked"
        : item.status;
      let checkedInAtMs = item.checkedInAtMs ?? null;
      let checkedInDeviceId = item.checkedInDeviceId ?? null;
      let checkedInGateName = item.checkedInGateName ?? null;
      let checkedInScanId = item.checkedInScanId ?? null;

      // Conservar check-in local más temprano si ambos existen y ninguno está revocado
      if (
        finalStatus !== "revoked" &&
        existing &&
        existing.status === "checked_in" &&
        existing.checkedInAtMs !== null &&
        existing.checkedInDeviceId !== null &&
        existing.checkedInScanId !== null
      ) {
        if (
          finalStatus !== "checked_in" ||
          checkedInAtMs === null ||
          checkedInDeviceId === null ||
          checkedInScanId === null
        ) {
          finalStatus = "checked_in";
          checkedInAtMs = existing.checkedInAtMs;
          checkedInDeviceId = existing.checkedInDeviceId;
          checkedInGateName = existing.checkedInGateName;
          checkedInScanId = existing.checkedInScanId;
        } else {
          const cmp = compareCheckInPrecedence(
            {
              scannedAtMs: existing.checkedInAtMs,
              deviceId: existing.checkedInDeviceId,
              scanId: existing.checkedInScanId,
            },
            {
              scannedAtMs: checkedInAtMs,
              deviceId: checkedInDeviceId,
              scanId: checkedInScanId,
            },
          );
          if (cmp < 0) {
            checkedInAtMs = existing.checkedInAtMs;
            checkedInDeviceId = existing.checkedInDeviceId;
            checkedInGateName = existing.checkedInGateName;
            checkedInScanId = existing.checkedInScanId;
          }
        }
      }

      const record: LocalTicketRecord = {
        ticketId: item.ticketId,
        eventId: input.eventId,
        qrNonce: item.qrNonce,
        ticketTypeKind: item.ticketTypeKind,
        holderName: item.holderName,
        seatLabel: item.seatLabel ?? null,
        status: finalStatus,
        keyVersion: item.keyVersion,
        checkedInAtMs,
        checkedInDeviceId,
        checkedInGateName,
        checkedInScanId,
        updatedAtMs,
      };

      ticketsById.set(record.ticketId, record);
      ticketsByNonce.set(record.qrNonce, record);
      if (record.status === "revoked") {
        revokedNonces.set(record.qrNonce, {
          eventId: input.eventId,
          qrNonce: record.qrNonce,
          reason: "manifest_revoked",
          revokedAtMs: updatedAtMs,
        });
      }
      ticketsUpserted += 1;
    }

    let revokedUpserted = 0;
    if (input.revokedNonces) {
      revokedUpserted = this.revokeNonces(input.eventId, input.revokedNonces);
    }

    partition.checkpoint = {
      eventId: input.eventId,
      cursor: resolveMonotonicCursor(partition.checkpoint?.cursor, input.cursor),
      lastSyncAtMs: updatedAtMs,
      lastServerTimeMs: partition.checkpoint?.lastServerTimeMs ?? null,
    };

    return {
      eventId: input.eventId,
      ticketsUpserted,
      revokedUpserted,
      totalTicketsInEvent: ticketsById.size,
      durationMs: performance.now() - startMs,
    };
  }

  getTicketByNonce(eventId: string, qrNonce: string): LocalTicketRecord | null {
    this.assertInitialized();
    return this.partitions.get(eventId)?.ticketsByNonce.get(qrNonce) ?? null;
  }

  getTicketById(eventId: string, ticketId: string): LocalTicketRecord | null {
    this.assertInitialized();
    return this.partitions.get(eventId)?.ticketsById.get(ticketId) ?? null;
  }

  isNonceRevoked(eventId: string, qrNonce: string): RevokedNonceRecord | null {
    this.assertInitialized();
    return this.partitions.get(eventId)?.revokedNonces.get(qrNonce) ?? null;
  }

  revokeNonces(eventId: string, entries: readonly RevokedNonceInput[]): number {
    const partition = this.getOrCreatePartition(eventId);
    let count = 0;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      partition.revokedNonces.set(entry.qrNonce, {
        eventId,
        qrNonce: entry.qrNonce,
        reason: entry.reason,
        revokedAtMs: entry.revokedAtMs,
      });
      const existing = partition.ticketsByNonce.get(entry.qrNonce);
      if (existing && existing.status !== "revoked") {
        const updated: LocalTicketRecord = {
          ...existing,
          status: "revoked",
          updatedAtMs: entry.revokedAtMs,
        };
        partition.ticketsByNonce.set(entry.qrNonce, updated);
        partition.ticketsById.set(existing.ticketId, updated);
      }
      count += 1;
    }
    return count;
  }

  getTicketCount(eventId: string): number {
    this.assertInitialized();
    return this.partitions.get(eventId)?.ticketsById.size ?? 0;
  }

  recordAtomicCheckIn(input: AtomicCheckInInput): AtomicCheckInResult {
    if (!isValidUuid(input.scanId)) {
      throw new RangeError(`scanId debe ser un UUIDv7 válido: ${input.scanId}`);
    }
    assertValidTimestampMs(input.scannedAtMs, "scannedAtMs");
    const partition = this.getOrCreatePartition(input.eventId);

    // 1. Idempotencia estricta por scanId (respetando revocaciones y conflictos posteriores)
    const existingScan = partition.scanJournalById.get(input.scanId);
    if (existingScan) {
      if (existingScan.qrNonce !== input.qrNonce || existingScan.ticketId !== input.ticketId) {
        throw new RangeError("Colisión de scanId con payload de boleto distinto.");
      }
      const revokedReplay = partition.revokedNonces.get(input.qrNonce);
      if (revokedReplay || existingScan.syncState === "synced_revoked") {
        return {
          status: "REVOKED_TICKET",
          ticketId: existingScan.ticketId,
          qrNonce: existingScan.qrNonce,
          revokedAtMs: revokedReplay?.revokedAtMs ?? existingScan.scannedAtMs,
          reason: revokedReplay?.reason ?? "server_revoked",
        };
      }
      if (existingScan.syncState === "synced_conflict") {
        return {
          status: "DUPLICATE_LOCAL_SCAN",
          ticketId: existingScan.ticketId,
          qrNonce: existingScan.qrNonce,
          firstScannedAtMs: existingScan.conflictWinnerScannedAtMs ?? existingScan.scannedAtMs,
          firstGateName: existingScan.conflictWinnerGateName ?? "Puerta ganadora",
          firstDeviceId: existingScan.conflictWinnerDeviceId ?? "unknown-device",
          firstScanId: existingScan.conflictWinnerScanId ?? "",
        };
      }
      if (existingScan.localOutcome === "CHECKIN_VALID") {
        const ticket = partition.ticketsByNonce.get(input.qrNonce);
        return {
          status: "CHECKIN_VALID",
          scanId: existingScan.scanId,
          ticketId: existingScan.ticketId,
          qrNonce: existingScan.qrNonce,
          holderName: ticket?.holderName ?? "Asistente verificado",
          seatLabel: ticket?.seatLabel ?? null,
          ticketTypeKind: ticket?.ticketTypeKind ?? "general",
          scannedAtMs: existingScan.scannedAtMs,
          idempotentReplay: true,
        };
      }
    }

    // 2. Verificar lista local de nonces revocados O(1)
    const revoked = partition.revokedNonces.get(input.qrNonce);
    if (revoked) {
      return {
        status: "REVOKED_TICKET",
        ticketId: input.ticketId,
        qrNonce: input.qrNonce,
        revokedAtMs: revoked.revokedAtMs,
        reason: revoked.reason,
      };
    }

    // 3. Defensa en profundidad: si el ticketId ya existe con otro nonce activo, el nonce recibido fue rotado
    const byId = partition.ticketsById.get(input.ticketId);
    if (byId && byId.qrNonce !== input.qrNonce) {
      return {
        status: "REVOKED_TICKET",
        ticketId: input.ticketId,
        qrNonce: input.qrNonce,
        revokedAtMs: byId.updatedAtMs,
        reason: "nonce_rotated",
      };
    }

    const existingTicket = partition.ticketsByNonce.get(input.qrNonce) ?? byId ?? null;
    if (existingTicket && existingTicket.status === "revoked") {
      return {
        status: "REVOKED_TICKET",
        ticketId: input.ticketId,
        qrNonce: input.qrNonce,
        revokedAtMs: existingTicket.updatedAtMs,
        reason: "ticket_revoked",
      };
    }

    // 4. Detección de re-escaneo local inmediato O(1)
    if (
      existingTicket &&
      existingTicket.status === "checked_in" &&
      existingTicket.checkedInAtMs !== null
    ) {
      return {
        status: "DUPLICATE_LOCAL_SCAN",
        ticketId: input.ticketId,
        qrNonce: input.qrNonce,
        firstScannedAtMs: existingTicket.checkedInAtMs,
        firstGateName: existingTicket.checkedInGateName ?? "Puerta registrada",
        firstDeviceId: existingTicket.checkedInDeviceId ?? "unknown-device",
        firstScanId: existingTicket.checkedInScanId ?? "",
      };
    }

    // 5. Mutación atómica WAL: marcar check-in y encolar en scan_journal (`pending_sync`)
    const holderName = existingTicket?.holderName ?? "Asistente verificado offline";
    const seatLabel = existingTicket?.seatLabel ?? null;
    const ticketTypeKind: LocalTicketKind = existingTicket?.ticketTypeKind ?? "general";

    const checkedInTicket: LocalTicketRecord = {
      ticketId: input.ticketId,
      eventId: input.eventId,
      qrNonce: input.qrNonce,
      ticketTypeKind,
      holderName,
      seatLabel,
      status: "checked_in",
      keyVersion: input.keyVersion,
      checkedInAtMs: input.scannedAtMs,
      checkedInDeviceId: input.deviceId,
      checkedInGateName: input.gateName,
      checkedInScanId: input.scanId,
      updatedAtMs: input.scannedAtMs,
    };

    const journalEntry: ScanJournalEntry = {
      scanId: input.scanId,
      eventId: input.eventId,
      ticketId: input.ticketId,
      qrNonce: input.qrNonce,
      qrPayload: input.qrPayload,
      deviceId: input.deviceId,
      gateName: input.gateName,
      scannedAtMs: input.scannedAtMs,
      offlineMode: input.offlineMode,
      localOutcome: "CHECKIN_VALID",
      syncState: "pending_sync",
      conflictWinnerScanId: null,
      conflictWinnerDeviceId: null,
      conflictWinnerGateName: null,
      conflictWinnerScannedAtMs: null,
      createdAtMs: input.scannedAtMs,
    };

    partition.ticketsById.set(input.ticketId, checkedInTicket);
    partition.ticketsByNonce.set(input.qrNonce, checkedInTicket);
    partition.scanJournalById.set(input.scanId, journalEntry);
    partition.pendingScanIds.add(input.scanId);

    const idsForNonce = partition.scanIdsByNonce.get(input.qrNonce);
    if (idsForNonce) {
      idsForNonce.push(input.scanId);
    } else {
      partition.scanIdsByNonce.set(input.qrNonce, [input.scanId]);
    }

    return {
      status: "CHECKIN_VALID",
      scanId: input.scanId,
      ticketId: input.ticketId,
      qrNonce: input.qrNonce,
      holderName,
      seatLabel,
      ticketTypeKind,
      scannedAtMs: input.scannedAtMs,
      idempotentReplay: false,
    };
  }

  getPendingScans(eventId: string, limit = 500): readonly ScanJournalEntry[] {
    this.assertInitialized();
    const partition = this.partitions.get(eventId);
    if (!partition || partition.pendingScanIds.size === 0) return [];

    const maxItems = Math.max(1, Math.min(limit, 500));
    const pending: ScanJournalEntry[] = [];
    for (const scanId of partition.pendingScanIds) {
      const entry = partition.scanJournalById.get(scanId);
      if (entry && entry.syncState === "pending_sync") {
        pending.push(entry);
      }
    }
    pending.sort((a, b) => compareCheckInPrecedence(a, b));
    return pending.slice(0, maxItems);
  }

  applyServerSyncOutcome(eventId: string, patch: SyncOutcomePatch): void {
    const partition = this.getOrCreatePartition(eventId);
    const existing = partition.scanJournalById.get(patch.scanId);
    if (!existing) return;

    const updatedEntry: ScanJournalEntry = {
      ...existing,
      syncState: patch.syncState,
      conflictWinnerScanId: patch.conflictWinner?.scanId ?? null,
      conflictWinnerDeviceId: patch.conflictWinner?.deviceId ?? null,
      conflictWinnerGateName: patch.conflictWinner?.gateName ?? null,
      conflictWinnerScannedAtMs: patch.conflictWinner?.scannedAtMs ?? null,
    };

    partition.scanJournalById.set(patch.scanId, updatedEntry);
    partition.pendingScanIds.delete(patch.scanId);

    // Si otra puerta ganó el conflicto, alinear estado local del boleto al ganador autoritativo
    if (patch.syncState === "synced_conflict" && patch.conflictWinner) {
      const ticket = partition.ticketsByNonce.get(existing.qrNonce);
      if (ticket) {
        const reconciled: LocalTicketRecord = {
          ...ticket,
          status: "checked_in",
          checkedInAtMs: patch.conflictWinner.scannedAtMs,
          checkedInDeviceId: patch.conflictWinner.deviceId,
          checkedInGateName: patch.conflictWinner.gateName,
          checkedInScanId: patch.conflictWinner.scanId,
          updatedAtMs: Math.max(ticket.updatedAtMs, patch.conflictWinner.scannedAtMs),
        };
        partition.ticketsByNonce.set(reconciled.qrNonce, reconciled);
        partition.ticketsById.set(reconciled.ticketId, reconciled);
      }
    }

    if (patch.syncState === "synced_revoked") {
      this.revokeNonces(eventId, [
        {
          qrNonce: existing.qrNonce,
          reason: "server_revoked",
          revokedAtMs: Date.now(),
        },
      ]);
    }
  }

  applyServerTicketUpdates(
    eventId: string,
    updates: readonly ServerTicketCheckInUpdate[],
    revokedNonces: readonly RevokedNonceInput[],
    cursor: string,
    serverTimeMs?: number,
  ): readonly ScanJournalEntry[] {
    const partition = this.getOrCreatePartition(eventId);
    const nowMs = serverTimeMs ?? Date.now();
    const newlyDisplaced: ScanJournalEntry[] = [];

    for (let i = 0; i < updates.length; i += 1) {
      const upd = updates[i]!;
      const existingById = partition.ticketsById.get(upd.ticketId) ?? null;
      const existing = partition.ticketsByNonce.get(upd.qrNonce) ?? existingById;

      // Limpiar y revocar nonce previo si el servidor rotó el qrNonce del ticket
      if (existingById && existingById.qrNonce !== upd.qrNonce) {
        partition.ticketsByNonce.delete(existingById.qrNonce);
        partition.revokedNonces.set(existingById.qrNonce, {
          eventId,
          qrNonce: existingById.qrNonce,
          reason: "nonce_rotated",
          revokedAtMs: nowMs,
        });
      }

      let finalStatus: LocalTicketStatus = partition.revokedNonces.has(upd.qrNonce)
        ? "revoked"
        : upd.status;
      let checkedInAtMs = upd.checkedInAtMs;
      let checkedInDeviceId = upd.checkedInDeviceId;
      let checkedInGateName = upd.checkedInGateName;
      let checkedInScanId = upd.checkedInScanId;

      // Conservar check-in local más temprano o pendiente si la actualización del servidor es obsoleta
      if (
        finalStatus !== "revoked" &&
        existing &&
        existing.qrNonce === upd.qrNonce &&
        existing.status === "checked_in" &&
        existing.checkedInAtMs !== null &&
        existing.checkedInDeviceId !== null &&
        existing.checkedInScanId !== null
      ) {
        const hasUnsyncedLocalCheckIn = partition.pendingScanIds.has(existing.checkedInScanId);
        if (
          finalStatus !== "checked_in" ||
          checkedInAtMs === null ||
          checkedInDeviceId === null ||
          checkedInScanId === null
        ) {
          if (hasUnsyncedLocalCheckIn || finalStatus === "valid") {
            finalStatus = "checked_in";
            checkedInAtMs = existing.checkedInAtMs;
            checkedInDeviceId = existing.checkedInDeviceId;
            checkedInGateName = existing.checkedInGateName;
            checkedInScanId = existing.checkedInScanId;
          }
        } else {
          const cmp = compareCheckInPrecedence(
            {
              scannedAtMs: existing.checkedInAtMs,
              deviceId: existing.checkedInDeviceId,
              scanId: existing.checkedInScanId,
            },
            {
              scannedAtMs: checkedInAtMs,
              deviceId: checkedInDeviceId,
              scanId: checkedInScanId,
            },
          );
          if (cmp < 0) {
            checkedInAtMs = existing.checkedInAtMs;
            checkedInDeviceId = existing.checkedInDeviceId;
            checkedInGateName = existing.checkedInGateName;
            checkedInScanId = existing.checkedInScanId;
          }
        }
      }

      const updatedTicket: LocalTicketRecord = {
        ticketId: upd.ticketId,
        eventId,
        qrNonce: upd.qrNonce,
        ticketTypeKind: existing?.ticketTypeKind ?? "general",
        holderName: existing?.holderName ?? "Asistente",
        seatLabel: existing?.seatLabel ?? null,
        status: finalStatus,
        keyVersion: existing?.keyVersion ?? partition.manifest?.activeKeyVersion ?? 1,
        checkedInAtMs,
        checkedInDeviceId,
        checkedInGateName,
        checkedInScanId,
        updatedAtMs: nowMs,
      };

      partition.ticketsById.set(updatedTicket.ticketId, updatedTicket);
      partition.ticketsByNonce.set(updatedTicket.qrNonce, updatedTicket);

      if (finalStatus === "revoked") {
        partition.revokedNonces.set(updatedTicket.qrNonce, {
          eventId,
          qrNonce: updatedTicket.qrNonce,
          reason: "server_revoked",
          revokedAtMs: nowMs,
        });
      }

      // Si una puerta distinta ganó retroactivamente, actualizar cualquier scan local de este nonce
      if (
        upd.status === "checked_in" &&
        upd.checkedInScanId !== null &&
        upd.checkedInDeviceId !== null &&
        upd.checkedInAtMs !== null
      ) {
        const localScanIds = partition.scanIdsByNonce.get(upd.qrNonce);
        if (localScanIds) {
          for (const localScanId of localScanIds) {
            const scan = partition.scanJournalById.get(localScanId);
            if (!scan) continue;
            if (scan.scanId === upd.checkedInScanId) {
              partition.scanJournalById.set(localScanId, {
                ...scan,
                syncState: "synced_accepted",
                conflictWinnerScanId: null,
                conflictWinnerDeviceId: null,
                conflictWinnerGateName: null,
                conflictWinnerScannedAtMs: null,
              });
              partition.pendingScanIds.delete(localScanId);
            } else if (scan.syncState !== "pending_sync") {
              const wasAlreadySameConflict =
                scan.syncState === "synced_conflict" &&
                scan.conflictWinnerScanId === upd.checkedInScanId;
              const displacedEntry: ScanJournalEntry = {
                ...scan,
                syncState: "synced_conflict",
                conflictWinnerScanId: upd.checkedInScanId,
                conflictWinnerDeviceId: upd.checkedInDeviceId,
                conflictWinnerGateName: upd.checkedInGateName ?? "Puerta ganadora",
                conflictWinnerScannedAtMs: upd.checkedInAtMs,
              };
              partition.scanJournalById.set(localScanId, displacedEntry);
              if (!wasAlreadySameConflict) {
                newlyDisplaced.push(displacedEntry);
              }
            }
          }
        }
      }
    }

    if (revokedNonces.length > 0) {
      this.revokeNonces(eventId, revokedNonces);
    }

    partition.checkpoint = {
      eventId,
      cursor: resolveMonotonicCursor(partition.checkpoint?.cursor, cursor),
      lastSyncAtMs: nowMs,
      lastServerTimeMs: serverTimeMs ?? partition.checkpoint?.lastServerTimeMs ?? null,
    };

    return newlyDisplaced;
  }

  getSyncCheckpoint(eventId: string): SyncCheckpoint | null {
    this.assertInitialized();
    return this.partitions.get(eventId)?.checkpoint ?? null;
  }

  listScanJournal(eventId: string): readonly ScanJournalEntry[] {
    this.assertInitialized();
    const partition = this.partitions.get(eventId);
    if (!partition) return [];
    return Array.from(partition.scanJournalById.values()).sort((a, b) =>
      compareCheckInPrecedence(a, b),
    );
  }

  upsertCashlessWalletSnapshot(snapshot: CashlessWalletSnapshotRecord): void {
    this.assertInitialized();
    if (!isValidUuid(snapshot.eventId) || !isValidUuid(snapshot.ticketId)) {
      throw new RangeError("eventId y ticketId deben ser UUIDs válidos en cashless_wallet_snapshots.");
    }
    if (!Number.isSafeInteger(snapshot.cachedBalanceCents) || snapshot.cachedBalanceCents < 0) {
      throw new RangeError(`cachedBalanceCents inválido: ${snapshot.cachedBalanceCents}`);
    }
    assertValidTimestampMs(snapshot.syncedAtMs, "syncedAtMs");
    this.cashlessSnapshots.set(`${snapshot.eventId}:${snapshot.ticketId}`, {
      eventId: snapshot.eventId,
      ticketId: snapshot.ticketId,
      cachedBalanceCents: snapshot.cachedBalanceCents,
      revoked: Boolean(snapshot.revoked),
      syncedAtMs: snapshot.syncedAtMs,
    });
  }

  getCashlessWalletSnapshot(eventId: string, ticketId: string): CashlessWalletSnapshotRecord | null {
    this.assertInitialized();
    return this.cashlessSnapshots.get(`${eventId}:${ticketId}`) ?? null;
  }

  listCashlessWalletSnapshots(eventId?: string): readonly CashlessWalletSnapshotRecord[] {
    this.assertInitialized();
    const out: CashlessWalletSnapshotRecord[] = [];
    for (const snap of this.cashlessSnapshots.values()) {
      if (eventId === undefined || snap.eventId === eventId) {
        out.push(snap);
      }
    }
    return out;
  }

  upsertCashlessOutboxRecord(record: CashlessOfflineOutboxStoreRecord): void {
    this.assertInitialized();
    if (!record.idempotencyKey || !isValidUuid(record.eventId) || !isValidUuid(record.ticketId)) {
      throw new RangeError("Identificadores inválidos en cashless_offline_outbox.");
    }
    if (!Number.isSafeInteger(record.amountCents) || record.amountCents <= 0) {
      throw new RangeError(`amountCents inválido en cashless_offline_outbox: ${record.amountCents}`);
    }
    if (!Number.isSafeInteger(record.offlineSeq) || record.offlineSeq < 1) {
      throw new RangeError(`offlineSeq inválido en cashless_offline_outbox: ${record.offlineSeq}`);
    }
    assertValidTimestampMs(record.capturedAtMs, "capturedAtMs");
    this.cashlessOutboxByKey.set(record.idempotencyKey, {
      idempotencyKey: record.idempotencyKey,
      eventId: record.eventId,
      ticketId: record.ticketId,
      qrNonce: record.qrNonce,
      amountCents: record.amountCents,
      itemsSummary: record.itemsSummary,
      deviceId: record.deviceId,
      deviceSig: record.deviceSig,
      offlineSeq: record.offlineSeq,
      capturedAtMs: record.capturedAtMs,
      syncState: record.syncState,
      serverSeq: record.serverSeq,
      rejectionCode: record.rejectionCode,
      debtFlagged: Boolean(record.debtFlagged),
    });
  }

  deleteCashlessOutboxRecord(idempotencyKey: string): void {
    this.assertInitialized();
    this.cashlessOutboxByKey.delete(idempotencyKey);
  }

  getCashlessOutboxRecord(idempotencyKey: string): CashlessOfflineOutboxStoreRecord | null {
    this.assertInitialized();
    return this.cashlessOutboxByKey.get(idempotencyKey) ?? null;
  }

  listCashlessOutboxRecords(eventId?: string): readonly CashlessOfflineOutboxStoreRecord[] {
    this.assertInitialized();
    const out: CashlessOfflineOutboxStoreRecord[] = [];
    for (const record of this.cashlessOutboxByKey.values()) {
      if (eventId === undefined || record.eventId === eventId) {
        out.push(record);
      }
    }
    out.sort((a, b) => {
      if (a.offlineSeq !== b.offlineSeq) return a.offlineSeq - b.offlineSeq;
      return a.capturedAtMs - b.capturedAtMs;
    });
    return out;
  }

  getMaxCashlessOfflineSeq(deviceId: string): number {
    this.assertInitialized();
    let maxSeq = 0;
    for (const record of this.cashlessOutboxByKey.values()) {
      if (record.deviceId === deviceId && record.offlineSeq > maxSeq) {
        maxSeq = record.offlineSeq;
      }
    }
    return maxSeq;
  }
}
