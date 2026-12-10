/**
 * F2-002 (🔴 Tier Rojo) — Panel Lazy de Fila Virtual OLED v2.2.0 (`@eventos/ui`).
 *
 * - Diseñado para carga diferida (`React.lazy(() => import("./WaitingRoomPanel"))`).
 * - Monocromo OLED primero (`Surface`, `Countdown`, `Chip`, `Button`, `Progress`),
 *   Signal Green racionado (<= 5% del viewport), `tabular-nums` (`CLS = 0.00`), WCAG 2.2 AA.
 * - Transición accesible a `QueuePassToken` (`10:00` countdown) con gestión de foco y
 *   `aria-live="polite"` centralizado sin exponer el token crudo en el DOM.
 */

import { Button, Chip, Countdown, Progress, Surface } from "@eventos/ui";
import { Clock, RefreshCw, ShieldCheck, Ticket } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  CLIENT_WAITING_ROOM_SHARD_COUNT,
  WaitingRoomClient,
  buildWaitingRoomAnnouncement,
  computeQueueProgressPercent,
  createInitialWaitingRoomState,
  formatAheadCopy,
  formatQueueNumber,
  formatWaitingEta,
  syncQueuePassExpiration,
  type WaitingRoomClientState,
} from "./waiting-room-client";

export interface WaitingRoomPanelProps {
  readonly eventId: string;
  readonly eventTitle: string;
  readonly sessionId?: string | undefined;
  readonly dropOpenAtMs?: number | undefined;
  readonly wsBaseUrl?: string | undefined;
  readonly pollUrl?: string | undefined;
  readonly onEnterCheckout?: ((queuePassToken: string, expiresAt: string) => void) | undefined;
  readonly onPassExpired?: (() => void) | undefined;
  /** Estado controlado opcional para previsualizaciones SSR o pruebas deterministas */
  readonly stateOverride?: WaitingRoomClientState | undefined;
  readonly nowMsOverride?: number | undefined;
}

function computeSecondsRemaining(targetMs: number | undefined, nowMs: number): number {
  if (targetMs === undefined || !Number.isFinite(targetMs)) return 0;
  return Math.max(0, Math.ceil((targetMs - nowMs) / 1_000));
}

