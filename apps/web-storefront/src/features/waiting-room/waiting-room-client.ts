/**
 * F2-002 (🔴 Tier Rojo) — Cliente ligero de Fila Virtual para Storefront (`eventos.now`).
 *
 * Invariantes de seguridad, privacidad y resiliencia:
 * 1. Valida estrictamente `eventId` (UUID), `sessionId` y esquemas URL (`ws:`/`wss:`, `http:`/`https:` o relativo `/...`).
 * 2. Almacenamiento 100% en memoria RAM: jamás guarda `QueuePassToken`, `sessionId` ni PII en `localStorage`/`sessionStorage`.
 * 3. Reconexión exponencial acotada con jitter CSPRNG (`crypto.getRandomValues`, cero `Math.random()`) y `AbortSignal`.
 * 4. Fallback transparente a polling HTTP acotado si WebSocket falla o está bloqueado.
 * 5. Validación estricta de frames entrantes con `realtimeServerFrameSchema` de `@eventos/ticketing-domain/schemas`.
 */

import { generateUuidV7, isValidUuid } from "@eventos/ticketing-domain/ids";
import {
  realtimeServerFrameSchema,
  type RealtimeServerFrame,
} from "@eventos/ticketing-domain/schemas";

export const CLIENT_WAITING_ROOM_SHARD_COUNT = 64;
export const CLIENT_QUEUE_PASS_TTL_SECONDS = 600;

const SESSION_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const DEFAULT_BASE_RECONNECT_MS = 1_000;
const DEFAULT_MAX_RECONNECT_MS = 30_000;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 12;
const DEFAULT_WS_FALLBACK_THRESHOLD = 3;
const DEFAULT_POLL_INTERVAL_MS = 4_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const MAX_WS_FRAME_CHARS = 4_096;
const UINT32_RANGE = 0x1_0000_0000;

type WaitingRoomUiStatus =
  | "connecting"
  | "pre_drop"
  | "queued"
  | "admitted"
  | "reconnecting"
  | "expired"
  | "error";

type WaitingRoomTransportKind = "idle" | "websocket" | "polling";

interface InMemoryQueuePass {
  readonly token: string;
  readonly expiresAt: string;
  readonly expiresAtMs: number;
}

export interface WaitingRoomClientState {
  readonly eventId: string;
  readonly sessionId: string;
  readonly status: WaitingRoomUiStatus;
  readonly transport: WaitingRoomTransportKind;
  readonly shard: number | null;
  readonly lastSeq: number;
  readonly position: number | null;
  readonly initialPosition: number | null;
  readonly aheadEstimate: number | null;
  readonly etaSeconds: number | null;
  readonly dropLive: boolean;
  readonly reconnectAttempt: number;
  readonly queuePass: InMemoryQueuePass | null;
  readonly errorMessage: string | null;
  readonly lastUpdatedAtMs: number | null;
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (ev: unknown) => void): void;
  removeEventListener(type: "open" | "message" | "close" | "error", listener: (ev: unknown) => void): void;
}

export interface WaitingRoomClientOptions {
  readonly eventId: string;
  readonly sessionId?: string | undefined;
  readonly wsBaseUrl?: string | undefined;
  readonly pollUrl?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly baseReconnectDelayMs?: number | undefined;
  readonly maxReconnectDelayMs?: number | undefined;
  readonly maxReconnectAttempts?: number | undefined;
  readonly wsFallbackThreshold?: number | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly webSocketFactory?: ((url: string) => WebSocketLike) | undefined;
  readonly fetchImpl?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined;
  readonly now?: (() => number) | undefined;
  readonly onStateChange?: ((state: WaitingRoomClientState) => void) | undefined;
}

