/**
 * Panel interactivo diferido (chunk lazy de `/e/$slug`):
 * Carrito mixto, código promocional, toggle SPEI vs Tarjeta, Turnstile fail-closed (`hold_create`),
 * hold atómico de 10 minutos con `Countdown` y `StickyActionBar` móvil.
 */

import { generateUuidV7 } from "@eventos/ticketing-domain/ids";
import {
  addCents,
  cents,
  formatMxnCents,
  toSafeNumber,
} from "@eventos/ticketing-domain/money";
import {
  Banner,
  Button,
  Chip,
  ChoiceGroup,
  Countdown,
  FeeBreakdown,
  Input,
  SlotText,
  StickyActionBar,
  Surface,
  toast,
  type ButtonAsyncState,
  type FeeLineItem,
} from "@eventos/ui";
import { ArrowDown, MapPin, ShieldCheck } from "lucide-react";
import {
  Suspense,
  lazy,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { useTurnstileWidget } from "../../utils/turnstile-loader";
import type {
  CartPricingSummary,
  StorefrontEventDetail,
  StorefrontPaymentMethod,
} from "./event-pricing";

const EventCheckoutStep = lazy(() => import("./EventCheckoutStep"));

export interface LockedSeatsSync {
  readonly seatLabels: readonly string[];
  readonly seatIds: readonly string[];
  readonly sessionId: string;
  readonly totalCents: number;
  readonly expiresAtIso: string;
}

interface ActiveHoldState {
  readonly holdId: string;
  readonly holdToken: string;
  readonly sessionId: string;
  readonly orderCode: string;
  readonly expiresAtMs: number;
}

const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveHoldsApiUrl(): string {
  const configured: unknown = import.meta.env.VITE_API_CORE_URL;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return `${configured.replace(/\/$/, "")}/api/v1/holds`;
  }
  return "/api/v1/holds";
}

function extractApiErrorMessage(payload: unknown, fallback: string): string {
  if (payload && typeof payload === "object") {
    const errObj: unknown = Reflect.get(payload, "error");
    if (errObj && typeof errObj === "object") {
      const msg: unknown = Reflect.get(errObj, "message");
      if (typeof msg === "string" && msg.trim().length > 0) {
        return msg;
      }
    }
  }
  return fallback;
}

function parseHoldSuccessPayload(
  payload: unknown,
  fallbackNowMs: number,
): ActiveHoldState | null {
  if (!payload || typeof payload !== "object") return null;
  const holdId: unknown = Reflect.get(payload, "holdId");
  const holdToken: unknown = Reflect.get(payload, "holdToken");
  const sessionId: unknown = Reflect.get(payload, "sessionId");
  const orderCode: unknown = Reflect.get(payload, "orderCode");
  const expiresAt: unknown = Reflect.get(payload, "expiresAt");
  if (
    typeof holdId !== "string" ||
    typeof holdToken !== "string" ||
    typeof sessionId !== "string" ||
    typeof orderCode !== "string"
  ) {
    return null;
  }
  const parsedExp = typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
  return {
    holdId,
    holdToken,
    sessionId,
    orderCode,
    expiresAtMs: Number.isNaN(parsedExp) ? fallbackNowMs + 600_000 : parsedExp,
  };
}

interface EventPurchasePanelProps {
  readonly detail: StorefrontEventDetail;
  readonly isPast: boolean;
  readonly pricing: CartPricingSummary | null;
  readonly method: StorefrontPaymentMethod;
  readonly onMethodChange: (next: StorefrontPaymentMethod) => void;
  readonly appliedPromoCode: string | null;
  readonly onAppliedPromoChange: (code: string | null) => void;
  readonly cartRevision: number;
  readonly lockedSeats?: LockedSeatsSync | null | undefined;
  readonly queuePassToken?: string | null | undefined;
  readonly onOpenSeatMap?: (() => void) | undefined;
  readonly onAnnounce: (msg: string) => void;
}

