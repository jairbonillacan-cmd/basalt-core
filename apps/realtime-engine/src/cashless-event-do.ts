/**
 * Golden Path GP-3 (Cashless Circuito Cerrado) — `CashlessEventDO` (SQLite).
 * - 1 instancia por evento Cashless (`getByName("cashless:" + eventId)`).
 * - `CHECK (balance_cents >= 0)` + `PRIMARY KEY (idempotency_key)` en SQLite síncrono.
 * - Reenviar 5× el mismo `idempotencyKey` descuenta exactamente 1 vez (PRD RF-13).
 */

import { DurableObject } from "cloudflare:workers";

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
          created_at      INTEGER NOT NULL
        );
      `);
    });
  }

  async topUp(
    ticketId: string,
    amountCents: number,
    idempotencyKey: string,
  ): Promise<{ readonly balanceCents: number; readonly seq: number; readonly replayed: boolean }> {
    if (
      !ticketId ||
      ticketId.trim().length === 0 ||
      ticketId.length > 128 ||
      !idempotencyKey ||
      idempotencyKey.trim().length === 0 ||
      idempotencyKey.length > 128 ||
      !Number.isSafeInteger(amountCents) ||
      amountCents <= 0 ||
      amountCents > 50_000_000
    ) {
      throw new RangeError(`Parámetros inválidos en cashless topUp: amountCents=${amountCents}`);
    }
    const nowMs = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<{ seq: number; ticket_id: string; amount_cents: number; new_balance: number }>(
          "SELECT seq, ticket_id, amount_cents, new_balance FROM tx_idempotency WHERE idempotency_key = ?",
          idempotencyKey,
        )
        .toArray();
      if (existing.length > 0) {
        const hit = existing[0]!;
        if (hit.ticket_id !== ticketId || Number(hit.amount_cents) !== amountCents) {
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

      const existingWallet = this.ctx.storage.sql
        .exec<{ revoked: number }>("SELECT revoked FROM wallets WHERE ticket_id = ?", ticketId)
        .toArray();
      if (existingWallet.length > 0 && Number(existingWallet[0]!.revoked) !== 0) {
        throw new RangeError("No se puede recargar una cartera Cashless congelada/revocada.");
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
          `INSERT INTO tx_idempotency (idempotency_key, ticket_id, amount_cents, new_balance, device_id, created_at)
           VALUES (?, ?, ?, ?, NULL, ?)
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
      !input.ticketId ||
      input.ticketId.trim().length === 0 ||
      input.ticketId.length > 128 ||
      !input.idempotencyKey ||
      input.idempotencyKey.trim().length === 0 ||
      input.idempotencyKey.length > 128 ||
      !input.deviceId ||
      input.deviceId.trim().length === 0 ||
      input.deviceId.length > 128 ||
      !Number.isSafeInteger(input.amountCents) ||
      input.amountCents <= 0
    ) {
      return { ok: false, code: "INVALID_AMOUNT", balanceCents: 0 };
    }
    const nowMs = Date.now();
    return this.ctx.storage.transactionSync<CashlessDebitResult>(() => {
      const existing = this.ctx.storage.sql
        .exec<{ seq: number; ticket_id: string; amount_cents: number; new_balance: number }>(
          "SELECT seq, ticket_id, amount_cents, new_balance FROM tx_idempotency WHERE idempotency_key = ?",
          input.idempotencyKey,
        )
        .toArray();
      if (existing.length > 0) {
        const hit = existing[0]!;
        if (hit.ticket_id !== input.ticketId) {
          // Jamás filtrar saldo de otro boleto ante colisión cross-ticket de idempotency_key
          return { ok: false, code: "INVALID_AMOUNT", balanceCents: 0 };
        }
        if (Number(hit.amount_cents) !== -input.amountCents) {
          return { ok: false, code: "INVALID_AMOUNT", balanceCents: Number(hit.new_balance) };
        }
        return {
          ok: true,
          newBalanceCents: Number(hit.new_balance),
          seq: Number(hit.seq),
          replayed: true,
        };
      }

      const walletRows = this.ctx.storage.sql
        .exec<{ balance_cents: number; revoked: number }>(
          "SELECT balance_cents, revoked FROM wallets WHERE ticket_id = ?",
          input.ticketId,
        )
        .toArray();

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
           WHERE ticket_id = ?
           RETURNING balance_cents`,
          input.amountCents,
          nowMs,
          input.ticketId,
        )
        .one();

      const newBalance = Number(updated.balance_cents);
      const txRow = this.ctx.storage.sql
        .exec<{ seq: number }>(
          `INSERT INTO tx_idempotency (idempotency_key, ticket_id, amount_cents, new_balance, device_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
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

  async freezeWallet(ticketId: string): Promise<void> {
    if (!ticketId || ticketId.trim().length === 0 || ticketId.length > 128) {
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
