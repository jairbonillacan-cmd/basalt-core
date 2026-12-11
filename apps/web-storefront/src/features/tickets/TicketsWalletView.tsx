/**
 * F1-007 — Vista de Billetera Digital `/tickets` (RF-06, ADR-009, ADR-012).
 * Identidad OLED v2.2.0 (`@eventos/ui`: `TicketPass`, `Button`, `Chip`, `CopyButton`, `Surface`, `Tabs`).
 * - QR SVG real determinista ISO/IEC 18004 (`qr-svg.ts`, 0 deps) sobre fondo `#FFFFFF` puro.
 * - Modo brillo de puerta (`aria-pressed` + superficie de alto contraste `color-scheme: light` + Screen Wake Lock).
 * - Pestañas Próximos / Pasados, resumen de órdenes en `tabular-nums` y estado vacío lazy (`TicketsEmptyState`).
 * - Cumple Modern Web Guidance, WCAG 2.2 AA (0 violaciones dark/light) y mobile 390px 0px overflow.
 */

import { cents, formatMxnCents } from "@eventos/ticketing-domain/money";
import { Banner, Button, Chip, CopyButton, Surface, Tabs, TicketPass } from "@eventos/ui";
import { Link } from "@tanstack/react-router";
import { ArrowRightLeft, Share2, ShieldCheck, Sun, Tag, Ticket, Wallet } from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ShareTicketInput } from "../share-canvas/brand-draw";
import { encodeQrSvgData } from "./qr-svg";
import {
  DEMO_WALLET_TICKETS,
  computeWalletOrderSummary,
  filterWalletTicketsByScope,
  isDemoFallbackEligible,
  parseWalletTicketsResponse,
  type WalletTabScope,
  type WalletTicketPass,
} from "./wallet-data";

const TicketsEmptyState = lazy(() => import("./TicketsEmptyState"));
const ShareTicketDrawer = lazy(() => import("../share-canvas/ShareTicketDrawer"));
const TicketActionsDialog = lazy(() => import("./TicketActionsDialog"));

/** Proyecta únicamente metadatos públicos seguros hacia ShareTicketDrawer (jamás `qrPayload` ni `shortCode`). */
function toPublicShareInput(ticket: WalletTicketPass): ShareTicketInput {
  return {
    orderCode: ticket.orderCode,
    eventSlug: ticket.eventSlug,
    eventTitle: ticket.eventTitle,
    organizerName: ticket.organizerName,
    tierLabel: ticket.tierLabel,
    venue: ticket.venue,
    city: ticket.city,
    month: ticket.month,
    day: ticket.day,
    dateLabel: ticket.dateLabel,
    seatLabel: ticket.seatLabel,
    status: ticket.status,
    stampSublabel: ticket.stampSublabel,
  };
}

interface WakeLockSentinelLike {
  release(): Promise<void>;
}

function readWakeLockRequester(): ((type: "screen") => Promise<WakeLockSentinelLike>) | null {
  if (typeof navigator === "undefined") return null;
  const wakeLock: unknown = Reflect.get(navigator, "wakeLock");
  if (!wakeLock || typeof wakeLock !== "object") return null;
  const requestFn: unknown = Reflect.get(wakeLock, "request");
  if (typeof requestFn !== "function") return null;
  return (type: "screen") =>
    (requestFn as (kind: "screen") => Promise<WakeLockSentinelLike>).call(wakeLock, type);
}

interface TicketQrSvgProps {
  readonly payload: string;
  readonly label: string;
  readonly sizePx: number;
  readonly className?: string | undefined;
}

function TicketQrSvg({ payload, label, sizePx, className }: TicketQrSvgProps) {
  const qr = useMemo(() => encodeQrSvgData(payload, 4), [payload]);
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-label={label}
      width={sizePx}
      height={sizePx}
      viewBox={`0 0 ${qr.viewBoxSize} ${qr.viewBoxSize}`}
      shapeRendering="crispEdges"
      data-qr-version={qr.version}
      data-qr-payload-prefix={payload.slice(0, 12)}
      style={{ forcedColorAdjust: "none" }}
      className={className}
    >
      <rect width={qr.viewBoxSize} height={qr.viewBoxSize} fill="#FFFFFF" />
      <path d={qr.pathD} fill="#000000" />
    </svg>
  );
}

