/**
 * F3-001 (🔴 Tier Rojo) — Cashless QR Circuito Cerrado: `CashlessEventDO` (SQLite síncrono PoP MX <20ms).
 *
 * Cumple PRD RF-13, ADR-007 y security-and-compliance.md (T7 + §4.2):
 * - 1 instancia por evento Cashless (`getByName("cashless:" + eventId)`), cero Postgres/Hyperdrive directo.
 * - `CHECK (balance_cents >= 0)` + `idempotency_key TEXT NOT NULL UNIQUE` en SQLite síncrono.
 * - Cero `await` dentro de `transactionSync`; `blockConcurrencyWhile` exclusivamente en el constructor.
 * - Reenviar 5× el mismo `idempotencyKey` descuenta exactamente 1 vez (`1 replayed:false`, `4 replayed:true`).
 * - Invariante M4 verificable en runtime: para toda wallet `balance_cents >= 0` y `balance_cents === SUM(ledger)`.
 * - Reconciliación offline acotada (`<= $300 MXN` por tx) sin jamás permitir saldos negativos.
 * - Cierre de evento (`freezeEventForCloseout` / `exportCloseoutSnapshot` / `settleCloseoutRefund`) dejando saldo `$0`.
 */

import { DurableObject } from "cloudflare:workers";
import {
  decodeBase64UrlStrict,
  importEd25519PublicKey,
  isValidUuid,
} from "@eventos/ticketing-domain";

export const CASHLESS_DEFAULT_OFFLINE_CAP_CENTS = 30_000;
export const CASHLESS_DEFAULT_OFFLINE_MAX_TX_COUNT = 2;
const CASHLESS_MAX_TOPUP_CENTS = 50_000_000;
const CASHLESS_MAX_OFFLINE_BATCH = 200;
const MAX_IDENTIFIER_LEN = 128;
const MIN_DEVICE_SIG_LEN = 16;
const MAX_DEVICE_SIG_LEN = 256;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const CONTROL_CHAR_RE = /[\r\n\0]/;
const TEXT_ENCODER = new TextEncoder();
const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

export interface CashlessDebitInput {
  readonly ticketId: string;
  readonly amountCents: number;
  readonly idempotencyKey: string;
  readonly deviceId: string;
}

export type CashlessDebitResult =
  | { readonly ok: true; readonly newBalanceCents: number; readonly seq: number; readonly replayed: boolean }
  | {
      readonly ok: false;
      readonly code: "CASHLESS_INSUFFICIENT_FUNDS" | "WALLET_FROZEN" | "INVALID_AMOUNT";
      readonly balanceCents: number;
    };

export interface CashlessOfflineDebitInput {
  readonly eventId?: string | undefined;
  readonly ticketId: string;
  readonly amountCents: number;
  readonly idempotencyKey: string;
  readonly deviceId: string;
  readonly deviceSig: string;
  readonly offlineSeq?: number | undefined;
  readonly capturedAtMs?: number | undefined;
}

export interface CashlessPosDeviceRegistrationResult {
  readonly registered: true;
  readonly deviceId: string;
}

export interface CashlessPosDeviceRevocationResult {
  readonly revoked: boolean;
  readonly deviceId: string;
}

export type CashlessOfflineDebitOutcome =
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

export interface CashlessOfflineReconcileResult {
  readonly processed: number;
  readonly applied: number;
  readonly replayed: number;
  readonly rejected: number;
  readonly results: readonly CashlessOfflineDebitOutcome[];
}

export interface CashlessInvariantM4Violation {
  readonly ticketId: string;
  readonly cachedBalanceCents: number;
  readonly ledgerSumCents: number;
  readonly reason: "NEGATIVE_BALANCE" | "LEDGER_SUM_MISMATCH" | "ORPHAN_LEDGER_ENTRY";
}

export interface CashlessInvariantM4Report {
  readonly ok: boolean;
  readonly checkedWallets: number;
  readonly ledgerEntries: number;
  readonly totalCachedBalanceCents: number;
  readonly totalLedgerSumCents: number;
  readonly violations: readonly CashlessInvariantM4Violation[];
}

export interface CashlessEventFreezeResult {
  readonly frozen: true;
  readonly alreadyFrozen: boolean;
  readonly frozenAtMs: number;
  readonly eligibleWalletsCount: number;
  readonly frozenFraudWalletsCount: number;
  readonly totalRefundableCents: number;
}

export interface CashlessCloseoutWalletSnapshot {
  readonly ticketId: string;
  readonly balanceCents: number;
  readonly revoked: boolean;
  readonly eligibleForAutoRefund: boolean;
  readonly updatedAtMs: number;
}

export interface CashlessCloseoutSnapshot {
  readonly eventFrozen: boolean;
  readonly frozenAtMs: number | null;
  readonly totalWallets: number;
  readonly eligibleWalletsCount: number;
  readonly zeroBalanceWalletsCount: number;
  readonly revokedWalletsCount: number;
  readonly totalRefundableCents: number;
  readonly invariantM4Ok: boolean;
  readonly wallets: readonly CashlessCloseoutWalletSnapshot[];
}

export type CashlessCloseoutRefundResult =
  | {
      readonly ok: true;
      readonly ticketId: string;
      readonly refundedCents: number;
      readonly newBalanceCents: number;
      readonly seq: number;
      readonly replayed: boolean;
    }
  | {
      readonly ok: false;
      readonly code:
        | "EVENT_NOT_FROZEN"
        | "WALLET_FROZEN"
        | "ZERO_BALANCE"
        | "CASHLESS_INSUFFICIENT_FUNDS"
        | "INVALID_AMOUNT";
      readonly balanceCents: number;
    };

export interface CashlessLedgerEntryRecord {
  readonly seq: number;
  readonly idempotencyKey: string;
  readonly ticketId: string;
  readonly amountCents: number;
  readonly newBalanceCents: number;
  readonly deviceId: string | null;
  readonly entryType: string;
  readonly offlineMode: boolean;
  readonly deviceSig: string | null;
  readonly createdAtMs: number;
}

export interface CashlessWalletLedger {
  readonly ticketId: string;
  readonly balanceCents: number;
  readonly revoked: boolean;
  readonly ledgerSumCents: number;
  readonly entries: readonly CashlessLedgerEntryRecord[];
}

function isValidIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= MAX_IDENTIFIER_LEN &&
    !CONTROL_CHAR_RE.test(value)
  );
}

function isValidDeviceSig(value: unknown): value is string {
  if (typeof value !== "string" || CONTROL_CHAR_RE.test(value)) return false;
  const trimmed = value.trim();
  return trimmed.length >= MIN_DEVICE_SIG_LEN && trimmed.length <= MAX_DEVICE_SIG_LEN;
}