export default function WaitingRoomPanel({
  eventId,
  eventTitle,
  sessionId,
  dropOpenAtMs,
  wsBaseUrl,
  pollUrl,
  onEnterCheckout,
  onPassExpired,
  stateOverride,
  nowMsOverride,
}: WaitingRoomPanelProps) {
  const headingId = useId();
  const [internalState, setInternalState] = useState<WaitingRoomClientState>(() =>
    stateOverride ?? createInitialWaitingRoomState(eventId, sessionId),
  );
  const [announcement, setAnnouncement] = useState<string>("");
  const [clockNowMs, setClockNowMs] = useState<number>(() => nowMsOverride ?? Date.now());

  const panelRef = useRef<HTMLDivElement | null>(null);
  const admittedRegionRef = useRef<HTMLDivElement | null>(null);
  const clientRef = useRef<WaitingRoomClient | null>(null);
  const prevStateRef = useRef<WaitingRoomClientState>(internalState);
  const expiredCallbackFiredRef = useRef(false);

  const state = stateOverride ?? internalState;
  const effectiveNowMs = nowMsOverride ?? clockNowMs;

  // Anuncios accesibles `aria-live="polite"` solo en hitos relevantes
  useEffect(() => {
    const prev = prevStateRef.current;
    prevStateRef.current = state;
    const nextMsg = buildWaitingRoomAnnouncement(prev, state);
    if (nextMsg) {
      setAnnouncement(nextMsg);
    }
    if (prev.status !== "admitted" && state.status === "admitted") {
      expiredCallbackFiredRef.current = false;
      admittedRegionRef.current?.focus();
    }
    if (
      state.status === "expired" &&
      prev.status !== "expired" &&
      !expiredCallbackFiredRef.current
    ) {
      expiredCallbackFiredRef.current = true;
      onPassExpired?.();
    }
  }, [onPassExpired, state]);

  // Ciclo de vida del cliente WebSocket/Polling con `AbortController`
  useEffect(() => {
    if (stateOverride) return;

    const controller = new AbortController();
    const client = new WaitingRoomClient({
      eventId,
      sessionId,
      wsBaseUrl,
      pollUrl,
      signal: controller.signal,
      onStateChange: (next) => {
        setInternalState(next);
      },
    });
    clientRef.current = client;
    setInternalState(client.getState());
    client.start();

    return () => {
      controller.abort();
      client.stop();
      if (clientRef.current === client) {
        clientRef.current = null;
      }
    };
  }, [eventId, pollUrl, sessionId, stateOverride, wsBaseUrl]);

  // Eficiencia en segundo plano (`contentvisibilityautostatechange` + `visibilitychange` — Modern Web Guidance)
  useEffect(() => {
    if (stateOverride || typeof document === "undefined") return;

    const handleVisibilityChange = () => {
      const client = clientRef.current;
      if (!client) return;
      if (document.visibilityState === "hidden") {
        client.pause();
      } else {
        client.resume();
      }
    };

    const panelEl = panelRef.current;
    const handleContentVisibility = (ev: Event) => {
      const client = clientRef.current;
      if (!client) return;
      const skipped: unknown = Reflect.get(ev, "skipped");
      if (skipped === true) {
        client.pause();
      } else if (skipped === false) {
        client.resume();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    panelEl?.addEventListener("contentvisibilityautostatechange", handleContentVisibility);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      panelEl?.removeEventListener("contentvisibilityautostatechange", handleContentVisibility);
    };
  }, [stateOverride]);

  // Reloj 1s únicamente cuando hay cuenta regresiva visible (pre-drop o pase 10:00)
  const needsLiveClock =
    nowMsOverride === undefined &&
    ((state.status === "pre_drop" && dropOpenAtMs !== undefined) ||
      (state.status === "admitted" && state.queuePass !== null));

  useEffect(() => {
    if (!needsLiveClock || typeof window === "undefined") return;

    const tick = () => {
      const now = Date.now();
      setClockNowMs(now);
      if (!stateOverride) {
        setInternalState((prev) => syncQueuePassExpiration(prev, now));
      }
    };

    tick();
    const timerId = window.setInterval(tick, 1_000);
    return () => window.clearInterval(timerId);
  }, [needsLiveClock, stateOverride]);

  const handleRetry = useCallback(() => {
    expiredCallbackFiredRef.current = false;
    clientRef.current?.retry();
  }, []);

  const handleEnterCheckout = useCallback(() => {
    if (!state.queuePass) return;
    onEnterCheckout?.(state.queuePass.token, state.queuePass.expiresAt);
  }, [onEnterCheckout, state.queuePass]);

  const secondsUntilDrop = computeSecondsRemaining(dropOpenAtMs, effectiveNowMs);
  const passSecondsLeft = state.queuePass
    ? computeSecondsRemaining(state.queuePass.expiresAtMs, effectiveNowMs)
    : 0;
  const progressPercent =
    state.status === "queued"
      ? computeQueueProgressPercent(state.initialPosition, state.position)
      : undefined;

  const chipTone =
    state.status === "admitted"
      ? "success"
      : state.status === "pre_drop" || state.status === "queued"
        ? "live"
        : state.status === "reconnecting"
          ? "warning"
          : state.status === "expired" || state.status === "error"
            ? "danger"
            : "neutral";

  const chipLabel =
    state.status === "admitted"
      ? "Pase listo · 10 min"
      : state.status === "pre_drop"
        ? "Pre-sala activa"
        : state.status === "queued"
          ? "En vivo · Fila virtual"
          : state.status === "reconnecting"
            ? "Reconectando…"
            : state.status === "expired"
              ? "Pase expirado"
              : state.status === "error"
                ? "Conexión interrumpida"
                : "Conectando…";

  const countdownTone =
    passSecondsLeft <= 60 ? "danger" : passSecondsLeft <= 120 ? "warning" : "primary";

  const safeTitle = eventTitle.trim().length > 0 ? eventTitle.trim() : "Evento en preventa";

  return (
    <div ref={panelRef} className="min-w-0">
      <p role="status" aria-live="polite" aria-atomic="true" className="ev-sr-only">
        {announcement}
      </p>

      <Surface
        elevation="low"
        aria-labelledby={headingId}
        className="min-w-0 space-y-5 p-4 sm:p-6"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="m-0 text-xs font-medium tracking-wide text-[var(--ev-secondary)] uppercase">
              Sala de espera oficial
            </p>
            <h2
              id={headingId}
              className="m-0 min-w-0 text-lg leading-snug font-semibold text-balance text-[var(--ev-on-bg)] [overflow-wrap:anywhere]"
            >
              {safeTitle}
            </h2>
          </div>
          <Chip
            tone={chipTone}
            liveDot={state.status === "pre_drop" || state.status === "queued" || state.status === "admitted"}
          >
            {chipLabel}
          </Chip>
        </div>

        {state.status === "admitted" && state.queuePass ? (
          <div
            ref={admittedRegionRef}
            tabIndex={-1}
            data-waiting-room-status="admitted"
            className="min-w-0 space-y-4 rounded-[var(--ev-radius-md)] border border-[var(--ev-success-bd)] bg-[var(--ev-surface-lowest)] p-4 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ev-focus-ring)]"
          >
            <div className="space-y-1">
              <p className="m-0 text-sm font-semibold text-[var(--ev-success)]">
                Es tu turno para comprar
              </p>
              <p className="m-0 text-xs leading-relaxed text-[var(--ev-secondary)] text-pretty">
                Tu pase firmado está activo en esta sesión. Entra ahora para elegir tus lugares
                antes de que la cuenta regresiva llegue a 00:00.
              </p>
            </div>

            <Countdown
              remainingSeconds={passSecondsLeft}
              showDays={false}
              label="Tiempo restante de tu pase de fila"
              tone={countdownTone}
            />

            <Button
              type="button"
              variant="primary"
              size="lg"
              shape="pill"
              onClick={handleEnterCheckout}
              leftIcon={<Ticket className="size-4" aria-hidden="true" />}
              className="w-full"
            >
              Ir a elegir boletos
            </Button>
          </div>
        ) : state.status === "expired" || state.status === "error" ? (
          <div
            data-waiting-room-status={state.status}
            className="min-w-0 space-y-4 rounded-[var(--ev-radius-md)] border border-[var(--ev-danger-bd)] bg-[var(--ev-surface-lowest)] p-4"
          >
            <div className="space-y-1">
              <p className="m-0 text-sm font-semibold text-[var(--ev-on-bg)]">
                {state.status === "expired"
                  ? "Tu ventana de 10 minutos expiró"
                  : "No pudimos mantener la conexión"}
              </p>
              <p className="m-0 text-xs leading-relaxed text-[var(--ev-secondary)] text-pretty">
                {state.errorMessage ??
                  "Vuelve a entrar a la fila virtual para recibir un nuevo turno sin recargar toda la página."}
              </p>
            </div>
            <Button
              type="button"
              variant="primary"
              size="md"
              shape="pill"
              onClick={handleRetry}
              leftIcon={<RefreshCw className="size-4" aria-hidden="true" />}
            >
              Volver a entrar a la fila
            </Button>
          </div>
        ) : (
          <div data-waiting-room-status={state.status} className="min-w-0 space-y-4">
            {state.status === "pre_drop" && dropOpenAtMs !== undefined && secondsUntilDrop > 0 ? (
              <div className="min-w-0 space-y-3 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-4">
                <p className="m-0 text-xs font-medium text-[var(--ev-secondary)]">
                  La venta abre pronto · Sorteo justo al iniciar
                </p>
                <Countdown
                  remainingSeconds={secondsUntilDrop}
                  showDays={secondsUntilDrop >= 86_400}
                  label="Tiempo restante para apertura del drop"
                  tone="primary"
                />
                <p className="m-0 text-xs leading-relaxed text-[var(--ev-muted)] text-pretty">
                  Todas las personas presentes antes de la hora de apertura reciben su posición de
                  forma equitativa al abrir el drop. No necesitas refrescar.
                </p>
              </div>
            ) : null}

            <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-3.5">
                <p className="m-0 text-xs font-medium text-[var(--ev-secondary)]">
                  Tu lugar en la fila
                </p>
                <p className="ev-tabular mt-1 mb-0 text-2xl leading-tight font-bold text-[var(--ev-on-bg)]">
                  {state.status === "queued" && state.position !== null
                    ? `#${formatQueueNumber(state.position)}`
                    : state.status === "pre_drop"
                      ? "Sorteo justo"
                      : "Conectando…"}
                </p>
                <p className="ev-tabular mt-1 mb-0 text-xs text-[var(--ev-muted)]">
                  {state.status === "pre_drop"
                    ? "Tu lugar se asigna al abrir el drop"
                    : formatAheadCopy(state.aheadEstimate)}
                </p>
              </div>

              <div className="min-w-0 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-3.5">
                <p className="m-0 flex items-center gap-1.5 text-xs font-medium text-[var(--ev-secondary)]">
                  <Clock className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>Espera estimada</span>
                </p>
                <p className="ev-tabular mt-1 mb-0 text-2xl leading-tight font-bold text-[var(--ev-on-bg)]">
                  {state.status === "pre_drop"
                    ? formatWaitingEta(secondsUntilDrop)
                    : formatWaitingEta(state.etaSeconds)}
                </p>
                <p className="ev-tabular mt-1 mb-0 text-xs text-[var(--ev-muted)]">
                  {state.shard !== null
                    ? `Nodo ${state.shard + 1}/${CLIENT_WAITING_ROOM_SHARD_COUNT} · ${state.transport === "polling" ? "Respaldo HTTP" : "Tiempo real"}`
                    : "Sincronizando con servidor edge…"}
                </p>
              </div>
            </div>

            <Progress
              label={
                state.status === "queued"
                  ? "Avance hacia tu turno"
                  : "Manteniendo tu lugar en línea"
              }
              value={progressPercent}
              max={100}
              valueText={progressPercent !== undefined ? `${progressPercent}%` : undefined}
              tone="accent"
            />

            {state.status === "reconnecting" ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--ev-radius-sm)] border border-[var(--ev-warning-bd)] bg-[var(--ev-warning-bg)] px-3 py-2 text-xs text-[var(--ev-warning)]">
                <span className="min-w-0 flex-1">
                  Reconectando automáticamente (intento {state.reconnectAttempt}) sin perder tu lugar.
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="surface"
                  shape="pill"
                  onClick={handleRetry}
                  className="shrink-0"
                >
                  Reintentar
                </Button>
              </div>
            ) : null}
          </div>
        )}

        <div className="flex items-start gap-2 border-t border-[var(--ev-outline-variant)] pt-3 text-xs text-[var(--ev-muted)]">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-[var(--ev-secondary)]" aria-hidden="true" />
          <p className="m-0 min-w-0 leading-relaxed text-pretty">
            Acceso protegido contra bots y sobreventa · 1 turno por sesión · Tu pase permanece solo
            en esta sesión durante 10 minutos.
          </p>
        </div>
      </Surface>
    </div>
  );
}
