/**
 * F1-007 — Vista de Billetera Digital `/tickets` (RF-06, ADR-009, ADR-012).
 * Identidad OLED v2.2.0 (`@eventos/ui`: `TicketPass`, `Button`, `Chip`, `CopyButton`, `Surface`, `Tabs`).
 * - QR SVG real determinista ISO/IEC 18004 (`qr-svg.ts`, 0 deps) sobre fondo `#FFFFFF` puro.
 * - Modo brillo de puerta (`aria-pressed` + superficie de alto contraste `color-scheme: light` + Screen Wake Lock).
 * - Pestañas Próximos / Pasados, resumen de órdenes en `tabular-nums` y estado vacío lazy (`TicketsEmptyState`).
 * - Cumple Modern Web Guidance, WCAG 2.2 AA (0 violaciones dark/light) y mobile 390px 0px overflow.
 */

import { Banner, Button, Dialog, IconSwapButton, Skeleton, Surface, Tabs, TicketPass } from "@eventos/ui";
import { Link } from "@tanstack/react-router";
import {
  ArrowRightLeft,
  Check,
  Copy,
  ExternalLink,
  MoreHorizontal,
  Share2,
  Sun,
  Tag,
  Wallet,
} from "lucide-react";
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
  const [menuTicket, setMenuTicket] = useState<WalletTicketPass | null>(null);
  const [copiedFolioCode, setCopiedFolioCode] = useState<string | null>(null);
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
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const actionTriggerRef = useRef<HTMLElement | null>(null);
  const gateOriginRef = useRef<HTMLElement | null>(null);
  const gatePanelRef = useRef<HTMLElement | null>(null);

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

  const handleToggleGateBrightness = (origin?: HTMLElement | null) => {
    if (!hasTickets) return;
    if (origin) gateOriginRef.current = origin;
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

  const handleFocusTicketInGateMode = (ticket: WalletTicketPass, origin?: HTMLElement | null) => {
    if (origin) gateOriginRef.current = origin;
    setFocusedTicketId(ticket.id);
    setGateBrightness(true);
    setAnnouncement(
      `Mostrando pase ${ticket.shortCode} de ${ticket.eventTitle} en modo brillo de puerta.`,
    );
  };

  // Revelado radial/origen suave al activar Modo Brillo en Puerta (respeta prefers-reduced-motion)
  useEffect(() => {
    if (!gateBrightness) return;
    const panel = gatePanelRef.current;
    if (!panel || typeof panel.animate !== "function") return;
    const reduced =
      document.documentElement.dataset.reducedMotion === "true" ||
      document.documentElement.dataset.motion === "studio" ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduced) return;

    const origin = gateOriginRef.current;
    let startTransform = "scale(0.95) translateY(8px)";
    if (origin && origin.isConnected) {
      const oRect = origin.getBoundingClientRect();
      const pRect = panel.getBoundingClientRect();
      if (oRect.width > 0 && pRect.width > 0) {
        const dx = Math.max(-48, Math.min(48, (oRect.left + oRect.width / 2 - (pRect.left + pRect.width / 2)) * 0.25));
        const dy = Math.max(-36, Math.min(36, (oRect.top + oRect.height / 2 - (pRect.top + pRect.height / 2)) * 0.25));
        startTransform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(0.93)`;
      }
    }
    const anim = panel.animate(
      [
        { opacity: 0, transform: startTransform },
        { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
      ],
      { duration: 240, easing: "cubic-bezier(0.23, 1, 0.32, 1)", fill: "backwards" },
    );
    return () => {
      try {
        anim.cancel();
      } catch {
        // noop
      }
    };
  }, [gateBrightness, focusedTicketId]);

  const handleOpenShareDrawer = (ticket: WalletTicketPass, trigger: HTMLButtonElement | null) => {
    shareTriggerRef.current = trigger;
    setShareTicket(toPublicShareInput(ticket));
  };

  const handleCopyFolio = async (code: string) => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
      }
      setCopiedFolioCode(code);
      setAnnouncement(`Folio ${code} copiado.`);
      window.setTimeout(() => {
        setCopiedFolioCode((prev) => (prev === code ? null : prev));
      }, 2000);
    } catch {
      // portapapeles no disponible
    }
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
      className="mx-auto min-h-[46rem] min-w-0 max-w-5xl space-y-6 py-2 sm:py-6"
    >
      {/* Región viva centralizada para cambios de modo brillo y foco de pase */}
      <span role="status" aria-live="polite" className="ev-sr-only">
        {announcement}
      </span>

      {/* Cabecera limpia y móvil-primero */}
      <header className="flex min-h-[4.25rem] min-w-0 flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h1
            id="tickets-wallet-heading"
            className="m-0 text-2xl font-bold tracking-[-0.03em] text-[var(--ev-on-bg)] sm:text-3xl"
            style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
          >
            Mis boletos
          </h1>

          <p className="m-0 text-sm text-[var(--ev-secondary)]">
            Toca el QR para ampliarlo en puerta.
          </p>
        </div>

        {loadState === "ready" && hasTickets ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              variant={gateBrightness ? "primary" : "surface"}
              size="sm"
              shape="pill"
              depth={gateBrightness ? "bright" : "cap"}
              ripple
              active={gateBrightness}
              aria-pressed={gateBrightness}
              data-testid="gate-brightness-toggle"
              leftIcon={<Sun className="size-4" aria-hidden="true" />}
              onClick={(event) => handleToggleGateBrightness(event.currentTarget)}
            >
              {gateBrightness ? "Brillo activo" : "Brillo en puerta"}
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
          <p className="ev-sr-only" role="status">Cargando tus boletos verificados…</p>
          <Skeleton variant="pill" className="h-11 w-60" />
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2" aria-hidden="true">
            <Skeleton variant="rect" className="h-[19rem] border border-[var(--ev-outline-variant)]" />
            <Skeleton variant="rect" className="h-[19rem] border border-[var(--ev-outline-variant)]" />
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
              Entra para ver tus boletos
            </h2>
            <p className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]">
              Inicia sesión con tu correo, Apple o Google para acceder a tus entradas.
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
          ref={gatePanelRef}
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
                  <dd className="m-0 font-bold [overflow-wrap:break-word]" style={{ color: "#09090B" }}>
                    {spotlightTicket.holderName}
                  </dd>
                </div>
                <div className="min-w-0">
                  <dt className="font-semibold uppercase" style={{ color: "#3F3F46" }}>
                    Acceso
                  </dt>
                  <dd className="m-0 font-bold [overflow-wrap:break-word]" style={{ color: "#09090B" }}>
                    {spotlightTicket.seatLabel ?? spotlightTicket.venue}
                  </dd>
                </div>
              </dl>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => handleToggleGateBrightness()}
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

          {/* Selector de Pestañas Próximos / Pasados inmediatamente arriba del pliegue */}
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
                  const isActivePass =
                    ticket.scope === "upcoming" &&
                    (ticket.status === "valid" ||
                      ticket.status === "vip-table" ||
                      ticket.status === "courtesy");

                  return (
                    <li key={ticket.id} className="ev-stage-enter flex min-w-0 flex-col">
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
                        onQrClick={(originEl) => handleFocusTicketInGateMode(ticket, originEl)}
                        qrActionLabel={`Ampliar QR en puerta · ${ticket.eventTitle}`}
                        qrSlot={
                          <TicketQrSvg
                            payload={ticket.qrPayload}
                            label={`Código QR de acceso para ${ticket.eventTitle}, folio ${ticket.shortCode}`}
                            sizePx={80}
                            className="block size-20 max-w-full"
                          />
                        }
                        actions={
                          <>
                            {isActivePass ? (
                              <Button
                                type="button"
                                variant="surface"
                                size="sm"
                                shape="pill"
                                depth="cap"
                                motion="spring-pop"
                                ripple
                                asyncState={walletActionBusyId === `apple-${ticket.id}` ? "loading" : "idle"}
                                loadingText="Descargando…"
                                data-testid={`apple-wallet-btn-${ticket.shortCode}`}
                                leftIcon={<Wallet className="size-3.5" aria-hidden="true" />}
                                onClick={() => {
                                  void handleDownloadAppleWallet(ticket);
                                }}
                              >
                                Apple Wallet
                              </Button>
                            ) : (
                              <Link
                                to="/e/$slug"
                                params={{ slug: ticket.eventSlug }}
                                className="ev-btn inline-flex min-h-11 items-center justify-center rounded-full border border-[var(--ev-outline-variant)] bg-transparent px-3.5 py-1.5 text-xs font-medium text-[var(--ev-on-bg)] no-underline sm:min-h-9"
                              >
                                Ver show
                                <span className="ev-sr-only"> {ticket.eventTitle}</span>
                              </Link>
                            )}

                            <button
                              type="button"
                              data-testid={`ticket-more-btn-${ticket.shortCode}`}
                              aria-label={`Más opciones para ${ticket.eventTitle}`}
                              onClick={(event) => {
                                menuTriggerRef.current = event.currentTarget;
                                setMenuTicket(ticket);
                              }}
                              className="ev-btn inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-2.5 text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface-high)] sm:min-h-9 sm:min-w-9"
                            >
                              <MoreHorizontal className="size-4" aria-hidden="true" />
                            </button>
                          </>
                        }
                      />
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Bottom sheet móvil con snap points y físicas devand-ui */}
          <Dialog
            open={Boolean(menuTicket)}
            onClose={() => setMenuTicket(null)}
            placement="sheet"
            animation="sheet-slide"
            originEl={menuTriggerRef.current}
            snapPoints={["half", "full"]}
            initialSnap="half"
            title={menuTicket?.eventTitle ?? "Opciones del boleto"}
            {...(menuTicket ? { description: `${menuTicket.tierLabel} · ${menuTicket.shortCode}` } : {})}
          >
            {menuTicket ? (
              <div
                data-testid={`ticket-actions-sheet-${menuTicket.shortCode}`}
                className="space-y-1.5 pb-1"
              >
                <button
                  type="button"
                  data-unfold-item=""
                  onClick={() => {
                    const target = menuTicket;
                    const trigger = menuTriggerRef.current;
                    setMenuTicket(null);
                    handleFocusTicketInGateMode(target, trigger);
                  }}
                  className="ev-btn flex min-h-12 w-full cursor-pointer items-center justify-start gap-3 rounded-[var(--ev-radius-md)] border border-transparent bg-transparent px-3 py-2.5 text-left text-sm font-medium text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface)]"
                >
                  <Sun className="size-4 shrink-0 text-[var(--ev-secondary)]" aria-hidden="true" />
                  <span>Ampliar QR en puerta</span>
                </button>

                <button
                  type="button"
                  data-unfold-item=""
                  data-testid={`share-ticket-btn-${menuTicket.shortCode}`}
                  onClick={() => {
                    const target = menuTicket;
                    const trigger = menuTriggerRef.current;
                    setMenuTicket(null);
                    handleOpenShareDrawer(target, trigger);
                  }}
                  className="ev-btn flex min-h-12 w-full cursor-pointer items-center justify-start gap-3 rounded-[var(--ev-radius-md)] border border-transparent bg-transparent px-3 py-2.5 text-left text-sm font-medium text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface)]"
                >
                  <Share2 className="size-4 shrink-0 text-[var(--ev-secondary)]" aria-hidden="true" />
                  <span>Compartir pase</span>
                </button>

                {menuTicket.scope === "upcoming" &&
                (menuTicket.status === "valid" ||
                  menuTicket.status === "vip-table" ||
                  menuTicket.status === "courtesy") ? (
                  <>
                    <button
                      type="button"
                      data-unfold-item=""
                      disabled={walletActionBusyId === `google-${menuTicket.id}`}
                      data-testid={`google-wallet-btn-${menuTicket.shortCode}`}
                      onClick={() => {
                        const target = menuTicket;
                        setMenuTicket(null);
                        void handleOpenGoogleWallet(target);
                      }}
                      className="ev-btn flex min-h-12 w-full cursor-pointer items-center justify-start gap-3 rounded-[var(--ev-radius-md)] border border-transparent bg-transparent px-3 py-2.5 text-left text-sm font-medium text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface)] disabled:opacity-50"
                    >
                      <Wallet className="size-4 shrink-0 text-[var(--ev-secondary)]" aria-hidden="true" />
                      <span>Guardar en Google Wallet</span>
                    </button>

                    <button
                      type="button"
                      data-unfold-item=""
                      data-testid={`transfer-ticket-btn-${menuTicket.shortCode}`}
                      onClick={() => {
                        const target = menuTicket;
                        actionTriggerRef.current = menuTriggerRef.current;
                        setMenuTicket(null);
                        setActionDialog({ mode: "transfer", ticket: target });
                      }}
                      className="ev-btn flex min-h-12 w-full cursor-pointer items-center justify-start gap-3 rounded-[var(--ev-radius-md)] border border-transparent bg-transparent px-3 py-2.5 text-left text-sm font-medium text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface)]"
                    >
                      <ArrowRightLeft className="size-4 shrink-0 text-[var(--ev-secondary)]" aria-hidden="true" />
                      <span>Transferir boleto</span>
                    </button>

                    {menuTicket.subtotalCents > 0 ? (
                      <button
                        type="button"
                        data-unfold-item=""
                        data-testid={`resale-ticket-btn-${menuTicket.shortCode}`}
                        onClick={() => {
                          const target = menuTicket;
                          actionTriggerRef.current = menuTriggerRef.current;
                          setMenuTicket(null);
                          setActionDialog({ mode: "resale", ticket: target });
                        }}
                        className="ev-btn flex min-h-12 w-full cursor-pointer items-center justify-start gap-3 rounded-[var(--ev-radius-md)] border border-transparent bg-transparent px-3 py-2.5 text-left text-sm font-medium text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface)]"
                      >
                        <Tag className="size-4 shrink-0 text-[var(--ev-secondary)]" aria-hidden="true" />
                        <span>Publicar en reventa oficial</span>
                      </button>
                    ) : null}
                  </>
                ) : null}

                <IconSwapButton
                  variant="ghost"
                  icon={<Copy className="size-4 text-[var(--ev-secondary)]" />}
                  swappedIcon={<Check className="size-4" />}
                  label={`Copiar folio (${menuTicket.shortCode})`}
                  swappedLabel="Folio copiado"
                  active={copiedFolioCode === menuTicket.shortCode}
                  onSwap={() => {
                    void handleCopyFolio(menuTicket.shortCode);
                  }}
                  className="flex min-h-12 w-full justify-start gap-3 rounded-[var(--ev-radius-md)] px-3 py-2.5 hover:bg-[var(--ev-surface)]"
                />

                <Link
                  to="/e/$slug"
                  params={{ slug: menuTicket.eventSlug }}
                  onClick={() => setMenuTicket(null)}
                  className="ev-btn flex min-h-12 w-full items-center justify-start gap-3 rounded-[var(--ev-radius-md)] border border-transparent bg-transparent px-3 py-2.5 text-left text-sm font-medium text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface)]"
                >
                  <ExternalLink className="size-4 shrink-0 text-[var(--ev-secondary)]" aria-hidden="true" />
                  <span>Ver evento</span>
                </Link>
              </div>
            ) : null}
          </Dialog>

      {actionDialog ? (
        <Suspense fallback={null}>
          <TicketActionsDialog
            open
            mode={actionDialog.mode}
            ticket={actionDialog.ticket}
            originEl={actionTriggerRef.current}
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
            originEl={shareTriggerRef.current}
            onClose={handleCloseShareDrawer}
          />
        </Suspense>
      ) : null}
        </>
      )}
    </section>
  );
}