export default function EventPurchasePanel({
  detail,
  isPast,
  pricing,
  method,
  onMethodChange,
  appliedPromoCode,
  onAppliedPromoChange,
  cartRevision,
  lockedSeats,
  queuePassToken,
  onOpenSeatMap,
  onAnnounce,
}: EventPurchasePanelProps) {
  const { event } = detail;
  const hasSelection = Boolean(pricing);
  const isFreeOrder = Boolean(pricing && pricing.activeBreakdown.buyerTotalCents === 0n);

  const [promoInput, setPromoInput] = useState(appliedPromoCode ?? "");
  const [promoSubmitError, setPromoSubmitError] = useState<string | undefined>(undefined);
  const [holdSubmitState, setHoldSubmitState] = useState<ButtonAsyncState>("idle");
  const [activeHold, setActiveHold] = useState<ActiveHoldState | null>(null);
  const [holdSecondsLeft, setHoldSecondsLeft] = useState<number>(0);
  const [orderCompletedCode, setOrderCompletedCode] = useState<string | null>(null);
  const [holdFeedback, setHoldFeedback] = useState<{
    readonly tone: "info" | "success" | "warning" | "danger";
    readonly title: string;
    readonly description: string;
  } | null>(null);
  const [releasingHold, setReleasingHold] = useState(false);

  const turnstileContainerRef = useRef<HTMLDivElement | null>(null);
  const promoInputRef = useRef<HTMLInputElement | null>(null);
  const holdPanelRef = useRef<HTMLDivElement | null>(null);

  const holdTurnstile = useTurnstileWidget({
    containerRef: turnstileContainerRef,
    action: "hold_create",
    enabled: !isPast && hasSelection && !activeHold,
  });
  const resetTurnstileWidget = holdTurnstile.reset;

  // Limpiar estado de hold si cambia el carrito o el slug del evento
  useEffect(() => {
    setActiveHold(null);
    setOrderCompletedCode(null);
    setHoldSecondsLeft(0);
    setHoldSubmitState("idle");
    setHoldFeedback(null);
  }, [cartRevision, event.slug]);

  // Limpiar código promocional al cambiar de evento
  useEffect(() => {
    setPromoInput(appliedPromoCode ?? "");
    setPromoSubmitError(undefined);
  }, [event.slug, appliedPromoCode]);

  // Mover foco al panel de hold una vez React ha montado el nodo en el DOM
  useEffect(() => {
    if (activeHold) {
      holdPanelRef.current?.focus();
    }
  }, [activeHold]);

  // Cuenta regresiva exacta de 10 minutos (`600 s`) para el hold activo
  useEffect(() => {
    if (!activeHold || orderCompletedCode) return;
    const syncRemaining = () => {
      const rem = Math.max(0, Math.ceil((activeHold.expiresAtMs - Date.now()) / 1_000));
      setHoldSecondsLeft(rem);
      if (rem === 0) {
        resetTurnstileWidget();
        setActiveHold(null);
        setHoldSubmitState("idle");
        setHoldFeedback({
          tone: "warning",
          title: "Tu reserva de 10 minutos expiró",
          description:
            "Los lugares regresaron al inventario disponible. Puedes iniciar una nueva reserva si aún hay cupo.",
        });
        onAnnounce("Tu reserva de 10 minutos expiró.");
      }
    };

    syncRemaining();
    const intervalId = window.setInterval(syncRemaining, 1_000);
    return () => window.clearInterval(intervalId);
  }, [activeHold, orderCompletedCode, onAnnounce, resetTurnstileWidget]);

  const handleApplyPromo = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const candidate = promoInput.trim().toUpperCase();
    if (candidate.length < 2) {
      setPromoSubmitError("Ingresa un código promocional válido (ej. NOCHE10).");
      promoInputRef.current?.focus();
      return;
    }

    const rule = detail.promoRules.find((r) => r.code.toUpperCase() === candidate);
    if (!rule) {
      setPromoSubmitError(`El código "${candidate}" no es válido para este evento.`);
      onAppliedPromoChange(null);
      promoInputRef.current?.focus();
      return;
    }

    if (pricing) {
      const eligible = pricing.ticketSubtotalCents - pricing.promo2x1DiscountCents;
      if (eligible < rule.minPurchaseCents) {
        setPromoSubmitError(
          `El código "${rule.code}" requiere una compra mínima de ${formatMxnCents(rule.minPurchaseCents)}.`,
        );
        onAppliedPromoChange(null);
        promoInputRef.current?.focus();
        return;
      }
    }

    setPromoSubmitError(undefined);
    onAppliedPromoChange(rule.code);
    toast({
      title: `Código ${rule.code} aplicado`,
      description: rule.label,
      tone: "success",
      durationMs: 2800,
    });
    onAnnounce(`Código ${rule.code} aplicado: ${rule.label}.`);
  };

  const handleClearPromo = () => {
    setPromoInput("");
    onAppliedPromoChange(null);
    setPromoSubmitError(undefined);
    onAnnounce("Código promocional retirado.");
  };

  const handleReserveHold = async () => {
    if (!pricing || pricing.lines.length === 0 || isPast) return;
    setHoldFeedback(null);
    setHoldSubmitState("loading");

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Idempotency-Key": generateUuidV7(),
      };
      if (holdTurnstile.token.trim().length > 0) {
        headers["X-Turnstile-Token"] = holdTurnstile.token.trim();
      }
      if (lockedSeats?.sessionId) {
        headers["X-Session-Id"] = lockedSeats.sessionId;
      }
      if (queuePassToken && queuePassToken.trim().length > 0) {
        headers["X-Queue-Pass"] = queuePassToken.trim();
      }

      const validLockedSeatIds =
        lockedSeats?.seatIds.filter((id) => UUID_LIKE_RE.test(id)) ?? [];
      let attachedLockedIds = false;

      const res = await fetch(resolveHoldsApiUrl(), {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify({
          eventId: event.id,
          items: pricing.lines.map((line) => {
            const shouldAttachUnits =
              !attachedLockedIds &&
              validLockedSeatIds.length > 0 &&
              validLockedSeatIds.length === line.qty;
            if (shouldAttachUnits) attachedLockedIds = true;
            return {
              releaseId: line.phase.id,
              qty: line.qty,
              ...(shouldAttachUnits ? { inventoryUnitIds: validLockedSeatIds } : {}),
            };
          }),
          ...(pricing.promoCodeApplied ? { promoCode: pricing.promoCodeApplied.code } : {}),
          method: isFreeOrder ? "free" : method,
        }),
      });

      const payload: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        resetTurnstileWidget();
        setHoldSubmitState("idle");
        const message = extractApiErrorMessage(
          payload,
          res.status === 403
            ? "Completa la verificación anti-bot para apartar tus lugares por 10 minutos."
            : "No fue posible reservar tus lugares en este momento. Intenta nuevamente.",
        );
        setHoldFeedback({
          tone: res.status === 409 ? "warning" : "danger",
          title:
            res.status === 409
              ? "Disponibilidad actualizada"
              : res.status === 403
                ? "Verificación de seguridad requerida"
                : "No pudimos crear la reserva",
          description: message,
        });
        onAnnounce(message);
        return;
      }

      const parsed = parseHoldSuccessPayload(payload, Date.now());
      if (!parsed) {
        resetTurnstileWidget();
        setHoldSubmitState("idle");
        setHoldFeedback({
          tone: "danger",
          title: "Respuesta inesperada del servidor",
          description: "Intenta reservar nuevamente en unos segundos.",
        });
        return;
      }

      // Consumido el reto single-use en servidor: limpiar token y preparar widget para futuros reintentos
      resetTurnstileWidget();
      setActiveHold(parsed);
      setHoldSecondsLeft(Math.max(1, Math.ceil((parsed.expiresAtMs - Date.now()) / 1_000)));
      setHoldSubmitState("success");
      setHoldFeedback({
        tone: "success",
        title: `Reserva ${parsed.orderCode} activa por 10 minutos`,
        description:
          "Tus lugares están protegidos por 10 minutos. Completa el pago antes de que llegue a 00:00.",
      });
      toast({
        title: `Reserva ${parsed.orderCode} activa`,
        description: "Tienes 10 minutos para completar tu pago.",
        tone: "success",
        durationMs: 3600,
      });
      onAnnounce(`Reserva ${parsed.orderCode} creada. Tienes 10 minutos para completar tu compra.`);
    } catch {
      resetTurnstileWidget();
      setHoldSubmitState("idle");
      setHoldFeedback({
        tone: "danger",
        title: "Error de conexión",
        description: "No pudimos contactar al coordinador de inventario. Revisa tu conexión.",
      });
    }
  };

  const handleReleaseHold = async () => {
    if (!activeHold) return;
    setReleasingHold(true);
    try {
      await fetch(`${resolveHoldsApiUrl()}/${encodeURIComponent(activeHold.holdId)}`, {
        method: "DELETE",
        credentials: "include",
        headers: {
          "X-Hold-Token": activeHold.holdToken,
          "X-Session-Id": activeHold.sessionId,
        },
      });
    } catch {
      // Liberación local idempotente aunque falle la red
    } finally {
      resetTurnstileWidget();
      setReleasingHold(false);
      setActiveHold(null);
      setHoldSecondsLeft(0);
      setHoldSubmitState("idle");
      setHoldFeedback({
        tone: "info",
        title: "Reserva liberada",
        description: "Tus lugares regresaron al inventario disponible.",
      });
      onAnnounce("Reserva liberada correctamente.");
    }
  };

  const feeItems = useMemo<readonly FeeLineItem[]>(() => {
    if (!pricing) return [];
    const rows: FeeLineItem[] = pricing.lines.map((line) => ({
      id: `line-${line.phase.id}`,
      label: `${line.qty}× ${line.phase.name}`,
      amount: formatMxnCents(line.lineSubtotalCents),
    }));

    if (pricing.promo2x1DiscountCents > 0n) {
      rows.push({
        id: "promo-2x1",
        label: `Promoción 2x1 (${pricing.promo2x1FreeQtyTotal} ${pricing.promo2x1FreeQtyTotal === 1 ? "boleto gratis" : "boletos gratis"})`,
        amount: `-${formatMxnCents(pricing.promo2x1DiscountCents)}`,
        tone: "discount",
      });
    }

    if (pricing.promoCodeApplied && pricing.promoCodeDiscountCents > 0n) {
      rows.push({
        id: "promo-code",
        label: `Código ${pricing.promoCodeApplied.code}`,
        amount: `-${formatMxnCents(pricing.promoCodeDiscountCents)}`,
        tone: "discount",
      });
    }

    if (isFreeOrder) {
      return rows;
    }

    rows.push({
      id: "platform-fee",
      label: pricing.isMixedCart
        ? "Servicio eventos.now (3% mesa / 5% general)"
        : pricing.lines[0]?.kind === "table"
          ? "Servicio eventos.now (3% + $5/u)"
          : "Servicio eventos.now (5% + $5/u)",
      amount: formatMxnCents(pricing.activeBreakdown.platformFeeCents),
      tooltip:
        "Comisión tecnológica transparente (CFDI 4.0) que cubre infraestructura, antifraude y emisión segura.",
    });

    rows.push({
      id: "gateway-fee",
      label:
        method === "spei"
          ? "Procesamiento SPEI (tarifa fija $7)"
          : "Procesamiento Tarjeta / Apple Pay (3.6% + $3)",
      amount: formatMxnCents(pricing.activeBreakdown.gatewayFeeCents),
      tone: method === "spei" ? "discount" : "default",
    });

    const totalVat = addCents(
      pricing.activeBreakdown.platformVatCents,
      pricing.activeBreakdown.gatewayVatCents,
    );
    rows.push({
      id: "vat-16",
      label: "IVA 16% (sobre comisiones)",
      amount: formatMxnCents(totalVat),
      tone: "muted",
      tooltip: "IVA 16% aplicado exclusivamente sobre comisiones de servicio y pasarela.",
    });

    return rows;
  }, [isFreeOrder, method, pricing]);

  const effectivePromoError = promoSubmitError ?? pricing?.promoValidationError ?? undefined;

  const showSurfaceOnMobile = Boolean(pricing || activeHold || holdFeedback);

  return (
    <>
      <Surface
        elevation="low"
        className={`min-w-0 space-y-5 p-4 sm:p-6 ${showSurfaceOnMobile ? "" : "hidden lg:block"}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="summary-heading" className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]">
            Resumen de reserva
          </h2>
          {pricing?.isMixedCart ? <Chip tone="accent">Carrito mixto Mesa + General</Chip> : null}
        </div>

        {holdFeedback ? (
          <Banner
            tone={holdFeedback.tone}
            title={holdFeedback.title}
            description={holdFeedback.description}
            onDismiss={() => setHoldFeedback(null)}
          />
        ) : null}

        {activeHold ? (
          <div
            ref={holdPanelRef}
            tabIndex={-1}
            data-hold-active="true"
            className="space-y-4 rounded-[var(--ev-radius-md)] border border-[var(--ev-success-bd)] bg-[var(--ev-surface-lowest)] p-4 outline-none"
          >
            <div>
              <p className="m-0 text-xs font-semibold tracking-wide text-[var(--ev-success)] uppercase">
                Lugares apartados · {activeHold.orderCode}
              </p>
              <p className="mt-0.5 mb-0 text-xs text-[var(--ev-secondary)]">
                Inventario protegido contra sobreventa por 10 minutos.
              </p>
            </div>

            {!orderCompletedCode ? (
              <Countdown
                remainingSeconds={holdSecondsLeft}
                showDays={false}
                label="Tiempo restante de reserva"
                tone="primary"
              />
            ) : null}

            <Suspense
              fallback={
                <div className="space-y-2 border-t border-[var(--ev-outline-variant)] pt-3 text-xs text-[var(--ev-secondary)]">
                  Preparando formulario de pago seguro…
                </div>
              }
            >
              <EventCheckoutStep
                activeHold={activeHold}
                eventTitle={event.title}
                initialMethod={method}
                isFreeOrder={isFreeOrder}
                expectedTotalCents={
                  pricing ? toSafeNumber(pricing.activeBreakdown.buyerTotalCents) : 0
                }
                onAnnounce={onAnnounce}
                onOrderPaid={(code) => setOrderCompletedCode(code)}
              />
            </Suspense>

            {!orderCompletedCode ? (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <span className="ev-tabular text-xs text-[var(--ev-secondary)] [overflow-wrap:anywhere]">
                  Reserva: {activeHold.orderCode}
                </span>
                <Button
                  size="sm"
                  variant="surface"
                  shape="pill"
                  loading={releasingHold}
                  loadingText="Liberando…"
                  onClick={handleReleaseHold}
                >
                  Liberar reserva
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        {!pricing ? (
          <div className="space-y-4">
            <div className="space-y-1 border-b border-[var(--ev-outline-variant)] pb-4">
              <span className="text-xs text-[var(--ev-muted)]">
                {isPast ? "Evento finalizado" : event.minPriceCents <= 0 ? "Acceso" : "Desde"}
              </span>
              <p className="ev-tabular m-0 text-2xl font-semibold tracking-tight text-[var(--ev-on-bg)]">
                {event.minPriceCents <= 0
                  ? "Entrada libre"
                  : formatMxnCents(cents(event.minPriceCents)).replace(".00", "")}
              </p>
              {!isPast ? (
                <p className="m-0 text-xs text-[var(--ev-secondary)]">
                  {event.minPriceCents <= 0
                    ? "Registro sin costo · Acceso QR al instante"
                    : "Precios MXN con IVA 16% desglosado · SPEI tarifa fija $7"}
                </p>
              ) : null}
            </div>

            {!isPast ? (
              <div className="space-y-2.5">
                <a
                  href="#tickets-section"
                  className="ev-btn inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-full bg-[var(--ev-primary)] px-5 py-3 text-sm font-semibold text-[var(--ev-on-primary)] no-underline hover:bg-[var(--ev-primary-hover)]"
                >
                  <span>Elegir boletos</span>
                  <ArrowDown className="size-4" aria-hidden="true" />
                </a>
                {onOpenSeatMap ? (
                  <button
                    type="button"
                    onClick={() => {
                      onOpenSeatMap();
                      document
                        .getElementById("tickets-section")
                        ?.scrollIntoView({ behavior: "smooth", block: "start" });
                    }}
                    className="ev-btn inline-flex min-h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-4 py-2 text-xs font-medium text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface-high)]"
                  >
                    <MapPin className="size-3.5 text-[var(--ev-muted)]" aria-hidden="true" />
                    <span>Ver mapa de asientos</span>
                  </button>
                ) : null}
              </div>
            ) : (
              <p className="m-0 text-xs leading-relaxed text-[var(--ev-secondary)]">
                Las ventas para esta fecha cerraron. Revisa próximas fechas de {event.organizer.name}.
              </p>
            )}

            <ul className="m-0 list-none space-y-1.5 border-t border-[var(--ev-outline-variant)] pt-3.5 p-0 text-xs text-[var(--ev-secondary)]">
              <li className="flex items-center gap-2">
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-[22%] bg-[var(--ev-brand-signal)]" />
                <span>Cobro directo a {event.organizer.name}</span>
              </li>
              <li className="flex items-center gap-2">
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-[22%] bg-[var(--ev-muted)]" />
                <span>Boletos QR verificables sin conexión en puerta</span>
              </li>
            </ul>
          </div>
        ) : (
          <div className="space-y-5">
            {detail.promoRules.length > 0 ? (
              <form onSubmit={handleApplyPromo} noValidate className="space-y-2.5">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                  <div className="min-w-0 flex-1">
                    <Input
                      ref={promoInputRef}
                      id="promo-code-input"
                      name="promoCode"
                      label="Código promocional"
                      placeholder="NOCHE10"
                      value={promoInput}
                      onChange={(e) => {
                        setPromoInput(e.target.value.toUpperCase());
                        if (promoSubmitError) setPromoSubmitError(undefined);
                      }}
                      mono
                      autoCapitalize="characters"
                      enterKeyHint="done"
                      clearable
                      onClear={handleClearPromo}
                      error={effectivePromoError}
                      hint="Opcional · ej. NOCHE10 para 10% de descuento"
                      hintPosition="top"
                    />
                  </div>
                  {pricing.promoCodeApplied ? (
                    <Button
                      type="button"
                      variant="surface"
                      size="md"
                      shape="pill"
                      onClick={handleClearPromo}
                      className="shrink-0"
                    >
                      Quitar
                    </Button>
                  ) : (
                    <Button
                      type="submit"
                      variant="surface"
                      size="md"
                      shape="pill"
                      className="shrink-0"
                    >
                      Aplicar
                    </Button>
                  )}
                </div>
              </form>
            ) : null}

            {lockedSeats && lockedSeats.seatLabels.length > 0 ? (
              <div
                data-testid="purchase-panel-locked-seats"
                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--ev-radius-sm)] border border-[var(--ev-success-bd)] bg-[var(--ev-success-bg)] px-3 py-2 text-xs text-[var(--ev-on-bg)]"
              >
                <span>
                  Asientos apartados en plano:{" "}
                  <strong className="font-mono font-semibold">
                    {lockedSeats.seatLabels.join(", ")}
                  </strong>
                </span>
                <Chip tone="success">10 min</Chip>
              </div>
            ) : null}

            {!isFreeOrder ? (
              <div className="space-y-2">
                <span className="block text-[0.8125rem] font-medium text-[var(--ev-on-bg)]">
                  Método de pago
                </span>
                <ChoiceGroup<StorefrontPaymentMethod>
                  label="Método de pago"
                  value={method}
                  onChange={onMethodChange}
                  options={[
                    { value: "spei", label: "SPEI", badge: "$7 fijo" },
                    { value: "card", label: "Tarjeta / Apple Pay", badge: "3.6% + $3" },
                  ]}
                />
              </div>
            ) : (
              <div
                data-testid="free-event-badge"
                className="rounded-[var(--ev-radius-sm)] border border-[var(--ev-success-bd)] bg-[var(--ev-success-bg)] px-3 py-2 text-xs text-[var(--ev-on-bg)]"
              >
                <strong className="font-semibold text-[var(--ev-success)]">
                  Registro gratuito ($0.00 MXN)
                </strong>{" "}
                — Sin cargo de tarjeta ni comisiones de servicio.
              </div>
            )}

            {!isFreeOrder &&
            (pricing.potentialSpeiSavingsCents > 0n || pricing.promo2x1DiscountCents > 0n) ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                {pricing.potentialSpeiSavingsCents > 0n ? (
                  method === "spei" ? (
                    <Chip tone="success">
                      Ahorro SPEI: {formatMxnCents(pricing.potentialSpeiSavingsCents)}
                    </Chip>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onMethodChange("spei")}
                      className="ev-btn min-h-11 rounded-full border border-[var(--ev-success-bd)] bg-[var(--ev-success-bg)] px-3.5 py-1.5 text-xs font-semibold text-[var(--ev-success)]"
                    >
                      Cambia a SPEI y ahorra {formatMxnCents(pricing.potentialSpeiSavingsCents)}
                    </button>
                  )
                ) : null}
                {pricing.promo2x1DiscountCents > 0n ? (
                  <Chip tone="success">
                    2x1 activo: -{formatMxnCents(pricing.promo2x1DiscountCents)}
                  </Chip>
                ) : null}
              </div>
            ) : null}

            <FeeBreakdown
              items={feeItems}
              totalLabel="Total transparente"
              totalAmount={
                isFreeOrder
                  ? "Gratis ($0.00 MXN)"
                  : formatMxnCents(pricing.activeBreakdown.buyerTotalCents)
              }
              footnote={
                isFreeOrder
                  ? "Acceso gratuito · Confirmación inmediata · Boleto QR verificable sin conexión."
                  : "Cobro directo al organizador · IVA 16% explícito · Boleto QR sin internet."
              }
            />

            {!activeHold ? (
              <>
                <div
                  ref={turnstileContainerRef}
                  id="turnstile-hold-create"
                  data-turnstile-action="hold_create"
                  data-turnstile-status={holdTurnstile.status}
                  className="min-h-0"
                />
                {holdTurnstile.status === "error" ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--ev-radius-sm)] border border-[var(--ev-warning-bd)] bg-[var(--ev-warning-bg)] px-3 py-2 text-xs text-[var(--ev-on-bg)]">
                    <span>No pudimos cargar la verificación de seguridad.</span>
                    <button
                      type="button"
                      onClick={holdTurnstile.retry}
                      className="min-h-9 cursor-pointer rounded-full border border-[var(--ev-outline)] bg-[var(--ev-surface)] px-3 py-1 text-xs font-semibold text-[var(--ev-on-bg)]"
                    >
                      Reintentar
                    </button>
                  </div>
                ) : null}
              </>
            ) : null}

            <Button
              type="button"
              variant="primary"
              size="lg"
              shape="pill"
              asyncState={holdSubmitState}
              loadingText="Apartando lugares…"
              successText="Reserva activa (10 min)"
              onClick={handleReserveHold}
              disabled={
                Boolean(activeHold) ||
                holdTurnstile.status === "loading" ||
                holdTurnstile.status === "ready"
              }
              leftIcon={<ShieldCheck className="size-4" aria-hidden="true" />}
              className="w-full"
            >
              {isFreeOrder ? "Reservar acceso gratuito (10 min)" : "Reservar lugares (10 min)"}
            </Button>
            {!activeHold && (holdTurnstile.status === "loading" || holdTurnstile.status === "ready") ? (
              <p className="m-0 text-center text-xs text-[var(--ev-muted)]">
                Verificando seguridad anti-bot…
              </p>
            ) : null}
          </div>
        )}
      </Surface>

      {/* Barra fija inferior móvil en zona de pulgar (`StickyActionBar`, >= 44px y safe-area) */}
      <div className="lg:hidden">
        <StickyActionBar
          open={!isPast}
          ariaLabel="Resumen rápido de reserva móvil"
          summary={
            activeHold ? (
              <div className="min-w-0">
                <p className="m-0 text-xs font-medium text-[var(--ev-success)]">
                  {orderCompletedCode ? `Orden ${orderCompletedCode}` : `Reserva ${activeHold.orderCode}`}
                </p>
                <p className="ev-tabular m-0 text-base font-bold text-[var(--ev-on-bg)]">
                  {orderCompletedCode
                    ? "Confirmada"
                    : `${String(Math.floor(holdSecondsLeft / 60)).padStart(2, "0")}:${String(holdSecondsLeft % 60).padStart(2, "0")}`}
                </p>
              </div>
            ) : pricing ? (
              <div className="min-w-0">
                <p className="m-0 text-xs text-[var(--ev-secondary)]">
                  {pricing.totalQty} {pricing.totalQty === 1 ? "lugar" : "lugares"}
                  {pricing.isMixedCart ? " · Mixto" : ""}
                </p>
                <p className="m-0 text-base font-bold text-[var(--ev-on-bg)]">
                  <SlotText
                    text={
                      isFreeOrder
                        ? "Entrada libre"
                        : formatMxnCents(pricing.activeBreakdown.buyerTotalCents)
                    }
                    tabular
                    durationMs={160}
                  />
                </p>
              </div>
            ) : (
              <div className="min-w-0">
                <p className="m-0 text-xs text-[var(--ev-secondary)]">
                  {event.minPriceCents <= 0 ? "Registro sin costo" : "Desde"}
                </p>
                <p className="ev-tabular m-0 text-base font-bold text-[var(--ev-on-bg)]">
                  {event.minPriceCents <= 0
                    ? "Entrada libre"
                    : formatMxnCents(cents(event.minPriceCents)).replace(".00", "")}
                </p>
              </div>
            )
          }
          action={
            activeHold ? (
              <Button
                type="button"
                variant="primary"
                size="md"
                shape="pill"
                onClick={() => {
                  holdPanelRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
                  holdPanelRef.current?.focus();
                }}
              >
                {orderCompletedCode ? "Ver orden" : "Completar pago"}
              </Button>
            ) : pricing ? (
              <Button
                type="button"
                variant="primary"
                size="md"
                shape="pill"
                asyncState={holdSubmitState}
                loadingText="Apartando…"
                successText="10 min activos"
                disabled={
                  Boolean(activeHold) ||
                  holdTurnstile.status === "loading" ||
                  holdTurnstile.status === "ready"
                }
                onClick={handleReserveHold}
              >
                {isFreeOrder ? "Reservar gratis" : "Reservar (10 min)"}
              </Button>
            ) : (
              <a
                href="#tickets-section"
                className="ev-btn inline-flex min-h-11 items-center gap-1.5 rounded-full bg-[var(--ev-primary)] px-4.5 py-2.5 text-sm font-semibold text-[var(--ev-on-primary)] no-underline hover:bg-[var(--ev-primary-hover)]"
              >
                <span>Elegir boletos</span>
                <ArrowDown className="size-3.5" aria-hidden="true" />
              </a>
            )
          }
          footnote={
            activeHold
              ? orderCompletedCode
                ? "Boletos QR emitidos y listos en Mis boletos"
                : "Tus lugares están protegidos · Completa tu pago"
              : pricing && pricing.potentialSpeiSavingsCents > 0n && method === "spei"
                ? `Ahorras ${formatMxnCents(pricing.potentialSpeiSavingsCents)} pagando con SPEI`
                : pricing
                  ? "Reserva garantizada 10 min · Cero cargos ocultos"
                  : event.minPriceCents <= 0
                    ? "Acceso QR verificado sin señal · Sin comisiones"
                    : "Cobro directo al organizador · SPEI $7 fijo"
          }
        />
      </div>
    </>
  );
}
