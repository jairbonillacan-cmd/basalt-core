/**
 * F2-002 (🔴 Tier Rojo) — Motor de Fila Virtual Distribuida (50k/60s sobre 64 `FanOutShardDO`s)
 * + Fair Lottery CSPRNG (rejection sampling sin sesgo módulo) + FIFO post-drop
 * + `QueuePassToken` HMAC-SHA256 (`10m` = `600_000ms` TTL) con verificación en tiempo constante.
 *
 * Invariantes de seguridad y resiliencia (RF-04 / ADR-004 / ADR-010):
 * 1. Cero conexiones Postgres/Hyperdrive directas: 100% estado acotado + `FanOutShardDO` unicast.
 * 2. Cero `Math.random()`: barajado Fisher-Yates 100% sobre `crypto.getRandomValues` sin sesgo módulo.
 * 3. Cero oversell: la reserva de cupo de admisión se ejecuta síncronamente ANTES de cualquier `await`,
 *    resistiendo llamadas concurrentes `Promise.all` contra capacidad fija.
 * 4. Privacidad de pases: los `queue_pass` se entregan exclusivamente vía `sendToClient` en el shard
 *    determinista del usuario (`shard:{eventId}:{0..63}`), NUNCA vía `broadcastFrame`.
 * 5. Fail-closed absoluto: secreto HMAC obligatorio `>= 32` bytes UTF-8 (default `environment="production"`),
 *    verificación HMAC en tiempo constante antes de evaluar payload/anti-replay, y cero secretos/tokens en logs.
 */

import {
  decodeBase64UrlStrict,
  encodeBase64Url,
  generateUuidV7,
  isValidUuid,
  type RealtimeServerFrame,
} from "@eventos/ticketing-domain";

export const WAITING_ROOM_SHARD_COUNT = 64;
export const QUEUE_PASS_TTL_SECONDS = 600;
export const QUEUE_PASS_TTL_MS = QUEUE_PASS_TTL_SECONDS * 1_000;
export const QUEUE_PASS_MIN_SECRET_BYTES = 32;
export const MAX_WAITING_ROOM_ENTRIES = 60_000;
const WS_TICKET_TTL_SECONDS = 300;
const SHARD_ROUTING_MIN_SECRET_BYTES = 32;

const DEV_TEST_FALLBACK_SHARD_ROUTING_SECRET = "eventos-now-dev-test-shard-routing-hmac-key-32b";
const MAX_WS_TICKET_LENGTH = 1_024;

const MAX_SHARD_COUNT = 1_024;
const MAX_QUEUE_PASS_TOKEN_LENGTH = 2_048;
const MAX_CLOCK_SKEW_SECONDS = 5;
const MAX_REPLAY_TTL_MS = QUEUE_PASS_TTL_MS + (MAX_CLOCK_SKEW_SECONDS + 2) * 1_000;
const DEFAULT_MAX_REPLAY_ENTRIES = 60_000;
const DEFAULT_ADMISSION_RATE_PER_SEC = 50;
const SESSION_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const B64URL_SHA256_RE = /^[A-Za-z0-9_-]{43}$/;
const UINT32_RANGE = 0x1_0000_0000;
const CSPRNG_POOL_WORDS = 1_024;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

type WaitingRoomPhase = "pre_drop" | "post_drop_fifo";
type WaitingRoomEntryStatus = "waiting" | "admitted";

export interface WaitingRoomEntry {
  readonly sessionId: string;
  readonly shard: number;
  readonly phase: WaitingRoomPhase;
  readonly joinedAtMs: number;
  readonly rank: number | null;
  readonly status: WaitingRoomEntryStatus;
  readonly admittedAtMs: number | null;
  readonly passExpiresAt: string | null;
}

interface WaitingRoomJoinResult {
  readonly ok: true;
  readonly duplicate: boolean;
  readonly eventId: string;
  readonly sessionId: string;
  readonly shard: number;
  readonly phase: WaitingRoomPhase;
  readonly status: WaitingRoomEntryStatus;
  readonly rank: number | null;
  readonly queueState: Extract<RealtimeServerFrame, { readonly t: "queue_state" }>;
  readonly wsTicket?: string | undefined;
}

interface WaitingRoomJoinFailure {
  readonly ok: false;
  readonly code: "WAITING_ROOM_FULL" | "INVALID_SESSION_ID";
}

export type WaitingRoomJoinOutcome = WaitingRoomJoinResult | WaitingRoomJoinFailure;

export interface QueuePassPayload {
  readonly eventId: string;
  readonly sessionIdHash: string;
  readonly jti: string;
  readonly iat: number;
  readonly exp: number;
  readonly rank: number;
}

export interface IssueQueuePassInput {
  readonly eventId: string;
  readonly sessionId: string;
  readonly rank: number;
  readonly secret: string | undefined;
  readonly environment?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly jti?: string | undefined;
}

export interface IssuedQueuePass {
  readonly token: string;
  readonly payload: QueuePassPayload;
  readonly expiresAt: string;
  readonly expiresAtMs: number;
}

export type QueuePassErrorCode =
  | "QUEUE_PASS_INVALID"
  | "QUEUE_PASS_EXPIRED"
  | "QUEUE_PASS_EVENT_MISMATCH"
  | "QUEUE_PASS_SESSION_MISMATCH"
  | "QUEUE_PASS_REPLAYED";

export type VerifyQueuePassResult =
  | {
      readonly ok: true;
      readonly status: 200;
      readonly payload: QueuePassPayload;
      readonly expiresAt: string;
    }
  | {
      readonly ok: false;
      readonly status: 403;
      readonly code: QueuePassErrorCode;
      readonly reason: string;
    };

interface QueuePassReplayStore {
  consumeIfUnused(jti: string, nowMs: number, ttlMs: number): boolean;
}

export interface VerifyQueuePassInput {
  readonly token: string | null | undefined;
  readonly expectedEventId: string;
  readonly expectedSessionId: string;
  readonly secret: string | undefined;
  readonly environment?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly replayStore?: QueuePassReplayStore | undefined;
}

export interface WaitingRoomShardTransport {
  sendToShardClient(
    eventId: string,
    shard: number,
    clientId: string,
    frame: RealtimeServerFrame,
  ): Promise<{ readonly delivered: number }>;
}

export interface FanOutShardNamespaceLike {
  getByName(name: string): {
    sendToClient(
      clientId: string,
      frame: RealtimeServerFrame,
    ): Promise<{ readonly delivered: number }>;
  };
}

export interface AdmitBatchOptions {
  readonly maxAdmit: number;
  readonly nowMs: number;
  readonly secret: string | undefined;
  readonly environment?: string | undefined;
  readonly availableCapacity?: number | undefined;
  readonly shardTransport?: WaitingRoomShardTransport | undefined;
}

