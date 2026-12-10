/**
 * Panel interactivo diferido (chunk lazy de `/e/$slug`):
 * Carrito mixto, código promocional, toggle SPEI vs Tarjeta, Turnstile fail-closed (`hold_create`),
 * hold atómico de 10 minutos con `Countdown` y `StickyActionBar` móvil.
 */

import { generateUuidV7 } from "@eventos/ticketing-domain/ids";
import { addCents, formatMxnCents } from "@eventos/ticketing-domain/money";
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
  type ButtonAsyncState,
  type FeeLineItem,
} from "@eventos/ui";
import { ShieldCheck, Ticket } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { loadTurnstileScript } from "../../utils/turnstile-loader";
import type {
  CartPricingSummary,
  StorefrontEventDetail,
  StorefrontPaymentMethod,
} from "./event-pricing";

interface ActiveHoldState {
  readonly holdId: string;
  readonly holdToken: string;
  readonly sessionId: string;
  readonly orderCode: string;
  readonly expiresAtMs: number;
}

interface TurnstileRenderOptions {
  readonly sitekey: string;
  readonly action: string;
  readonly theme?: "auto" | "dark" | "light";
  readonly callback: (token: string) => void;
  readonly "expired-callback": () => void;
  readonly "error-callback": () => void;
}

interface TurnstileGlobalApi {
  readonly render?: (container: HTMLElement | string, options: TurnstileRenderOptions) => string;
  readonly reset?: (widgetId?: string) => void;
  readonly remove?: (widgetId?: string) => void;
}

function readWindowTurnstile(): TurnstileGlobalApi | null {
  if (typeof window === "undefined") return null;
  const raw: unknown = Reflect.get(window, "turnstile");
  if (!raw || typeof raw !== "object") return null;
  const renderFn: unknown = Reflect.get(raw, "render");
  const resetFn: unknown = Reflect.get(raw, "reset");
  const removeFn: unknown = Reflect.get(raw, "remove");
  return {
    ...(typeof renderFn === "function"
      ? {
          render: (container: HTMLElement | string, options: TurnstileRenderOptions) =>
            String(renderFn.call(raw, container, options)),
        }
      : {}),
    ...(typeof resetFn === "function"
      ? { reset: (widgetId?: string) => void resetFn.call(raw, widgetId) }
      : {}),
    ...(typeof removeFn === "function"
      ? { remove: (widgetId?: string) => void removeFn.call(raw, widgetId) }
      : {}),
  };
}

