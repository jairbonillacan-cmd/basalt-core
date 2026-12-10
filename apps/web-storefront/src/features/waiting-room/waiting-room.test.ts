/**
 * F2-002 (🔴 Tier Rojo) — Pruebas unitarias del cliente Waiting Room y panel OLED v2.2.0:
 * - Validación fail-closed de `eventId`, `sessionId` y URLs (`ws:`/`wss:`, `http:`/`https:`).
 * - Reconexión exponencial acotada con jitter CSPRNG + `AbortSignal` + fallback a polling HTTP.
 * - Transición completa a `QueuePassToken` (`10:00` en memoria, cero `localStorage`, purga al expirar).
 * - Renderizado SSR de `WaitingRoomPanel` en todos los estados + casos extremos `break-ui` y WCAG 2.2 AA.
 */

import { generateUuidV7 } from "@eventos/ticketing-domain/ids";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import WaitingRoomPanel from "./WaitingRoomPanel";
import {
  CLIENT_QUEUE_PASS_TTL_SECONDS,
  CLIENT_WAITING_ROOM_SHARD_COUNT,
  WaitingRoomClient,
  assertValidWaitingRoomEventId,
  buildWaitingRoomAnnouncement,
  buildWaitingRoomWsUrl,
  computeQueueProgressPercent,
  computeReconnectDelayMs,
  createInitialWaitingRoomState,
  formatAheadCopy,
  formatQueueNumber,
  formatWaitingEta,
  reduceWaitingRoomFrame,
  syncQueuePassExpiration,
  type WaitingRoomClientState,
  type WebSocketLike,
} from "./waiting-room-client";

const FORBIDDEN_PURPLE = ["#", "837", "dff"].join("");
const FORBIDDEN_CORNER_CUT = ["corner", "cut"].join("-");

