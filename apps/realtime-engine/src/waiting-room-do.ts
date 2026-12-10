/**
 * AUD2-07 (🔴 Tier Rojo) — `WaitingRoomDO` (SQLite Durable Object).
 *
 * Persiste durably el estado de la Fila Virtual Distribuida por evento (`waiting-room:${eventId}`):
 * - Configuración del drop (`room_config`)
 * - Participantes en fila, shard asignado, fase pre-drop/FIFO y rangos (`queue_participants`)
 * - Tabla anti-replay single-use de `QueuePassToken` (`consumed_queue_passes`)
 *
 * Invariantes Cloudflare DO (ADR-004 / ADR-011):
 * - Cero conexiones Postgres/Hyperdrive directas.
 * - `blockConcurrencyWhile` exclusivamente en el constructor para DDL SQLite.
 * - Cero `await` dentro de `this.ctx.storage.transactionSync(...)`.
 * - Cero `Math.random()`: Fair Lottery CSPRNG síncrona (`fairLotteryShuffle`).
 * - Entrega de pases `queue_pass` exclusivamente vía unicast `FanOutShardDO.sendToClient`.
 */

import { DurableObject } from "cloudflare:workers";
import { isValidUuid, type RealtimeServerFrame } from "@eventos/ticketing-domain";
import {
  MAX_WAITING_ROOM_ENTRIES,
  QUEUE_PASS_TTL_SECONDS,
  WAITING_ROOM_SHARD_COUNT,
  fairLotteryShuffle,
  getWaitingRoomShardName,
  isValidWaitingRoomSessionId,
  issueQueuePassToken,
  resolveWaitingRoomShard,
  validateQueuePassSecret,
  verifyQueuePassToken,
  type AdmitWaitingRoomBatchRpcInput,
  type AdmitWaitingRoomBatchRpcResult,
  type AdmittedSessionRecord,
  type JoinWaitingRoomRpcInput,
  type VerifyQueuePassResult,
  type VerifyQueuePassRpcInput,
  type WaitingRoomConfig,
  type WaitingRoomEntry,
  type WaitingRoomJoinOutcome,
  type WaitingRoomMetrics,
} from "./waiting-room";

const MAX_SHARD_COUNT = 1_024;
const DEFAULT_ADMISSION_RATE_PER_SEC = 50;

interface RoomConfigRow {
  readonly eventId: string;
  readonly dropOpenAtMs: number;
  readonly totalCapacity: number;
  readonly shardCount: number;
  readonly maxQueueEntries: number;
  readonly estimatedAdmissionRatePerSec: number;
  readonly lotteryExecuted: boolean;
  readonly preDropTotal: number;
  readonly postDropTotal: number;
  readonly nextRank: number;
  readonly admittedCount: number;
}

type ParticipantRow = {
  readonly session_id: string;
  readonly shard: number;
  readonly phase: string;
  readonly joined_at_ms: number;
  readonly rank: number | null;
  readonly status: string;
  readonly admitted_at_ms: number | null;
  readonly pass_expires_at: string | null;
};

export interface WaitingRoomStatusSnapshot {
  readonly initialized: boolean;
  readonly metrics: WaitingRoomMetrics | null;
  readonly entry: WaitingRoomEntry | null;
  readonly queueState: Extract<RealtimeServerFrame, { readonly t: "queue_state" }> | null;
}

export interface WaitingRoomDoJoinInput extends JoinWaitingRoomRpcInput {
  readonly resolvedShard?: number | undefined;
}

function toWaitingRoomEntry(row: ParticipantRow): WaitingRoomEntry {
  return {
    sessionId: row.session_id,
    shard: Number(row.shard),
    phase: row.phase === "pre_drop" ? "pre_drop" : "post_drop_fifo",
    joinedAtMs: Number(row.joined_at_ms),
    rank: row.rank === null ? null : Number(row.rank),
    status: row.status === "admitted" ? "admitted" : "waiting",
    admittedAtMs: row.admitted_at_ms === null ? null : Number(row.admitted_at_ms),
    passExpiresAt: row.pass_expires_at === null ? null : String(row.pass_expires_at),
  };
}