export interface AdmittedSessionRecord {
  readonly sessionId: string;
  readonly shard: number;
  readonly rank: number;
  readonly token: string;
  readonly jti: string;
  readonly expiresAt: string;
  readonly deliveredSockets: number;
}

export type AdmitBatchResult =
  | {
      readonly ok: true;
      readonly admitted: readonly AdmittedSessionRecord[];
      readonly admittedCountTotal: number;
      readonly waitingCountRemaining: number;
      readonly remainingCapacity: number;
    }
  | {
      readonly ok: false;
      readonly code: "DROP_NOT_OPEN" | "INVALID_BATCH_REQUEST" | "SECRET_MISCONFIGURED";
      readonly reason: string;
    };

export interface WaitingRoomConfig {
  readonly eventId: string;
  readonly dropOpenAtMs: number;
  readonly totalCapacity: number;
  readonly shardCount?: number | undefined;
  readonly maxQueueEntries?: number | undefined;
  readonly estimatedAdmissionRatePerSec?: number | undefined;
}

export interface WaitingRoomMetrics {
  readonly eventId: string;
  readonly shardCount: number;
  readonly totalCapacity: number;
  readonly totalEnqueued: number;
  readonly preDropCount: number;
  readonly postDropCount: number;
  readonly admittedCount: number;
  readonly waitingCount: number;
  readonly remainingCapacity: number;
  readonly lotteryExecuted: boolean;
}