function resolveTurnstileSiteKey(): string | null {
  const raw: unknown = import.meta.env.VITE_TURNSTILE_SITE_KEY;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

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
  onAnnounce,
}: EventPurchasePanelProps) {
  const { event } = detail;
  const hasSelection = Boolean(pricing);

  const [promoInput, setPromoInput] = useState(appliedPromoCode ?? "");
  const [promoSubmitError, setPromoSubmitError] = useState<string | undefined>(undefined);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [holdSubmitState, setHoldSubmitState] = useState<ButtonAsyncState>("idle");
  const [activeHold, setActiveHold] = useState<ActiveHoldState | null>(null);
  const [holdSecondsLeft, setHoldSecondsLeft] = useState<number>(0);
  const [holdFeedback, setHoldFeedback] = useState<{
    readonly tone: "info" | "success" | "warning" | "danger";
    readonly title: string;
    readonly description: string;
  } | null>(null);
  const [releasingHold, setReleasingHold] = useState(false);

  const turnstileContainerRef = useRef<HTMLDivElement | null>(null);
  const turnstileWidgetIdRef = useRef<string | undefined>(undefined);
  const promoInputRef = useRef<HTMLInputElement | null>(null);
  const holdPanelRef = useRef<HTMLDivElement | null>(null);

  const resetTurnstileWidget = useCallback(() => {
    readWindowTurnstile()?.reset?.(turnstileWidgetIdRef.current);
    setTurnstileToken("");
  }, []);

  // Limpiar estado de hold si cambia el carrito o el slug del evento
  useEffect(() => {
    setActiveHold(null);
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

  // Montar widget Turnstile (`action="hold_create"`, alineado a api-contracts.md) cargando api.js bajo demanda
  useEffect(() => {
    if (isPast || !hasSelection) {
      setTurnstileToken("");
      return;
    }
    const sitekey = resolveTurnstileSiteKey();
    const container = turnstileContainerRef.current;
    if (!sitekey || !container) return;

    let cancelled = false;
    let mountedWidgetId: string | undefined;

    const mount = (api: TurnstileGlobalApi | null) => {
      if (cancelled || !api?.render) return;
      const widgetId = api.render(container, {
        sitekey,
        action: "hold_create",
        theme: "auto",
        callback: (token) => setTurnstileToken(token),
        "expired-callback": () => setTurnstileToken(""),
        "error-callback": () => setTurnstileToken(""),
      });
      mountedWidgetId = widgetId;
      turnstileWidgetIdRef.current = widgetId;
    };

    const existingApi = readWindowTurnstile();
    if (existingApi?.render) {
      mount(existingApi);
    } else {
      void loadTurnstileScript().then(() => {
        mount(readWindowTurnstile());
      });
    }

    return () => {
      cancelled = true;
      if (mountedWidgetId !== undefined) {
        readWindowTurnstile()?.remove?.(mountedWidgetId);
        if (turnstileWidgetIdRef.current === mountedWidgetId) {
          turnstileWidgetIdRef.current = undefined;
        }
      }
      setTurnstileToken("");
    };
  }, [isPast, hasSelection]);

  // Cuenta regresiva exacta de 10 minutos (`600 s`) para el hold activo
  useEffect(() => {
    if (!activeHold) return;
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
  }, [activeHold, onAnnounce, resetTurnstileWidget]);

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
      if (turnstileToken.trim().length > 0) {
        headers["X-Turnstile-Token"] = turnstileToken.trim();
      }

      const res = await fetch(resolveHoldsApiUrl(), {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify({
          eventId: event.id,
          items: pricing.lines.map((line) => ({
            releaseId: line.phase.id,
            qty: line.qty,
          })),
          ...(pricing.promoCodeApplied ? { promoCode: pricing.promoCodeApplied.code } : {}),
          method,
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
          "Tu inventario está bloqueado de forma atómica. Completa el pago antes de que llegue a 00:00.",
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

    rows.push({
      id: "platform-fee",
      label: pricing.isMixedCart
        ? "Servicio eventos.now (3% mesa / 5% general)"
        : pricing.lines[0]?.kind === "table"
          ? "Servicio eventos.now (3% + $5/u)"
          : "Servicio eventos.now (5% + $5/u)",
      amount: formatMxnCents(pricing.activeBreakdown.platformFeeCents),
      tooltip:
        "Comisión tecnológica transparente (CFDI 4.0) que cubre infraestructura edge, antifraude y QR Ed25519.",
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
  }, [method, pricing]);

  const effectivePromoError = promoSubmitError ?? pricing?.promoValidationError ?? undefined;

  return (
    <>
      <Surface elevation="low" className="min-w-0 space-y-5 p-4 sm:p-6">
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

            <Countdown
              remainingSeconds={holdSecondsLeft}
              showDays={false}
              label="Tiempo restante de reserva"
              tone="primary"
            />

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <span className="ev-tabular text-xs text-[var(--ev-secondary)] [overflow-wrap:anywhere]">
                ID: {activeHold.holdId.slice(0, 18)}…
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
          </div>
        ) : null}

        {!pricing ? (
          <div className="rounded-[var(--ev-radius-md)] border border-dashed border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-5 text-center">
            <Ticket className="mx-auto mb-2 size-6 text-[var(--ev-muted)]" aria-hidden="true" />
            <p className="m-0 text-sm font-medium text-[var(--ev-on-bg)]">
              Selecciona tus boletos o mesa VIP
            </p>
            <p className="mt-1 mb-0 text-xs leading-relaxed text-[var(--ev-muted)]">
              Puedes combinar mesas VIP y boletos generales en un mismo carrito, activar 2x1 en
              pares y comparar el ahorro SPEI al centavo.
            </p>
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

            {pricing.potentialSpeiSavingsCents > 0n || pricing.promo2x1DiscountCents > 0n ? (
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
              totalAmount={formatMxnCents(pricing.activeBreakdown.buyerTotalCents)}
              footnote="Cobro directo al organizador · IVA 16% explícito · QR Ed25519 sin internet."
            />

            <div
              ref={turnstileContainerRef}
              id="turnstile-hold-create"
              data-turnstile-action="hold_create"
              className="min-h-0"
            />

            <Button
              type="button"
              variant="primary"
              size="lg"
              shape="pill"
              asyncState={holdSubmitState}
              loadingText="Apartando lugares…"
              successText="Reserva activa (10 min)"
              onClick={handleReserveHold}
              disabled={Boolean(activeHold)}
              leftIcon={<ShieldCheck className="size-4" aria-hidden="true" />}
              className="w-full"
            >
              Reservar lugares (10 min)
            </Button>
          </div>
        )}
      </Surface>

      {/* Barra fija inferior móvil (`StickyActionBar`, targets >= 44px y safe-area) */}
      <div className="lg:hidden">
        <StickyActionBar
          open={Boolean(pricing)}
          ariaLabel="Resumen rápido de reserva móvil"
          summary={
            pricing ? (
              <div className="min-w-0">
                <p className="m-0 text-xs text-[var(--ev-secondary)]">
                  {pricing.totalQty} {pricing.totalQty === 1 ? "lugar" : "lugares"}
                  {pricing.isMixedCart ? " · Mixto" : ""}
                </p>
                <p className="m-0 text-base font-bold text-[var(--ev-on-bg)]">
                  <SlotText
                    text={formatMxnCents(pricing.activeBreakdown.buyerTotalCents)}
                    tabular
                    durationMs={160}
                  />
                </p>
              </div>
            ) : null
          }
          action={
            <Button
              type="button"
              variant="primary"
              size="md"
              shape="pill"
              asyncState={holdSubmitState}
              loadingText="Apartando…"
              successText="10 min activos"
              disabled={!pricing || Boolean(activeHold)}
              onClick={handleReserveHold}
            >
              Reservar (10 min)
            </Button>
          }
          footnote={
            pricing && pricing.potentialSpeiSavingsCents > 0n && method === "spei"
              ? `Ahorras ${formatMxnCents(pricing.potentialSpeiSavingsCents)} pagando con SPEI`
              : "Bloqueo atómico de 10 minutos · Cero cargos ocultos"
          }
        />
      </div>
    </>
  );
}