export class WaitingRoomDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS room_config (
          singleton_id             INTEGER PRIMARY KEY CHECK (singleton_id = 1),
          event_id                 TEXT NOT NULL,
          drop_open_at_ms          INTEGER NOT NULL CHECK (drop_open_at_ms >= 0),
          total_capacity           INTEGER NOT NULL CHECK (total_capacity >= 0),
          shard_count              INTEGER NOT NULL CHECK (shard_count >= 1),
          max_queue_entries        INTEGER NOT NULL CHECK (max_queue_entries >= 1),
          estimated_admission_rate REAL NOT NULL CHECK (estimated_admission_rate > 0),
          lottery_executed         INTEGER NOT NULL DEFAULT 0 CHECK (lottery_executed IN (0, 1)),
          pre_drop_total           INTEGER NOT NULL DEFAULT 0 CHECK (pre_drop_total >= 0),
          post_drop_total          INTEGER NOT NULL DEFAULT 0 CHECK (post_drop_total >= 0),
          next_rank                INTEGER NOT NULL DEFAULT 1 CHECK (next_rank >= 1),
          admitted_count           INTEGER NOT NULL DEFAULT 0 CHECK (admitted_count >= 0)
        );

        CREATE TABLE IF NOT EXISTS queue_participants (
          session_id      TEXT PRIMARY KEY,
          shard           INTEGER NOT NULL,
          phase           TEXT NOT NULL CHECK (phase IN ('pre_drop', 'post_drop_fifo')),
          joined_at_ms    INTEGER NOT NULL,
          rank            INTEGER,
          status          TEXT NOT NULL CHECK (status IN ('waiting', 'admitted')),
          admitted_at_ms  INTEGER,
          pass_expires_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_queue_participants_waiting_rank
          ON queue_participants(status, rank ASC);
        CREATE INDEX IF NOT EXISTS idx_queue_participants_predrop
          ON queue_participants(phase, rank);

        CREATE TABLE IF NOT EXISTS consumed_queue_passes (
          jti            TEXT PRIMARY KEY,
          consumed_at_ms INTEGER NOT NULL,
          expires_at_ms  INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_consumed_queue_passes_exp
          ON consumed_queue_passes(expires_at_ms ASC);
      `);
    });
  }

  private readConfigSync(): RoomConfigRow | null {
    const rows = this.ctx.storage.sql
      .exec<{
        event_id: string;
        drop_open_at_ms: number;
        total_capacity: number;
        shard_count: number;
        max_queue_entries: number;
        estimated_admission_rate: number;
        lottery_executed: number;
        pre_drop_total: number;
        post_drop_total: number;
        next_rank: number;
        admitted_count: number;
      }>(
        `SELECT event_id, drop_open_at_ms, total_capacity, shard_count, max_queue_entries,
                estimated_admission_rate, lottery_executed, pre_drop_total, post_drop_total,
                next_rank, admitted_count
         FROM room_config
         WHERE singleton_id = 1`,
      )
      .toArray();
    if (rows.length === 0) return null;
    const row = rows[0]!;
    return {
      eventId: row.event_id,
      dropOpenAtMs: Number(row.drop_open_at_ms),
      totalCapacity: Number(row.total_capacity),
      shardCount: Number(row.shard_count),
      maxQueueEntries: Number(row.max_queue_entries),
      estimatedAdmissionRatePerSec: Number(row.estimated_admission_rate),
      lotteryExecuted: Number(row.lottery_executed) !== 0,
      preDropTotal: Number(row.pre_drop_total),
      postDropTotal: Number(row.post_drop_total),
      nextRank: Number(row.next_rank),
      admittedCount: Number(row.admitted_count),
    };
  }

  private countParticipantsSync(): number {
    const row = this.ctx.storage.sql
      .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM queue_participants")
      .one();
    return Number(row.cnt);
  }

  private countWaitingSync(): number {
    const row = this.ctx.storage.sql
      .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM queue_participants WHERE status = 'waiting'")
      .one();
    return Number(row.cnt);
  }

  private buildQueueStateSync(
    config: RoomConfigRow,
    entry: WaitingRoomEntry,
    nowMs: number,
  ): Extract<RealtimeServerFrame, { readonly t: "queue_state" }> {
    const dropLive = nowMs >= config.dropOpenAtMs;
    if (entry.status === "admitted") {
      return {
        t: "queue_state",
        position: 0,
        aheadEstimate: 0,
        etaSeconds: 0,
        dropLive: true,
      };
    }

    if (!config.lotteryExecuted || entry.rank === null) {
      const secondsUntilDrop = Math.max(0, Math.ceil((config.dropOpenAtMs - nowMs) / 1_000));
      const preDropCountRow = this.ctx.storage.sql
        .exec<{ cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM queue_participants WHERE phase = 'pre_drop' AND rank IS NULL",
        )
        .one();
      return {
        t: "queue_state",
        position: 0,
        aheadEstimate: Math.max(0, Number(preDropCountRow.cnt) - 1),
        etaSeconds: secondsUntilDrop,
        dropLive,
      };
    }

    const position = Math.max(1, entry.rank - config.admittedCount);
    const aheadEstimate = Math.max(0, position - 1);
    const etaSeconds = Math.ceil(aheadEstimate / config.estimatedAdmissionRatePerSec);
    return {
      t: "queue_state",
      position,
      aheadEstimate,
      etaSeconds,
      dropLive: true,
    };
  }

  private buildMetricsSync(config: RoomConfigRow): WaitingRoomMetrics {
    const totalEnqueued = this.countParticipantsSync();
    const waitingCount = this.countWaitingSync();
    return {
      eventId: config.eventId,
      shardCount: config.shardCount,
      totalCapacity: config.totalCapacity,
      totalEnqueued,
      preDropCount: config.preDropTotal,
      postDropCount: config.postDropTotal,
      admittedCount: config.admittedCount,
      waitingCount,
      remainingCapacity: Math.max(0, config.totalCapacity - config.admittedCount),
      lotteryExecuted: config.lotteryExecuted,
    };
  }

  private ensureConfigSync(config: WaitingRoomConfig): RoomConfigRow {
    if (typeof config.eventId !== "string" || !isValidUuid(config.eventId)) {
      throw new RangeError("eventId UUID inválido para WaitingRoomDO.");
    }
    if (!Number.isSafeInteger(config.dropOpenAtMs) || config.dropOpenAtMs < 0) {
      throw new RangeError(`dropOpenAtMs inválido: ${config.dropOpenAtMs}`);
    }
    if (!Number.isSafeInteger(config.totalCapacity) || config.totalCapacity < 0) {
      throw new RangeError(`totalCapacity inválido: ${config.totalCapacity}`);
    }
    const shardCount = config.shardCount ?? WAITING_ROOM_SHARD_COUNT;
    if (!Number.isSafeInteger(shardCount) || shardCount < 1 || shardCount > MAX_SHARD_COUNT) {
      throw new RangeError(`shardCount fuera de rango: ${shardCount}`);
    }
    const maxQueueEntries = config.maxQueueEntries ?? MAX_WAITING_ROOM_ENTRIES;
    if (!Number.isSafeInteger(maxQueueEntries) || maxQueueEntries < 1) {
      throw new RangeError(`maxQueueEntries inválido: ${maxQueueEntries}`);
    }
    const rate = config.estimatedAdmissionRatePerSec ?? DEFAULT_ADMISSION_RATE_PER_SEC;
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new RangeError(`estimatedAdmissionRatePerSec inválido: ${rate}`);
    }

    const existing = this.readConfigSync();
    if (existing) {
      if (existing.eventId !== config.eventId) {
        throw new RangeError("WaitingRoomDO ya está vinculado a otro eventId.");
      }
      return existing;
    }

    this.ctx.storage.sql.exec(
      `INSERT INTO room_config (
         singleton_id, event_id, drop_open_at_ms, total_capacity, shard_count,
         max_queue_entries, estimated_admission_rate, lottery_executed,
         pre_drop_total, post_drop_total, next_rank, admitted_count
       )
       VALUES (1, ?, ?, ?, ?, ?, ?, 0, 0, 0, 1, 0)`,
      config.eventId,
      config.dropOpenAtMs,
      config.totalCapacity,
      shardCount,
      maxQueueEntries,
      rate,
    );
    return this.readConfigSync()!;
  }

  private ensureLotteryFinalizedSync(config: RoomConfigRow, nowMs: number): RoomConfigRow {
    if (config.lotteryExecuted || nowMs < config.dropOpenAtMs) {
      return config;
    }
    const pendingRows = this.ctx.storage.sql
      .exec<{ session_id: string }>(
        `SELECT session_id
         FROM queue_participants
         WHERE phase = 'pre_drop' AND rank IS NULL
         ORDER BY joined_at_ms ASC, session_id ASC`,
      )
      .toArray();

    const shuffledIds = fairLotteryShuffle(pendingRows.map((r) => r.session_id));
    let nextRank = config.nextRank;
    for (const sessionId of shuffledIds) {
      this.ctx.storage.sql.exec(
        "UPDATE queue_participants SET rank = ? WHERE session_id = ?",
        nextRank,
        sessionId,
      );
      nextRank += 1;
    }

    this.ctx.storage.sql.exec(
      "UPDATE room_config SET lottery_executed = 1, next_rank = ? WHERE singleton_id = 1",
      nextRank,
    );
    return {
      ...config,
      lotteryExecuted: true,
      nextRank,
    };
  }

  /**
   * Configura idempotentemente el drop para este evento en SQLite local.
   */
  async configure(config: WaitingRoomConfig): Promise<WaitingRoomMetrics> {
    return this.ctx.storage.transactionSync(() => {
      const resolved = this.ensureConfigSync(config);
      return this.buildMetricsSync(resolved);
    });
  }

  /**
   * Registra una sesión en la fila virtual de forma idempotente y durable en SQLite.
   */
  async join(input: WaitingRoomDoJoinInput): Promise<WaitingRoomJoinOutcome> {
    if (!isValidWaitingRoomSessionId(input.sessionId)) {
      return { ok: false, code: "INVALID_SESSION_ID" };
    }
    const nowMs = input.nowMs ?? Date.now();
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
      throw new RangeError(`nowMs inválido en join: ${nowMs}`);
    }

    return this.ctx.storage.transactionSync<WaitingRoomJoinOutcome>(() => {
      let config = this.ensureConfigSync({
        eventId: input.eventId,
        dropOpenAtMs: input.dropOpenAtMs,
        totalCapacity: input.totalCapacity,
        shardCount: input.shardCount ?? WAITING_ROOM_SHARD_COUNT,
      });

      if (nowMs >= config.dropOpenAtMs) {
        config = this.ensureLotteryFinalizedSync(config, nowMs);
      }

      const existingRows = this.ctx.storage.sql
        .exec<ParticipantRow>(
          `SELECT session_id, shard, phase, joined_at_ms, rank, status, admitted_at_ms, pass_expires_at
           FROM queue_participants
           WHERE session_id = ?`,
          input.sessionId,
        )
        .toArray();
      if (existingRows.length > 0) {
        const entry = toWaitingRoomEntry(existingRows[0]!);
        return {
          ok: true,
          duplicate: true,
          eventId: config.eventId,
          sessionId: entry.sessionId,
          shard: entry.shard,
          phase: entry.phase,
          status: entry.status,
          rank: entry.rank,
          queueState: this.buildQueueStateSync(config, entry, nowMs),
        };
      }

      const currentCount = this.countParticipantsSync();
      if (currentCount >= config.maxQueueEntries) {
        return { ok: false, code: "WAITING_ROOM_FULL" };
      }

      const shard =
        input.resolvedShard !== undefined &&
        Number.isSafeInteger(input.resolvedShard) &&
        input.resolvedShard >= 0 &&
        input.resolvedShard < config.shardCount
          ? input.resolvedShard
          : resolveWaitingRoomShard(config.eventId, input.sessionId, config.shardCount);

      const isPreDrop = !config.lotteryExecuted && nowMs < config.dropOpenAtMs;
      const phase = isPreDrop ? "pre_drop" : "post_drop_fifo";
      const assignedRank = isPreDrop ? null : config.nextRank;

      this.ctx.storage.sql.exec(
        `INSERT INTO queue_participants (
           session_id, shard, phase, joined_at_ms, rank, status, admitted_at_ms, pass_expires_at
         )
         VALUES (?, ?, ?, ?, ?, 'waiting', NULL, NULL)`,
        input.sessionId,
        shard,
        phase,
        nowMs,
        assignedRank,
      );

      if (isPreDrop) {
        this.ctx.storage.sql.exec(
          "UPDATE room_config SET pre_drop_total = pre_drop_total + 1 WHERE singleton_id = 1",
        );
        config = { ...config, preDropTotal: config.preDropTotal + 1 };
      } else {
        this.ctx.storage.sql.exec(
          "UPDATE room_config SET post_drop_total = post_drop_total + 1, next_rank = next_rank + 1 WHERE singleton_id = 1",
        );
        config = {
          ...config,
          postDropTotal: config.postDropTotal + 1,
          nextRank: config.nextRank + 1,
        };
      }

      const entry: WaitingRoomEntry = {
        sessionId: input.sessionId,
        shard,
        phase,
        joinedAtMs: nowMs,
        rank: assignedRank,
        status: "waiting",
        admittedAtMs: null,
        passExpiresAt: null,
      };

      return {
        ok: true,
        duplicate: false,
        eventId: config.eventId,
        sessionId: entry.sessionId,
        shard: entry.shard,
        phase: entry.phase,
        status: entry.status,
        rank: entry.rank,
        queueState: this.buildQueueStateSync(config, entry, nowMs),
      };
    });
  }

  /**
   * Admite el siguiente lote exacto con reserva atómica síncrona en SQLite (CERO oversell)
   * y entrega unicast `queue_pass` HMAC-SHA256 vía `env.FANOUT_SHARD.getByName(...).sendToClient`.
   */
  async admitNextBatch(
    input: AdmitWaitingRoomBatchRpcInput,
  ): Promise<AdmitWaitingRoomBatchRpcResult> {
    const nowMs = input.nowMs ?? Date.now();
    if (
      !Number.isSafeInteger(input.maxAdmit) ||
      input.maxAdmit < 0 ||
      !Number.isSafeInteger(nowMs) ||
      nowMs < 0
    ) {
      return { ok: false, code: "INVALID_BATCH_REQUEST", reason: "invalid_max_admit_or_clock" };
    }
    if (
      input.availableCapacity !== undefined &&
      (!Number.isSafeInteger(input.availableCapacity) || input.availableCapacity < 0)
    ) {
      return { ok: false, code: "INVALID_BATCH_REQUEST", reason: "invalid_available_capacity" };
    }

    const secretCheck = validateQueuePassSecret(input.secret, input.environment);
    if (!secretCheck.ok) {
      return { ok: false, code: "SECRET_MISCONFIGURED", reason: secretCheck.reason };
    }

    const expectedExpIso = new Date(
      (Math.floor(nowMs / 1_000) + QUEUE_PASS_TTL_SECONDS) * 1_000,
    ).toISOString();

    type ReserveOutcome =
      | {
          readonly kind: "error";
          readonly result: Extract<AdmitWaitingRoomBatchRpcResult, { readonly ok: false }>;
        }
      | {
          readonly kind: "reserved";
          readonly eventId: string;
          readonly entries: ReadonlyArray<{
            readonly sessionId: string;
            readonly shard: number;
            readonly rank: number;
          }>;
          readonly admittedCountTotal: number;
          readonly waitingCountRemaining: number;
          readonly remainingCapacity: number;
        };

    // Sección crítica 100% síncrona en SQLite (cero `await`): cierra lotería y reserva cupos exactos
    const reserved = this.ctx.storage.transactionSync<ReserveOutcome>(() => {
      let config = this.readConfigSync();
      if (!config) {
        return {
          kind: "error",
          result: {
            ok: false,
            code: "EVENT_NOT_INITIALIZED",
            reason: "waiting_room_not_initialized",
          },
        };
      }
      if (config.eventId !== input.eventId) {
        return {
          kind: "error",
          result: {
            ok: false,
            code: "EVENT_NOT_INITIALIZED",
            reason: "waiting_room_event_mismatch",
          },
        };
      }
      if (nowMs < config.dropOpenAtMs) {
        return {
          kind: "error",
          result: {
            ok: false,
            code: "DROP_NOT_OPEN",
            reason: "drop_window_not_open",
          },
        };
      }

      config = this.ensureLotteryFinalizedSync(config, nowMs);

      const remainingGlobal = Math.max(0, config.totalCapacity - config.admittedCount);
      const boundedAvailable =
        input.availableCapacity !== undefined
          ? Math.min(remainingGlobal, input.availableCapacity)
          : remainingGlobal;
      const limit = Math.min(input.maxAdmit, boundedAvailable);

      if (limit === 0) {
        return {
          kind: "reserved",
          eventId: config.eventId,
          entries: [],
          admittedCountTotal: config.admittedCount,
          waitingCountRemaining: this.countWaitingSync(),
          remainingCapacity: remainingGlobal,
        };
      }

      const selectedRows = this.ctx.storage.sql
        .exec<{ session_id: string; shard: number; rank: number }>(
          `SELECT session_id, shard, rank
           FROM queue_participants
           WHERE status = 'waiting' AND rank IS NOT NULL
           ORDER BY rank ASC
           LIMIT ?`,
          limit,
        )
        .toArray();

      const entries: Array<{ readonly sessionId: string; readonly shard: number; readonly rank: number }> = [];
      for (const row of selectedRows) {
        this.ctx.storage.sql.exec(
          `UPDATE queue_participants
           SET status = 'admitted', admitted_at_ms = ?, pass_expires_at = ?
           WHERE session_id = ?`,
          nowMs,
          expectedExpIso,
          row.session_id,
        );
        entries.push({
          sessionId: row.session_id,
          shard: Number(row.shard),
          rank: Number(row.rank),
        });
      }

      const newAdmittedCount = config.admittedCount + entries.length;
      if (entries.length > 0) {
        this.ctx.storage.sql.exec(
          "UPDATE room_config SET admitted_count = ? WHERE singleton_id = 1",
          newAdmittedCount,
        );
      }

      return {
        kind: "reserved",
        eventId: config.eventId,
        entries,
        admittedCountTotal: newAdmittedCount,
        waitingCountRemaining: this.countWaitingSync(),
        remainingCapacity: Math.max(0, config.totalCapacity - newAdmittedCount),
      };
    });

    if (reserved.kind === "error") {
      return reserved.result;
    }

    // Fase async fuera de transactionSync: firmar QueuePassToken HMAC + envío unicast a FanOutShardDO
    const admitted: AdmittedSessionRecord[] = [];
    for (const entry of reserved.entries) {
      const issued = await issueQueuePassToken({
        eventId: reserved.eventId,
        sessionId: entry.sessionId,
        rank: entry.rank,
        secret: input.secret,
        environment: input.environment,
        nowMs,
      });

      let deliveredSockets = 0;
      try {
        const shardStub = this.env.FANOUT_SHARD.getByName(
          getWaitingRoomShardName(reserved.eventId, entry.shard),
        );
        const delivery = await shardStub.sendToClient(entry.sessionId, {
          t: "queue_pass",
          token: issued.token,
          expiresAt: issued.expiresAt,
        });
        deliveredSockets = delivery.delivered;
      } catch {
        // Falla aislada de socket/shard no aborta la emisión del resto del lote
      }

      admitted.push({
        sessionId: entry.sessionId,
        shard: entry.shard,
        rank: entry.rank,
        token: issued.token,
        jti: issued.payload.jti,
        expiresAt: issued.expiresAt,
        deliveredSockets,
      });
    }

    return {
      ok: true,
      admitted,
      admittedCountTotal: reserved.admittedCountTotal,
      waitingCountRemaining: reserved.waitingCountRemaining,
      remainingCapacity: reserved.remainingCapacity,
    };
  }

  /**
   * Verifica criptográficamente un `QueuePassToken` y consume su `jti` de forma durable y atómica
   * en SQLite (`consumed_queue_passes`), resistiendo reinicios, evictions y llamadas concurrentes.
   */
  async verifyQueuePass(input: VerifyQueuePassRpcInput): Promise<VerifyQueuePassResult> {
    const verified = await verifyQueuePassToken({
      token: input.token,
      expectedEventId: input.expectedEventId,
      expectedSessionId: input.expectedSessionId,
      secret: input.secret,
      environment: input.environment,
      nowMs: input.nowMs,
      replayStore: undefined,
    });

    if (!verified.ok || input.singleUse === false) {
      return verified;
    }

    const nowMs = input.nowMs ?? Date.now();
    const expiresAtMs = Math.max(nowMs + 1_000, verified.payload.exp * 1_000 + 1_000);

    const consumedFresh = this.ctx.storage.transactionSync<boolean>(() => {
      const existing = this.ctx.storage.sql
        .exec<{ expires_at_ms: number }>(
          "SELECT expires_at_ms FROM consumed_queue_passes WHERE jti = ?",
          verified.payload.jti,
        )
        .toArray();
      if (existing.length > 0 && Number(existing[0]!.expires_at_ms) > nowMs) {
        return false;
      }

      // Purgar registros anti-replay vencidos para mantener la tabla SQLite acotada
      this.ctx.storage.sql.exec(
        "DELETE FROM consumed_queue_passes WHERE expires_at_ms <= ?",
        nowMs,
      );

      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO consumed_queue_passes (jti, consumed_at_ms, expires_at_ms)
         VALUES (?, ?, ?)`,
        verified.payload.jti,
        nowMs,
        expiresAtMs,
      );
      return true;
    });

    if (!consumedFresh) {
      return {
        ok: false,
        status: 403,
        code: "QUEUE_PASS_REPLAYED",
        reason: "jti_replayed",
      };
    }

    return verified;
  }

  /**
   * Consulta el estado durable del evento y opcionalmente de una sesión específica.
   */
  async getStatus(sessionId?: string, nowMs = Date.now()): Promise<WaitingRoomStatusSnapshot> {
    return this.ctx.storage.transactionSync<WaitingRoomStatusSnapshot>(() => {
      const config = this.readConfigSync();
      if (!config) {
        return {
          initialized: false,
          metrics: null,
          entry: null,
          queueState: null,
        };
      }

      let entry: WaitingRoomEntry | null = null;
      let queueState: Extract<RealtimeServerFrame, { readonly t: "queue_state" }> | null = null;

      if (sessionId && isValidWaitingRoomSessionId(sessionId)) {
        const rows = this.ctx.storage.sql
          .exec<ParticipantRow>(
            `SELECT session_id, shard, phase, joined_at_ms, rank, status, admitted_at_ms, pass_expires_at
             FROM queue_participants
             WHERE session_id = ?`,
            sessionId,
          )
          .toArray();
        if (rows.length > 0) {
          entry = toWaitingRoomEntry(rows[0]!);
          queueState = this.buildQueueStateSync(config, entry, nowMs);
        }
      }

      return {
        initialized: true,
        metrics: this.buildMetricsSync(config),
        entry,
        queueState,
      };
    });
  }
}