interface PollingPayload {
  readonly status?: "pre_drop" | "queued" | "admitted" | undefined;
  readonly shard?: number | undefined;
  readonly position?: number | undefined;
  readonly aheadEstimate?: number | undefined;
  readonly etaSeconds?: number | undefined;
  readonly dropLive?: boolean | undefined;
  readonly queuePass?: { readonly token: string; readonly expiresAt: string } | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Valida estrictamente `eventId` UUID antes de abrir cualquier conexión o construir URLs.
 */
export function assertValidWaitingRoomEventId(eventId: string): string {
  if (typeof eventId !== "string" || !isValidUuid(eventId)) {
    throw new RangeError("eventId UUID inválido para la fila virtual.");
  }
  return eventId;
}

function resolveClientSessionId(sessionId?: string): string {
  if (sessionId === undefined) {
    return generateUuidV7();
  }
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
    throw new RangeError("sessionId inválido para la fila virtual.");
  }
  return sessionId;
}

/**
 * Construye la URL WebSocket canónica hacia `FanOutShardDO`, rechazando cualquier esquema inseguro.
 */
export function buildWaitingRoomWsUrl(
  wsBaseUrl: string,
  eventId: string,
  sessionId: string,
): string {
  assertValidWaitingRoomEventId(eventId);
  resolveClientSessionId(sessionId);

  let parsed: URL;
  try {
    parsed = new URL(wsBaseUrl);
  } catch {
    throw new RangeError("wsBaseUrl inválida para la fila virtual.");
  }

  if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
    throw new RangeError("wsBaseUrl debe usar esquema ws: o wss:.");
  }

  const normalizedPath = parsed.pathname.endsWith("/ws")
    ? parsed.pathname
    : `${parsed.pathname.replace(/\/$/, "")}/ws`;
  parsed.pathname = normalizedPath;
  parsed.search = "";
  parsed.hash = "";
  parsed.searchParams.set("channel", "waiting_room");
  parsed.searchParams.set("eventId", eventId);
  parsed.searchParams.set("clientId", sessionId);
  return parsed.toString();
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function sanitizePollUrl(pollUrl: string, eventId: string, sessionId: string): string {
  assertValidWaitingRoomEventId(eventId);
  resolveClientSessionId(sessionId);

  if (hasControlChars(pollUrl)) {
    throw new RangeError("pollUrl contiene caracteres de control inválidos.");
  }

  const trimmed = pollUrl.trim();
  if (trimmed.startsWith("/")) {
    if (
      trimmed.startsWith("//") ||
      trimmed.includes("\\") ||
      trimmed.includes("#") ||
      /\s/.test(trimmed)
    ) {
      throw new RangeError("pollUrl relativa inválida.");
    }
    const sep = trimmed.includes("?") ? "&" : "?";
    return `${trimmed}${sep}eventId=${encodeURIComponent(eventId)}&clientId=${encodeURIComponent(sessionId)}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RangeError("pollUrl inválida para la fila virtual.");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new RangeError("pollUrl debe usar esquema http:, https: o ruta relativa segura.");
  }
  parsed.hash = "";
  parsed.searchParams.set("eventId", eventId);
  parsed.searchParams.set("clientId", sessionId);
  return parsed.toString();
}

/**
 * Retardo exponencial acotado con jitter CSPRNG (`crypto.getRandomValues`, cero `Math.random()`).
 * Evita tormentas de reconexión sincronizadas (*thundering herd*) sobre los 64 shards.
 */
export function computeReconnectDelayMs(
  attempt: number,
  options?: {
    readonly baseDelayMs?: number | undefined;
    readonly maxDelayMs?: number | undefined;
  },
): number {
  const safeAttempt = Math.max(0, Math.min(Math.floor(Number.isFinite(attempt) ? attempt : 0), 10));
  const baseMs = Math.max(100, Math.floor(options?.baseDelayMs ?? DEFAULT_BASE_RECONNECT_MS));
  const maxMs = Math.max(baseMs, Math.floor(options?.maxDelayMs ?? DEFAULT_MAX_RECONNECT_MS));
  const capped = Math.min(maxMs, baseMs * 2 ** safeAttempt);

  const rand = new Uint32Array(1);
  globalThis.crypto.getRandomValues(rand);
  const unitFloat = rand[0]! / UINT32_RANGE;
  // Equal jitter: [0.5 * capped, capped]
  const half = Math.floor(capped / 2);
  return Math.min(maxMs, Math.max(100, half + Math.floor(unitFloat * (capped - half + 1))));
}

export function createInitialWaitingRoomState(
  eventId: string,
  sessionId?: string,
): WaitingRoomClientState {
  const validEventId = assertValidWaitingRoomEventId(eventId);
  const validSessionId = resolveClientSessionId(sessionId);
  return {
    eventId: validEventId,
    sessionId: validSessionId,
    status: "connecting",
    transport: "idle",
    shard: null,
    lastSeq: 0,
    position: null,
    initialPosition: null,
    aheadEstimate: null,
    etaSeconds: null,
    dropLive: false,
    reconnectAttempt: 0,
    queuePass: null,
    errorMessage: null,
    lastUpdatedAtMs: null,
  };
}

/**
 * Reducer puro de frames WebSocket del protocolo `RealtimeServerFrame`.
 */
export function reduceWaitingRoomFrame(
  prev: WaitingRoomClientState,
  frame: RealtimeServerFrame,
  nowMs: number,
): WaitingRoomClientState {
  if (frame.t === "hello") {
    return {
      ...prev,
      shard: frame.shard,
      lastSeq: Math.max(prev.lastSeq, frame.seq),
      reconnectAttempt: 0,
      errorMessage: null,
      status: prev.status === "admitted" ? "admitted" : prev.dropLive ? "queued" : "pre_drop",
      lastUpdatedAtMs: nowMs,
    };
  }

  if (frame.t === "queue_state") {
    if (prev.status === "admitted") {
      return prev;
    }
    const nextPosition = frame.dropLive && frame.position > 0 ? frame.position : null;
    const nextInitialPosition =
      nextPosition !== null
        ? prev.initialPosition !== null
          ? Math.max(prev.initialPosition, nextPosition)
          : nextPosition
        : prev.initialPosition;

    return {
      ...prev,
      status: frame.dropLive ? "queued" : "pre_drop",
      position: nextPosition,
      initialPosition: nextInitialPosition,
      aheadEstimate: frame.aheadEstimate,
      etaSeconds: frame.etaSeconds,
      dropLive: frame.dropLive,
      reconnectAttempt: 0,
      errorMessage: null,
      lastUpdatedAtMs: nowMs,
    };
  }

  if (frame.t === "queue_pass") {
    const expiresAtMs = Date.parse(frame.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
      return {
        ...prev,
        status: "expired",
        queuePass: null,
        errorMessage: "Tu pase de fila expiró antes de activarse. Vuelve a intentar.",
        lastUpdatedAtMs: nowMs,
      };
    }

    return {
      ...prev,
      status: "admitted",
      position: 0,
      aheadEstimate: 0,
      etaSeconds: 0,
      dropLive: true,
      reconnectAttempt: 0,
      errorMessage: null,
      queuePass: {
        token: frame.token,
        expiresAt: frame.expiresAt,
        expiresAtMs,
      },
      lastUpdatedAtMs: nowMs,
    };
  }

  if (frame.t === "pong") {
    return {
      ...prev,
      lastUpdatedAtMs: nowMs,
    };
  }

  return prev;
}

/**
 * Purga el `QueuePassToken` de memoria inmediatamente al vencer su ventana de 10 minutos.
 */
export function syncQueuePassExpiration(
  state: WaitingRoomClientState,
  nowMs: number,
): WaitingRoomClientState {
  if (state.status !== "admitted" || !state.queuePass) {
    return state;
  }
  if (nowMs < state.queuePass.expiresAtMs) {
    return state;
  }
  return {
    ...state,
    status: "expired",
    queuePass: null,
    errorMessage: "Tu pase de 10 minutos expiró. Puedes volver a formarte si aún hay disponibilidad.",
    lastUpdatedAtMs: nowMs,
  };
}

function parsePollingPayload(raw: unknown): PollingPayload | null {
  if (!isPlainRecord(raw)) return null;
  const statusRaw: unknown = Reflect.get(raw, "status");
  const status =
    statusRaw === "pre_drop" || statusRaw === "queued" || statusRaw === "admitted"
      ? statusRaw
      : undefined;
  const shardRaw: unknown = Reflect.get(raw, "shard");
  const positionRaw: unknown = Reflect.get(raw, "position");
  const aheadRaw: unknown = Reflect.get(raw, "aheadEstimate");
  const etaRaw: unknown = Reflect.get(raw, "etaSeconds");
  const dropLiveRaw: unknown = Reflect.get(raw, "dropLive");
  const passRaw: unknown = Reflect.get(raw, "queuePass");

  let queuePass: { readonly token: string; readonly expiresAt: string } | undefined;
  if (isPlainRecord(passRaw)) {
    const token: unknown = Reflect.get(passRaw, "token");
    const expiresAt: unknown = Reflect.get(passRaw, "expiresAt");
    if (typeof token === "string" && token.length >= 16 && typeof expiresAt === "string") {
      queuePass = { token, expiresAt };
    }
  }

  return {
    status,
    shard: typeof shardRaw === "number" && Number.isSafeInteger(shardRaw) && shardRaw >= 0 ? shardRaw : undefined,
    position:
      typeof positionRaw === "number" && Number.isSafeInteger(positionRaw) && positionRaw >= 0
        ? positionRaw
        : undefined,
    aheadEstimate:
      typeof aheadRaw === "number" && Number.isSafeInteger(aheadRaw) && aheadRaw >= 0
        ? aheadRaw
        : undefined,
    etaSeconds:
      typeof etaRaw === "number" && Number.isSafeInteger(etaRaw) && etaRaw >= 0 ? etaRaw : undefined,
    dropLive: typeof dropLiveRaw === "boolean" ? dropLiveRaw : undefined,
    queuePass,
  };
}

function parseServerFrameRaw(rawData: unknown): RealtimeServerFrame | null {
  if (typeof rawData !== "string" || rawData.length === 0 || rawData.length > MAX_WS_FRAME_CHARS) {
    return null;
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawData);
  } catch {
    return null;
  }
  const validated = realtimeServerFrameSchema.safeParse(parsedJson);
  return validated.success ? validated.data : null;
}

/**
 * Cliente WebSocket + fallback polling HTTP para la Fila Virtual distribuida.
 * Mantiene el `QueuePassToken` exclusivamente en memoria y honra `AbortSignal` sin fugas de timers.
 */
export class WaitingRoomClient {
  private state: WaitingRoomClientState;
  private readonly wsUrl: string | null;
  private readonly pollUrl: string | null;
  private readonly signal: AbortSignal | undefined;
  private readonly baseReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly wsFallbackThreshold: number;
  private readonly pollIntervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly webSocketFactory: ((url: string) => WebSocketLike) | null;
  private readonly fetchImpl: ((input: string, init?: RequestInit) => Promise<Response>) | null;
  private readonly nowFn: () => number;
  private readonly listeners = new Set<(state: WaitingRoomClientState) => void>();

  private socket: WebSocketLike | null = null;
  private socketCleanup: (() => void) | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private passExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private activePollAbort: AbortController | null = null;
  private started = false;
  private stopped = false;
  private paused = false;
  private readonly onExternalAbort: () => void;

  constructor(options: WaitingRoomClientOptions) {
    const initial = createInitialWaitingRoomState(options.eventId, options.sessionId);
    this.state = initial;
    this.wsUrl = options.wsBaseUrl
      ? buildWaitingRoomWsUrl(options.wsBaseUrl, initial.eventId, initial.sessionId)
      : null;
    this.pollUrl = options.pollUrl
      ? sanitizePollUrl(options.pollUrl, initial.eventId, initial.sessionId)
      : null;
    this.signal = options.signal;
    this.baseReconnectDelayMs = options.baseReconnectDelayMs ?? DEFAULT_BASE_RECONNECT_MS;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_MS;
    this.maxReconnectAttempts = Math.max(1, options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS);
    this.wsFallbackThreshold = Math.max(1, options.wsFallbackThreshold ?? DEFAULT_WS_FALLBACK_THRESHOLD);
    this.pollIntervalMs = Math.max(500, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.heartbeatIntervalMs = Math.max(1_000, options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);
    this.nowFn = options.now ?? (() => Date.now());

    if (options.webSocketFactory) {
      this.webSocketFactory = options.webSocketFactory;
    } else if (typeof globalThis.WebSocket === "function") {
      this.webSocketFactory = (url) => new globalThis.WebSocket(url);
    } else {
      this.webSocketFactory = null;
    }

    if (options.fetchImpl) {
      this.fetchImpl = options.fetchImpl;
    } else if (typeof globalThis.fetch === "function") {
      this.fetchImpl = (input, init) => globalThis.fetch(input, init);
    } else {
      this.fetchImpl = null;
    }

    if (options.onStateChange) {
      this.listeners.add(options.onStateChange);
    }

    this.onExternalAbort = () => {
      this.stop();
    };
  }

  getState(): WaitingRoomClientState {
    return this.state;
  }

  subscribe(listener: (state: WaitingRoomClientState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setState(next: WaitingRoomClientState): void {
    if (next === this.state) return;
    this.state = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.passExpiryTimer !== null) {
      clearTimeout(this.passExpiryTimer);
      this.passExpiryTimer = null;
    }
    if (this.activePollAbort) {
      this.activePollAbort.abort();
      this.activePollAbort = null;
    }
  }

  private schedulePassExpiration(pass: InMemoryQueuePass): void {
    if (this.stopped) return;
    if (this.passExpiryTimer !== null) {
      clearTimeout(this.passExpiryTimer);
      this.passExpiryTimer = null;
    }
    const delayMs = Math.max(0, pass.expiresAtMs - this.nowFn());
    this.passExpiryTimer = setTimeout(() => {
      this.passExpiryTimer = null;
      if (this.stopped) return;
      const expireNowMs = Math.max(this.nowFn(), pass.expiresAtMs);
      this.setState(syncQueuePassExpiration(this.state, expireNowMs));
    }, delayMs);
  }

  private closeSocket(code = 1000, reason = "client_close"): void {
    if (this.socketCleanup) {
      this.socketCleanup();
      this.socketCleanup = null;
    }
    if (this.socket) {
      const ws = this.socket;
      this.socket = null;
      try {
        ws.close(code, reason);
      } catch {
        // Socket ya cerrado
      }
    }
  }

  start(): void {
    if (this.started || this.stopped) return;
    if (this.signal?.aborted) {
      this.stopped = true;
      return;
    }
    this.started = true;
    this.signal?.addEventListener("abort", this.onExternalAbort, { once: true });

    if (this.wsUrl && this.webSocketFactory) {
      this.openWebSocket();
      return;
    }

    if (this.pollUrl && this.fetchImpl) {
      this.startPollingLoop();
      return;
    }

    this.setState({
      ...this.state,
      status: "error",
      transport: "idle",
      errorMessage: "No hay canal de conexión disponible para la fila virtual.",
      lastUpdatedAtMs: this.nowFn(),
    });
  }

  pause(): void {
    if (this.paused || this.stopped) return;
    this.paused = true;
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  resume(): void {
    if (!this.paused || this.stopped || !this.started) return;
    this.paused = false;
    if (this.state.status === "admitted") return;

    if (this.socket && this.socket.readyState === 1) {
      this.startHeartbeat();
      return;
    }
    if (this.state.transport === "polling" && this.pollUrl && this.fetchImpl) {
      this.scheduleNextPoll(0);
    }
  }

  retry(): void {
    if (this.stopped || this.signal?.aborted) return;
    this.clearTimers();
    this.closeSocket(1000, "retry");
    this.setState({
      ...this.state,
      status: "connecting",
      reconnectAttempt: 0,
      queuePass: null,
      errorMessage: null,
      lastUpdatedAtMs: this.nowFn(),
    });

    if (this.wsUrl && this.webSocketFactory) {
      this.openWebSocket();
    } else if (this.pollUrl && this.fetchImpl) {
      this.startPollingLoop();
    }
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.signal?.removeEventListener("abort", this.onExternalAbort);
    this.clearTimers();
    this.closeSocket(1000, "stopped");
    if (this.state.queuePass !== null) {
      this.state = {
        ...this.state,
        queuePass: null,
      };
    }
  }

  private startHeartbeat(): void {
    if (this.paused || this.stopped || this.heartbeatTimer !== null) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.paused || this.stopped || !this.socket || this.socket.readyState !== 1) return;
      try {
        this.socket.send(JSON.stringify({ t: "ping", ts: this.nowFn() }));
      } catch {
        // Ignorar fallo de envío en cierre concurrente
      }
    }, this.heartbeatIntervalMs);
  }

  private openWebSocket(): void {
    if (this.stopped || !this.wsUrl || !this.webSocketFactory) return;
    this.closeSocket(1000, "reconnect");

    this.setState({
      ...this.state,
      transport: "websocket",
      status: this.state.reconnectAttempt > 0 ? "reconnecting" : "connecting",
    });

    let ws: WebSocketLike;
    try {
      ws = this.webSocketFactory(this.wsUrl);
    } catch {
      this.handleTransportFailure();
      return;
    }

    this.socket = ws;
    let settledFailure = false;

    const onOpen = () => {
      if (this.stopped || this.socket !== ws) return;
      this.startHeartbeat();
    };

    const onMessage = (ev: unknown) => {
      if (this.stopped || this.socket !== ws) return;
      const data: unknown = isPlainRecord(ev) ? Reflect.get(ev, "data") : undefined;
      const frame = parseServerFrameRaw(data);
      if (!frame) return;

      const next = reduceWaitingRoomFrame(this.state, frame, this.nowFn());
      this.setState(next);

      if (next.status === "admitted" && next.queuePass) {
        // Liberar conexión en FanOutShardDO apenas recibimos el pase HMAC de 10 minutos
        this.clearTimers();
        this.closeSocket(1000, "admitted");
        this.schedulePassExpiration(next.queuePass);
      }
    };

    const onError = () => {
      if (this.stopped || this.socket !== ws || settledFailure) return;
      settledFailure = true;
      this.handleTransportFailure();
    };

    const onClose = () => {
      if (this.stopped || this.socket !== ws || settledFailure) return;
      if (this.state.status === "admitted") return;
      settledFailure = true;
      this.handleTransportFailure();
    };

    ws.addEventListener("open", onOpen);
    ws.addEventListener("message", onMessage);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);

    this.socketCleanup = () => {
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onClose);
    };
  }

  private handleTransportFailure(): void {
    if (this.stopped || this.state.status === "admitted") return;
    this.clearTimers();
    this.closeSocket(1000, "transport_failure");

    const nextAttempt = this.state.reconnectAttempt + 1;

    // Fallback automático a polling HTTP si WebSocket supera el umbral de fallos consecutivos
    if (this.pollUrl && this.fetchImpl && nextAttempt >= this.wsFallbackThreshold) {
      this.setState({
        ...this.state,
        status: "reconnecting",
        transport: "polling",
        reconnectAttempt: nextAttempt,
        errorMessage: null,
        lastUpdatedAtMs: this.nowFn(),
      });
      this.startPollingLoop();
      return;
    }

    if (nextAttempt > this.maxReconnectAttempts) {
      this.setState({
        ...this.state,
        status: "error",
        transport: "idle",
        reconnectAttempt: nextAttempt,
        errorMessage: "Perdimos la conexión con la sala de espera. Reintenta sin perder tu lugar.",
        lastUpdatedAtMs: this.nowFn(),
      });
      return;
    }

    this.setState({
      ...this.state,
      status: "reconnecting",
      reconnectAttempt: nextAttempt,
      errorMessage: null,
      lastUpdatedAtMs: this.nowFn(),
    });

    const delayMs = computeReconnectDelayMs(nextAttempt - 1, {
      baseDelayMs: this.baseReconnectDelayMs,
      maxDelayMs: this.maxReconnectDelayMs,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped && this.state.status !== "admitted") {
        this.openWebSocket();
      }
    }, delayMs);
  }

  private startPollingLoop(): void {
    if (this.stopped || !this.pollUrl || !this.fetchImpl) return;
    this.setState({
      ...this.state,
      transport: "polling",
    });
    this.scheduleNextPoll(0);
  }

  private scheduleNextPoll(delayMs: number): void {
    if (this.stopped || this.paused || this.state.status === "admitted") return;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.executePollOnce();
    }, delayMs);
  }

  private async executePollOnce(): Promise<void> {
    if (this.stopped || this.paused || !this.pollUrl || !this.fetchImpl) return;
    if (this.state.status === "admitted") return;

    const controller = new AbortController();
    this.activePollAbort = controller;

    try {
      const response = await this.fetchImpl(this.pollUrl, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "Cache-Control": "no-store",
        },
        credentials: "same-origin",
        signal: controller.signal,
      });

      if (this.stopped || controller.signal.aborted) return;

      if (!response.ok) {
        this.handlePollError();
        return;
      }

      const body: unknown = await response.json().catch(() => null);
      if (this.stopped || controller.signal.aborted) return;

      const parsed = parsePollingPayload(body);
      if (!parsed) {
        this.handlePollError();
        return;
      }

      const nowMs = this.nowFn();
      let next = this.state;

      if (parsed.shard !== undefined) {
        next = { ...next, shard: parsed.shard };
      }

      if (parsed.queuePass) {
        next = reduceWaitingRoomFrame(
          next,
          {
            t: "queue_pass",
            token: parsed.queuePass.token,
            expiresAt: parsed.queuePass.expiresAt,
          },
          nowMs,
        );
      } else {
        const dropLive = parsed.dropLive ?? parsed.status === "queued";
        next = reduceWaitingRoomFrame(
          next,
          {
            t: "queue_state",
            position: parsed.position ?? 0,
            aheadEstimate: parsed.aheadEstimate ?? 0,
            etaSeconds: parsed.etaSeconds ?? 0,
            dropLive,
          },
          nowMs,
        );
      }

      this.setState(next);
      if (next.status === "admitted" && next.queuePass) {
        this.clearTimers();
        this.schedulePassExpiration(next.queuePass);
      } else if (next.status !== "admitted" && next.status !== "expired") {
        this.scheduleNextPoll(this.pollIntervalMs);
      }
    } catch {
      if (!this.stopped && !controller.signal.aborted) {
        this.handlePollError();
      }
    } finally {
      if (this.activePollAbort === controller) {
        this.activePollAbort = null;
      }
    }
  }

  private handlePollError(): void {
    const nextAttempt = this.state.reconnectAttempt + 1;
    if (nextAttempt > this.maxReconnectAttempts) {
      this.setState({
        ...this.state,
        status: "error",
        reconnectAttempt: nextAttempt,
        errorMessage: "No pudimos actualizar tu lugar en la fila. Reintenta en unos segundos.",
        lastUpdatedAtMs: this.nowFn(),
      });
      return;
    }

    this.setState({
      ...this.state,
      status: "reconnecting",
      reconnectAttempt: nextAttempt,
      lastUpdatedAtMs: this.nowFn(),
    });

    const backoff = computeReconnectDelayMs(nextAttempt - 1, {
      baseDelayMs: this.baseReconnectDelayMs,
      maxDelayMs: this.maxReconnectDelayMs,
    });
    this.scheduleNextPoll(backoff);
  }
}

const MX_INT_FORMATTER = new Intl.NumberFormat("es-MX");

export function formatQueueNumber(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "0";
  return MX_INT_FORMATTER.format(Math.floor(value));
}

interface DurationFormatLike {
  format(duration: { readonly hours?: number; readonly minutes?: number; readonly seconds?: number }): string;
}

function tryFormatWithIntlDuration(hours: number, minutes: number, seconds: number): string | null {
  const ctor: unknown = Reflect.get(Intl, "DurationFormat");
  if (typeof ctor !== "function") return null;
  try {
    const formatter = Reflect.construct(ctor, ["es-MX", { style: "short" }]) as DurationFormatLike;
    if (hours > 0) {
      return formatter.format({ hours, ...(minutes > 0 ? { minutes } : {}) });
    }
    if (minutes > 0) {
      return formatter.format({ minutes });
    }
    return formatter.format({ seconds: Math.max(1, seconds) });
  } catch {
    return null;
  }
}

/**
 * Formatea el estimado de espera usando `Intl.DurationFormat` (Modern Web Guidance) con fallback es-MX.
 */
export function formatWaitingEta(etaSeconds: number | null): string {
  if (etaSeconds === null || !Number.isFinite(etaSeconds) || etaSeconds < 0) {
    return "Calculando…";
  }
  const total = Math.floor(etaSeconds);
  if (total === 0) return "Tu turno es inminente";
  if (total < 60) return "Menos de 1 min";

  const hours = Math.floor(total / 3_600);
  const minutes = Math.ceil((total % 3_600) / 60);
  const balancedHours = hours + Math.floor(minutes / 60);
  const balancedMinutes = minutes % 60;

  const formatted = tryFormatWithIntlDuration(balancedHours, balancedMinutes, 0);
  if (formatted) return formatted;

  if (balancedHours > 0) {
    return balancedMinutes > 0
      ? `${balancedHours} h ${balancedMinutes} min`
      : `${balancedHours} h`;
  }
  return `${balancedMinutes} min`;
}

export function formatAheadCopy(aheadEstimate: number | null): string {
  if (aheadEstimate === null || !Number.isFinite(aheadEstimate) || aheadEstimate < 0) {
    return "Asignando lugar equitativo…";
  }
  const safe = Math.floor(aheadEstimate);
  if (safe === 0) return "Eres el siguiente en pasar";
  if (safe === 1) return "1 persona delante de ti";
  return `${formatQueueNumber(safe)} personas delante de ti`;
}

export function computeQueueProgressPercent(
  initialPosition: number | null,
  currentPosition: number | null,
): number | undefined {
  if (initialPosition === null || currentPosition === null) return undefined;
  if (initialPosition <= 1) return currentPosition <= 1 ? 95 : 0;
  const clamped = Math.max(1, Math.min(currentPosition, initialPosition));
  const advanced = initialPosition - clamped;
  return Math.max(4, Math.min(99, Math.round((advanced / (initialPosition - 1)) * 100)));
}

/**
 * Genera anuncios concisos solo en transiciones relevantes para `aria-live="polite"`
 * (evita spam en lectores de pantalla por cada tick).
 */
export function buildWaitingRoomAnnouncement(
  prev: WaitingRoomClientState,
  next: WaitingRoomClientState,
): string | null {
  if (prev.status !== next.status) {
    if (next.status === "pre_drop") {
      return "Estás en la sala de pre-apertura. Al abrir el drop recibirás tu lugar por sorteo justo.";
    }
    if (next.status === "queued" && next.position !== null) {
      return `El drop inició. Tu lugar en la fila es ${formatQueueNumber(next.position)}.`;
    }
    if (next.status === "admitted") {
      return "Es tu turno. Tienes 10 minutos para elegir tus boletos y completar tu compra.";
    }
    if (next.status === "reconnecting") {
      return "Reconectando con la sala de espera sin perder tu lugar.";
    }
    if (next.status === "expired") {
      return "Tu pase de fila de 10 minutos expiró. Puedes volver a entrar a la fila.";
    }
    if (next.status === "error") {
      return next.errorMessage ?? "Ocurrió un error de conexión en la fila virtual.";
    }
  }

  if (
    prev.status === "queued" &&
    next.status === "queued" &&
    prev.position !== null &&
    next.position !== null &&
    next.position < prev.position
  ) {
    const reachedFront = next.position <= 10 && prev.position > 10;
    const majorJump = prev.position - next.position >= Math.max(50, Math.floor(prev.position * 0.25));
    if (reachedFront || majorJump) {
      return `Avanzaste al lugar ${formatQueueNumber(next.position)} en la fila.`;
    }
  }

  return null;
}