interface MutableQueueEntry {
  readonly sessionId: string;
  readonly shard: number;
  readonly phase: WaitingRoomPhase;
  readonly joinedAtMs: number;
  rank: number | null;
  status: WaitingRoomEntryStatus;
  admittedAtMs: number | null;
  passExpiresAt: string | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertValidEventId(eventId: string): void {
  if (typeof eventId !== "string" || !isValidUuid(eventId)) {
    throw new RangeError("eventId UUID inválido para Waiting Room.");
  }
}

export function isValidWaitingRoomSessionId(sessionId: string): boolean {
  return typeof sessionId === "string" && SESSION_ID_RE.test(sessionId);
}

function assertValidSessionId(sessionId: string): void {
  if (!isValidWaitingRoomSessionId(sessionId)) {
    throw new RangeError("sessionId inválido para Waiting Room.");
  }
}

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Enrutamiento determinista a los 64 `FanOutShardDO`s (`0..shardCount - 1`).
 * Combina FNV-1a 32-bit con finalizador avalanche fmix32 para distribución uniforme
 * sobre potencias de 2 (64 shards) incluso ante IDs secuenciales en ráfagas 50k/60s.
 */
export function resolveWaitingRoomShard(
  eventId: string,
  sessionId: string,
  shardCount = WAITING_ROOM_SHARD_COUNT,
): number {
  assertValidEventId(eventId);
  assertValidSessionId(sessionId);
  if (!Number.isSafeInteger(shardCount) || shardCount < 1 || shardCount > MAX_SHARD_COUNT) {
    throw new RangeError(`shardCount fuera de rango [1..${MAX_SHARD_COUNT}]: ${shardCount}`);
  }

  const input = `${eventId}:${sessionId}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  // Avalanche fmix32 para evitar sesgo en los bits bajos (mod 64)
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;

  return (hash >>> 0) % shardCount;
}

/**
 * Nombre canónico de instancia `FanOutShardDO` alineado con `apps/realtime-engine/src/index.ts`.
 */
export function getWaitingRoomShardName(eventId: string, shardIndex: number): string {
  assertValidEventId(eventId);
  if (!Number.isSafeInteger(shardIndex) || shardIndex < 0 || shardIndex >= MAX_SHARD_COUNT) {
    throw new RangeError(`shardIndex fuera de rango: ${shardIndex}`);
  }
  return `shard:${eventId}:${shardIndex}`;
}

/**
 * Adaptador de transporte dirigido hacia `env.FANOUT_SHARD` usando exclusivamente `sendToClient`.
 * Prohibido usar `broadcastFrame` para pases de admisión.
 */
export function createFanOutShardTransport(
  fanoutShardNamespace: FanOutShardNamespaceLike,
): WaitingRoomShardTransport {
  return {
    async sendToShardClient(
      eventId: string,
      shard: number,
      clientId: string,
      frame: RealtimeServerFrame,
    ): Promise<{ readonly delivered: number }> {
      const stub = fanoutShardNamespace.getByName(getWaitingRoomShardName(eventId, shard));
      return stub.sendToClient(clientId, frame);
    },
  };
}

/**
 * Generador entero uniforme CSPRNG en `[0, maxExclusive)` usando rejection sampling
 * sobre `crypto.getRandomValues` (cero sesgo módulo, cero `Math.random()`).
 */
class BufferedCsprng {
  private readonly pool = new Uint32Array(CSPRNG_POOL_WORDS);
  private index = CSPRNG_POOL_WORDS;

  private nextUint32(): number {
    if (this.index >= this.pool.length) {
      globalThis.crypto.getRandomValues(this.pool);
      this.index = 0;
    }
    const value = this.pool[this.index]!;
    this.index += 1;
    return value;
  }

  nextBelow(maxExclusive: number): number {
    if (!Number.isSafeInteger(maxExclusive) || maxExclusive < 1 || maxExclusive > UINT32_RANGE) {
      throw new RangeError(`maxExclusive fuera de rango [1..2^32]: ${maxExclusive}`);
    }
    if (maxExclusive === 1) return 0;

    // Mayor múltiplo exacto de maxExclusive <= 2^32 (elimina por completo el sesgo módulo)
    const limit = Math.floor(UINT32_RANGE / maxExclusive) * maxExclusive;
    let candidate = this.nextUint32();
    while (candidate >= limit) {
      candidate = this.nextUint32();
    }
    return candidate % maxExclusive;
  }
}

/**
 * Barajado equitativo Fisher-Yates 100% CSPRNG con rejection sampling sin sesgo módulo.
 */
export function fairLotteryShuffle<T>(items: readonly T[]): T[] {
  const result = items.slice();
  if (result.length <= 1) return result;
  const rng = new BufferedCsprng();
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = rng.nextBelow(i + 1);
    const tmp = result[i]!;
    result[i] = result[j]!;
    result[j] = tmp;
  }
  return result;
}

type SecretValidationResult =
  | { readonly ok: true; readonly secretBytes: Uint8Array }
  | { readonly ok: false; readonly reason: string };

/**
 * Validación fail-closed del secreto HMAC-SHA256 para `QueuePassToken`.
 * - Default `environment = "production"` cuando se omite.
 * - Exige secreto presente y `>= 32` bytes UTF-8 en todo entorno (cero llaves por defecto).
 */
export function validateQueuePassSecret(
  secret: string | undefined,
  environment?: string | undefined,
): SecretValidationResult {
  const normalizedEnv = (environment ?? "production").trim().toLowerCase() || "production";
  const isDevOrTest = normalizedEnv === "development" || normalizedEnv === "test";

  if (typeof secret !== "string" || secret.trim().length === 0) {
    return {
      ok: false,
      reason: isDevOrTest ? "missing_secret" : "missing_secret_in_production",
    };
  }

  const secretBytes = TEXT_ENCODER.encode(secret);
  const trimmedBytes = TEXT_ENCODER.encode(secret.trim());
  if (
    secretBytes.byteLength < QUEUE_PASS_MIN_SECRET_BYTES ||
    trimmedBytes.byteLength < QUEUE_PASS_MIN_SECRET_BYTES
  ) {
    return {
      ok: false,
      reason: "secret_below_32_bytes",
    };
  }

  return { ok: true, secretBytes };
}

/**
 * Resuelve el secreto HMAC-SHA256 de enrutamiento de shards y tickets WebSocket (`AUD2-09`).
 * - Si `secret` está configurado y mide >= 32 bytes UTF-8, se usa siempre.
 * - Solo permite secreto de respaldo cuando `environment` es explícitamente `"development"` o `"test"`.
 * - En `"production"`, `"staging"` o cuando `environment` se omite: fail-closed (`null`).
 */
export function resolveShardRoutingSecret(
  secret: string | undefined,
  environment?: string | undefined,
): Uint8Array | null {
  if (typeof secret === "string" && secret.trim().length > 0) {
    const rawBytes = TEXT_ENCODER.encode(secret);
    const trimmedBytes = TEXT_ENCODER.encode(secret.trim());
    if (
      rawBytes.byteLength >= SHARD_ROUTING_MIN_SECRET_BYTES &&
      trimmedBytes.byteLength >= SHARD_ROUTING_MIN_SECRET_BYTES
    ) {
      return rawBytes;
    }
    return null;
  }

  const normalizedEnv = (environment ?? "production").trim().toLowerCase() || "production";
  if (normalizedEnv === "development" || normalizedEnv === "test") {
    return TEXT_ENCODER.encode(DEV_TEST_FALLBACK_SHARD_ROUTING_SECRET);
  }
  return null;
}

/**
 * Deriva server-side el índice de shard `[0..shardCount - 1]` usando HMAC-SHA256 con secreto de servidor
 * (elimina por completo el pinning de shards controlado por cliente `?shard=N`).
 */
export async function computeKeyedShard(input: {
  readonly secretBytes: Uint8Array;
  readonly channel: "seat_map" | "waiting_room";
  readonly eventId: string;
  readonly clientId: string;
  readonly shardCount: number;
}): Promise<number> {
  assertValidEventId(input.eventId);
  assertValidSessionId(input.clientId);
  if (!Number.isSafeInteger(input.shardCount) || input.shardCount < 1 || input.shardCount > MAX_SHARD_COUNT) {
    throw new RangeError(`shardCount fuera de rango [1..${MAX_SHARD_COUNT}]: ${input.shardCount}`);
  }
  const key = await importHmacSignKey(input.secretBytes);
  const mac = await computeHmacSha256(
    key,
    `shard-v1:${input.channel}:${input.eventId}:${input.clientId}`,
  );
  const view = new DataView(mac.buffer, mac.byteOffset, mac.byteLength);
  return view.getUint32(0, false) % input.shardCount;
}

interface WaitingRoomWsTicketPayload {
  readonly eventId: string;
  readonly clientId: string;
  readonly shard: number;
  readonly exp: number;
}

export type VerifyWaitingRoomWsTicketResult =
  | { readonly ok: true; readonly payload: WaitingRoomWsTicketPayload }
  | {
      readonly ok: false;
      readonly status: 401 | 403;
      readonly code:
        | "WS_TICKET_REQUIRED"
        | "WS_TICKET_INVALID"
        | "WS_TICKET_EXPIRED"
        | "WS_TICKET_MISMATCH";
    };

/**
 * Emite un ticket WebSocket efímero firmado con HMAC-SHA256 (`v1.<payload_b64url>.<hmac_b64url>`)
 * vinculando `(eventId, clientId, shard, exp)` para `/ws?channel=waiting_room`.
 */
export async function signWaitingRoomWsTicket(input: {
  readonly secretBytes: Uint8Array;
  readonly eventId: string;
  readonly clientId: string;
  readonly shard: number;
  readonly nowMs?: number | undefined;
  readonly ttlSeconds?: number | undefined;
}): Promise<string> {
  assertValidEventId(input.eventId);
  assertValidSessionId(input.clientId);
  if (!Number.isSafeInteger(input.shard) || input.shard < 0 || input.shard >= MAX_SHARD_COUNT) {
    throw new RangeError(`shard inválido para wsTicket: ${input.shard}`);
  }
  const nowMs = input.nowMs ?? Date.now();
  const ttlSeconds =
    input.ttlSeconds !== undefined && Number.isSafeInteger(input.ttlSeconds) && input.ttlSeconds >= 1
      ? Math.min(input.ttlSeconds, 900)
      : WS_TICKET_TTL_SECONDS;
  const payload: WaitingRoomWsTicketPayload = {
    eventId: input.eventId,
    clientId: input.clientId,
    shard: input.shard,
    exp: Math.floor(nowMs / 1_000) + ttlSeconds,
  };
  const payloadB64 = encodeBase64Url(TEXT_ENCODER.encode(JSON.stringify(payload)));
  const key = await importHmacSignKey(input.secretBytes);
  const sig = await computeHmacSha256(key, `ws-ticket-v1.${payloadB64}`);
  return `v1.${payloadB64}.${encodeBase64Url(sig)}`;
}

/**
 * Verifica fail-closed un ticket WebSocket firmado con HMAC-SHA256 en tiempo constante.
 */
export async function verifyWaitingRoomWsTicket(input: {
  readonly ticket: string | null | undefined;
  readonly secretBytes: Uint8Array;
  readonly expectedEventId: string;
  readonly expectedClientId: string;
  readonly expectedShard: number;
  readonly shardCount: number;
  readonly nowMs?: number | undefined;
}): Promise<VerifyWaitingRoomWsTicketResult> {
  if (typeof input.ticket !== "string" || input.ticket.trim().length === 0) {
    return { ok: false, status: 401, code: "WS_TICKET_REQUIRED" };
  }
  const raw = input.ticket;
  if (raw.length < 20 || raw.length > MAX_WS_TICKET_LENGTH || hasControlOrWhitespace(raw)) {
    return { ok: false, status: 403, code: "WS_TICKET_INVALID" };
  }
  const parts = raw.split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || !parts[1] || !parts[2]) {
    return { ok: false, status: 403, code: "WS_TICKET_INVALID" };
  }
  const providedSig = decodeBase64UrlStrict(parts[2]);
  if (!providedSig || providedSig.byteLength !== 32) {
    return { ok: false, status: 403, code: "WS_TICKET_INVALID" };
  }
  const key = await importHmacSignKey(input.secretBytes);
  const expectedSig = await computeHmacSha256(key, `ws-ticket-v1.${parts[1]}`);
  if (!timingSafeEqualBytes(expectedSig, providedSig)) {
    return { ok: false, status: 403, code: "WS_TICKET_INVALID" };
  }

  const payloadBytes = decodeBase64UrlStrict(parts[1]);
  if (!payloadBytes) {
    return { ok: false, status: 403, code: "WS_TICKET_INVALID" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(TEXT_DECODER.decode(payloadBytes));
  } catch {
    return { ok: false, status: 403, code: "WS_TICKET_INVALID" };
  }
  if (!isPlainRecord(parsed) || Object.keys(parsed).length !== 4) {
    return { ok: false, status: 403, code: "WS_TICKET_INVALID" };
  }
  const eventId: unknown = Reflect.get(parsed, "eventId");
  const clientId: unknown = Reflect.get(parsed, "clientId");
  const shard: unknown = Reflect.get(parsed, "shard");
  const exp: unknown = Reflect.get(parsed, "exp");
  if (
    typeof eventId !== "string" ||
    !isValidUuid(eventId) ||
    typeof clientId !== "string" ||
    !isValidWaitingRoomSessionId(clientId) ||
    typeof shard !== "number" ||
    !Number.isSafeInteger(shard) ||
    shard < 0 ||
    shard >= input.shardCount ||
    typeof exp !== "number" ||
    !Number.isSafeInteger(exp) ||
    exp <= 0
  ) {
    return { ok: false, status: 403, code: "WS_TICKET_INVALID" };
  }

  if (
    eventId !== input.expectedEventId ||
    clientId !== input.expectedClientId ||
    shard !== input.expectedShard
  ) {
    return { ok: false, status: 403, code: "WS_TICKET_MISMATCH" };
  }

  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1_000);
  if (nowSec >= exp) {
    return { ok: false, status: 403, code: "WS_TICKET_EXPIRED" };
  }

  return {
    ok: true,
    payload: { eventId, clientId, shard, exp },
  };
}

function toArrayBufferCopy(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy.buffer;
}

async function importHmacSignKey(secretBytes: Uint8Array): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey(
    "raw",
    toArrayBufferCopy(secretBytes),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function computeHmacSha256(key: CryptoKey, message: string): Promise<Uint8Array> {
  const sig = await globalThis.crypto.subtle.sign(
    "HMAC",
    key,
    toArrayBufferCopy(TEXT_ENCODER.encode(message)),
  );
  return new Uint8Array(sig);
}

/**
 * Hash SHA-256 con separación de dominio por evento para vincular `sessionId` sin exponerlo en claro.
 */
export async function computeSessionIdHash(eventId: string, sessionId: string): Promise<string> {
  assertValidEventId(eventId);
  assertValidSessionId(sessionId);
  const input = TEXT_ENCODER.encode(`queue-pass-session:v1:${eventId}:${sessionId}`);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", toArrayBufferCopy(input));
  return encodeBase64Url(new Uint8Array(digest));
}

/**
 * Comparación en tiempo constante (usa `crypto.subtle.timingSafeEqual` en workerd cuando está
 * disponible y acumulación XOR de longitud completa como respaldo constante).
 */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  const subtleTimingSafe: unknown = Reflect.get(globalThis.crypto.subtle, "timingSafeEqual");
  if (typeof subtleTimingSafe === "function") {
    return Boolean(
      subtleTimingSafe.call(
        globalThis.crypto.subtle,
        toArrayBufferCopy(a),
        toArrayBufferCopy(b),
      ),
    );
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

/**
 * Almacén acotado en memoria para protección anti-replay single-use de `jti`.
 * Síncrono en la comprobación/inserción para resistir ráfagas `Promise.all` sin TOCTOU.
 */
export class InMemoryQueuePassReplayStore implements QueuePassReplayStore {
  private readonly consumed = new Map<string, number>();
  private readonly maxEntries: number;

  constructor(maxEntries = DEFAULT_MAX_REPLAY_ENTRIES) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError(`maxEntries inválido: ${maxEntries}`);
    }
    this.maxEntries = maxEntries;
  }

  consumeIfUnused(jti: string, nowMs: number, ttlMs: number): boolean {
    const existingExp = this.consumed.get(jti);
    if (existingExp !== undefined && existingExp > nowMs) {
      return false;
    }

    if (this.consumed.size >= this.maxEntries) {
      for (const [key, exp] of this.consumed) {
        if (exp <= nowMs) {
          this.consumed.delete(key);
        }
      }
      while (this.consumed.size >= this.maxEntries) {
        const oldest = this.consumed.keys().next().value;
        if (oldest === undefined) break;
        this.consumed.delete(oldest);
      }
    }

    const boundedTtl = Math.max(1_000, Math.min(ttlMs, MAX_REPLAY_TTL_MS));
    this.consumed.set(jti, nowMs + boundedTtl);
    return true;
  }

  get size(): number {
    return this.consumed.size;
  }
}

async function issueQueuePassWithKey(
  hmacKey: CryptoKey,
  input: {
    readonly eventId: string;
    readonly sessionId: string;
    readonly rank: number;
    readonly nowMs: number;
    readonly jti?: string | undefined;
  },
): Promise<IssuedQueuePass> {
  assertValidEventId(input.eventId);
  assertValidSessionId(input.sessionId);
  if (!Number.isSafeInteger(input.rank) || input.rank < 1) {
    throw new RangeError(`rank inválido para QueuePassToken: ${input.rank}`);
  }
  if (!Number.isSafeInteger(input.nowMs) || input.nowMs < 0) {
    throw new RangeError(`nowMs inválido para QueuePassToken: ${input.nowMs}`);
  }

  const jti = input.jti ?? generateUuidV7(input.nowMs);
  if (!isValidUuid(jti)) {
    throw new RangeError("jti UUID inválido para QueuePassToken.");
  }

  const iat = Math.floor(input.nowMs / 1_000);
  const exp = iat + QUEUE_PASS_TTL_SECONDS;
  const sessionIdHash = await computeSessionIdHash(input.eventId, input.sessionId);

  const payload: QueuePassPayload = {
    eventId: input.eventId,
    sessionIdHash,
    jti,
    iat,
    exp,
    rank: input.rank,
  };

  const payloadJson = JSON.stringify(payload);
  const payloadB64 = encodeBase64Url(TEXT_ENCODER.encode(payloadJson));
  const signingInput = `v1.${payloadB64}`;
  const signatureBytes = await computeHmacSha256(hmacKey, signingInput);
  const sigB64 = encodeBase64Url(signatureBytes);
  const expiresAtMs = exp * 1_000;

  return {
    token: `${signingInput}.${sigB64}`,
    payload,
    expiresAt: new Date(expiresAtMs).toISOString(),
    expiresAtMs,
  };
}

/**
 * Emite un `QueuePassToken` HMAC-SHA256 (`v1.<base64url(json)>.<base64url(hmac)>`) con TTL exacto de 600s (10m).
 * Fail-closed si el secreto falta o mide `< 32` bytes UTF-8.
 */
export async function issueQueuePassToken(input: IssueQueuePassInput): Promise<IssuedQueuePass> {
  const secretCheck = validateQueuePassSecret(input.secret, input.environment);
  if (!secretCheck.ok) {
    throw new RangeError(`Secreto QueuePass inválido (${secretCheck.reason}).`);
  }
  const hmacKey = await importHmacSignKey(secretCheck.secretBytes);
  return issueQueuePassWithKey(hmacKey, {
    eventId: input.eventId,
    sessionId: input.sessionId,
    rank: input.rank,
    nowMs: input.nowMs ?? Date.now(),
    jti: input.jti,
  });
}

function parseValidatedPayload(rawBytes: Uint8Array): QueuePassPayload | null {
  let decodedText: string;
  try {
    decodedText = TEXT_DECODER.decode(rawBytes);
  } catch {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decodedText);
  } catch {
    return null;
  }

  if (!isPlainRecord(parsed)) return null;
  const keys = Object.keys(parsed);
  if (keys.length !== 6) return null;

  const eventId: unknown = Reflect.get(parsed, "eventId");
  const sessionIdHash: unknown = Reflect.get(parsed, "sessionIdHash");
  const jti: unknown = Reflect.get(parsed, "jti");
  const iat: unknown = Reflect.get(parsed, "iat");
  const exp: unknown = Reflect.get(parsed, "exp");
  const rank: unknown = Reflect.get(parsed, "rank");

  if (
    typeof eventId !== "string" ||
    !isValidUuid(eventId) ||
    typeof sessionIdHash !== "string" ||
    !B64URL_SHA256_RE.test(sessionIdHash) ||
    typeof jti !== "string" ||
    !isValidUuid(jti) ||
    typeof iat !== "number" ||
    !Number.isSafeInteger(iat) ||
    iat < 0 ||
    typeof exp !== "number" ||
    !Number.isSafeInteger(exp) ||
    exp <= iat ||
    exp - iat !== QUEUE_PASS_TTL_SECONDS ||
    typeof rank !== "number" ||
    !Number.isSafeInteger(rank) ||
    rank < 1
  ) {
    return null;
  }

  return {
    eventId,
    sessionIdHash,
    jti,
    iat,
    exp,
    rank,
  };
}

/**
 * Verifica criptográfica y semánticamente un `QueuePassToken` fail-closed.
 * Orden estricto:
 * 1. Secreto >= 32 bytes UTF-8 (default environment = "production").
 * 2. Estructura canónica `v1.<b64url>.<b64url>` y verificación HMAC-SHA256 en tiempo constante.
 * 3. Validación estricta de payload (`exp - iat === 600`s).
 * 4. Contexto: `eventId` exacto y `sessionIdHash` en tiempo constante.
 * 5. Vigencia temporal (`nowSec < exp` y sin `iat` futuro).
 * 6. Anti-replay single-use opcional por `jti` (solo tras pasar autenticación y contexto).
 */
export async function verifyQueuePassToken(
  input: VerifyQueuePassInput,
): Promise<VerifyQueuePassResult> {
  const deny = (code: QueuePassErrorCode, reason: string): VerifyQueuePassResult => ({
    ok: false,
    status: 403,
    code,
    reason,
  });

  const secretCheck = validateQueuePassSecret(input.secret, input.environment);
  if (!secretCheck.ok) {
    return deny("QUEUE_PASS_INVALID", secretCheck.reason);
  }

  if (typeof input.expectedEventId !== "string" || !isValidUuid(input.expectedEventId)) {
    return deny("QUEUE_PASS_INVALID", "invalid_expected_event_id");
  }
  if (!isValidWaitingRoomSessionId(input.expectedSessionId)) {
    return deny("QUEUE_PASS_INVALID", "invalid_expected_session_id");
  }

  const nowMs = input.nowMs ?? Date.now();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    return deny("QUEUE_PASS_INVALID", "invalid_clock");
  }

  const rawToken = typeof input.token === "string" ? input.token : "";
  if (
    rawToken.length < 20 ||
    rawToken.length > MAX_QUEUE_PASS_TOKEN_LENGTH ||
    hasControlOrWhitespace(rawToken)
  ) {
    return deny("QUEUE_PASS_INVALID", "malformed_token");
  }

  const parts = rawToken.split(".");
  if (parts.length !== 3) {
    return deny("QUEUE_PASS_INVALID", "malformed_segments");
  }

  const version = parts[0]!;
  const payloadB64 = parts[1]!;
  const sigB64 = parts[2]!;
  if (version !== "v1" || payloadB64.length === 0 || sigB64.length === 0) {
    return deny("QUEUE_PASS_INVALID", "unsupported_version_or_empty_segment");
  }

  const providedSigBytes = decodeBase64UrlStrict(sigB64);
  if (!providedSigBytes || providedSigBytes.byteLength !== 32) {
    return deny("QUEUE_PASS_INVALID", "malformed_signature");
  }

  // Verificar HMAC en tiempo constante ANTES de decodificar o confiar en el payload
  const hmacKey = await importHmacSignKey(secretCheck.secretBytes);
  const expectedSigBytes = await computeHmacSha256(hmacKey, `v1.${payloadB64}`);
  if (!timingSafeEqualBytes(expectedSigBytes, providedSigBytes)) {
    return deny("QUEUE_PASS_INVALID", "invalid_hmac");
  }

  const payloadBytes = decodeBase64UrlStrict(payloadB64);
  if (!payloadBytes) {
    return deny("QUEUE_PASS_INVALID", "malformed_payload_b64");
  }

  const payload = parseValidatedPayload(payloadBytes);
  if (!payload) {
    return deny("QUEUE_PASS_INVALID", "malformed_payload_schema");
  }

  if (payload.eventId !== input.expectedEventId) {
    return deny("QUEUE_PASS_EVENT_MISMATCH", "event_id_mismatch");
  }

  const expectedSessionHash = await computeSessionIdHash(
    input.expectedEventId,
    input.expectedSessionId,
  );
  if (
    !timingSafeEqualBytes(
      TEXT_ENCODER.encode(payload.sessionIdHash),
      TEXT_ENCODER.encode(expectedSessionHash),
    )
  ) {
    return deny("QUEUE_PASS_SESSION_MISMATCH", "session_id_mismatch");
  }

  const nowSec = Math.floor(nowMs / 1_000);
  if (payload.iat > nowSec + MAX_CLOCK_SKEW_SECONDS) {
    return deny("QUEUE_PASS_INVALID", "token_not_yet_valid");
  }
  if (nowSec >= payload.exp) {
    return deny("QUEUE_PASS_EXPIRED", "token_expired");
  }

  if (input.replayStore) {
    // Garantizar que el registro anti-replay cubra hasta `payload.exp * 1_000` incluso bajo skew previo a `iat`
    const remainingTtlMs = Math.max(1_000, payload.exp * 1_000 - nowMs + 1_000);
    const fresh = input.replayStore.consumeIfUnused(payload.jti, nowMs, remainingTtlMs);
    if (!fresh) {
      return deny("QUEUE_PASS_REPLAYED", "jti_replayed");
    }
  }

  return {
    ok: true,
    status: 200,
    payload,
    expiresAt: new Date(payload.exp * 1_000).toISOString(),
  };
}

/**
 * Construye el envelope HTTP 403 canónico RFC 9457 (`api-contracts.md §1.2`) sin exponer secretos ni tokens.
 */
export function createQueuePassErrorResponse(
  failure: Extract<VerifyQueuePassResult, { readonly ok: false }>,
  requestId = generateUuidV7(),
): Response {
  const messageByCode: Readonly<Record<QueuePassErrorCode, string>> = {
    QUEUE_PASS_INVALID: "Tu pase de fila virtual es inválido. Regresa a la sala de espera.",
    QUEUE_PASS_EXPIRED: "Tu pase de fila de 10 minutos expiró. Regresa a la sala de espera.",
    QUEUE_PASS_EVENT_MISMATCH: "El pase de fila no corresponde a este evento.",
    QUEUE_PASS_SESSION_MISMATCH: "El pase de fila no corresponde a tu sesión activa.",
    QUEUE_PASS_REPLAYED: "Este pase de fila ya fue utilizado.",
  };

  return Response.json(
    {
      error: {
        code: failure.code,
        message: messageByCode[failure.code],
        retryable: failure.code !== "QUEUE_PASS_EVENT_MISMATCH" && failure.code !== "QUEUE_PASS_SESSION_MISMATCH",
        request_id: requestId,
      },
    },
    {
      status: 403,
      headers: {
        "Cache-Control": "private, no-store",
        "X-Request-Id": requestId,
      },
    },
  );
}

/**
 * Controlador de Fila Virtual Distribuida por evento:
 * - Distribuye 50k/60s participantes deterministamente en 64 `FanOutShardDO`s.
 * - Pre-drop (`nowMs < dropOpenAtMs`): Fair Lottery CSPRNG sin sesgo módulo al abrir el drop.
 * - Post-drop (`nowMs >= dropOpenAtMs`): FIFO estricto detrás de los participantes de la lotería.
 * - Idempotencia estricta por `sessionId` (prohibido doble boleto de fila).
 * - Admisión atómica con cero oversell (reserva síncrona previa al firmado WebCrypto HMAC).
 */
export class WaitingRoomController {
  readonly eventId: string;
  readonly dropOpenAtMs: number;
  readonly totalCapacity: number;
  readonly shardCount: number;
  private readonly maxQueueEntries: number;
  private readonly estimatedAdmissionRatePerSec: number;

  private readonly entriesBySession = new Map<string, MutableQueueEntry>();
  private readonly shardCounts: number[];
  private preDropPool: MutableQueueEntry[] = [];
  private readonly orderedQueue: MutableQueueEntry[] = [];

  private lotteryExecuted = false;
  private preDropTotal = 0;
  private postDropTotal = 0;
  private nextRank = 1;
  private nextAdmissionIndex = 0;
  private admittedCount = 0;

  constructor(config: WaitingRoomConfig) {
    assertValidEventId(config.eventId);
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

    this.eventId = config.eventId;
    this.dropOpenAtMs = config.dropOpenAtMs;
    this.totalCapacity = config.totalCapacity;
    this.shardCount = shardCount;
    this.maxQueueEntries = maxQueueEntries;
    this.estimatedAdmissionRatePerSec = rate;
    this.shardCounts = new Array<number>(shardCount).fill(0);
  }

  private buildQueueStateForEntry(
    entry: MutableQueueEntry,
    nowMs: number,
  ): Extract<RealtimeServerFrame, { readonly t: "queue_state" }> {
    const dropLive = nowMs >= this.dropOpenAtMs;
    if (entry.status === "admitted") {
      return {
        t: "queue_state",
        position: 0,
        aheadEstimate: 0,
        etaSeconds: 0,
        dropLive: true,
      };
    }

    if (!this.lotteryExecuted || entry.rank === null) {
      const secondsUntilDrop = Math.max(0, Math.ceil((this.dropOpenAtMs - nowMs) / 1_000));
      return {
        t: "queue_state",
        position: 0,
        aheadEstimate: Math.max(0, this.preDropPool.length - 1),
        etaSeconds: secondsUntilDrop,
        dropLive,
      };
    }

    const position = Math.max(1, entry.rank - this.admittedCount);
    const aheadEstimate = Math.max(0, position - 1);
    const etaSeconds = Math.ceil(aheadEstimate / this.estimatedAdmissionRatePerSec);
    return {
      t: "queue_state",
      position,
      aheadEstimate,
      etaSeconds,
      dropLive: true,
    };
  }

  private ensureLotteryFinalizedSync(nowMs: number): void {
    if (this.lotteryExecuted || nowMs < this.dropOpenAtMs) {
      return;
    }
    const shuffled = fairLotteryShuffle(this.preDropPool);
    for (const entry of shuffled) {
      entry.rank = this.nextRank;
      this.nextRank += 1;
      this.orderedQueue.push(entry);
    }
    this.preDropPool = [];
    this.lotteryExecuted = true;
  }

  /**
   * Finaliza explícitamente la lotería justa pre-drop (idempotente).
   * Falla cerrado si `nowMs < dropOpenAtMs`.
   */
  finalizePreDropLottery(nowMs: number): {
    readonly ok: boolean;
    readonly lotteryCount: number;
  } {
    if (!Number.isSafeInteger(nowMs) || nowMs < this.dropOpenAtMs) {
      return { ok: false, lotteryCount: 0 };
    }
    this.ensureLotteryFinalizedSync(nowMs);
    return { ok: true, lotteryCount: this.preDropTotal };
  }

  /**
   * Ingresa una sesión a la fila virtual (idempotente por `sessionId`).
   * - Si `nowMs < dropOpenAtMs`: ingresa a pre-sala para Fair Lottery CSPRNG.
   * - Si `nowMs >= dropOpenAtMs`: cierra lotería (si sigue pendiente) y encola en FIFO estricto.
   */
  join(sessionId: string, nowMs: number): WaitingRoomJoinOutcome {
    if (!isValidWaitingRoomSessionId(sessionId)) {
      return { ok: false, code: "INVALID_SESSION_ID" };
    }
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
      throw new RangeError(`nowMs inválido en join: ${nowMs}`);
    }

    if (nowMs >= this.dropOpenAtMs) {
      this.ensureLotteryFinalizedSync(nowMs);
    }

    const existing = this.entriesBySession.get(sessionId);
    if (existing) {
      return {
        ok: true,
        duplicate: true,
        eventId: this.eventId,
        sessionId: existing.sessionId,
        shard: existing.shard,
        phase: existing.phase,
        status: existing.status,
        rank: existing.rank,
        queueState: this.buildQueueStateForEntry(existing, nowMs),
      };
    }

    if (this.entriesBySession.size >= this.maxQueueEntries) {
      return { ok: false, code: "WAITING_ROOM_FULL" };
    }

    const shard = resolveWaitingRoomShard(this.eventId, sessionId, this.shardCount);
    const isPreDrop = !this.lotteryExecuted && nowMs < this.dropOpenAtMs;
    const entry: MutableQueueEntry = {
      sessionId,
      shard,
      phase: isPreDrop ? "pre_drop" : "post_drop_fifo",
      joinedAtMs: nowMs,
      rank: isPreDrop ? null : this.nextRank,
      status: "waiting",
      admittedAtMs: null,
      passExpiresAt: null,
    };

    if (isPreDrop) {
      this.preDropPool.push(entry);
      this.preDropTotal += 1;
    } else {
      this.nextRank += 1;
      this.orderedQueue.push(entry);
      this.postDropTotal += 1;
    }

    this.entriesBySession.set(sessionId, entry);
    this.shardCounts[shard] = (this.shardCounts[shard] ?? 0) + 1;

    return {
      ok: true,
      duplicate: false,
      eventId: this.eventId,
      sessionId: entry.sessionId,
      shard: entry.shard,
      phase: entry.phase,
      status: entry.status,
      rank: entry.rank,
      queueState: this.buildQueueStateForEntry(entry, nowMs),
    };
  }

  /**
   * Admite el siguiente lote exacto respetando la capacidad restante (CERO OVERSELL).
   * La reserva de cupo y el avance del cursor se ejecutan SÍNCRONAMENTE antes del primer `await`
   * para impedir carreras `Promise.all` durante la firma HMAC o entrega por `FanOutShardDO`.
   */
  async admitNextBatch(options: AdmitBatchOptions): Promise<AdmitBatchResult> {
    if (
      !Number.isSafeInteger(options.maxAdmit) ||
      options.maxAdmit < 0 ||
      !Number.isSafeInteger(options.nowMs) ||
      options.nowMs < 0
    ) {
      return { ok: false, code: "INVALID_BATCH_REQUEST", reason: "invalid_max_admit_or_clock" };
    }
    if (
      options.availableCapacity !== undefined &&
      (!Number.isSafeInteger(options.availableCapacity) || options.availableCapacity < 0)
    ) {
      return { ok: false, code: "INVALID_BATCH_REQUEST", reason: "invalid_available_capacity" };
    }
    if (options.nowMs < this.dropOpenAtMs) {
      return { ok: false, code: "DROP_NOT_OPEN", reason: "drop_window_not_open" };
    }

    const secretCheck = validateQueuePassSecret(options.secret, options.environment);
    if (!secretCheck.ok) {
      return { ok: false, code: "SECRET_MISCONFIGURED", reason: secretCheck.reason };
    }

    // Sección crítica 100% síncrona (cero `await`): cierra lotería y reserva cupos exactos
    this.ensureLotteryFinalizedSync(options.nowMs);

    const remainingGlobal = Math.max(0, this.totalCapacity - this.admittedCount);
    const boundedAvailable =
      options.availableCapacity !== undefined
        ? Math.min(remainingGlobal, options.availableCapacity)
        : remainingGlobal;
    const waitingAvailable = Math.max(0, this.orderedQueue.length - this.nextAdmissionIndex);
    const countToAdmit = Math.min(options.maxAdmit, boundedAvailable, waitingAvailable);

    if (countToAdmit === 0) {
      return {
        ok: true,
        admitted: [],
        admittedCountTotal: this.admittedCount,
        waitingCountRemaining: waitingAvailable,
        remainingCapacity: remainingGlobal,
      };
    }

    const startIdx = this.nextAdmissionIndex;
    const endIdx = startIdx + countToAdmit;
    this.nextAdmissionIndex = endIdx;
    this.admittedCount += countToAdmit;

    const reservedEntries: MutableQueueEntry[] = [];
    const expectedExpIso = new Date(
      (Math.floor(options.nowMs / 1_000) + QUEUE_PASS_TTL_SECONDS) * 1_000,
    ).toISOString();

    for (let idx = startIdx; idx < endIdx; idx += 1) {
      const entry = this.orderedQueue[idx]!;
      entry.status = "admitted";
      entry.admittedAtMs = options.nowMs;
      entry.passExpiresAt = expectedExpIso;
      reservedEntries.push(entry);
    }

    // Snapshot de contadores tras la reserva síncrona
    const admittedCountTotal = this.admittedCount;
    const waitingCountRemaining = Math.max(0, this.orderedQueue.length - this.nextAdmissionIndex);
    const remainingCapacity = Math.max(0, this.totalCapacity - this.admittedCount);

    // Fase async: emitir HMAC QueuePassToken + envío dirigido `sendToClient` por shard (NUNCA broadcast)
    const hmacKey = await importHmacSignKey(secretCheck.secretBytes);
    const admitted: AdmittedSessionRecord[] = [];

    for (const entry of reservedEntries) {
      const issued = await issueQueuePassWithKey(hmacKey, {
        eventId: this.eventId,
        sessionId: entry.sessionId,
        rank: entry.rank!,
        nowMs: options.nowMs,
      });

      let deliveredSockets = 0;
      if (options.shardTransport) {
        try {
          const res = await options.shardTransport.sendToShardClient(
            this.eventId,
            entry.shard,
            entry.sessionId,
            {
              t: "queue_pass",
              token: issued.token,
              expiresAt: issued.expiresAt,
            },
          );
          deliveredSockets = res.delivered;
        } catch {
          // Falla aislada de socket/shard no aborta la emisión del resto del lote ni duplica cupo
          deliveredSockets = 0;
        }
      }

      admitted.push({
        sessionId: entry.sessionId,
        shard: entry.shard,
        rank: entry.rank!,
        token: issued.token,
        jti: issued.payload.jti,
        expiresAt: issued.expiresAt,
        deliveredSockets,
      });
    }

    return {
      ok: true,
      admitted,
      admittedCountTotal,
      waitingCountRemaining,
      remainingCapacity,
    };
  }

  getEntry(sessionId: string): WaitingRoomEntry | null {
    const entry = this.entriesBySession.get(sessionId);
    if (!entry) return null;
    return {
      sessionId: entry.sessionId,
      shard: entry.shard,
      phase: entry.phase,
      joinedAtMs: entry.joinedAtMs,
      rank: entry.rank,
      status: entry.status,
      admittedAtMs: entry.admittedAtMs,
      passExpiresAt: entry.passExpiresAt,
    };
  }

  getQueueState(
    sessionId: string,
    nowMs: number,
  ): Extract<RealtimeServerFrame, { readonly t: "queue_state" }> | null {
    const entry = this.entriesBySession.get(sessionId);
    if (!entry) return null;
    return this.buildQueueStateForEntry(entry, nowMs);
  }

  /**
   * Instantánea inmutable de la cola ordenada (solo espera restante) para auditoría e invariantes.
   */
  getWaitingSnapshot(): readonly WaitingRoomEntry[] {
    return this.orderedQueue.slice(this.nextAdmissionIndex).map((entry) => ({
      sessionId: entry.sessionId,
      shard: entry.shard,
      phase: entry.phase,
      joinedAtMs: entry.joinedAtMs,
      rank: entry.rank,
      status: entry.status,
      admittedAtMs: entry.admittedAtMs,
      passExpiresAt: entry.passExpiresAt,
    }));
  }

  getShardDistribution(): readonly number[] {
    return this.shardCounts.slice();
  }

  getMetrics(): WaitingRoomMetrics {
    const waitingCount = this.lotteryExecuted
      ? Math.max(0, this.orderedQueue.length - this.nextAdmissionIndex)
      : this.preDropPool.length;
    return {
      eventId: this.eventId,
      shardCount: this.shardCount,
      totalCapacity: this.totalCapacity,
      totalEnqueued: this.entriesBySession.size,
      preDropCount: this.preDropTotal,
      postDropCount: this.postDropTotal,
      admittedCount: this.admittedCount,
      waitingCount,
      remainingCapacity: Math.max(0, this.totalCapacity - this.admittedCount),
      lotteryExecuted: this.lotteryExecuted,
    };
  }
}

export interface JoinWaitingRoomRpcInput {
  readonly eventId: string;
  readonly sessionId: string;
  readonly dropOpenAtMs: number;
  readonly totalCapacity: number;
  readonly shardCount?: number | undefined;
  readonly nowMs?: number | undefined;
}

export interface AdmitWaitingRoomBatchRpcInput {
  readonly eventId: string;
  readonly maxAdmit: number;
  readonly secret: string | undefined;
  readonly environment?: string | undefined;
  readonly availableCapacity?: number | undefined;
  readonly nowMs?: number | undefined;
}

export interface VerifyQueuePassRpcInput {
  readonly token: string | null | undefined;
  readonly expectedEventId: string;
  readonly expectedSessionId: string;
  readonly secret: string | undefined;
  readonly environment?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly singleUse?: boolean | undefined;
}

export type AdmitWaitingRoomBatchRpcResult =
  | AdmitBatchResult
  | {
      readonly ok: false;
      readonly code: "EVENT_NOT_INITIALIZED";
      readonly reason: string;
    };

/**
 * Fachada RPC lista para wiring en `apps/realtime-engine/src/index.ts`
 * (`joinWaitingRoom`, `admitWaitingRoomBatch`, `verifyQueuePass`).
 * Acotada en memoria (`maxActiveEvents`) y sin Postgres/Hyperdrive directo.
 */
export class WaitingRoomService {
  private readonly controllers = new Map<string, WaitingRoomController>();
  private readonly replayStore: InMemoryQueuePassReplayStore;
  private readonly maxActiveEvents: number;
  private readonly shardTransport: WaitingRoomShardTransport | undefined;

  constructor(options?: {
    readonly fanoutShardNamespace?: FanOutShardNamespaceLike | undefined;
    readonly maxActiveEvents?: number | undefined;
    readonly maxReplayEntries?: number | undefined;
  }) {
    const maxEvents = options?.maxActiveEvents ?? 256;
    if (!Number.isSafeInteger(maxEvents) || maxEvents < 1) {
      throw new RangeError(`maxActiveEvents inválido: ${maxEvents}`);
    }
    this.maxActiveEvents = maxEvents;
    this.replayStore = new InMemoryQueuePassReplayStore(options?.maxReplayEntries);
    this.shardTransport = options?.fanoutShardNamespace
      ? createFanOutShardTransport(options.fanoutShardNamespace)
      : undefined;
  }

  joinWaitingRoom(input: JoinWaitingRoomRpcInput): WaitingRoomJoinOutcome {
    assertValidEventId(input.eventId);
    let controller = this.controllers.get(input.eventId);
    if (!controller) {
      if (this.controllers.size >= this.maxActiveEvents) {
        const oldestEventId = this.controllers.keys().next().value;
        if (oldestEventId !== undefined) {
          this.controllers.delete(oldestEventId);
        }
      }
      controller = new WaitingRoomController({
        eventId: input.eventId,
        dropOpenAtMs: input.dropOpenAtMs,
        totalCapacity: input.totalCapacity,
        shardCount: input.shardCount ?? WAITING_ROOM_SHARD_COUNT,
      });
      this.controllers.set(input.eventId, controller);
    }
    return controller.join(input.sessionId, input.nowMs ?? Date.now());
  }

  async admitWaitingRoomBatch(
    input: AdmitWaitingRoomBatchRpcInput,
  ): Promise<AdmitWaitingRoomBatchRpcResult> {
    assertValidEventId(input.eventId);
    const controller = this.controllers.get(input.eventId);
    if (!controller) {
      return {
        ok: false,
        code: "EVENT_NOT_INITIALIZED",
        reason: "waiting_room_not_initialized",
      };
    }
    return controller.admitNextBatch({
      maxAdmit: input.maxAdmit,
      nowMs: input.nowMs ?? Date.now(),
      secret: input.secret,
      environment: input.environment,
      availableCapacity: input.availableCapacity,
      shardTransport: this.shardTransport,
    });
  }

  async verifyQueuePass(input: VerifyQueuePassRpcInput): Promise<VerifyQueuePassResult> {
    return verifyQueuePassToken({
      token: input.token,
      expectedEventId: input.expectedEventId,
      expectedSessionId: input.expectedSessionId,
      secret: input.secret,
      environment: input.environment,
      nowMs: input.nowMs,
      // Fail-closed por defecto: anti-replay single-use activo salvo opt-out explícito `singleUse: false`
      replayStore: input.singleUse !== false ? this.replayStore : undefined,
    });
  }
}
