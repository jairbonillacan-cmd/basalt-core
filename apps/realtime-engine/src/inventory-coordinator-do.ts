/**
 * Golden Path GP-3 (Tier 1) — `InventoryCoordinatorDO` (SQLite + DO Alarms).
 * - 1 instancia por evento (`getByName("event:" + eventId)`).
 * - Cero `await` entre lectura y escritura crítica: 100 % síncrono en `transactionSync`.
 * - `blockConcurrencyWhile` exclusivamente en el constructor para DDL SQLite.
 * - Cero Postgres/Hyperdrive directo (ADR-003 / ADR-004).
 */

import { DurableObject } from "cloudflare:workers";

export interface SeedReleaseInput {
  readonly releaseId: string;
  readonly capacity: number;
  readonly soldCount?: number;
  readonly heldCount?: number;
}

export interface SeedUnitInput {
  readonly unitId: string;
  readonly sectionCode: string;
  readonly status?: "available" | "held" | "sold" | "blocked";
}

interface HoldItemRequest {
  readonly releaseId: string;
  readonly qty: number;
  readonly unitIds?: readonly string[];
}

export interface CreateHoldInput {
  readonly holdToken: string;
  readonly sessionId: string;
  readonly items: readonly HoldItemRequest[];
  readonly ttlSeconds: number;
}

export type CreateHoldResult =
  | { readonly ok: true; readonly expiresAt: string; readonly seq: number }
  | {
      readonly ok: false;
      readonly code: "HOLD_SOLD_OUT" | "SEAT_ALREADY_HELD" | "INVALID_HOLD_REQUEST";
      readonly conflictUnitId?: string;
    };

export interface ExtendHoldResult {
  readonly extended: boolean;
  readonly expiresAtMs?: number;
  readonly reason?: string;
}

export interface DeltaLogEntry {
  readonly seq: number;
  readonly delta: {
    readonly seatChanges?: ReadonlyArray<readonly [string, "a" | "h" | "s" | "b"]>;
    readonly releaseChanges?: ReadonlyArray<readonly [string, number, string]>;
  };
  readonly createdAt: number;
}

export interface EventInventorySnapshot {
  readonly seq: number;
  readonly activeHoldsCount: number;
  readonly releases: ReadonlyArray<{
    readonly releaseId: string;
    readonly capacity: number;
    readonly soldCount: number;
    readonly heldCount: number;
    readonly remaining: number;
  }>;
  readonly units: ReadonlyArray<{
    readonly unitId: string;
    readonly sectionCode: string;
    readonly status: string;
    readonly holdId: string | null;
  }>;
}

type SqlRow = Record<string, SqlStorageValue>;

const UNIT_STATUS_SHORT: Readonly<Record<string, "a" | "h" | "s" | "b">> = {
  available: "a",
  held: "h",
  sold: "s",
  blocked: "b",
};

const MAX_DELTA_LOG_ROWS = 2_000;
const MAX_HOLD_ITEMS = 20;
const MAX_HOLD_TOTAL_QTY = 50;
const MAX_HOLD_ID_LEN = 128;
const MIN_EXTEND_HOLD_TTL_SECONDS = 60;
const MAX_EXTEND_HOLD_TTL_SECONDS = 86_400;