function isStrictEd25519SpkiPublicKey(spkiB64Url: string): boolean {
  const bytes = decodeBase64UrlStrict(spkiB64Url);
  if (!bytes || bytes.byteLength !== 44) return false;
  for (let i = 0; i < ED25519_SPKI_PREFIX.length; i += 1) {
    if (bytes[i] !== ED25519_SPKI_PREFIX[i]) return false;
  }
  return true;
}

function buildOfflineDebitSigningMessage(input: {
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

function toSafeBigIntNumber(value: bigint, label: string): number {
  if (value < -MAX_SAFE_BIGINT || value > MAX_SAFE_BIGINT) {
    throw new RangeError(`${label} excede entero seguro JS: ${value.toString()}`);
  }
  return Number(value);
}

export class CashlessEventDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS wallets (
          ticket_id     TEXT PRIMARY KEY,
          balance_cents INTEGER NOT NULL CHECK (balance_cents >= 0),
          revoked       INTEGER NOT NULL DEFAULT 0,
          updated_at    INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS tx_idempotency (
          seq             INTEGER PRIMARY KEY AUTOINCREMENT,
          idempotency_key TEXT NOT NULL UNIQUE,
          ticket_id       TEXT NOT NULL,
          amount_cents    INTEGER NOT NULL,
          new_balance     INTEGER NOT NULL,
          device_id       TEXT,
          entry_type      TEXT NOT NULL DEFAULT 'legacy',
          offline_mode    INTEGER NOT NULL DEFAULT 0,
          device_sig      TEXT,
          created_at      INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS event_meta (
          singleton_id      INTEGER PRIMARY KEY CHECK (singleton_id = 1),
          event_id          TEXT,
          closeout_frozen   INTEGER NOT NULL DEFAULT 0 CHECK (closeout_frozen IN (0, 1)),
          frozen_at         INTEGER,
          offline_cap_cents INTEGER NOT NULL DEFAULT 30000 CHECK (offline_cap_cents >= 0),
          updated_at        INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS authorized_pos_devices (
          device_id              TEXT PRIMARY KEY,
          public_key_spki_b64url TEXT NOT NULL,
          revoked_at_ms          INTEGER,
          created_at_ms          INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS offline_debit_tracker (
          id               INTEGER PRIMARY KEY AUTOINCREMENT,
          ticket_id        TEXT NOT NULL,
          device_id        TEXT NOT NULL,
          offline_seq      INTEGER NOT NULL,
          amount_cents     INTEGER NOT NULL CHECK (amount_cents > 0),
          reconciled_at_ms INTEGER NOT NULL,
          UNIQUE (device_id, offline_seq)
        );

        CREATE INDEX IF NOT EXISTS idx_tx_idempotency_ticket_seq
          ON tx_idempotency(ticket_id, seq ASC);
        CREATE INDEX IF NOT EXISTS idx_offline_debit_tracker_ticket
          ON offline_debit_tracker(ticket_id);
        CREATE INDEX IF NOT EXISTS idx_offline_debit_tracker_device_seq
          ON offline_debit_tracker(device_id, offline_seq DESC);
      `);

      // Migración idempotente en caliente para instancias SQLite creadas antes de F3-001 / AUD3-10
      const columns = this.ctx.storage.sql
        .exec<{ name: string }>("PRAGMA table_info(tx_idempotency)")
        .toArray();
      const colNames = new Set(columns.map((c) => String(c.name)));
      if (!colNames.has("entry_type")) {
        this.ctx.storage.sql.exec(
          "ALTER TABLE tx_idempotency ADD COLUMN entry_type TEXT NOT NULL DEFAULT 'legacy'",
        );
      }
      if (!colNames.has("offline_mode")) {
        this.ctx.storage.sql.exec(
          "ALTER TABLE tx_idempotency ADD COLUMN offline_mode INTEGER NOT NULL DEFAULT 0",
        );
      }
      if (!colNames.has("device_sig")) {
        this.ctx.storage.sql.exec("ALTER TABLE tx_idempotency ADD COLUMN device_sig TEXT");
      }

      const metaColumns = this.ctx.storage.sql
        .exec<{ name: string }>("PRAGMA table_info(event_meta)")
        .toArray();
      const metaColNames = new Set(metaColumns.map((c) => String(c.name)));
      if (!metaColNames.has("event_id")) {
        this.ctx.storage.sql.exec("ALTER TABLE event_meta ADD COLUMN event_id TEXT");
      }

      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO event_meta (singleton_id, event_id, closeout_frozen, frozen_at, offline_cap_cents, updated_at)
         VALUES (1, NULL, 0, NULL, ?, ?)`,
        CASHLESS_DEFAULT_OFFLINE_CAP_CENTS,
        Date.now(),
      );
    });
  }

  private readEventMetaSync(): {
    readonly eventId: string | null;
    readonly closeoutFrozen: boolean;
    readonly frozenAtMs: number | null;
    readonly offlineCapCents: number;
  } {
    const rows = this.ctx.storage.sql
      .exec<{
        event_id: string | null;
        closeout_frozen: number;
        frozen_at: number | null;
        offline_cap_cents: number;
      }>(
        "SELECT event_id, closeout_frozen, frozen_at, offline_cap_cents FROM event_meta WHERE singleton_id = 1",
      )
      .toArray();
    if (rows.length === 0) {
      return {
        eventId: null,
        closeoutFrozen: false,
        frozenAtMs: null,
        offlineCapCents: CASHLESS_DEFAULT_OFFLINE_CAP_CENTS,
      };
    }
    const row = rows[0]!;
    return {
      eventId: row.event_id === null ? null : String(row.event_id),
      closeoutFrozen: Number(row.closeout_frozen) !== 0,
      frozenAtMs: row.frozen_at === null ? null : Number(row.frozen_at),
      offlineCapCents: Number(row.offline_cap_cents),
    };
  }

  /**
   * Registra la llave pública Ed25519 SPKI autorizada de un dispositivo POS de barra (`AUD3-10`).
   * Importa y valida la llave pública vía WebCrypto ANTES de tocar SQLite (cero `await` en `transactionSync`).
   */
  async registerPosDevice(
    deviceId: string,
    publicKeySpkiB64Url: string,
    eventId?: string,
  ): Promise<CashlessPosDeviceRegistrationResult> {
    if (!isValidIdentifier(deviceId)) {
      throw new RangeError("deviceId inválido en cashless registerPosDevice.");
    }
    const trimmedKey = typeof publicKeySpkiB64Url === "string" ? publicKeySpkiB64Url.trim() : "";
    if (!isStrictEd25519SpkiPublicKey(trimmedKey)) {
      throw new RangeError("publicKeySpkiB64Url debe ser una llave pública Ed25519 SPKI válida (44 bytes).");
    }
    if (eventId !== undefined && !isValidUuid(eventId)) {
      throw new RangeError("eventId UUID inválido en cashless registerPosDevice.");
    }
    // Verifica que WebCrypto acepte la llave pública SPKI antes de persistir
    await importEd25519PublicKey(trimmedKey);

    const nowMs = Date.now();
    return this.ctx.storage.transactionSync<CashlessPosDeviceRegistrationResult>(() => {
      if (eventId !== undefined) {
        const meta = this.readEventMetaSync();
        if (meta.eventId !== null && meta.eventId !== eventId) {
          throw new RangeError("EVENT_ID_MISMATCH: CashlessEventDO vinculado a otro eventId.");
        }
        if (meta.eventId === null) {
          this.ctx.storage.sql.exec(
            "UPDATE event_meta SET event_id = ?, updated_at = ? WHERE singleton_id = 1 AND event_id IS NULL",
            eventId,
            nowMs,
          );
        }
      }

      this.ctx.storage.sql.exec(
        `INSERT INTO authorized_pos_devices (device_id, public_key_spki_b64url, revoked_at_ms, created_at_ms)
         VALUES (?, ?, NULL, ?)
         ON CONFLICT(device_id) DO UPDATE SET
           public_key_spki_b64url = excluded.public_key_spki_b64url,
           revoked_at_ms = NULL`,
        deviceId,
        trimmedKey,
        nowMs,
      );
      return { registered: true, deviceId };
    });
  }

  /**
   * Revoca un dispositivo POS de barra para bloquear inmediatamente cualquier nuevo recibo offline firmado con su llave.
   */
  async revokePosDevice(deviceId: string): Promise<CashlessPosDeviceRevocationResult> {
    if (!isValidIdentifier(deviceId)) {
      throw new RangeError("deviceId inválido en cashless revokePosDevice.");
    }
    const nowMs = Date.now();
    return this.ctx.storage.transactionSync<CashlessPosDeviceRevocationResult>(() => {
      const rows = this.ctx.storage.sql
        .exec<{ device_id: string }>(
          `UPDATE authorized_pos_devices
           SET revoked_at_ms = ?
           WHERE device_id = ? AND revoked_at_ms IS NULL
           RETURNING device_id`,
          nowMs,
          deviceId,
        )
        .toArray();
      return { revoked: rows.length > 0, deviceId };
    });
  }

  private computeInvariantM4Sync(): CashlessInvariantM4Report {
    const walletRows = this.ctx.storage.sql
      .exec<{ ticket_id: string; balance_cents: number; ledger_sum: number }>(
        `SELECT
           w.ticket_id,
           w.balance_cents,
           COALESCE(l.ledger_sum, 0) AS ledger_sum
         FROM wallets w
         LEFT JOIN (
           SELECT ticket_id, COALESCE(SUM(amount_cents), 0) AS ledger_sum
           FROM tx_idempotency
           GROUP BY ticket_id
         ) l ON l.ticket_id = w.ticket_id
         ORDER BY w.ticket_id ASC`,
      )
      .toArray();

    const orphanRows = this.ctx.storage.sql
      .exec<{ ticket_id: string; ledger_sum: number }>(
        `SELECT
           t.ticket_id,
           COALESCE(SUM(t.amount_cents), 0) AS ledger_sum
         FROM tx_idempotency t
         LEFT JOIN wallets w ON w.ticket_id = t.ticket_id
         WHERE w.ticket_id IS NULL
         GROUP BY t.ticket_id
         ORDER BY t.ticket_id ASC`,
      )
      .toArray();

    const countRow = this.ctx.storage.sql
      .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM tx_idempotency")
      .one();

    const violations: CashlessInvariantM4Violation[] = [];
    let totalCachedBigInt = 0n;
    let totalLedgerBigInt = 0n;

    for (const row of walletRows) {
      const cached = Number(row.balance_cents);
      const ledgerSum = Number(row.ledger_sum);
      const cachedBig = BigInt(Math.trunc(cached));
      const ledgerBig = BigInt(Math.trunc(ledgerSum));
      totalCachedBigInt += cachedBig;
      totalLedgerBigInt += ledgerBig;

      if (!Number.isSafeInteger(cached) || cached < 0) {
        violations.push({
          ticketId: row.ticket_id,
          cachedBalanceCents: cached,
          ledgerSumCents: ledgerSum,
          reason: "NEGATIVE_BALANCE",
        });
      } else if (cachedBig !== ledgerBig) {
        violations.push({
          ticketId: row.ticket_id,
          cachedBalanceCents: cached,
          ledgerSumCents: ledgerSum,
          reason: "LEDGER_SUM_MISMATCH",
        });
      }
    }

    for (const orphan of orphanRows) {
      const ledgerSum = Number(orphan.ledger_sum);
      totalLedgerBigInt += BigInt(Math.trunc(ledgerSum));
      violations.push({
        ticketId: orphan.ticket_id,
        cachedBalanceCents: 0,
        ledgerSumCents: ledgerSum,
        reason: "ORPHAN_LEDGER_ENTRY",
      });
    }

    return {
      ok: violations.length === 0,
      checkedWallets: walletRows.length,
      ledgerEntries: Number(countRow.cnt),
      totalCachedBalanceCents: toSafeBigIntNumber(totalCachedBigInt, "totalCachedBalanceCents"),
      totalLedgerSumCents: toSafeBigIntNumber(totalLedgerBigInt, "totalLedgerSumCents"),
      violations,
    };
  }

  async topUp(
    ticketId: string,
    amountCents: number,
    idempotencyKey: string,
  ): Promise<{ readonly balanceCents: number; readonly seq: number; readonly replayed: boolean }> {
    if (
      !isValidIdentifier(ticketId) ||
      !isValidIdentifier(idempotencyKey) ||
      !Number.isSafeInteger(amountCents) ||
      amountCents <= 0 ||
      amountCents > CASHLESS_MAX_TOPUP_CENTS
    ) {
      throw new RangeError(`Parámetros inválidos en cashless topUp: amountCents=${amountCents}`);
    }
    const nowMs = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<{
          seq: number;
          ticket_id: string;
          amount_cents: number;
          new_balance: number;
          entry_type: string;
        }>(
          "SELECT seq, ticket_id, amount_cents, new_balance, entry_type FROM tx_idempotency WHERE idempotency_key = ?",
          idempotencyKey,
        )
        .toArray();
      if (existing.length > 0) {
        const hit = existing[0]!;
        if (
          hit.ticket_id !== ticketId ||
          Number(hit.amount_cents) !== amountCents ||
          (hit.entry_type !== "topup_online" && hit.entry_type !== "legacy")
        ) {
          throw new RangeError(
            "idempotency_key ya utilizado con otro ticket_id, monto u operación distinta.",
          );
        }
        return {
          balanceCents: Number(hit.new_balance),
          seq: Number(hit.seq),
          replayed: true,
        };
      }

      const meta = this.readEventMetaSync();
      if (meta.closeoutFrozen) {
        throw new RangeError(
          "El evento Cashless está cerrado para closeout; no se permiten nuevas recargas.",
        );
      }

      const existingWallet = this.ctx.storage.sql
        .exec<{ balance_cents: number; revoked: number }>(
          "SELECT balance_cents, revoked FROM wallets WHERE ticket_id = ?",
          ticketId,
        )
        .toArray();
      if (existingWallet.length > 0) {
        if (Number(existingWallet[0]!.revoked) !== 0) {
          throw new RangeError("No se puede recargar una cartera Cashless congelada/revocada.");
        }
        const projected = BigInt(Number(existingWallet[0]!.balance_cents)) + BigInt(amountCents);
        if (projected > MAX_SAFE_BIGINT) {
          throw new RangeError("Saldo proyectado excede entero seguro en cashless topUp.");
        }
      }

      const walletRow = this.ctx.storage.sql
        .exec<{ balance_cents: number; revoked: number }>(
          `INSERT INTO wallets (ticket_id, balance_cents, revoked, updated_at)
           VALUES (?, ?, 0, ?)
           ON CONFLICT(ticket_id) DO UPDATE SET
             balance_cents = wallets.balance_cents + excluded.balance_cents,
             updated_at = excluded.updated_at
           RETURNING balance_cents, revoked`,
          ticketId,
          amountCents,
          nowMs,
        )
        .one();

      const newBalance = Number(walletRow.balance_cents);
      const txRow = this.ctx.storage.sql
        .exec<{ seq: number }>(
          `INSERT INTO tx_idempotency (
             idempotency_key, ticket_id, amount_cents, new_balance, device_id, entry_type, offline_mode, device_sig, created_at
           )
           VALUES (?, ?, ?, ?, NULL, 'topup_online', 0, NULL, ?)
           RETURNING seq`,
          idempotencyKey,
          ticketId,
          amountCents,
          newBalance,
          nowMs,
        )
        .one();

      return {
        balanceCents: newBalance,
        seq: Number(txRow.seq),
        replayed: false,
      };
    });
  }

  async debit(input: CashlessDebitInput): Promise<CashlessDebitResult> {
    if (
      !isValidIdentifier(input.ticketId) ||
      !isValidIdentifier(input.idempotencyKey) ||
      !isValidIdentifier(input.deviceId) ||
      !Number.isSafeInteger(input.amountCents) ||
      input.amountCents <= 0
    ) {
      return { ok: false, code: "INVALID_AMOUNT", balanceCents: 0 };
    }
    const nowMs = Date.now();
    return this.ctx.storage.transactionSync<CashlessDebitResult>(() => {
      const existing = this.ctx.storage.sql
        .exec<{
          seq: number;
          ticket_id: string;
          amount_cents: number;
          new_balance: number;
          entry_type: string;
        }>(
          "SELECT seq, ticket_id, amount_cents, new_balance, entry_type FROM tx_idempotency WHERE idempotency_key = ?",
          input.idempotencyKey,
        )
        .toArray();
      if (existing.length > 0) {
        const hit = existing[0]!;
        if (hit.ticket_id !== input.ticketId) {
          // Jamás filtrar saldo de otro boleto ante colisión cross-ticket de idempotency_key
          return { ok: false, code: "INVALID_AMOUNT", balanceCents: 0 };
        }
        if (Number(hit.amount_cents) !== -input.amountCents || hit.entry_type === "closeout_refund") {
          return { ok: false, code: "INVALID_AMOUNT", balanceCents: Number(hit.new_balance) };
        }
        return {
          ok: true,
          newBalanceCents: Number(hit.new_balance),
          seq: Number(hit.seq),
          replayed: true,
        };
      }

      const meta = this.readEventMetaSync();
      const walletRows = this.ctx.storage.sql
        .exec<{ balance_cents: number; revoked: number }>(
          "SELECT balance_cents, revoked FROM wallets WHERE ticket_id = ?",
          input.ticketId,
        )
        .toArray();

      if (meta.closeoutFrozen) {
        const currentBalance = walletRows.length > 0 ? Number(walletRows[0]!.balance_cents) : 0;
        return { ok: false, code: "WALLET_FROZEN", balanceCents: currentBalance };
      }

      if (walletRows.length === 0) {
        return { ok: false, code: "CASHLESS_INSUFFICIENT_FUNDS", balanceCents: 0 };
      }

      const wallet = walletRows[0]!;
      const currentBalance = Number(wallet.balance_cents);
      if (Number(wallet.revoked) !== 0) {
        return { ok: false, code: "WALLET_FROZEN", balanceCents: currentBalance };
      }
      if (currentBalance < input.amountCents) {
        return { ok: false, code: "CASHLESS_INSUFFICIENT_FUNDS", balanceCents: currentBalance };
      }

      const updated = this.ctx.storage.sql
        .exec<{ balance_cents: number }>(
          `UPDATE wallets
           SET balance_cents = balance_cents - ?, updated_at = ?
           WHERE ticket_id = ? AND balance_cents >= ?
           RETURNING balance_cents`,
          input.amountCents,
          nowMs,
          input.ticketId,
          input.amountCents,
        )
        .one();

      const newBalance = Number(updated.balance_cents);
      const txRow = this.ctx.storage.sql
        .exec<{ seq: number }>(
          `INSERT INTO tx_idempotency (
             idempotency_key, ticket_id, amount_cents, new_balance, device_id, entry_type, offline_mode, device_sig, created_at
           )
           VALUES (?, ?, ?, ?, ?, 'bar_debit', 0, NULL, ?)
           RETURNING seq`,
          input.idempotencyKey,
          input.ticketId,
          -input.amountCents,
          newBalance,
          input.deviceId,
          nowMs,
        )
        .one();

      return {
        ok: true,
        newBalanceCents: newBalance,
        seq: Number(txRow.seq),
        replayed: false,
      };
    });
  }

  /**
   * Reconcilia un lote de débitos offline capturados en barra (ADR-007 + PRD RF-13 + AUD3-10).
   * - Fase previa (fuera de `transactionSync`): verifica criptográficamente `deviceSig` Ed25519 vía WebCrypto
   *   contra la llave pública SPKI registrada del dispositivo POS sobre el mensaje canónico
   *   `cashless-offline-v1|${eventId}|${ticketId}|${amountCents}|${idempotencyKey}|${deviceId}|${offlineSeq}|${capturedAtMs}`.
   * - Fase atómica (100% síncrona en `transactionSync`, cero `await`):
   *   - Re-verifica que el dispositivo siga autorizado y no revocado.
   *   - Idempotencia estricta por `idempotencyKey` (5× replay = 1 solo descuento).
   *   - `offline_seq` estrictamente monotónico por `device_id` persistido en `offline_debit_tracker`.
   *   - Tope offline acumulativo T7 (`<= $300 MXN` y máx. `2` tx por `ticket_id`) a través de TODOS los lotes.
   *   - Jamás deja saldo negativo (`CHECK (balance_cents >= 0)`).
   */
  async reconcileOfflineDebits(
    debits: readonly CashlessOfflineDebitInput[],
    eventId?: string,
  ): Promise<CashlessOfflineReconcileResult> {
    if (!Array.isArray(debits) || debits.length === 0 || debits.length > CASHLESS_MAX_OFFLINE_BATCH) {
      throw new RangeError(
        `Lote offline cashless inválido: se esperan entre 1 y ${CASHLESS_MAX_OFFLINE_BATCH} débitos.`,
      );
    }
    if (eventId !== undefined && !isValidUuid(eventId)) {
      throw new RangeError("eventId UUID inválido en cashless reconcileOfflineDebits.");
    }

    // Fase 1 (antes de transactionSync): leer llaves públicas registradas y verificar firmas Ed25519 vía WebCrypto
    const preMeta = this.readEventMetaSync();
    let boundEventId: string | null = null;
    if (eventId !== undefined) {
      if (preMeta.eventId === null || preMeta.eventId === eventId) {
        boundEventId = eventId;
      }
    } else if (preMeta.eventId !== null) {
      boundEventId = preMeta.eventId;
    } else if (
      typeof this.ctx.id.name === "string" &&
      this.ctx.id.name.startsWith("cashless:")
    ) {
      const candidate = this.ctx.id.name.slice("cashless:".length);
      if (isValidUuid(candidate)) {
        boundEventId = candidate;
      }
    }

    const uniqueDeviceIds = new Set<string>();
    for (const item of debits) {
      if (item && isValidIdentifier(item.deviceId)) {
        uniqueDeviceIds.add(item.deviceId);
      }
    }

    const deviceKeys = new Map<string, { readonly spki: string; readonly key: CryptoKey }>();
    for (const devId of uniqueDeviceIds) {
      const rows = this.ctx.storage.sql
        .exec<{ public_key_spki_b64url: string; revoked_at_ms: number | null }>(
          "SELECT public_key_spki_b64url, revoked_at_ms FROM authorized_pos_devices WHERE device_id = ?",
          devId,
        )
        .toArray();
      if (rows.length === 0 || rows[0]!.revoked_at_ms !== null) {
        continue;
      }
      const spki = String(rows[0]!.public_key_spki_b64url);
      try {
        const key = await importEd25519PublicKey(spki);
        deviceKeys.set(devId, { spki, key });
      } catch {
        // Llave corrupta: fail-closed
      }
    }

    const signatureVerified: boolean[] = new Array<boolean>(debits.length).fill(false);
    for (let idx = 0; idx < debits.length; idx += 1) {
      const item = debits[idx];
      if (
        !item ||
        boundEventId === null ||
        (item.eventId !== undefined && item.eventId !== boundEventId) ||
        !isValidIdentifier(item.ticketId) ||
        !isValidIdentifier(item.idempotencyKey) ||
        !isValidIdentifier(item.deviceId) ||
        !isValidDeviceSig(item.deviceSig) ||
        !Number.isSafeInteger(item.amountCents) ||
        item.amountCents <= 0 ||
        typeof item.offlineSeq !== "number" ||
        !Number.isSafeInteger(item.offlineSeq) ||
        item.offlineSeq < 1 ||
        typeof item.capturedAtMs !== "number" ||
        !Number.isSafeInteger(item.capturedAtMs) ||
        item.capturedAtMs < 0
      ) {
        continue;
      }

      const devKey = deviceKeys.get(item.deviceId);
      if (!devKey) {
        continue;
      }

      const sigBytes = decodeBase64UrlStrict(item.deviceSig.trim());
      if (!sigBytes || sigBytes.byteLength !== 64) {
        continue;
      }

      const message = buildOfflineDebitSigningMessage({
        eventId: boundEventId,
        ticketId: item.ticketId,
        amountCents: item.amountCents,
        idempotencyKey: item.idempotencyKey,
        deviceId: item.deviceId,
        offlineSeq: item.offlineSeq,
        capturedAtMs: item.capturedAtMs,
      });

      try {
        const ok = await globalThis.crypto.subtle.verify(
          { name: "Ed25519" },
          devKey.key,
          new Uint8Array(sigBytes),
          TEXT_ENCODER.encode(message),
        );
        signatureVerified[idx] = ok;
      } catch {
        signatureVerified[idx] = false;
      }
    }

    const nowMs = Date.now();
    // Fase 2 (100% síncrona en SQLite, cero `await`)
    return this.ctx.storage.transactionSync<CashlessOfflineReconcileResult>(() => {
      const meta = this.readEventMetaSync();
      if (boundEventId !== null && meta.eventId === null) {
        this.ctx.storage.sql.exec(
          "UPDATE event_meta SET event_id = ?, updated_at = ? WHERE singleton_id = 1 AND event_id IS NULL",
          boundEventId,
          nowMs,
        );
      }

      const results: CashlessOfflineDebitOutcome[] = [];
      const offlineCapBigInt = BigInt(meta.offlineCapCents);
      let applied = 0;
      let replayed = 0;
      let rejected = 0;

      for (let idx = 0; idx < debits.length; idx += 1) {
        const item = debits[idx];
        const safeKey = typeof item?.idempotencyKey === "string" ? item.idempotencyKey : "";
        const safeTicket = typeof item?.ticketId === "string" ? item.ticketId : "";
        const safeAmount =
          typeof item?.amountCents === "number" && Number.isSafeInteger(item.amountCents)
            ? item.amountCents
            : 0;

        if (!item || !signatureVerified[idx]) {
          rejected += 1;
          results.push({
            ok: false,
            idempotencyKey: safeKey,
            ticketId: safeTicket,
            amountCents: safeAmount,
            code: "INVALID_OFFLINE_DEBIT",
            balanceCents: 0,
          });
          continue;
        }

        // Re-verificar autorización activa dentro de transactionSync (cierra TOCTOU ante revokePosDevice concurrente)
        const devRow = this.ctx.storage.sql
          .exec<{ public_key_spki_b64url: string; revoked_at_ms: number | null }>(
            "SELECT public_key_spki_b64url, revoked_at_ms FROM authorized_pos_devices WHERE device_id = ?",
            item.deviceId,
          )
          .toArray();
        const verifiedSpki = deviceKeys.get(item.deviceId)?.spki;
        if (
          devRow.length === 0 ||
          devRow[0]!.revoked_at_ms !== null ||
          devRow[0]!.public_key_spki_b64url !== verifiedSpki
        ) {
          rejected += 1;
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

        const existing = this.ctx.storage.sql
          .exec<{
            seq: number;
            ticket_id: string;
            amount_cents: number;
            new_balance: number;
            entry_type: string;
          }>(
            "SELECT seq, ticket_id, amount_cents, new_balance, entry_type FROM tx_idempotency WHERE idempotency_key = ?",
            item.idempotencyKey,
          )
          .toArray();
        if (existing.length > 0) {
          const hit = existing[0]!;
          if (hit.ticket_id !== item.ticketId) {
            rejected += 1;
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
          if (
            Number(hit.amount_cents) !== -item.amountCents ||
            hit.entry_type === "closeout_refund" ||
            hit.entry_type === "topup_online"
          ) {
            rejected += 1;
            results.push({
              ok: false,
              idempotencyKey: item.idempotencyKey,
              ticketId: item.ticketId,
              amountCents: item.amountCents,
              code: "INVALID_OFFLINE_DEBIT",
              balanceCents: Number(hit.new_balance),
            });
            continue;
          }
          replayed += 1;
          results.push({
            ok: true,
            idempotencyKey: item.idempotencyKey,
            ticketId: item.ticketId,
            amountCents: item.amountCents,
            newBalanceCents: Number(hit.new_balance),
            seq: Number(hit.seq),
            replayed: true,
          });
          continue;
        }

        // Enforce `offline_seq` estrictamente monotónico por `device_id` (anti-replay / anti-rollback)
        const maxSeqRow = this.ctx.storage.sql
          .exec<{ max_seq: number | null }>(
            "SELECT MAX(offline_seq) AS max_seq FROM offline_debit_tracker WHERE device_id = ?",
            item.deviceId,
          )
          .one();
        if (maxSeqRow.max_seq !== null && item.offlineSeq! <= Number(maxSeqRow.max_seq)) {
          rejected += 1;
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

        // Defensa en profundidad T7 PERSISTENTE entre lotes: <= $300 MXN y máx. 2 tx offline por ticketId
        const trackerStats = this.ctx.storage.sql
          .exec<{ tx_count: number; total_amount: number }>(
            `SELECT COUNT(*) AS tx_count, COALESCE(SUM(amount_cents), 0) AS total_amount
             FROM offline_debit_tracker
             WHERE ticket_id = ?`,
            item.ticketId,
          )
          .one();
        const prevTicketCount = Number(trackerStats.tx_count);
        const prevTicketAmount = BigInt(Number(trackerStats.total_amount));
        const projectedTicketAmount = prevTicketAmount + BigInt(item.amountCents);
        if (
          item.amountCents > meta.offlineCapCents ||
          prevTicketCount >= CASHLESS_DEFAULT_OFFLINE_MAX_TX_COUNT ||
          projectedTicketAmount > offlineCapBigInt
        ) {
          rejected += 1;
          results.push({
            ok: false,
            idempotencyKey: item.idempotencyKey,
            ticketId: item.ticketId,
            amountCents: item.amountCents,
            code: "CASHLESS_OFFLINE_CAP_EXCEEDED",
            balanceCents: 0,
          });
          continue;
        }

        const walletRows = this.ctx.storage.sql
          .exec<{ balance_cents: number; revoked: number }>(
            "SELECT balance_cents, revoked FROM wallets WHERE ticket_id = ?",
            item.ticketId,
          )
          .toArray();
        const currentBalance = walletRows.length > 0 ? Number(walletRows[0]!.balance_cents) : 0;

        if (meta.closeoutFrozen) {
          rejected += 1;
          results.push({
            ok: false,
            idempotencyKey: item.idempotencyKey,
            ticketId: item.ticketId,
            amountCents: item.amountCents,
            code: "WALLET_FROZEN",
            balanceCents: currentBalance,
          });
          continue;
        }

        if (walletRows.length === 0) {
          rejected += 1;
          results.push({
            ok: false,
            idempotencyKey: item.idempotencyKey,
            ticketId: item.ticketId,
            amountCents: item.amountCents,
            code: "CASHLESS_INSUFFICIENT_FUNDS",
            balanceCents: 0,
          });
          continue;
        }

        const wallet = walletRows[0]!;
        if (Number(wallet.revoked) !== 0) {
          rejected += 1;
          results.push({
            ok: false,
            idempotencyKey: item.idempotencyKey,
            ticketId: item.ticketId,
            amountCents: item.amountCents,
            code: "WALLET_FROZEN",
            balanceCents: currentBalance,
          });
          continue;
        }

        if (currentBalance < item.amountCents) {
          rejected += 1;
          results.push({
            ok: false,
            idempotencyKey: item.idempotencyKey,
            ticketId: item.ticketId,
            amountCents: item.amountCents,
            code: "CASHLESS_INSUFFICIENT_FUNDS",
            balanceCents: currentBalance,
          });
          continue;
        }

        const updated = this.ctx.storage.sql
          .exec<{ balance_cents: number }>(
            `UPDATE wallets
             SET balance_cents = balance_cents - ?, updated_at = ?
             WHERE ticket_id = ? AND balance_cents >= ?
             RETURNING balance_cents`,
            item.amountCents,
            nowMs,
            item.ticketId,
            item.amountCents,
          )
          .one();

        const newBalance = Number(updated.balance_cents);
        const txRow = this.ctx.storage.sql
          .exec<{ seq: number }>(
            `INSERT INTO tx_idempotency (
               idempotency_key, ticket_id, amount_cents, new_balance, device_id, entry_type, offline_mode, device_sig, created_at
             )
             VALUES (?, ?, ?, ?, ?, 'bar_debit_offline', 1, ?, ?)
             RETURNING seq`,
            item.idempotencyKey,
            item.ticketId,
            -item.amountCents,
            newBalance,
            item.deviceId,
            item.deviceSig.trim(),
            nowMs,
          )
          .one();

        this.ctx.storage.sql.exec(
          `INSERT INTO offline_debit_tracker (
             ticket_id, device_id, offline_seq, amount_cents, reconciled_at_ms
           )
           VALUES (?, ?, ?, ?, ?)`,
          item.ticketId,
          item.deviceId,
          item.offlineSeq!,
          item.amountCents,
          nowMs,
        );

        applied += 1;
        results.push({
          ok: true,
          idempotencyKey: item.idempotencyKey,
          ticketId: item.ticketId,
          amountCents: item.amountCents,
          newBalanceCents: newBalance,
          seq: Number(txRow.seq),
          replayed: false,
        });
      }

      return {
        processed: debits.length,
        applied,
        replayed,
        rejected,
        results,
      };
    });
  }

  /**
   * Invariante M4: verifica en SQLite síncrono que para TODAS las carteras del evento:
   *   1) `wallet.balance_cents >= 0`
   *   2) `wallet.balance_cents === COALESCE(SUM(tx_idempotency.amount_cents), 0)`
   *   3) Cero asientos huérfanos sin wallet correspondiente.
   */
  async verifyInvariantM4(): Promise<CashlessInvariantM4Report> {
    return this.ctx.storage.transactionSync(() => this.computeInvariantM4Sync());
  }

  /**
   * Congela el evento Cashless para el cierre de 48h (CashlessCloseoutWorkflow).
   * Impide nuevas recargas y cobros en barra preservando la distinción de wallets revocadas por fraude.
   */
  async freezeEventForCloseout(): Promise<CashlessEventFreezeResult> {
    const nowMs = Date.now();
    return this.ctx.storage.transactionSync<CashlessEventFreezeResult>(() => {
      const meta = this.readEventMetaSync();
      let frozenAtMs = meta.frozenAtMs ?? nowMs;
      const alreadyFrozen = meta.closeoutFrozen;

      if (!alreadyFrozen) {
        frozenAtMs = nowMs;
        this.ctx.storage.sql.exec(
          `UPDATE event_meta
           SET closeout_frozen = 1, frozen_at = ?, updated_at = ?
           WHERE singleton_id = 1`,
          frozenAtMs,
          nowMs,
        );
      }

      const summaryRows = this.ctx.storage.sql
        .exec<{ balance_cents: number; revoked: number }>(
          "SELECT balance_cents, revoked FROM wallets WHERE balance_cents > 0",
        )
        .toArray();

      let eligibleWalletsCount = 0;
      let frozenFraudWalletsCount = 0;
      let totalRefundableBigInt = 0n;
      for (const row of summaryRows) {
        const balance = Number(row.balance_cents);
        if (Number(row.revoked) !== 0) {
          frozenFraudWalletsCount += 1;
        } else {
          eligibleWalletsCount += 1;
          totalRefundableBigInt += BigInt(balance);
        }
      }

      return {
        frozen: true,
        alreadyFrozen,
        frozenAtMs,
        eligibleWalletsCount,
        frozenFraudWalletsCount,
        totalRefundableCents: toSafeBigIntNumber(totalRefundableBigInt, "totalRefundableCents"),
      };
    });
  }

  /**
   * Exporta instantánea determinista de carteras para `CashlessCloseoutWorkflow`.
   */
  async exportCloseoutSnapshot(): Promise<CashlessCloseoutSnapshot> {
    return this.ctx.storage.transactionSync<CashlessCloseoutSnapshot>(() => {
      const meta = this.readEventMetaSync();
      const invariant = this.computeInvariantM4Sync();
      const rows = this.ctx.storage.sql
        .exec<{ ticket_id: string; balance_cents: number; revoked: number; updated_at: number }>(
          "SELECT ticket_id, balance_cents, revoked, updated_at FROM wallets ORDER BY ticket_id ASC",
        )
        .toArray();

      let eligibleWalletsCount = 0;
      let zeroBalanceWalletsCount = 0;
      let revokedWalletsCount = 0;
      let totalRefundableBigInt = 0n;

      const wallets: CashlessCloseoutWalletSnapshot[] = rows.map((row) => {
        const balanceCents = Number(row.balance_cents);
        const revoked = Number(row.revoked) !== 0;
        const eligibleForAutoRefund = balanceCents > 0 && !revoked;

        if (revoked) {
          revokedWalletsCount += 1;
        } else if (balanceCents === 0) {
          zeroBalanceWalletsCount += 1;
        } else {
          eligibleWalletsCount += 1;
          totalRefundableBigInt += BigInt(balanceCents);
        }

        return {
          ticketId: row.ticket_id,
          balanceCents,
          revoked,
          eligibleForAutoRefund,
          updatedAtMs: Number(row.updated_at),
        };
      });

      return {
        eventFrozen: meta.closeoutFrozen,
        frozenAtMs: meta.frozenAtMs,
        totalWallets: wallets.length,
        eligibleWalletsCount,
        zeroBalanceWalletsCount,
        revokedWalletsCount,
        totalRefundableCents: toSafeBigIntNumber(totalRefundableBigInt, "totalRefundableCents"),
        invariantM4Ok: invariant.ok,
        wallets,
      };
    });
  }

  /**
   * Liquida idempotentemente el reembolso de cierre de una wallet, dejando `balance_cents === 0`
   * y preservando estrictamente la invariante M4 (`cached_balance === SUM(ledger) === 0`).
   */
  async settleCloseoutRefund(
    ticketId: string,
    refundCents: number,
    idempotencyKey: string,
  ): Promise<CashlessCloseoutRefundResult> {
    if (
      !isValidIdentifier(ticketId) ||
      !isValidIdentifier(idempotencyKey) ||
      !Number.isSafeInteger(refundCents) ||
      refundCents <= 0
    ) {
      return { ok: false, code: "INVALID_AMOUNT", balanceCents: 0 };
    }

    const nowMs = Date.now();
    return this.ctx.storage.transactionSync<CashlessCloseoutRefundResult>(() => {
      const existing = this.ctx.storage.sql
        .exec<{
          seq: number;
          ticket_id: string;
          amount_cents: number;
          new_balance: number;
          entry_type: string;
        }>(
          "SELECT seq, ticket_id, amount_cents, new_balance, entry_type FROM tx_idempotency WHERE idempotency_key = ?",
          idempotencyKey,
        )
        .toArray();
      if (existing.length > 0) {
        const hit = existing[0]!;
        if (hit.ticket_id !== ticketId) {
          return { ok: false, code: "INVALID_AMOUNT", balanceCents: 0 };
        }
        if (Number(hit.amount_cents) !== -refundCents || hit.entry_type !== "closeout_refund") {
          return { ok: false, code: "INVALID_AMOUNT", balanceCents: Number(hit.new_balance) };
        }
        return {
          ok: true,
          ticketId,
          refundedCents: refundCents,
          newBalanceCents: Number(hit.new_balance),
          seq: Number(hit.seq),
          replayed: true,
        };
      }

      const meta = this.readEventMetaSync();
      const walletRows = this.ctx.storage.sql
        .exec<{ balance_cents: number; revoked: number }>(
          "SELECT balance_cents, revoked FROM wallets WHERE ticket_id = ?",
          ticketId,
        )
        .toArray();
      const currentBalance = walletRows.length > 0 ? Number(walletRows[0]!.balance_cents) : 0;

      if (!meta.closeoutFrozen) {
        return { ok: false, code: "EVENT_NOT_FROZEN", balanceCents: currentBalance };
      }

      if (walletRows.length === 0) {
        return { ok: false, code: "CASHLESS_INSUFFICIENT_FUNDS", balanceCents: 0 };
      }

      const wallet = walletRows[0]!;
      if (Number(wallet.revoked) !== 0) {
        return { ok: false, code: "WALLET_FROZEN", balanceCents: currentBalance };
      }
      if (currentBalance === 0) {
        return { ok: false, code: "ZERO_BALANCE", balanceCents: 0 };
      }
      if (refundCents > currentBalance) {
        return { ok: false, code: "CASHLESS_INSUFFICIENT_FUNDS", balanceCents: currentBalance };
      }
      if (refundCents !== currentBalance) {
        // Cumplimiento circuito cerrado CNBV: el closeout liquida el remanente total a $0.00
        return { ok: false, code: "INVALID_AMOUNT", balanceCents: currentBalance };
      }

      const updated = this.ctx.storage.sql
        .exec<{ balance_cents: number }>(
          `UPDATE wallets
           SET balance_cents = balance_cents - ?, updated_at = ?
           WHERE ticket_id = ? AND balance_cents = ?
           RETURNING balance_cents`,
          refundCents,
          nowMs,
          ticketId,
          refundCents,
        )
        .one();

      const newBalance = Number(updated.balance_cents);
      const txRow = this.ctx.storage.sql
        .exec<{ seq: number }>(
          `INSERT INTO tx_idempotency (
             idempotency_key, ticket_id, amount_cents, new_balance, device_id, entry_type, offline_mode, device_sig, created_at
           )
           VALUES (?, ?, ?, ?, 'system:closeout', 'closeout_refund', 0, NULL, ?)
           RETURNING seq`,
          idempotencyKey,
          ticketId,
          -refundCents,
          newBalance,
          nowMs,
        )
        .one();

      return {
        ok: true,
        ticketId,
        refundedCents: refundCents,
        newBalanceCents: newBalance,
        seq: Number(txRow.seq),
        replayed: false,
      };
    });
  }

  /**
   * Devuelve el historial completo append-only del ledger de una cartera para auditoría.
   */
  async getWalletLedger(ticketId: string): Promise<CashlessWalletLedger> {
    if (!isValidIdentifier(ticketId)) {
      throw new RangeError("ticketId inválido en cashless getWalletLedger.");
    }
    return this.ctx.storage.transactionSync<CashlessWalletLedger>(() => {
      const walletRows = this.ctx.storage.sql
        .exec<{ balance_cents: number; revoked: number }>(
          "SELECT balance_cents, revoked FROM wallets WHERE ticket_id = ?",
          ticketId,
        )
        .toArray();
      const txRows = this.ctx.storage.sql
        .exec<{
          seq: number;
          idempotency_key: string;
          ticket_id: string;
          amount_cents: number;
          new_balance: number;
          device_id: string | null;
          entry_type: string;
          offline_mode: number;
          device_sig: string | null;
          created_at: number;
        }>(
          `SELECT seq, idempotency_key, ticket_id, amount_cents, new_balance, device_id, entry_type, offline_mode, device_sig, created_at
           FROM tx_idempotency
           WHERE ticket_id = ?
           ORDER BY seq ASC`,
          ticketId,
        )
        .toArray();

      let ledgerSumBigInt = 0n;
      const entries: CashlessLedgerEntryRecord[] = txRows.map((row) => {
        const amountCents = Number(row.amount_cents);
        ledgerSumBigInt += BigInt(amountCents);
        return {
          seq: Number(row.seq),
          idempotencyKey: row.idempotency_key,
          ticketId: row.ticket_id,
          amountCents,
          newBalanceCents: Number(row.new_balance),
          deviceId: row.device_id,
          entryType: row.entry_type,
          offlineMode: Number(row.offline_mode) !== 0,
          deviceSig: row.device_sig,
          createdAtMs: Number(row.created_at),
        };
      });

      const balanceCents = walletRows.length > 0 ? Number(walletRows[0]!.balance_cents) : 0;
      const revoked = walletRows.length > 0 ? Number(walletRows[0]!.revoked) !== 0 : false;

      return {
        ticketId,
        balanceCents,
        revoked,
        ledgerSumCents: toSafeBigIntNumber(ledgerSumBigInt, "ledgerSumCents"),
        entries,
      };
    });
  }

  async freezeWallet(ticketId: string): Promise<void> {
    if (!isValidIdentifier(ticketId)) {
      throw new RangeError("ticketId inválido en cashless freezeWallet.");
    }
    const nowMs = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO wallets (ticket_id, balance_cents, revoked, updated_at)
       VALUES (?, 0, 1, ?)
       ON CONFLICT(ticket_id) DO UPDATE SET revoked = 1, updated_at = excluded.updated_at`,
      ticketId,
      nowMs,
    );
  }

  async getBalance(ticketId: string): Promise<{ readonly balanceCents: number; readonly revoked: boolean }> {
    const rows = this.ctx.storage.sql
      .exec<{ balance_cents: number; revoked: number }>(
        "SELECT balance_cents, revoked FROM wallets WHERE ticket_id = ?",
        ticketId,
      )
      .toArray();
    if (rows.length === 0) {
      return { balanceCents: 0, revoked: false };
    }
    return {
      balanceCents: Number(rows[0]!.balance_cents),
      revoked: Number(rows[0]!.revoked) !== 0,
    };
  }
}