class FakeWebSocket implements WebSocketLike {
  readyState = 0;
  readonly url: string;
  readonly sent: string[] = [];
  closedWith: { readonly code?: number | undefined; readonly reason?: string | undefined } | null = null;
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: "open" | "message" | "close" | "error", listener: (ev: unknown) => void): void {
    const bucket = this.listeners.get(type) ?? new Set<(ev: unknown) => void>();
    bucket.add(listener);
    this.listeners.set(type, bucket);
  }

  removeEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (ev: unknown) => void,
  ): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith = { code, reason };
  }

  emitOpen(): void {
    this.readyState = 1;
    for (const fn of this.listeners.get("open") ?? []) fn({});
  }

  emitMessage(data: unknown): void {
    for (const fn of this.listeners.get("message") ?? []) fn({ data });
  }

  emitClose(): void {
    this.readyState = 3;
    for (const fn of this.listeners.get("close") ?? []) fn({});
  }

  emitError(): void {
    for (const fn of this.listeners.get("error") ?? []) fn({});
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("apps/web-storefront - F2-002 Waiting Room client, reconnection & OLED panel", () => {
  it("1. validates eventId/URLs strictly, never touches localStorage, and transitions WebSocket state -> QueuePassToken (10:00) -> expiration", () => {
    const eventId = generateUuidV7();
    const sessionId = "buyer-sess-001";
    const baseNow = 1_765_500_000_000;
    const secretToken = "v1.eyJldmVudElkIjoiMDE5In0.secret-hmac-signature-never-in-dom-or-storage";

    expect(CLIENT_WAITING_ROOM_SHARD_COUNT).toBe(64);
    expect(CLIENT_QUEUE_PASS_TTL_SECONDS).toBe(600);
    expect(assertValidWaitingRoomEventId(eventId)).toBe(eventId);
    expect(() => assertValidWaitingRoomEventId("not-a-uuid")).toThrow(RangeError);
    expect(() => buildWaitingRoomWsUrl("https://rt.eventos.now", eventId, sessionId)).toThrow(RangeError);
    expect(() => buildWaitingRoomWsUrl("javascript:alert(1)", eventId, sessionId)).toThrow(RangeError);
    expect(() =>
      new WaitingRoomClient({
        eventId,
        sessionId: "bad session!",
        wsBaseUrl: "wss://rt.eventos.now",
      }),
    ).toThrow(RangeError);
    for (const badPollUrl of [
      "//evil.example/hijack",
      "/api/v1/waiting-room#fragment",
      "/api/v1/waiting-room\r\nX-Injected: 1",
      "/api/v1/waiting-room\u0000",
      "/api/v1/waiting-room\u007f",
      "/api/v1/waiting-room\\escape",
    ]) {
      expect(() =>
        new WaitingRoomClient({
          eventId,
          sessionId,
          pollUrl: badPollUrl,
        }),
      ).toThrow(RangeError);
    }

    const wsUrl = buildWaitingRoomWsUrl("wss://rt.eventos.now", eventId, sessionId);
    expect(wsUrl).toBe(
      `wss://rt.eventos.now/ws?channel=waiting_room&eventId=${eventId}&clientId=${sessionId}`,
    );

    // Garantizar que ni localStorage ni sessionStorage son tocados jamás
    const storageSpy = vi.fn(() => {
      throw new Error("Waiting Room MUST NOT read or write browser storage");
    });
    vi.stubGlobal("localStorage", { getItem: storageSpy, setItem: storageSpy, removeItem: storageSpy });
    vi.stubGlobal("sessionStorage", { getItem: storageSpy, setItem: storageSpy, removeItem: storageSpy });

    const sockets: FakeWebSocket[] = [];
    let clockMs = baseNow;
    const history: WaitingRoomClientState[] = [];

    const client = new WaitingRoomClient({
      eventId,
      sessionId,
      wsBaseUrl: "wss://rt.eventos.now",
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      now: () => clockMs,
      onStateChange: (next) => history.push(next),
    });

    client.start();
    expect(sockets).toHaveLength(1);
    const ws = sockets[0]!;
    expect(ws.url).toBe(wsUrl);

    ws.emitOpen();
    ws.emitMessage(JSON.stringify({ t: "hello", shard: 17, seq: 3, serverTimeMs: clockMs }));
    expect(client.getState().status).toBe("pre_drop");
    expect(client.getState().shard).toBe(17);

    // Frame malformado o con campos desconocidos se ignora fail-closed
    ws.emitMessage("not-json{{{");
    ws.emitMessage(JSON.stringify({ t: "queue_state", position: -5, evil: true }));
    expect(client.getState().status).toBe("pre_drop");

    // Abre el drop -> posición asignada por Fair Lottery
    clockMs += 5_000;
    const prevPreDrop = client.getState();
    ws.emitMessage(
      JSON.stringify({
        t: "queue_state",
        position: 420,
        aheadEstimate: 419,
        etaSeconds: 125,
        dropLive: true,
      }),
    );
    const queued1 = client.getState();
    expect(queued1.status).toBe("queued");
    expect(queued1.position).toBe(420);
    expect(queued1.initialPosition).toBe(420);
    expect(buildWaitingRoomAnnouncement(prevPreDrop, queued1)).toContain("420");

    // Avance pequeño no dispara spam en aria-live; avance grande sí anuncia
    const tinyStep = reduceWaitingRoomFrame(
      queued1,
      { t: "queue_state", position: 415, aheadEstimate: 414, etaSeconds: 120, dropLive: true },
      clockMs + 1_000,
    );
    expect(buildWaitingRoomAnnouncement(queued1, tinyStep)).toBeNull();

    const majorStep = reduceWaitingRoomFrame(
      queued1,
      { t: "queue_state", position: 90, aheadEstimate: 89, etaSeconds: 20, dropLive: true },
      clockMs + 4_000,
    );
    expect(buildWaitingRoomAnnouncement(queued1, majorStep)).toContain("90");
    expect(computeQueueProgressPercent(majorStep.initialPosition, majorStep.position)).toBe(79);

    // Recepción del QueuePassToken de 10 minutos -> estado "admitted" en memoria y cierre limpio del WS
    clockMs += 10_000;
    const expiresAt = new Date(clockMs + CLIENT_QUEUE_PASS_TTL_SECONDS * 1_000).toISOString();
    ws.emitMessage(JSON.stringify({ t: "queue_pass", token: secretToken, expiresAt }));

    const admitted = client.getState();
    expect(admitted.status).toBe("admitted");
    expect(admitted.queuePass).toEqual({
      token: secretToken,
      expiresAt,
      expiresAtMs: Date.parse(expiresAt),
    });
    expect(ws.closedWith).toEqual({ code: 1000, reason: "admitted" });
    expect(buildWaitingRoomAnnouncement(queued1, admitted)).toContain("10 minutos");
    expect(storageSpy).not.toHaveBeenCalled();

    // Expiración a los 10 minutos purga el token de memoria (reducer puro)
    const expired = syncQueuePassExpiration(admitted, admitted.queuePass!.expiresAtMs);
    expect(expired.status).toBe("expired");
    expect(expired.queuePass).toBeNull();
    expect(history.length).toBeGreaterThanOrEqual(4);

    // stop() limpia inmediatamente `queuePass` en RAM del cliente
    expect(client.getState().queuePass).not.toBeNull();
    client.stop();
    expect(client.getState().queuePass).toBeNull();
  });

  it("2. applies bounded CSPRNG exponential backoff, honors AbortSignal cleanly, and falls back to HTTP polling", async () => {
    vi.useFakeTimers();
    const eventId = generateUuidV7();
    const sessionId = "reconnect-buyer-01";
    const nowMs = 1_765_600_000_000;

    // Verificar límites de backoff exponencial con jitter CSPRNG
    for (let attempt = 0; attempt <= 12; attempt += 1) {
      const delay = computeReconnectDelayMs(attempt, { baseDelayMs: 500, maxDelayMs: 8_000 });
      expect(delay).toBeGreaterThanOrEqual(250);
      expect(delay).toBeLessThanOrEqual(8_000);
    }

    // AbortSignal detiene reconexiones pendientes sin fugas de timers
    const abortCtrl = new AbortController();
    const abortedSockets: FakeWebSocket[] = [];
    const abortClient = new WaitingRoomClient({
      eventId,
      sessionId,
      wsBaseUrl: "wss://rt.eventos.now",
      signal: abortCtrl.signal,
      baseReconnectDelayMs: 200,
      maxReconnectDelayMs: 1_000,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        abortedSockets.push(ws);
        return ws;
      },
      now: () => nowMs,
    });
    abortClient.start();
    expect(abortedSockets).toHaveLength(1);
    abortedSockets[0]!.emitClose();
    expect(abortClient.getState().status).toBe("reconnecting");
    abortCtrl.abort();
    await vi.advanceTimersByTimeAsync(5_000);
    // Ningún socket extra creado después de abortar
    expect(abortedSockets).toHaveLength(1);

    // Fallback a polling HTTP tras superar `wsFallbackThreshold` fallos de WebSocket
    const fallbackSockets: FakeWebSocket[] = [];
    const passToken = "v1.eyJldmVudElkIjoiMDE5In0.polled-hmac-queue-pass-token-valid-10m";
    const passExp = new Date(nowMs + 600_000).toISOString();
    let pollCalls = 0;
    const fetchMock = vi.fn(async (_url: string) => {
      pollCalls += 1;
      if (pollCalls === 1) {
        return Response.json({
          status: "queued",
          shard: 42,
          position: 15,
          aheadEstimate: 14,
          etaSeconds: 30,
          dropLive: true,
        });
      }
      return Response.json({
        status: "admitted",
        shard: 42,
        queuePass: { token: passToken, expiresAt: passExp },
      });
    });

    const fallbackClient = new WaitingRoomClient({
      eventId,
      sessionId,
      wsBaseUrl: "wss://rt.eventos.now",
      pollUrl: "/api/v1/waiting-room/status",
      wsFallbackThreshold: 2,
      baseReconnectDelayMs: 100,
      maxReconnectDelayMs: 200,
      pollIntervalMs: 500,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        fallbackSockets.push(ws);
        return ws;
      },
      fetchImpl: fetchMock,
      now: () => nowMs,
    });

    fallbackClient.start();
    expect(fallbackSockets).toHaveLength(1);
    fallbackSockets[0]!.emitError(); // fallo 1 -> reconnecting WS
    await vi.advanceTimersByTimeAsync(300);
    expect(fallbackSockets).toHaveLength(2);
    fallbackSockets[1]!.emitError(); // fallo 2 -> alcanza umbral y pasa a polling HTTP

    await vi.advanceTimersByTimeAsync(20);
    expect(fallbackClient.getState().transport).toBe("polling");
    expect(fallbackClient.getState().status).toBe("queued");
    expect(fallbackClient.getState().position).toBe(15);
    expect(fallbackClient.getState().shard).toBe(42);

    // Siguiente tick de polling entrega el QueuePassToken y detiene el polling
    await vi.advanceTimersByTimeAsync(600);
    expect(fallbackClient.getState().status).toBe("admitted");
    expect(fallbackClient.getState().queuePass?.token).toBe(passToken);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Avanzar 5s no dispara más polls una vez admitido y el pase sigue vigente
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fallbackClient.getState().status).toBe("admitted");
    expect(fallbackClient.getState().queuePass?.token).toBe(passToken);

    // Regresión P2: al cumplirse los 10 minutos, el timer interno purga automáticamente `queuePass` en RAM
    await vi.advanceTimersByTimeAsync(595_000);
    expect(fallbackClient.getState().status).toBe("expired");
    expect(fallbackClient.getState().queuePass).toBeNull();
    fallbackClient.stop();
  });

  it("3. renders WaitingRoomPanel (OLED v2.2.0, WCAG 2.2 AA, tabular-nums, zero token leak, and break-ui worst-case inputs)", () => {
    const eventId = generateUuidV7();
    const nowMs = 1_765_700_000_000;
    const rawPassToken = "v1.SUPER_SECRET_PAYLOAD.SUPER_SECRET_HMAC_SIGNATURE_NEVER_RENDERED";

    // Formateadores con pluralización correcta y guardas
    expect(formatQueueNumber(50_000)).toBe("50,000");
    expect(formatQueueNumber(Number.NaN)).toBe("0");
    expect(formatAheadCopy(0)).toBe("Eres el siguiente en pasar");
    expect(formatAheadCopy(1)).toBe("1 persona delante de ti");
    expect(formatAheadCopy(12_345)).toBe("12,345 personas delante de ti");
    expect(formatWaitingEta(0)).toBe("Tu turno es inminente");
    expect(formatWaitingEta(45)).toBe("Menos de 1 min");
    expect(formatWaitingEta(3_660)).toContain("1");

    // Estado 1: Pre-drop con cuenta regresiva y aria-live="polite"
    const preDropState: WaitingRoomClientState = {
      ...createInitialWaitingRoomState(eventId, "sess-pre"),
      status: "pre_drop",
      transport: "websocket",
      shard: 5,
      aheadEstimate: 4_800,
      etaSeconds: 300,
      dropLive: false,
    };
    const preDropHtml = renderToStaticMarkup(
      createElement(WaitingRoomPanel, {
        eventId,
        eventTitle: "Solaris Sessions · Vinícola El Marqués",
        dropOpenAtMs: nowMs + 180_000,
        stateOverride: preDropState,
        nowMsOverride: nowMs,
      }),
    );
    expect(preDropHtml).toContain('aria-live="polite"');
    expect(preDropHtml).toContain('role="status"');
    expect(preDropHtml).toContain('role="timer"');
    expect(preDropHtml).toContain("<progress");
    expect(preDropHtml).toContain("Sorteo justo");
    expect(preDropHtml.toLowerCase()).not.toContain(FORBIDDEN_PURPLE);
    expect(preDropHtml).not.toContain(FORBIDDEN_CORNER_CUT);

    // Estado 2: Queued con worst-case break-ui (título 120+ chars, XSS, 50,000 en fila, tabular-nums)
    const worstTitle =
      'Festival Internacional Extraordinariamente Largo de Música Electrónica & Arte Contemporáneo <script>alert("xss")</script> CDMX 2026';
    const queuedWorstState: WaitingRoomClientState = {
      ...createInitialWaitingRoomState(eventId, "sess-worst"),
      status: "queued",
      transport: "websocket",
      shard: 63,
      position: 50_000,
      initialPosition: 50_000,
      aheadEstimate: 49_999,
      etaSeconds: 1_800,
      dropLive: true,
    };
    const queuedHtml = renderToStaticMarkup(
      createElement(WaitingRoomPanel, {
        eventId,
        eventTitle: worstTitle,
        stateOverride: queuedWorstState,
        nowMsOverride: nowMs,
      }),
    );
    expect(queuedHtml).toContain("ev-tabular");
    expect(queuedHtml).toContain("#50,000");
    expect(queuedHtml).toContain("49,999 personas delante de ti");
    expect(queuedHtml).toContain("Nodo 64/64");
    expect(queuedHtml).not.toContain("<script>");
    expect(queuedHtml).toContain("&lt;script&gt;");

    // Estado 3: Admitted con QueuePassToken 10:00 -> Countdown activo, CTA primario monocromo, CERO fuga de token en HTML
    const admittedState: WaitingRoomClientState = {
      ...createInitialWaitingRoomState(eventId, "sess-admitted"),
      status: "admitted",
      transport: "websocket",
      shard: 12,
      position: 0,
      aheadEstimate: 0,
      etaSeconds: 0,
      dropLive: true,
      queuePass: {
        token: rawPassToken,
        expiresAt: new Date(nowMs + 600_000).toISOString(),
        expiresAtMs: nowMs + 600_000,
      },
    };
    const admittedHtml = renderToStaticMarkup(
      createElement(WaitingRoomPanel, {
        eventId,
        eventTitle: "Solaris Sessions",
        stateOverride: admittedState,
        nowMsOverride: nowMs,
      }),
    );
    expect(admittedHtml).toContain('data-waiting-room-status="admitted"');
    expect(admittedHtml).toContain('role="timer"');
    expect(admittedHtml).toContain("10 Min");
    expect(admittedHtml).toContain("Ir a elegir boletos");
    expect(admittedHtml).not.toContain(rawPassToken);
    expect(admittedHtml).not.toContain("SUPER_SECRET");

    // Estado 4: Expirado -> mensaje claro + CTA de reingreso
    const expiredState: WaitingRoomClientState = {
      ...createInitialWaitingRoomState(eventId, "sess-expired"),
      status: "expired",
      queuePass: null,
    };
    const expiredHtml = renderToStaticMarkup(
      createElement(WaitingRoomPanel, {
        eventId,
        eventTitle: "",
        stateOverride: expiredState,
        nowMsOverride: nowMs,
      }),
    );
    expect(expiredHtml).toContain("Evento en preventa");
    expect(expiredHtml).toContain("Volver a entrar a la fila");
    expect(expiredHtml).toContain('data-waiting-room-status="expired"');
  });
});