export class InventoryCoordinatorDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS releases (
          release_id   TEXT PRIMARY KEY,
          capacity     INTEGER NOT NULL CHECK (capacity >= 0),
          sold_count   INTEGER NOT NULL DEFAULT 0,
          held_count   INTEGER NOT NULL DEFAULT 0,
          CHECK (sold_count >= 0 AND held_count >= 0 AND sold_count + held_count <= capacity)
        );

        CREATE TABLE IF NOT EXISTS units (
          unit_id      TEXT PRIMARY KEY,
          section_code TEXT NOT NULL,
          status       TEXT NOT NULL CHECK (status IN ('available', 'held', 'sold', 'blocked')),
          hold_id      TEXT,
          updated_seq  INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_units_hold ON units(hold_id);

        CREATE TABLE IF NOT EXISTS active_holds (
          hold_id      TEXT PRIMARY KEY,
          session_id   TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          expires_at   INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_holds_exp ON active_holds(expires_at ASC);

        CREATE TABLE IF NOT EXISTS delta_log (
          seq          INTEGER PRIMARY KEY AUTOINCREMENT,
          delta_json   TEXT NOT NULL,
          created_at   INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS finalized_holds (
          hold_id       TEXT PRIMARY KEY,
          order_id      TEXT NOT NULL,
          finalized_seq INTEGER NOT NULL,
          finalized_at  INTEGER NOT NULL
        );
      `);
    });
  }

  private appendDelta(
    seatChanges: Array<readonly [string, "a" | "h" | "s" | "b"]>,
    releaseChanges: Array<readonly [string, number, string]>,
    nowMs: number,
  ): number {
    const payload = JSON.stringify({
      ...(seatChanges.length > 0 ? { seatChanges } : {}),
      ...(releaseChanges.length > 0 ? { releaseChanges } : {}),
    });
    const row = this.ctx.storage.sql
      .exec<{ seq: number }>(
        "INSERT INTO delta_log (delta_json, created_at) VALUES (?, ?) RETURNING seq",
        payload,
        nowMs,
      )
      .one();
    const seq = Number(row.seq);
    if (seq > MAX_DELTA_LOG_ROWS) {
      this.ctx.storage.sql.exec("DELETE FROM delta_log WHERE seq <= ?", seq - MAX_DELTA_LOG_ROWS);
    }
    return seq;
  }

  private getCurrentSeqSync(): number {
    const row = this.ctx.storage.sql
      .exec<{ max_seq: number | null }>("SELECT MAX(seq) AS max_seq FROM delta_log")
      .one();
    return row.max_seq === null ? 0 : Number(row.max_seq);
  }

  private async syncNextAlarm(): Promise<void> {
    const row = this.ctx.storage.sql
      .exec<{ next_exp: number | null }>("SELECT MIN(expires_at) AS next_exp FROM active_holds")
      .one();
    if (row.next_exp === null) {
      await this.ctx.storage.deleteAlarm();
    } else {
      await this.ctx.storage.setAlarm(Number(row.next_exp));
    }
  }

  /**
   * Hidrata o actualiza releases y localidades de forma idempotente en SQLite local.
   */
  async seedInventory(input: {
    readonly releases: readonly SeedReleaseInput[];
    readonly units?: readonly SeedUnitInput[];
  }): Promise<{ readonly seq: number }> {
    const seq = this.ctx.storage.transactionSync(() => {
      for (const rel of input.releases) {
        if (!Number.isSafeInteger(rel.capacity) || rel.capacity < 0) {
          throw new RangeError(`Capacidad inválida para release ${rel.releaseId}: ${rel.capacity}`);
        }
        const sold = rel.soldCount ?? 0;
        const held = rel.heldCount ?? 0;
        if (
          !Number.isSafeInteger(sold) ||
          !Number.isSafeInteger(held) ||
          sold < 0 ||
          held < 0 ||
          sold + held > rel.capacity
        ) {
          throw new RangeError(`Contadores inválidos para release ${rel.releaseId}`);
        }
        this.ctx.storage.sql.exec(
          `INSERT INTO releases (release_id, capacity, sold_count, held_count)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(release_id) DO UPDATE SET
             capacity = excluded.capacity,
             sold_count = excluded.sold_count,
             held_count = excluded.held_count`,
          rel.releaseId,
          rel.capacity,
          sold,
          held,
        );
      }

      if (input.units) {
        for (const unit of input.units) {
          const status = unit.status ?? "available";
          this.ctx.storage.sql.exec(
            `INSERT INTO units (unit_id, section_code, status, hold_id, updated_seq)
             VALUES (?, ?, ?, NULL, 0)
             ON CONFLICT(unit_id) DO UPDATE SET
               section_code = excluded.section_code,
               status = excluded.status,
               hold_id = CASE WHEN excluded.status = 'held' THEN units.hold_id ELSE NULL END`,
            unit.unitId,
            unit.sectionCode,
            status,
          );
        }
      }

      return this.getCurrentSeqSync();
    });
    return { seq };
  }

  async syncReleaseCapacity(releaseId: string, capacity: number): Promise<void> {
    if (!Number.isSafeInteger(capacity) || capacity < 0) {
      throw new RangeError(`Capacidad inválida: ${capacity}`);
    }
    this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql
        .exec<{ sold_count: number; held_count: number }>(
          "SELECT sold_count, held_count FROM releases WHERE release_id = ?",
          releaseId,
        )
        .toArray();
      if (rows.length === 0) {
        this.ctx.storage.sql.exec(
          "INSERT INTO releases (release_id, capacity, sold_count, held_count) VALUES (?, ?, 0, 0)",
          releaseId,
          capacity,
        );
        return;
      }
      const existing = rows[0]!;
      if (capacity < Number(existing.sold_count) + Number(existing.held_count)) {
        throw new RangeError(
          `Capacidad (${capacity}) menor a comprometido (${Number(existing.sold_count) + Number(existing.held_count)}).`,
        );
      }
      this.ctx.storage.sql.exec(
        "UPDATE releases SET capacity = ? WHERE release_id = ?",
        capacity,
        releaseId,
      );
    });
  }

  /**
   * Reserva atómica single-thread de releases y asientos/mesas con TTL (DO Alarm).
   * Cero `await` dentro de la sección crítica SQLite.
   */
  async createHold(input: CreateHoldInput): Promise<CreateHoldResult> {
    if (
      !input.holdToken ||
      input.holdToken.length > MAX_HOLD_ID_LEN ||
      !input.sessionId ||
      input.sessionId.length > MAX_HOLD_ID_LEN ||
      input.items.length === 0 ||
      input.items.length > MAX_HOLD_ITEMS ||
      !Number.isSafeInteger(input.ttlSeconds) ||
      input.ttlSeconds < 1 ||
      input.ttlSeconds > 3600
    ) {
      return { ok: false, code: "INVALID_HOLD_REQUEST" };
    }

    // Validar unicidad de unitIds, correspondencia qty y tope total antes de tocar SQLite
    const uniqueUnits = new Set<string>();
    const releaseQtyTotals = new Map<string, number>();
    let totalHoldQty = 0;
    for (const item of input.items) {
      if (!Number.isSafeInteger(item.qty) || item.qty < 1 || item.qty > MAX_HOLD_TOTAL_QTY) {
        return { ok: false, code: "INVALID_HOLD_REQUEST" };
      }
      totalHoldQty += item.qty;
      if (totalHoldQty > MAX_HOLD_TOTAL_QTY) {
        return { ok: false, code: "INVALID_HOLD_REQUEST" };
      }
      if (item.unitIds && item.unitIds.length > 0) {
        if (item.unitIds.length !== item.qty) {
          return { ok: false, code: "INVALID_HOLD_REQUEST" };
        }
        for (const unitId of item.unitIds) {
          if (uniqueUnits.has(unitId)) {
            return { ok: false, code: "INVALID_HOLD_REQUEST" };
          }
          uniqueUnits.add(unitId);
        }
      }
      releaseQtyTotals.set(item.releaseId, (releaseQtyTotals.get(item.releaseId) ?? 0) + item.qty);
    }

    const nowMs = Date.now();
    const expiresAtMs = nowMs + input.ttlSeconds * 1000;
    const serializedItems = JSON.stringify(input.items);
    let alarmNeedsSync = false;

    const result = this.ctx.storage.transactionSync<CreateHoldResult>(() => {
      // Prohibir reutilización de un holdToken ya finalizado/vendido (evita doble descuento de stock)
      const finalizedHold = this.ctx.storage.sql
        .exec<{ order_id: string }>(
          "SELECT order_id FROM finalized_holds WHERE hold_id = ?",
          input.holdToken,
        )
        .toArray();
      if (finalizedHold.length > 0) {
        return { ok: false, code: "INVALID_HOLD_REQUEST" };
      }

      // Idempotencia estricta por holdToken + sessionId + payload_json + vigencia
      const existingHold = this.ctx.storage.sql
        .exec<{ session_id: string; payload_json: string; expires_at: number }>(
          "SELECT session_id, payload_json, expires_at FROM active_holds WHERE hold_id = ?",
          input.holdToken,
        )
        .toArray();
      if (existingHold.length > 0) {
        const held = existingHold[0]!;
        if (Number(held.expires_at) <= nowMs) {
          this.releaseHoldSync(input.holdToken, nowMs);
          alarmNeedsSync = true;
          return { ok: false, code: "INVALID_HOLD_REQUEST" };
        }
        if (held.session_id !== input.sessionId || held.payload_json !== serializedItems) {
          return { ok: false, code: "INVALID_HOLD_REQUEST" };
        }
        return {
          ok: true,
          expiresAt: new Date(Number(held.expires_at)).toISOString(),
          seq: this.getCurrentSeqSync(),
        };
      }

      // 1. Verificar capacidad disponible en TODAS las releases solicitadas
      const releaseChanges: Array<readonly [string, number, string]> = [];
      for (const [releaseId, totalQty] of releaseQtyTotals.entries()) {
        const rows = this.ctx.storage.sql
          .exec<{ capacity: number; sold_count: number; held_count: number }>(
            "SELECT capacity, sold_count, held_count FROM releases WHERE release_id = ?",
            releaseId,
          )
          .toArray();
        if (rows.length === 0) {
          return { ok: false, code: "HOLD_SOLD_OUT" };
        }
        const rel = rows[0]!;
        const remaining = Number(rel.capacity) - Number(rel.sold_count) - Number(rel.held_count);
        if (remaining < totalQty) {
          return { ok: false, code: "HOLD_SOLD_OUT" };
        }
      }

      // 2. Verificar disponibilidad de TODOS los asientos/mesas solicitados
      const seatChanges: Array<readonly [string, "a" | "h" | "s" | "b"]> = [];
      for (const unitId of uniqueUnits) {
        const rows = this.ctx.storage.sql
          .exec<{ status: string }>("SELECT status FROM units WHERE unit_id = ?", unitId)
          .toArray();
        if (rows.length === 0 || rows[0]!.status !== "available") {
          return { ok: false, code: "SEAT_ALREADY_HELD", conflictUnitId: unitId };
        }
      }

      // 3. Aplicar mutaciones atómicas (CHECK constraint físico respalda la invariante)
      for (const [releaseId, totalQty] of releaseQtyTotals.entries()) {
        const updated = this.ctx.storage.sql
          .exec<{ capacity: number; sold_count: number; held_count: number }>(
            `UPDATE releases
             SET held_count = held_count + ?
             WHERE release_id = ?
             RETURNING capacity, sold_count, held_count`,
            totalQty,
            releaseId,
          )
          .one();
        const remaining =
          Number(updated.capacity) - Number(updated.sold_count) - Number(updated.held_count);
        releaseChanges.push([releaseId, remaining, remaining === 0 ? "sold_out" : "active"]);
      }

      for (const unitId of uniqueUnits) {
        seatChanges.push([unitId, "h"]);
      }

      const seq = this.appendDelta(seatChanges, releaseChanges, nowMs);

      for (const unitId of uniqueUnits) {
        this.ctx.storage.sql.exec(
          "UPDATE units SET status = 'held', hold_id = ?, updated_seq = ? WHERE unit_id = ?",
          input.holdToken,
          seq,
          unitId,
        );
      }

      this.ctx.storage.sql.exec(
        "INSERT INTO active_holds (hold_id, session_id, payload_json, expires_at) VALUES (?, ?, ?, ?)",
        input.holdToken,
        input.sessionId,
        serializedItems,
        expiresAtMs,
      );
      alarmNeedsSync = true;

      return {
        ok: true,
        expiresAt: new Date(expiresAtMs).toISOString(),
        seq,
      };
    });

    if (alarmNeedsSync) {
      await this.syncNextAlarm();
    }
    return result;
  }

  private releaseHoldSync(holdToken: string, nowMs: number): { readonly released: boolean; readonly seq: number } {
    const rows = this.ctx.storage.sql
      .exec<{ payload_json: string }>(
        "SELECT payload_json FROM active_holds WHERE hold_id = ?",
        holdToken,
      )
      .toArray();
    if (rows.length === 0) {
      return { released: false, seq: this.getCurrentSeqSync() };
    }

    const items = JSON.parse(rows[0]!.payload_json) as HoldItemRequest[];
    const releaseChanges: Array<readonly [string, number, string]> = [];
    const seatChanges: Array<readonly [string, "a" | "h" | "s" | "b"]> = [];

    for (const item of items) {
      const updated = this.ctx.storage.sql
        .exec<{ capacity: number; sold_count: number; held_count: number }>(
          `UPDATE releases
           SET held_count = MAX(0, held_count - ?)
           WHERE release_id = ?
           RETURNING capacity, sold_count, held_count`,
          item.qty,
          item.releaseId,
        )
        .toArray();
      if (updated.length > 0) {
        const u = updated[0]!;
        const remaining = Number(u.capacity) - Number(u.sold_count) - Number(u.held_count);
        releaseChanges.push([item.releaseId, remaining, remaining === 0 ? "sold_out" : "active"]);
      }
      if (item.unitIds) {
        for (const unitId of item.unitIds) {
          seatChanges.push([unitId, "a"]);
        }
      }
    }

    const seq = this.appendDelta(seatChanges, releaseChanges, nowMs);

    this.ctx.storage.sql.exec(
      "UPDATE units SET status = 'available', hold_id = NULL, updated_seq = ? WHERE hold_id = ? AND status = 'held'",
      seq,
      holdToken,
    );
    this.ctx.storage.sql.exec("DELETE FROM active_holds WHERE hold_id = ?", holdToken);

    return { released: true, seq };
  }

  async releaseHold(holdToken: string): Promise<{ readonly released: boolean; readonly seq: number }> {
    const out = this.ctx.storage.transactionSync(() => this.releaseHoldSync(holdToken, Date.now()));
    if (out.released) {
      await this.syncNextAlarm();
    }
    return out;
  }

  /**
   * Extiende atómicamente el TTL de un hold activo (ej. ventana SPEI de 24h) en SQLite síncrono.
   * Valida que el hold siga activo, no esté expirado ni finalizado, acota `newTtlSeconds` a [60..86400]
   * y reprograma la DO Alarm sin introducir `await` dentro de `transactionSync`.
   */
  async extendHold(holdToken: string, newTtlSeconds: number): Promise<ExtendHoldResult> {
    if (
      typeof holdToken !== "string" ||
      holdToken.length === 0 ||
      holdToken.length > MAX_HOLD_ID_LEN ||
      typeof newTtlSeconds !== "number" ||
      !Number.isFinite(newTtlSeconds) ||
      newTtlSeconds <= 0
    ) {
      return { extended: false, reason: "INVALID_EXTEND_REQUEST" };
    }

    const clampedTtlSeconds = Math.max(
      MIN_EXTEND_HOLD_TTL_SECONDS,
      Math.min(MAX_EXTEND_HOLD_TTL_SECONDS, Math.trunc(newTtlSeconds)),
    );
    const nowMs = Date.now();
    const candidateExpiresAtMs = nowMs + clampedTtlSeconds * 1_000;
    let alarmNeedsSync = false;

    const result = this.ctx.storage.transactionSync<ExtendHoldResult>(() => {
      const finalizedRows = this.ctx.storage.sql
        .exec<{ order_id: string }>(
          "SELECT order_id FROM finalized_holds WHERE hold_id = ?",
          holdToken,
        )
        .toArray();
      if (finalizedRows.length > 0) {
        return { extended: false, reason: "HOLD_ALREADY_FINALIZED" };
      }

      const activeRows = this.ctx.storage.sql
        .exec<{ expires_at: number }>(
          "SELECT expires_at FROM active_holds WHERE hold_id = ?",
          holdToken,
        )
        .toArray();
      if (activeRows.length === 0) {
        return { extended: false, reason: "HOLD_NOT_FOUND" };
      }

      const currentExpiresAtMs = Number(activeRows[0]!.expires_at);
      if (currentExpiresAtMs <= nowMs) {
        this.releaseHoldSync(holdToken, nowMs);
        alarmNeedsSync = true;
        return { extended: false, reason: "HOLD_EXPIRED" };
      }

      const nextExpiresAtMs = Math.max(currentExpiresAtMs, candidateExpiresAtMs);
      this.ctx.storage.sql.exec(
        "UPDATE active_holds SET expires_at = ? WHERE hold_id = ?",
        nextExpiresAtMs,
        holdToken,
      );
      alarmNeedsSync = true;
      return { extended: true, expiresAtMs: nextExpiresAtMs };
    });

    if (alarmNeedsSync) {
      await this.syncNextAlarm();
    }
    return result;
  }

  /**
   * Promueve un hold activo a vendido (`held_count -> sold_count`, `units -> 'sold'`).
   * 100 % idempotente ante reintentos para el mismo `(holdToken, orderId)`.
   */
  async markHoldSold(
    holdToken: string,
    orderId: string,
  ): Promise<{ readonly finalized: boolean; readonly seq: number }> {
    if (!holdToken || !orderId) {
      return { finalized: false, seq: this.getCurrentSeqSync() };
    }
    const nowMs = Date.now();
    let shouldSyncAlarm = false;
    const out = this.ctx.storage.transactionSync(() => {
      const alreadyFinalized = this.ctx.storage.sql
        .exec<{ order_id: string; finalized_seq: number }>(
          "SELECT order_id, finalized_seq FROM finalized_holds WHERE hold_id = ?",
          holdToken,
        )
        .toArray();
      if (alreadyFinalized.length > 0) {
        const hit = alreadyFinalized[0]!;
        if (hit.order_id === orderId) {
          return { finalized: true, seq: Number(hit.finalized_seq) };
        }
        return { finalized: false, seq: this.getCurrentSeqSync() };
      }

      const rows = this.ctx.storage.sql
        .exec<{ payload_json: string }>(
          "SELECT payload_json FROM active_holds WHERE hold_id = ?",
          holdToken,
        )
        .toArray();
      if (rows.length === 0) {
        return { finalized: false, seq: this.getCurrentSeqSync() };
      }
      const items = JSON.parse(rows[0]!.payload_json) as HoldItemRequest[];
      const seatChanges: Array<readonly [string, "a" | "h" | "s" | "b"]> = [];
      const releaseChanges: Array<readonly [string, number, string]> = [];

      for (const item of items) {
        const updated = this.ctx.storage.sql
          .exec<{ capacity: number; sold_count: number; held_count: number }>(
            `UPDATE releases
             SET held_count = held_count - ?, sold_count = sold_count + ?
             WHERE release_id = ?
             RETURNING capacity, sold_count, held_count`,
            item.qty,
            item.qty,
            item.releaseId,
          )
          .one();
        const remaining =
          Number(updated.capacity) - Number(updated.sold_count) - Number(updated.held_count);
        releaseChanges.push([item.releaseId, remaining, remaining === 0 ? "sold_out" : "active"]);
        if (item.unitIds) {
          for (const unitId of item.unitIds) {
            seatChanges.push([unitId, "s"]);
          }
        }
      }

      const seq = this.appendDelta(seatChanges, releaseChanges, nowMs);
      this.ctx.storage.sql.exec(
        "UPDATE units SET status = 'sold', hold_id = NULL, updated_seq = ? WHERE hold_id = ? AND status = 'held'",
        seq,
        holdToken,
      );
      this.ctx.storage.sql.exec("DELETE FROM active_holds WHERE hold_id = ?", holdToken);
      this.ctx.storage.sql.exec(
        "INSERT INTO finalized_holds (hold_id, order_id, finalized_seq, finalized_at) VALUES (?, ?, ?, ?)",
        holdToken,
        orderId,
        seq,
        nowMs,
      );
      shouldSyncAlarm = true;
      return { finalized: true, seq };
    });

    if (shouldSyncAlarm) {
      await this.syncNextAlarm();
    }
    return out;
  }

  /**
   * Restaura atómicamente unidades vendidas (ej. anulación/reembolso de Taquilla Presencial)
   * dentro de una única transacción síncrona SQLite (`NEW-HIGH-2`).
   */
  async restoreSoldUnits(
    items: readonly { readonly releaseId: string; readonly qty: number }[],
  ): Promise<{ readonly restored: boolean; readonly seq: number }> {
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_HOLD_ITEMS) {
      return { restored: false, seq: this.getCurrentSeqSync() };
    }
    const nowMs = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const releaseChanges: Array<readonly [string, number, string]> = [];
      let changed = false;
      for (const item of items) {
        if (
          typeof item.releaseId !== "string" ||
          item.releaseId.length === 0 ||
          !Number.isSafeInteger(item.qty) ||
          item.qty < 1 ||
          item.qty > 50
        ) {
          continue;
        }
        const updated = this.ctx.storage.sql
          .exec<{ capacity: number; sold_count: number; held_count: number }>(
            `UPDATE releases
             SET sold_count = MAX(0, sold_count - ?)
             WHERE release_id = ?
             RETURNING capacity, sold_count, held_count`,
            item.qty,
            item.releaseId,
          )
          .toArray();
        if (updated.length > 0) {
          const u = updated[0]!;
          const remaining = Number(u.capacity) - Number(u.sold_count) - Number(u.held_count);
          releaseChanges.push([item.releaseId, remaining, remaining === 0 ? "sold_out" : "active"]);
          changed = true;
        }
      }
      if (!changed) {
        return { restored: false, seq: this.getCurrentSeqSync() };
      }
      const seq = this.appendDelta([], releaseChanges, nowMs);
      return { restored: true, seq };
    });
  }

  /**
   * DO Alarm: libera en lote todos los holds expirados sin usar Workflows (ADR-004).
   */
  override async alarm(): Promise<void> {
    const nowMs = Date.now();
    this.ctx.storage.transactionSync(() => {
      const expired = this.ctx.storage.sql
        .exec<{ hold_id: string }>(
          "SELECT hold_id FROM active_holds WHERE expires_at <= ? ORDER BY expires_at ASC",
          nowMs,
        )
        .toArray();
      for (const row of expired) {
        this.releaseHoldSync(String(row.hold_id), nowMs);
      }
    });
    await this.syncNextAlarm();
  }

  async getSnapshot(): Promise<EventInventorySnapshot> {
    return this.ctx.storage.transactionSync(() => {
      const releases = this.ctx.storage.sql
        .exec<SqlRow>(
          "SELECT release_id, capacity, sold_count, held_count FROM releases ORDER BY release_id ASC",
        )
        .toArray()
        .map((r) => {
          const capacity = Number(r.capacity);
          const soldCount = Number(r.sold_count);
          const heldCount = Number(r.held_count);
          return {
            releaseId: String(r.release_id),
            capacity,
            soldCount,
            heldCount,
            remaining: capacity - soldCount - heldCount,
          };
        });

      const units = this.ctx.storage.sql
        .exec<SqlRow>("SELECT unit_id, section_code, status, hold_id FROM units ORDER BY unit_id ASC")
        .toArray()
        .map((u) => ({
          unitId: String(u.unit_id),
          sectionCode: String(u.section_code),
          status: String(u.status),
          holdId: u.hold_id === null ? null : String(u.hold_id),
        }));

      const holdsRow = this.ctx.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM active_holds")
        .one();

      return {
        seq: this.getCurrentSeqSync(),
        activeHoldsCount: Number(holdsRow.cnt),
        releases,
        units,
      };
    });
  }

  async getDeltasSince(sinceSeq: number): Promise<{
    readonly seq: number;
    readonly fullSnapshotRequired: boolean;
    readonly deltas: readonly DeltaLogEntry[];
    readonly units: ReadonlyArray<{ readonly id: string; readonly status: "a" | "h" | "s" | "b" }>;
  }> {
    return this.ctx.storage.transactionSync(() => {
      const bounds = this.ctx.storage.sql
        .exec<{ min_seq: number | null; max_seq: number | null }>(
          "SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM delta_log",
        )
        .one();
      const currentSeq = bounds.max_seq === null ? 0 : Number(bounds.max_seq);
      const minSeq = bounds.min_seq === null ? null : Number(bounds.min_seq);

      const validSince = Number.isSafeInteger(sinceSeq) && sinceSeq >= 0;
      const hasPrunedGap =
        validSince &&
        minSeq !== null &&
        ((sinceSeq > 0 && sinceSeq < minSeq - 1) || (sinceSeq === 0 && minSeq > 1));

      const rows =
        validSince && !hasPrunedGap
          ? this.ctx.storage.sql
              .exec<{ seq: number; delta_json: string; created_at: number }>(
                "SELECT seq, delta_json, created_at FROM delta_log WHERE seq > ? ORDER BY seq ASC LIMIT 500",
                sinceSeq,
              )
              .toArray()
          : [];

      const fullSnapshotRequired = !validSince || hasPrunedGap || rows.length >= 500;
      const units = fullSnapshotRequired
        ? this.ctx.storage.sql
            .exec<{ unit_id: string; status: string }>("SELECT unit_id, status FROM units")
            .toArray()
            .map((u) => ({
              id: String(u.unit_id),
              status: UNIT_STATUS_SHORT[String(u.status)] ?? "a",
            }))
        : [];

      return {
        seq: currentSeq,
        fullSnapshotRequired,
        deltas: fullSnapshotRequired
          ? []
          : rows.map((r) => ({
              seq: Number(r.seq),
              delta: JSON.parse(String(r.delta_json)) as DeltaLogEntry["delta"],
              createdAt: Number(r.created_at),
            })),
        units,
      };
    });
  }
}