type WalletLoadState = "loading" | "ready" | "unauthenticated" | "error";

function resolveApiBaseUrl(): string {
  const configured = import.meta.env.VITE_API_CORE_URL;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return configured.trim().replace(/\/+$/, "");
  }
  return "";
}

function resolveMeTicketsUrl(): string {
  return `${resolveApiBaseUrl()}/api/v1/me/tickets`;
}

export interface TicketsWalletViewProps {
  readonly initialTickets?: readonly WalletTicketPass[] | undefined;
  readonly forceEmpty?: boolean | undefined;
  readonly demoMode?: boolean | undefined;
}

export default function TicketsWalletView({
  initialTickets,
  forceEmpty = false,
  demoMode = false,
}: TicketsWalletViewProps) {
  const hasExplicitTickets = initialTickets !== undefined;
  const [fetchedTickets, setFetchedTickets] = useState<readonly WalletTicketPass[]>(
    () => initialTickets ?? [],
  );
  const [loadState, setLoadState] = useState<WalletLoadState>(() =>
    forceEmpty || hasExplicitTickets ? "ready" : "loading",
  );
  const [reloadNonce, setReloadNonce] = useState(0);
  const [scope, setScope] = useState<WalletTabScope>("upcoming");
  const [gateBrightness, setGateBrightness] = useState(false);
  const [focusedTicketId, setFocusedTicketId] = useState<string | null>(null);
  const [shareTicket, setShareTicket] = useState<ShareTicketInput | null>(null);
  const [actionDialog, setActionDialog] = useState<{
    readonly mode: "transfer" | "resale";
    readonly ticket: WalletTicketPass;
  } | null>(null);
  const [walletActionBusyId, setWalletActionBusyId] = useState<string | null>(null);
  const [walletBanner, setWalletBanner] = useState<{
    readonly tone: "success" | "danger" | "info";
    readonly title: string;
    readonly description: string;
  } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const shareTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (forceEmpty) {
      setFetchedTickets([]);
      setLoadState("ready");
      return;
    }
    if (hasExplicitTickets) {
      setFetchedTickets(initialTickets ?? []);
      setLoadState("ready");
      return;
    }

    const isDev = Boolean(import.meta.env.DEV);
    const hostname = typeof window !== "undefined" ? window.location.hostname : undefined;
    const demoEligible = isDemoFallbackEligible({
      isDev,
      demoRequested: demoMode,
      hostname,
    });

    if (demoMode && demoEligible) {
      setFetchedTickets(DEMO_WALLET_TICKETS);
      setLoadState("ready");
      return;
    }

    const controller = new AbortController();
    setLoadState("loading");

    void fetch(resolveMeTicketsUrl(), {
      method: "GET",
      credentials: "include",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    })
      .then(async (res) => {
        if (controller.signal.aborted) {
          await res.body?.cancel().catch(() => undefined);
          return;
        }
        if (res.status === 401 || res.status === 403) {
          await res.body?.cancel().catch(() => undefined);
          setFetchedTickets([]);
          setLoadState("unauthenticated");
          return;
        }
        if (res.ok) {
          const payload: unknown = await res.json().catch(() => null);
          const parsed = parseWalletTicketsResponse(payload);
          if (parsed !== null) {
            setFetchedTickets(parsed);
            setLoadState("ready");
            return;
          }
        } else {
          await res.body?.cancel().catch(() => undefined);
        }
        if (isDev) {
          setFetchedTickets(DEMO_WALLET_TICKETS);
          setLoadState("ready");
        } else {
          setFetchedTickets([]);
          setLoadState("error");
        }
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        if (isDev) {
          setFetchedTickets(DEMO_WALLET_TICKETS);
          setLoadState("ready");
        } else {
          setFetchedTickets([]);
          setLoadState("error");
        }
      });

    return () => {
      controller.abort();
    };
  }, [demoMode, forceEmpty, hasExplicitTickets, initialTickets, reloadNonce]);

  useEffect(() => {
    if (forceEmpty || loadState !== "ready") {
      setGateBrightness(false);
    }
  }, [forceEmpty, loadState]);

  const releaseWakeLock = useCallback(() => {
    const sentinel = wakeLockRef.current;
    wakeLockRef.current = null;
    if (sentinel) {
      void sentinel.release().catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (!gateBrightness) {
      releaseWakeLock();
      return;
    }

    let cancelled = false;
    const requestWakeLock = readWakeLockRequester();
    if (requestWakeLock) {
      void requestWakeLock("screen")
        .then((sentinel) => {
          if (cancelled) {
            void sentinel.release().catch(() => {});
          } else {
            wakeLockRef.current = sentinel;
          }
        })
        .catch(() => {
          // Navegador sin soporte o pestaña sin permiso de Wake Lock
        });
    }

    return () => {
      cancelled = true;
      releaseWakeLock();
    };
  }, [gateBrightness, releaseWakeLock]);

  const activeTickets = useMemo<readonly WalletTicketPass[]>(
    () => (forceEmpty ? [] : hasExplicitTickets ? (initialTickets ?? []) : fetchedTickets),
    [fetchedTickets, forceEmpty, hasExplicitTickets, initialTickets],
  );

  const summary = useMemo(() => computeWalletOrderSummary(activeTickets), [activeTickets]);

  const visibleTickets = useMemo(
    () => filterWalletTicketsByScope(activeTickets, scope),
    [activeTickets, scope],
  );

  const spotlightTicket = useMemo(() => {
    if (visibleTickets.length === 0) return activeTickets[0] ?? null;
    if (focusedTicketId) {
      const match = visibleTickets.find((t) => t.id === focusedTicketId);
      if (match) return match;
    }
    return visibleTickets[0] ?? null;
  }, [activeTickets, focusedTicketId, visibleTickets]);

  const hasTickets = activeTickets.length > 0;

  const handleToggleGateBrightness = () => {
    if (!hasTickets) return;
    setGateBrightness((prev) => {
      const next = !prev;
      setAnnouncement(
        next
          ? "Modo brillo de puerta activado: código QR ampliado en alto contraste sobre fondo blanco."
          : "Modo brillo de puerta desactivado.",
      );
      return next;
    });
  };

  const handleFocusTicketInGateMode = (ticket: WalletTicketPass) => {
    setFocusedTicketId(ticket.id);
    setGateBrightness(true);
    setAnnouncement(
      `Mostrando pase ${ticket.shortCode} de ${ticket.eventTitle} en modo brillo de puerta.`,
    );
  };

  const handleOpenShareDrawer = (ticket: WalletTicketPass, trigger: HTMLButtonElement) => {
    shareTriggerRef.current = trigger;
    setShareTicket(toPublicShareInput(ticket));
  };

  const handleCloseShareDrawer = useCallback(() => {
    setShareTicket(null);
    const trigger = shareTriggerRef.current;
    shareTriggerRef.current = null;
    if (trigger && trigger.isConnected) {
      trigger.focus();
    }
  }, []);

  const handleDownloadAppleWallet = async (ticket: WalletTicketPass) => {
    if (walletActionBusyId) return;
    setWalletActionBusyId(`apple-${ticket.id}`);
    setWalletBanner(null);
    try {
      const res = await fetch(
        `${resolveApiBaseUrl()}/api/v1/tickets/${encodeURIComponent(ticket.id)}/wallet/apple.pkpass`,
        { method: "GET", credentials: "include" },
      );
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        setWalletBanner({
          tone: "danger",
          title: "No se pudo descargar el pase Apple Wallet",
          description:
            res.status === 401
              ? "Inicia sesión para descargar tu archivo .pkpass firmado."
              : "El pase .pkpass no está disponible para este boleto de demostración o servidor sin firmar.",
        });
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `eventos-now-${ticket.shortCode}.pkpass`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setWalletBanner({
        tone: "success",
        title: "Pase Apple Wallet descargado",
        description: `Archivo eventos-now-${ticket.shortCode}.pkpass listo para agregar a Wallet.`,
      });
    } catch {
      setWalletBanner({
        tone: "danger",
        title: "Error de conexión",
        description: "No pudimos conectar con el servicio de Apple Wallet.",
      });
    } finally {
      setWalletActionBusyId(null);
    }
  };

  const handleOpenGoogleWallet = async (ticket: WalletTicketPass) => {
    if (walletActionBusyId) return;
    setWalletActionBusyId(`google-${ticket.id}`);
    setWalletBanner(null);
    try {
      const res = await fetch(
        `${resolveApiBaseUrl()}/api/v1/tickets/${encodeURIComponent(ticket.id)}/wallet/google`,
        { method: "GET", credentials: "include", headers: { Accept: "application/json" } },
      );
      const payload: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        setWalletBanner({
          tone: "danger",
          title: "No se pudo abrir Google Wallet",
          description:
            res.status === 401
              ? "Inicia sesión para guardar este boleto en Google Wallet."
              : "Google Wallet no está disponible para este boleto en este entorno.",
        });
        return;
      }
      const saveUrl: unknown =
        payload && typeof payload === "object" ? Reflect.get(payload, "saveUrl") : null;
      if (typeof saveUrl === "string" && saveUrl.startsWith("https://pay.google.com/gp/v/save/")) {
        window.open(saveUrl, "_blank", "noopener,noreferrer");
        setWalletBanner({
          tone: "success",
          title: "Enlace Google Wallet listo",
          description: "Se abrió Google Wallet en una pestaña nueva para guardar tu entrada.",
        });
      }
    } catch {
      setWalletBanner({
        tone: "danger",
        title: "Error de conexión",
        description: "No pudimos conectar con el servicio de Google Wallet.",
      });
    } finally {
      setWalletActionBusyId(null);
    }
  };

  const tabItems = useMemo(
    () => [
      {
        value: "upcoming" as const,
        label: "Próximos",
        badge: String(summary.upcomingCount),
      },
      {
        value: "past" as const,
        label: "Pasados",
        badge: String(summary.pastCount),
      },
    ],
    [summary.pastCount, summary.upcomingCount],
  );

  return (
    <section
      aria-labelledby="tickets-wallet-heading"
      data-gate-brightness={gateBrightness ? "on" : "off"}
      className="mx-auto min-w-0 max-w-5xl space-y-6 py-2 sm:py-6"
    >
      {/* Región viva centralizada para cambios de modo brillo y foco de pase */}
      <span role="status" aria-live="polite" className="ev-sr-only">
        {announcement}
      </span>

      {/* Cabecera de Billetera OLED v2.2.0 */}
      <header className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Chip liveDot tone="live">
              QR Ed25519 Offline-First
            </Chip>
            <Chip tone="neutral">Billetera verificada</Chip>
          </div>

          <h1
            id="tickets-wallet-heading"
            className="m-0 text-2xl font-bold tracking-[-0.03em] text-[var(--ev-on-bg)] sm:text-3xl"
            style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
          >
            Mis boletos
          </h1>

          <p className="m-0 max-w-2xl text-sm leading-relaxed text-[var(--ev-secondary)]">
            Tus accesos firmados criptográficamente con Ed25519 funcionan incluso sin señal en
            puerta. Activa el modo brillo de puerta para acelerar el escaneo.
          </p>
        </div>

        {loadState === "ready" && hasTickets ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              variant={gateBrightness ? "primary" : "surface"}
              size="md"
              shape="pill"
              active={gateBrightness}
              aria-pressed={gateBrightness}
              data-testid="gate-brightness-toggle"
              leftIcon={<Sun className="size-4" aria-hidden="true" />}
              onClick={handleToggleGateBrightness}
            >
              {gateBrightness ? "Brillo de puerta activo" : "Modo brillo de puerta"}
            </Button>
          </div>
        ) : null}
      </header>

      {loadState === "loading" ? (
        <div
          aria-busy="true"
          data-testid="wallet-loading-state"
          className="space-y-6"
        >
          <p className="ev-sr-only">Cargando tus boletos verificados…</p>
          <div
            aria-hidden="true"
            className="h-[8.5rem] rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)]"
          />
          <div className="h-11 w-64 rounded-full bg-[var(--ev-surface-low)]" aria-hidden="true" />
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2" aria-hidden="true">
            <div className="h-[19rem] rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)]" />
            <div className="h-[19rem] rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)]" />
          </div>
        </div>
      ) : loadState === "unauthenticated" ? (
        <Surface
          elevation="low"
          data-testid="wallet-signin-cta"
          className="min-w-0 space-y-4 p-6 text-center sm:p-8"
        >
          <div className="mx-auto max-w-md space-y-2">
            <h2 className="m-0 text-lg font-bold text-[var(--ev-on-bg)]">
              Inicia sesión para ver tus boletos
            </h2>
            <p className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]">
              Accede con tu correo, Passkey, Apple o Google para abrir tu billetera y vincular
              compras realizadas como invitado.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            <a
              href="/login?redirectTo=/tickets"
              data-testid="wallet-signin-link"
              className="ev-btn inline-flex min-h-11 items-center justify-center rounded-full bg-[var(--ev-primary)] px-6 py-2.5 text-sm font-semibold text-[var(--ev-on-primary)] no-underline shadow-[var(--ev-shadow-xs)]"
            >
              Iniciar sesión
            </a>
            <Link
              to="/"
              className="ev-btn inline-flex min-h-11 items-center justify-center rounded-full border border-[var(--ev-outline-variant)] bg-transparent px-5 py-2.5 text-sm font-medium text-[var(--ev-on-bg)] no-underline"
            >
              Explorar cartelera
            </Link>
          </div>
        </Surface>
      ) : loadState === "error" ? (
        <Surface
          elevation="low"
          data-testid="wallet-error-state"
          className="min-w-0 space-y-4 p-6 text-center sm:p-8"
        >
          <div className="mx-auto max-w-md space-y-2">
            <h2 className="m-0 text-lg font-bold text-[var(--ev-on-bg)]">
              No pudimos cargar tu billetera
            </h2>
            <p className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]">
              Verifica tu conexión o vuelve a iniciar sesión para consultar tus boletos emitidos.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            <Button
              variant="primary"
              size="md"
              shape="pill"
              onClick={() => setReloadNonce((n) => n + 1)}
            >
              Reintentar
            </Button>
            <a
              href="/login?redirectTo=/tickets"
              className="ev-btn inline-flex min-h-11 items-center justify-center rounded-full border border-[var(--ev-outline-variant)] bg-transparent px-5 py-2.5 text-sm font-medium text-[var(--ev-on-bg)] no-underline"
            >
              Iniciar sesión
            </a>
          </div>
        </Surface>
      ) : (
        <>
          {walletBanner ? (
            <Banner
              tone={walletBanner.tone}
              title={walletBanner.title}
              description={walletBanner.description}
              onDismiss={() => setWalletBanner(null)}
            />
          ) : null}

          {/* Panel de Alto Contraste para Escaneo en Puerta (MWG component-specific-light-dark-theme) */}
          {gateBrightness && spotlightTicket ? (
        <section
          aria-labelledby="gate-brightness-heading"
          data-testid="gate-brightness-panel"
          style={{
            colorScheme: "light",
            backgroundColor: "#FFFFFF",
            color: "#09090B",
          }}
          className="min-w-0 rounded-[var(--ev-radius-lg)] border-2 border-[#09090B] p-5 shadow-[var(--ev-shadow-md)] sm:p-6"
        >
          <div className="grid min-w-0 items-center gap-6 sm:grid-cols-[auto_minmax(0,1fr)]">
            <div
              className="mx-auto flex shrink-0 flex-col items-center justify-center rounded-[var(--ev-radius-md)] border-2 border-[#09090B] bg-[#FFFFFF] p-3"
              style={{ backgroundColor: "#FFFFFF", color: "#000000" }}
            >
              <TicketQrSvg
                payload={spotlightTicket.qrPayload}
                label={`Código QR de alto contraste Ed25519 para ${spotlightTicket.eventTitle}, código ${spotlightTicket.shortCode}`}
                sizePx={208}
                className="block size-52 max-w-full"
              />
              <span
                className="ev-tabular mt-2 text-xs font-bold tracking-wider uppercase"
                style={{ color: "#09090B" }}
              >
                {spotlightTicket.shortCode}
              </span>
            </div>

            <div className="min-w-0 space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className="inline-flex items-center gap-1.5 rounded-full border border-[#09090B] px-2.5 py-1 text-xs font-bold uppercase"
                  style={{ backgroundColor: "#09090B", color: "#FFFFFF" }}
                >
                  <Sun className="size-3.5" aria-hidden="true" />
                  Modo brillo de puerta
                </span>
                <span
                  className="ev-tabular text-xs font-semibold"
                  style={{ color: "#27272A" }}
                >
                  Orden {spotlightTicket.orderCode}
                </span>
              </div>

              <h2
                id="gate-brightness-heading"
                className="m-0 min-w-0 [overflow-wrap:anywhere] text-xl font-bold tracking-[-0.02em]"
                style={{ color: "#09090B" }}
              >
                {spotlightTicket.eventTitle}
              </h2>

              <p className="m-0 text-sm font-medium" style={{ color: "#27272A" }}>
                {spotlightTicket.tierLabel} · {spotlightTicket.dateLabel}
              </p>

              <dl className="m-0 grid grid-cols-1 gap-2 border-t border-[#D4D4D8] pt-3 text-xs sm:grid-cols-2">
                <div className="min-w-0">
                  <dt className="font-semibold uppercase" style={{ color: "#3F3F46" }}>
                    Titular
                  </dt>
                  <dd className="m-0 truncate font-bold" style={{ color: "#09090B" }}>
                    {spotlightTicket.holderName}
                  </dd>
                </div>
                <div className="min-w-0">
                  <dt className="font-semibold uppercase" style={{ color: "#3F3F46" }}>
                    Recinto y acceso
                  </dt>
                  <dd className="m-0 truncate font-bold" style={{ color: "#09090B" }}>
                    {spotlightTicket.seatLabel ?? spotlightTicket.venue}
                  </dd>
                </div>
              </dl>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleToggleGateBrightness}
                  style={{ backgroundColor: "#09090B", color: "#FFFFFF" }}
                  className="ev-btn min-h-11 rounded-full px-4 py-2 text-xs font-semibold sm:min-h-10"
                >
                  Cerrar modo brillo
                </button>
              </div>
            </div>
          </div>
        </section>
      ) : null}

      {/* Resumen de Orden y Totales en tabular-nums (PROFECO transparente) */}
      <Surface elevation="low" className="min-w-0 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldCheck className="size-4 shrink-0 text-[var(--ev-success)]" aria-hidden="true" />
            <h2 className="m-0 text-base font-semibold text-[var(--ev-on-bg)]">
              Resumen de órdenes verificadas
            </h2>
          </div>
          <span className="ev-tabular text-xs font-medium text-[var(--ev-muted)]">
            {summary.ticketCount === 1 ? "1 boleto emitido" : `${summary.ticketCount} boletos emitidos`}
          </span>
        </div>

        <dl
          data-testid="wallet-order-summary"
          className="m-0 grid grid-cols-2 gap-3 border-t border-[var(--ev-outline-variant)] pt-3 sm:grid-cols-4"
        >
          <div className="min-w-0">
            <dt className="truncate text-xs text-[var(--ev-secondary)]">Próximos</dt>
            <dd className="ev-tabular m-0 mt-0.5 text-base font-bold text-[var(--ev-on-bg)]">
              {summary.upcomingCount}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="truncate text-xs text-[var(--ev-secondary)]">Subtotal boletos</dt>
            <dd className="ev-tabular m-0 mt-0.5 text-base font-bold text-[var(--ev-on-bg)]">
              {summary.subtotalFormatted}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="truncate text-xs text-[var(--ev-secondary)]">Servicio + IVA 16%</dt>
            <dd className="ev-tabular m-0 mt-0.5 text-base font-bold text-[var(--ev-on-bg)]">
              {summary.feesAndVatFormatted}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="truncate text-xs text-[var(--ev-secondary)]">Total pagado</dt>
            <dd className="ev-tabular m-0 mt-0.5 text-base font-bold text-[var(--ev-success)]">
              {summary.totalPaidFormatted}
            </dd>
          </div>
        </dl>
      </Surface>

      {/* Selector de Pestañas Próximos / Pasados */}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <Tabs<WalletTabScope>
          label="Filtrar boletos por vigencia"
          items={tabItems}
          value={scope}
          onChange={(nextScope) => {
            setScope(nextScope);
            setFocusedTicketId(null);
          }}
        />

        <div className="flex items-center gap-2 text-xs text-[var(--ev-muted)]">
          <Ticket className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="ev-tabular">
            {visibleTickets.length}{" "}
            {visibleTickets.length === 1 ? "pase en esta vista" : "pases en esta vista"}
          </span>
        </div>
      </div>

      {/* Lista de Pases Digitales o Estado Vacío Lazy */}
      <div
        role="tabpanel"
        aria-label={scope === "upcoming" ? "Boletos próximos" : "Boletos pasados"}
        className="min-w-0"
      >
        <h2 className="ev-sr-only">
          {scope === "upcoming" ? "Boletos próximos" : "Boletos pasados"}
        </h2>

        {visibleTickets.length === 0 ? (
          <Suspense
            fallback={
              <Surface elevation="low" className="min-h-56 p-6 text-center">
                <p className="m-0 text-sm text-[var(--ev-secondary)]">
                  Cargando estado de tu billetera…
                </p>
              </Surface>
            }
          >
            <TicketsEmptyState scope={scope} />
          </Suspense>
        ) : (
          <ul
            role="list"
            className="m-0 grid list-none grid-cols-1 gap-5 p-0 lg:grid-cols-2"
          >
            {visibleTickets.map((ticket) => {
              const isSpotlight = gateBrightness && spotlightTicket?.id === ticket.id;
              return (
                <li key={ticket.id} className="flex min-w-0 flex-col">
                  <TicketPass
                    className="flex-1"
                    eventTitle={ticket.eventTitle}
                    tierLabel={ticket.tierLabel}
                    holderName={ticket.holderName}
                    venue={ticket.venue}
                    month={ticket.month}
                    day={ticket.day}
                    seatLabel={ticket.seatLabel}
                    code={ticket.shortCode}
                    status={ticket.status}
                    stampSublabel={ticket.stampSublabel}
                    qrSlot={
                      <TicketQrSvg
                        payload={ticket.qrPayload}
                        label={`Código QR Ed25519 para ${ticket.eventTitle}, folio ${ticket.shortCode}`}
                        sizePx={80}
                        className="block size-20 max-w-full"
                      />
                    }
                    actions={
                      <>
                        <Button
                          variant={isSpotlight ? "primary" : "surface"}
                          size="sm"
                          shape="pill"
                          leftIcon={<Sun className="size-3.5" aria-hidden="true" />}
                          aria-label={
                            isSpotlight
                              ? `En brillo · ${ticket.eventTitle}`
                              : `Ampliar QR · ${ticket.eventTitle}`
                          }
                          onClick={() => handleFocusTicketInGateMode(ticket)}
                        >
                          {isSpotlight ? "En brillo" : "Ampliar QR"}
                        </Button>

                        <CopyButton
                          value={ticket.shortCode}
                          label="Copiar folio"
                          copiedLabel="Folio copiado"
                          size="sm"
                        />

                        <Button
                          variant="surface"
                          size="sm"
                          shape="pill"
                          data-testid={`share-ticket-btn-${ticket.shortCode}`}
                          leftIcon={<Share2 className="size-3.5" aria-hidden="true" />}
                          onClick={(event) =>
                            handleOpenShareDrawer(ticket, event.currentTarget)
                          }
                        >
                          Compartir
                          <span className="ev-sr-only">
                            {" "}
                            entrada / Story · {ticket.eventTitle}
                          </span>
                        </Button>

                        <Link
                          to="/e/$slug"
                          params={{ slug: ticket.eventSlug }}
                          className="ev-btn inline-flex min-h-11 items-center justify-center rounded-full border border-[var(--ev-outline-variant)] bg-transparent px-3 py-1.5 text-xs font-medium text-[var(--ev-on-bg)] no-underline sm:min-h-9"
                        >
                          Ver show
                          <span className="ev-sr-only"> {ticket.eventTitle}</span>
                        </Link>
                      </>
                    }
                  />
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-[var(--ev-muted)]">
                    <span className="ev-tabular truncate">
                      Orden {ticket.orderCode} · {ticket.paymentMethodLabel}
                    </span>
                    <span className="ev-tabular shrink-0 font-semibold text-[var(--ev-secondary)]">
                      {formatMxnCents(cents(ticket.totalPaidCents))}
                    </span>
                  </div>

                  {ticket.scope === "upcoming" &&
                  (ticket.status === "valid" ||
                    ticket.status === "vip-table" ||
                    ticket.status === "courtesy") ? (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5 px-1">
                      <Button
                        type="button"
                        variant="surface"
                        size="sm"
                        shape="pill"
                        disabled={walletActionBusyId === `apple-${ticket.id}`}
                        data-testid={`apple-wallet-btn-${ticket.shortCode}`}
                        leftIcon={<Wallet className="size-3.5" aria-hidden="true" />}
                        onClick={() => {
                          void handleDownloadAppleWallet(ticket);
                        }}
                      >
                        Apple Wallet
                      </Button>
                      <Button
                        type="button"
                        variant="surface"
                        size="sm"
                        shape="pill"
                        disabled={walletActionBusyId === `google-${ticket.id}`}
                        data-testid={`google-wallet-btn-${ticket.shortCode}`}
                        leftIcon={<Wallet className="size-3.5" aria-hidden="true" />}
                        onClick={() => {
                          void handleOpenGoogleWallet(ticket);
                        }}
                      >
                        Google Wallet
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        shape="pill"
                        data-testid={`transfer-ticket-btn-${ticket.shortCode}`}
                        leftIcon={<ArrowRightLeft className="size-3.5" aria-hidden="true" />}
                        onClick={() => setActionDialog({ mode: "transfer", ticket })}
                      >
                        Transferir
                      </Button>
                      {ticket.subtotalCents > 0 ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          shape="pill"
                          data-testid={`resale-ticket-btn-${ticket.shortCode}`}
                          leftIcon={<Tag className="size-3.5" aria-hidden="true" />}
                          onClick={() => setActionDialog({ mode: "resale", ticket })}
                        >
                          Reventa oficial
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {actionDialog ? (
        <Suspense fallback={null}>
          <TicketActionsDialog
            open
            mode={actionDialog.mode}
            ticket={actionDialog.ticket}
            onClose={() => setActionDialog(null)}
            onCompleted={(msg) => {
              setWalletBanner({
                tone: "success",
                title:
                  actionDialog.mode === "transfer"
                    ? "Transferencia iniciada"
                    : "Publicado en reventa oficial",
                description: msg,
              });
              setAnnouncement(msg);
            }}
          />
        </Suspense>
      ) : null}

      {/* Drawer lazy-loaded estrictamente al pulsar "Compartir" (0 bytes en carga inicial de /tickets) */}
      {shareTicket ? (
        <Suspense
          fallback={
            <div
              role="status"
              aria-live="polite"
              className="fixed top-4 right-4 z-50 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] px-4 py-2 text-xs font-medium text-[var(--ev-on-bg)] shadow-[var(--ev-shadow-md)]"
            >
              Preparando tarjeta compartible…
            </div>
          }
        >
          <ShareTicketDrawer
            open
            ticket={shareTicket}
            onClose={handleCloseShareDrawer}
          />
        </Suspense>
      ) : null}
        </>
      )}
    </section>
  );
}
